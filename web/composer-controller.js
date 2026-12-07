/* web/composer-controller.js — 输入区（聊天页 + 首页悬浮岛）
 *
 * 管四件事：发消息（含单飞锁与等待连接）、停止生成（含断线时排队补发）、
 * 附件托盘（两个入口共用一套上限/渲染/并发预留，各自持有一份数组）、
 * 文件上传（发送前把文档传成会话文件，拿到 fileId 再发）。
 *
 * 拆出来的理由：这四件事共用同一批 DOM 与同一份 sendController，边界天然清楚；
 * 而它们和「会话切换」「事件分派」没有关系，留在 app.js 里只是噪音。
 *
 * 两条硬约束写在这里，别在别处再实现一遍：
 *  - 上限必须原子预留：先把本批槽位同步 push 进托盘，再逐个 await 处理；
 *  - 断线时点停止只排队，不发 abort、也不在本地点「已停止」。
 *
 * 另一条（文档）：宿主 prompt 帧没有内联文档通道，文件必须先 POST /api/upload-blob
 * 换 fileId，再用 sessionFileRefs 引用。上传放在发送前做（不是选完就传）：
 * 首页当时还没有会话，上传接口要 sessionPath；而且传完又删掉是白费流量。
 */

import { el } from './dom.js';
import {
  MAX_IMAGES,
  MAX_FILES,
  FILE_READY_FLAG,
  isFileAttachment,
  resolveFileMime,
  fileSizeProblem,
  fileBadge,
  uploadSessionFile,
  prepareImage,
  formatBytes,
} from './attach.js';
import { createApiClient } from './http-client.js';
import { createSendController } from './send-controller.js';
import { createAbortQueue } from './abort-queue.js';
import { createEchoGuard } from './echo-guard.js';
import { bindFilePasteAndDrop } from './home-composer-parity.js';

/* 下面的 typedef 是注入的「袋子」的契约，按本文件实际读写的字段收：
 * 以前一律写成 @param {object}，读 state.attach / sockets.send 时 tsc 只能说
 * 「object 上没有这个属性」，真写错字段名反而看不出来。
 */

/**
 * 输入区读写的应用级状态（app.js 的 S）。
 *
 * 只列本模块真正读/写的字段；S 上还有 sessions / ws / memoryOn 这类别处才用的东西，
 * 结构化类型不看它们。attach / homeAttach 会被整数组换掉，所以是「可写字段」。
 *
 * @typedef {object} ComposerState
 * @property {Array<any>} attach 聊天页的附件托盘（项的形状由 attach.js 定）
 * @property {Array<any>} homeAttach 首页浮岛自己的附件托盘
 * @property {number} attachSeq 附件自增序号（拼 id 用）
 * @property {boolean} busy 是否在生成（决定主键是发送 / 插话 / 停止）
 * @property {boolean} wsReady 连接是否就绪
 * @property {{path: string, sessionId?: string|null}|null} session 当前会话；没开会话时为 null
 */

/**
 * chat-renderer 实例里输入区用到的那几个方法。
 *
 * 没列全（渲染器导出更多），但这里只写本模块真正调的：窄接口夹具只要有这几个就够。
 *
 * @typedef {object} ComposerRenderer
 * @property {(text: string, isError?: boolean) => void} appendSystem
 * @property {() => void} finishTurn
 * @property {(text: string, images?: Array<any>, files?: Array<any>, ts?: number, skills?: Array<string>) => any} appendInterjection
 * @property {(text: string, images?: Array<any>, files?: Array<any>, ts?: number, references?: Array<any>, skills?: Array<string>) => any} appendUser
 * @property {() => void} clearStats
 * @property {() => void} noteSendStart 本轮计时起点（窄接口夹具可能没有，调之前先问）
 * @property {(force?: boolean) => void} scrollToBottom
 */

/**
 * websocket-client 实例里输入区用到的那几个方法。
 * @typedef {object} ComposerSockets
 * @property {(frame: object) => boolean} send 连接不是 OPEN 时返回 false 且不丢帧
 * @property {(delay?: number) => void} scheduleReconnect
 * @property {ComposerAbortQueue | null} [abortQueue] 断线时「停止」的待补发队列：composer 写、websocket-client 补发，
 *   两边必须是同一个实例（没单独注入时本模块就是从这里拿的）。websocket-client 的注入参数已改成
 *   结构化声明，所以这里可以写实例类型，不再是 object。
 */

/**
 * 断线时「停止」的待补发队列（web/abort-queue.js 的实例）。同一时刻最多一条。
 * @typedef {object} ComposerAbortQueue
 * @property {() => any} peek 看当前条目（不取走）
 * @property {(pending: object) => boolean} push 入队；已有则覆盖
 * @property {() => void} clear 清空
 */

/**
 * 流式游标（web/stream-state.js 的实例）。输入区只用它取 abort 帧里的 streamId。
 * @typedef {object} ComposerStreamState
 * @property {() => {streamId: string|null, lastSeq: number}} snapshot
 */

/**
 * 「刚发出去的那条」记账（web/echo-guard.js 的实例）。输入区只负责记一笔，核销在 event-router。
 * @typedef {object} ComposerEchoGuard
 * @property {(inputId: string, text: string, now?: number, extras?: { images?: Array<any>, files?: Array<any>, skills?: Array<string> }|null) => void} noteSent
 */

/**
 * @param {object} [options]
 * @param {ComposerState} [options.state] 共享状态对象（app.js 的 S）
 * @param {(id: string) => HTMLElement|null} [options.getElement] 按 id 取节点（装配层传 document.getElementById）
 * @param {ComposerRenderer} [options.renderer] chat-renderer 实例
 * @param {ComposerSockets} [options.sockets] websocket-client 实例
 * @param {ComposerAbortQueue|null} [options.abortQueue] 断线时「停止」的待补发队列（与 sockets 共用同一个实例）；缺省自建
 * @param {ComposerStreamState} [options.streamState] 流式游标
 * @param {(msg: string) => void} [options.flash]
 * @param {(ms?: number, shouldCancel?: () => boolean) => Promise<boolean>} [options.waitForReady] 等连接就绪；
 *   第二个参数是取消条件，返回 true 就提前结束等待（切会话场景要用，否则会白等满轮询超时）
 * @param {(el: Element) => void} [options.autoGrow] 输入框自适应高度
 * @param {(pathname: string, init?: object) => Promise<any>} [options.api] 上传用的 JSON 客户端；默认自建一份
 * @param {() => any} [options.captureQuote] 发送发起时取引用版本（与正文快照同一 tick）
 * @param {(token: any) => void} [options.consumeQuote] 发送成功后按版本消费引用
 * @param {() => any} [options.captureSkills] 发送发起时取技能选择快照（与正文/附件同一 tick）
 * @param {(snapshot: any) => void} [options.consumeSkills] 写帧成功后按版本消费技能
 * @param {(target: 'home'|'chat') => void} [options.onPickSkills] 输入区独立「✦ 使用技能」按钮入口
 * @param {(text: string) => string} [options.prepareOutgoingText] 把引用拼进正文（输入框里只留用户写的字）
 * @param {(() => void)|null} [options.onDraftCleared] 发送成功后的收尾（清草稿、标记历史过期）
 * @param {(() => void)|null} [options.onAbort] 用户按下「停止」时的旁路（通知那边用来撤掉壳侧盯梢）
 * @param {ComposerEchoGuard|null} [options.echoGuard] 刚发出去的那条记在哪儿（与 event-router 共用同一个
 *   实例，见 web/echo-guard.js）；缺省按 state 自建一份，老单测直接读写 state.sentInputs 仍然有效
 * @param {(() => void)|null} [options.onHomeAttachChange] 首页附件托盘变更通知（联动 #btnHomeSend 状态）
 * @param {((text: string) => boolean)|null} [options.onSubmitSlash] 提交前斜杠命令拦截（如 /compact）
 * @param {((items: Array<{src: string, alt?: string}>, index?: number) => void)|null} [options.openImageViewer]
 *   托盘缩略图点击放大预览回调（与消息区共用 lightbox）
 * @param {((kind: 'tap'|'longPress'|'success') => any)|null} [options.onHaptic] 发送/停止轻触觉反馈
 */
export function createComposer({
  state,
  getElement,
  renderer,
  sockets,
  // 断线时点的「停止」排在哪儿。生产装配（app.js）把同一个队列实例也交给 websocket-client：
  // 这里写、那里补发。老单测不传就给一个自己的：只有本模块读的路径仍能跑。
  abortQueue = null,
  streamState,
  flash,
  waitForReady,
  autoGrow,
  api = null,
  onDraftCleared = () => {},
  onAbort = null,
  // 发送前最后一次改写正文（引用回复就挂在这里）。**只影响发出去的内容**，
  // 输入框里用户看到什么、草稿存的什么，一律不变。
  prepareOutgoingText = null,
  // 引用消费与草稿清空是两条独立规则：草稿看「输入框有没有被改过」，
  // 引用看「发起时是哪一版」。captureQuote 在 readDraft 或同步草稿快照里取版本，
  // 发送成功（已写帧）后才 consumeQuote；失败路径不碰引用。
  captureQuote = null,
  consumeQuote = null,
  // 技能选择与引用同一套口径：发起时取快照（readDraft / takeDraftSnapshot 同步取），
  // 成功写帧后按版本消费；失败、切会话、prepared 都不碰它。
  captureSkills = null,
  consumeSkills = null,
  onPickSkills = null,
  // 「刚发出去的那条」：服务端回显时靠它去重（event-router 读同一份）。生产装配注入同一个实例；
  // 老单测不传就按 state 自建，读写落回 state.sentInputs / state.lastLocalUser。
  echoGuard = null,
  onHomeAttachChange = null,
  onSubmitSlash = null,
  openImageViewer = null,
  onHaptic = null,
} = {}) {
  if (!state) throw new TypeError('createComposer requires { state }');

  // 上传大文件要等得比普通请求久：9MB 的字节走 base64 要 12MB 请求体，
  // 手机流量下 90 秒不一定够（网关到上游是流式转发，只有空闲 60 秒才断）。
  const uploadApi = typeof api === 'function' ? api : createApiClient({ timeoutMs: 180000 });

  // 断线时点的「停止」排在哪儿。生产装配（app.js）把同一个队列实例也交给 websocket-client：
  // 这里写、那里补发。没传就跟 sockets 要它自己那个（两者仍然是一份存储）；
  // 连 sockets 都没有的老单测才自建一个——那种场景不会跨模块看这个队列。
  const aborts = abortQueue || (sockets && sockets.abortQueue) || createAbortQueue();

  // 发出去的那条记在这儿。没注入就按 state 自建：老单测直接构造 state 并读
  // state.sentInputs / state.lastLocalUser，缺省这一份读写的就是它们。
  const echo = echoGuard || createEchoGuard(state);

  /** 文件正在上传：这段时间不允许再次发送（否则同一文件会传两遍）。 */
  let uploading = false;
  /** 本次发送发起时看到的引用版本；发送成功消费一次，失败/取消不消费。 */
  let pendingQuoteToken = null;
  /**
   * 「先传文件再发」那条路上的草稿快照（见 takeDraftSnapshot）。
   * null = 没有在途的异步发送，readDraft 照旧读 DOM。
   */
  let pendingSendDraft = null;

  /** 点发送那一刻的技能选择；没接线就是 null，hook 自己的异常不吞（不能静默降级成无技能消息）。 */
  function captureSkillSelection() {
    if (typeof captureSkills !== 'function') return null;
    return captureSkills() || null;
  }

  function genId() {
    if (crypto?.randomUUID) return crypto.randomUUID();
    return 'm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function hasDraft() {
    return !!/** @type {HTMLTextAreaElement} */ (getElement('input')).value.trim() || state.attach.some((a) => a && a.base64);
  }

  function setBusy(busy) {
    state.busy = busy;
    paintSendButton();
  }

  /**
   * 主按钮一个键、三种含义（与桌面宿主一致）：
   *   不在生成 + 有草稿 → 发送；生成中 + 有草稿 → 插话；生成中 + 没草稿 → 停止。
   * 以前把「停止」拆成旁边一个小键，视觉上多一个按钮，跟宿主对不上。
   */
  function paintSendButton() {
    const btn = /** @type {HTMLButtonElement|null} */ (getElement('btnSend'));
    if (!btn) return;
    const label = btn.querySelector('.send-label');
    if (!state.busy) {
      btn.classList.remove('stop', 'steer');
      if (label) label.textContent = '发送';
      btn.disabled = sendController.isSending() || !hasDraft() || !state.wsReady || uploading;
      return;
    }
    if (canSteer()) {
      btn.classList.remove('stop');
      btn.classList.add('steer');
      if (label) label.textContent = '插话';
      btn.disabled = false;
      return;
    }
    btn.classList.remove('steer');
    btn.classList.add('stop');
    if (label) label.textContent = '停止';
    btn.disabled = false;
  }

  /** 生成中能不能插话：有字或有已就绪附件、连接就绪、没在上传也没在发。 */
  function canSteer() {
    return (
      hasDraft()
      && state.wsReady
      && !uploading
      && !sendController.isSending()
    );
  }

  function syncSendButton() {
    paintSendButton();
  }

  function abortTurn() {
    if (!state.session) return;
    // 已经在等重连补发：不要重复排队、也不要重复提示。
    const queued = aborts.peek();
    if (queued && queued.sessionPath === state.session.path) return;
    // 用户自己按的停止：不管帧发没发出去，这一轮都不该再被「报完成」（尤其是壳侧的兜底通知，
    // 它只看「在跑 → 不跑了」，看不到 aborted）。
    if (typeof onAbort === 'function') {
      try {
        onAbort();
      } catch (err) {
        console.error('[composer] onAbort error:', err);
      }
    }
    const { streamId } = streamState.snapshot();
    const sent = sockets.send({
      type: 'abort',
      ...(state.session.sessionId ? { sessionId: state.session.sessionId } : {}),
      sessionPath: state.session.path,
      ...(streamId ? { streamId } : {}),
    });
    if (!sent) {
      // 连接没打开时 send 返回 false。以前照样 finishTurn()：用户看到「已停止」，
      // 服务端其实还在跑。这里只把 abort 排进待发队列，本地保持生成态，等连接恢复补发。
      aborts.push({
        sessionPath: state.session.path,
        sessionId: state.session.sessionId || null,
        streamId: streamId || null,
      });
      renderer.appendSystem('连接已断开，正在恢复连接后停止生成…', true);
      sockets.scheduleReconnect(0);   // 立刻重连，不要等 8 秒的重连退避
      return;
    }
    aborts.clear();
    renderer.finishTurn();
  }

  // 发送协调器：单飞锁、草稿/预览快照、等待/取消都在 controller 里；app 只提供读写与渲染。
  const sendController = createSendController({
    readDraft() {
      // 上传前置分支已经在点下发送那一刻同步取过快照：正文与附件以它为准。
      // 不能等到上传结束再读 DOM——那会把上传期间改的稿、新加的附件顶替进这一条。
      const snapshot = pendingSendDraft;
      const rawText = snapshot ? snapshot.rawText : /** @type {HTMLTextAreaElement} */ (getElement('input')).value;
      let outgoingText = snapshot ? snapshot.outgoingText : rawText;
      let textPrepared = snapshot ? snapshot.textPrepared : typeof prepareOutgoingText !== 'function';
      if (!snapshot && typeof prepareOutgoingText === 'function') {
        try {
          const prepared = prepareOutgoingText(rawText);
          if (typeof prepared === 'string') {
            outgoingText = prepared;
            textPrepared = true;
          }
        } catch (err) {
          // 改写失败不能把发送搞没：退回原文，只留一行日志。
          console.error('[composer] prepareOutgoingText error:', err);
        }
      }
      pendingQuoteToken = snapshot ? snapshot.quoteToken : null;
      if (!snapshot && textPrepared && typeof captureQuote === 'function') {
        try {
          const token = captureQuote();
          if (typeof token === 'number' && Number.isFinite(token)) pendingQuoteToken = token;
        } catch (err) {
          console.error('[composer] captureQuote error:', err);
        }
      }
      // 上传前置分支已经取过技能快照：用它，不能再等到上传结束才取。
      const skillSnapshot = snapshot ? snapshot.skillSnapshot : captureSkillSelection();
      return {
        rawText,
        outgoingText,
        attachments: snapshot
          ? snapshot.attachments.filter((attachment) => (state.attach || []).includes(attachment))
          : state.attach,
        skills: skillSnapshot ? skillSnapshot.skills : [],
        skillSnapshot,
      };
    },
    readSession: () => state.session,
    waitForReady,
    sendFrame: (frame) => sockets.send(frame),
    makeInputId: genId,
    report(payload) {
      switch (payload?.code) {
        case 'images-pending':
          renderer.appendSystem('附件还在处理，稍等一下再发');
          return;
        case 'invalid-images':
          renderer.appendSystem(payload.message, true);
          return;
        case 'not-ready':
          renderer.appendSystem('（连接还没就绪，消息没发出去，请再点一次发送）', true);
          return;
        case 'disconnected':
          renderer.appendSystem('（发送失败：连接已断开）', true);
          return;
        default:
          return;
      }
    },
    onSendingChange() {
      syncSendButton();
    },
    commitSent({ rawText, text, attachments, inputId, shown, delivery, prepared = false, skills = [], skillSnapshot = null }) {
      const input = /** @type {HTMLTextAreaElement} */ (getElement('input'));
      if (!prepared) {
        // 技能与引用一样：帧已经写出去了，这一次选择就完成了任务；
        // 与「输入框有没有被改过」无关，也不影响等待期间改选的新版本。
        if (skillSnapshot && typeof consumeSkills === 'function') {
          try {
            consumeSkills(skillSnapshot);
          } catch (err) {
            // 已选条收起失败不能把已经完成的发送搞成失败。
            console.error('[composer] consumeSkills error:', err);
          }
        }
        // 引用按发起时的版本消费：帧已经写出去了，这一次引用就完成了任务；
        // 与「输入框有没有被改过」无关，也不会误伤等待期间改选的新引用。
        const quoteToken = pendingQuoteToken;
        pendingQuoteToken = null;
        if (quoteToken !== null && typeof consumeQuote === 'function') {
          try {
            consumeQuote(quoteToken);
          } catch (err) {
            // 引用条收起失败不能把已经完成的发送搞成失败。
            console.error('[composer] consumeQuote error:', err);
          }
        }
        // 普通发送仅清空未被修改的文本草稿，保留等待期间输入的新草稿。
        if (input.value === rawText) {
          input.value = '';
          input.style.height = 'auto';
          // 已经发出去的文字不该再从磁盘草稿里复活（B2 的草稿落盘由装配层管）。
          onDraftCleared();
        }
        // 仅移除本次已发出的附件，保留等待期间新增的附件。
        if (attachments.length) {
          state.attach = state.attach.filter((a) => !attachments.includes(a));
          renderAttachBar();
        }
      }

      // 文件项没有预览图，不能当图片交给 mediaGrid；文件走 fileChips（名称条）。
      const imageShown = (Array.isArray(shown) ? shown : []).filter((s) => s && s.src);
      const files = (Array.isArray(attachments) ? attachments : [])
        .filter(isFileAttachment)
        .map((a) => ({ fileId: a.fileId, label: a.name }));
      const skillList = Array.isArray(skills)
        ? skills.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim())
        : [];

      // 自己发的这条记一笔：服务端把它回显回来时，event-router 靠这份记录吞掉重复气泡；
      // 同一次发送的图片/文件预览与技能名也一并留下，避免整页替换兜底时因宿主拼 `[Use skill: ...]` 误判重画。
      const sentAt = Date.now();
      echo.noteSent(
        inputId,
        text,
        sentAt,
        { images: imageShown, files, ...(skillList.length ? { skills: skillList } : {}) },
      );

      if (delivery === 'steer') {
        // 插话当场画进正文：用户看得见自己那句与附件落在哪，而不是只闪一条提示。
        if (typeof renderer.appendInterjection === 'function') {
          if (skillList.length) renderer.appendInterjection(text, imageShown, files, sentAt, skillList);
          else renderer.appendInterjection(text, imageShown, files);
        }
        return;
      }

      if (skillList.length) renderer.appendUser(text, imageShown, files, sentAt, [], skillList);
      else renderer.appendUser(text, imageShown, files);
      renderer.clearStats();
      // 本轮计时起点归渲染器私有状态（renderer-state.js）；窄接口夹具的 renderer
      // 没有这个方法，与上面 appendInterjection 一样先问一句再调。
      if (typeof renderer.noteSendStart === 'function') renderer.noteSendStart();

      setBusy(true);
      onHaptic?.('success');
    },
  });

  /** 托盘里还有没传的？有才需要走异步上传分支（见 sendMessage 的注释）。 */
  function hasPendingFileDocs() {
    return (state.attach || []).some((a) => isFileAttachment(a) && !a.fileId && a.file);
  }

  /** 只有明确的宿主拒绝或确定无法满足的请求才从托盘移除；网络/服务端故障允许重试。 */
  function isPermanentUploadFailure(err) {
    if (err?.permanent === true) return true;
    const status = Number(err?.status);
    return [400, 413, 415, 422].includes(status);
  }

  /**
   * 点下发送那一刻的草稿快照。
   *
   * 文件要先传成会话文件才能进帧，上传可能几分钟；期间用户完全可以继续改输入框、
   * 再选几个附件。所以正文和附件必须在同一个 tick 里定下来：
   *  - 不冻结正文：上传结束时读到的字会被当成这次要发的内容（点发送时那段反而丢）；
   *  - 不冻结附件：期间新加的附件会被 ready 当成「已发出」而从托盘里删掉。
   * 引用令牌也在这里同步取，成功写帧后按发起时的版本消费，与普通发送保持一套口径。
   */
  function takeDraftSnapshot() {
    const rawText = /** @type {HTMLInputElement} */ (getElement('input')).value;
    let outgoingText = rawText;
    let textPrepared = typeof prepareOutgoingText !== 'function';
    if (!textPrepared) {
      try {
        const prepared = prepareOutgoingText(rawText);
        if (typeof prepared === 'string') {
          outgoingText = prepared;
          textPrepared = true;
        }
      } catch (err) {
        console.error('[composer] prepareOutgoingText error:', err);
      }
    }
    let quoteToken = null;
    if (textPrepared && typeof captureQuote === 'function') {
      try {
        const token = captureQuote();
        if (typeof token === 'number' && Number.isFinite(token)) quoteToken = token;
      } catch (err) {
        console.error('[composer] captureQuote error:', err);
      }
    }
    const skillSnapshot = captureSkillSelection();
    return {
      rawText,
      outgoingText,
      textPrepared,
      quoteToken,
      attachments: Array.isArray(state.attach) ? [...state.attach] : [],
      skills: skillSnapshot ? skillSnapshot.skills : [],
      skillSnapshot,
    };
  }

  function sendMessage({ delivery = 'prompt' } = {}) {
    if (uploading) return Promise.resolve();
    const input = /** @type {HTMLTextAreaElement|null} */ (getElement('input'));
    const rawText = input ? input.value : '';
    if (delivery !== 'steer' && typeof onSubmitSlash === 'function' && !(state.attach || []).length && onSubmitSlash(rawText)) {
      if (input) {
        input.value = '';
        input.style.height = 'auto';
        autoGrow(input);
      }
      onDraftCleared();
      syncSendButton();
      return Promise.resolve();
    }
    // 没有文件要走同步发起：send-controller 的会话身份快照必须在点下发送的同一个
    // tick 里捕获，否则「等 WS 就绪期间用户切了会话」会变成往新会话发旧草稿。
    if (!hasPendingFileDocs()) return sendController.send({ delivery });
    return (async () => {
      // 快照同样要在同一个 tick 里取：上传是这段异步里唯一的长耗时。
      pendingSendDraft = takeDraftSnapshot();
      try {
        // 文件必须先变成会话文件才能进帧；传不上去就不发（不能让用户以为发出去了）
        if (!(await flushFileDocs())) return;
        // 上传大文件期间当前轮可能已经自然收尾：收尾了就按普通 prompt 发，避免向空闲会话发 steer。
        const effectiveDelivery = delivery === 'steer' && state.busy ? 'steer' : 'prompt';
        // 必须 await：return 不带 await 的话 finally 立刻就跑，快照会在 readDraft 之前被清掉。
        return await sendController.send({ delivery: effectiveDelivery });
      } finally {
        pendingSendDraft = null;
      }
    })();
  }

  /**
   * 日报追问：正文由调用方给，feed / isCurrent 原样交给 send-controller。
   * @param {{text?: string, feed?: any, isCurrent?: any}} [prepared]
   */
  function sendPrepared({ text, feed, isCurrent } = {}) {
    const question = typeof text === 'string' ? text : '';
    return sendController.send({
      preparedDraft: {
        rawText: question,
        outgoingText: question,
        attachments: [],
        feed,
      },
      isCurrent,
    });
  }

  getElement('btnSend').addEventListener('click', () => {
    if (sendController.isSending()) return;
    onHaptic?.('tap');
    if (state.busy) {
      // 同一个键：有草稿/附件就插话，没有就是停止。
      if (canSteer()) sendMessage({ delivery: 'steer' });
      else abortTurn();
      return;
    }
    sendMessage();
  });

  const inputEl = /** @type {HTMLTextAreaElement} */ (getElement('input'));
  inputEl.addEventListener('input', () => {
    autoGrow(inputEl);
    syncSendButton();
  });

  /**
   * 回车发送的唯一判定（聊天页 / 首页 / 登录页共用一套口径）。
   * Shift+Enter 换行；输入法组合态（isComposing 或 keyCode 229）期间的 Enter 是在确认候选词，
   * 不能当发送。只判 isComposing 不够：部分 Android WebView / IME 只给 229。
   */
  function isSendEnter(e) {
    if (!e || e.key !== 'Enter' || e.shiftKey) return false;
    if (e.isComposing || e.keyCode === 229) return false;
    return true;
  }

  inputEl.addEventListener('keydown', (e) => {
    if (e.defaultPrevented) return;
    if (!isSendEnter(e)) return;
    e.preventDefault();
    if (state.busy) {
      if (canSteer()) sendMessage({ delivery: 'steer' });
      return;
    }
    if (!/** @type {HTMLButtonElement} */ (getElement('btnSend')).disabled && !sendController.isSending()) sendMessage();
  });


  /* ------------------------------------------------------------------ */

  /*
   * 附件托盘：聊天页与首页各一份，上限、渲染、并发预留完全共用，只有容器和按钮不同。
   * 两处都在 S 上持有自己的数组，不共用——“首页选好的图”不应该出现在聊天页的托盘里，
   * 除非首页发送流程真的把它交接过去。
   */
  const ATTACH_TRAYS = {
    chat: {
      container: () => getElement('attachBar'),
      button: () => getElement('btnAttach'),
      items: () => state.attach,
      replace: (list) => { state.attach = list; },
    },
    home: {
      container: () => getElement('homeAttachBar'),
      button: () => getElement('btnHomeAttach'),
      items: () => state.homeAttach,
      replace: (list) => { state.homeAttach = list; },
    },
  };

  function attachTray(name) {
    return name === 'home' ? ATTACH_TRAYS.home : ATTACH_TRAYS.chat;
  }

  /** 附件相关的提示：聊天页写进对话，首页浮一条。 */
  function reportAttach(text, trayName) {
    if (trayName === 'home') flash(text);
    else renderer.appendSystem(text, true);
  }

  function clearAttach(trayName = 'chat') {
    const tray = attachTray(trayName);
    tray.replace([]);
    renderAttachBar(trayName);
    syncSendButton();
  }

  function renderAttachBar(trayName = 'chat') {
    if (trayName === 'home' && typeof onHomeAttachChange === 'function') {
      onHomeAttachChange();
    }
    const tray = attachTray(trayName);
    const bar = tray.container();
    if (!bar) return;
    const items = tray.items() || [];
    bar.innerHTML = '';
    if (!items.length) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;

    for (const a of items) {
      if (isFileAttachment(a)) {
        bar.appendChild(fileChip(a, tray));
        continue;
      }

      const chip = el('div', 'attach-chip');

      if (a.previewUrl) {
        const img = document.createElement('img');
        img.src = a.previewUrl;
        img.alt = a.name || '图片';
        if (typeof openImageViewer === 'function') {
          img.addEventListener('click', () => {
            const list = (tray.items() || [])
              .filter((item) => !isFileAttachment(item) && item && item.previewUrl)
              .map((item) => ({ src: item.previewUrl, alt: item.name || '图片' }));
            const idx = list.findIndex((entry) => entry.src === a.previewUrl);
            openImageViewer(list, idx >= 0 ? idx : 0);
          });
        }
        chip.appendChild(img);
      }

      if (!a.base64) {
        chip.appendChild(el('div', 'attach-pending', '处理中'));
      } else {
        const x = document.createElement('button');
        x.type = 'button';
        x.className = 'attach-x';
        x.textContent = '×';
        x.setAttribute('aria-label', `移除 ${a.name || '图片'}`);
        x.addEventListener('click', () => {
          tray.replace((tray.items() || []).filter((item) => item !== a));
          renderAttachBar(trayName);
          syncSendButton();
        });
        chip.appendChild(x);
        chip.title = `${a.name || '图片'}${a.bytes ? ' · ' + formatBytes(a.bytes) : ''}`;
      }

      bar.appendChild(chip);
    }
  }

  /**
   * 文件项的托盘卡片：没预览图，靠扩展名角标 + 文件名 + 大小认人。
   * 状态只有两种：待上传（还没传，发送时才传）、上传中。传完就发了，不会停在“已就绪”。
   */
  function fileChip(a, tray) {
    const chip = el('div', 'attach-chip attach-chip-file');
    chip.title = `${a.name || '文件'}${a.bytes ? ' · ' + formatBytes(a.bytes) : ''}`;
    chip.appendChild(el('div', 'attach-file-badge', fileBadge(a.name)));

    const meta = el('div', 'attach-file-meta');
    meta.appendChild(el('div', 'attach-file-name', a.name || '文件'));
    const line = [];
    if (a.bytes) line.push(formatBytes(a.bytes));
    if (a.uploading) {
      const pct = Number.isFinite(a.uploadProgress) ? Math.max(0, Math.min(99, Math.round(a.uploadProgress))) : null;
      line.push(pct != null && pct > 0 ? `上传中 ${pct}%` : '上传中…');
    } else {
      line.push('待发送');
    }
    meta.appendChild(el('div', 'attach-file-size', line.join(' · ')));
    chip.appendChild(meta);

    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'attach-x';
    x.textContent = '×';
    x.setAttribute('aria-label', `移除 ${a.name || '文件'}`);
    x.addEventListener('click', () => {
      tray.replace((tray.items() || []).filter((item) => item !== a));
      renderAttachBar(tray === ATTACH_TRAYS.home ? 'home' : 'chat');
      syncSendButton();
    });
    chip.appendChild(x);
    return chip;
  }

  /* ---------------- 文件：选进来只占位，发送前才上传 ---------------- */

  /** 图片扩展名：Android 上 `file.type` 经常是空串，得靠扩展名认。 */
  const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'heic', 'heif']);

  function looksLikeImage(file) {
    const type = String(file?.type || '').toLowerCase();
    if (type) return type.startsWith('image/');
    const ext = String(file?.name || '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || '';
    return IMAGE_EXT.has(ext);
  }

  function trayItems(trayName) {
    return attachTray(trayName).items() || [];
  }

  function countFiles(trayName) {
    return trayItems(trayName).filter(isFileAttachment).length;
  }

  function countImages(trayName) {
    return trayItems(trayName).filter((a) => !isFileAttachment(a)).length;
  }

  /**
   * 文档/音频：不进图片压缩管线，也不在这里传。
   * 只做三件事：查类型、查体积、同步占位（占位必须在任何 await 前完成，
   * 否则两次并发选择会各自按旧数量通过检查）。
   */
  function addFileDocuments(files, trayName = 'chat') {
    const tray = attachTray(trayName);
    const list = Array.from(files || []).filter(Boolean);
    if (!list.length) return [];

    const room = Math.max(0, MAX_FILES - countFiles(trayName));
    if (room <= 0) {
      reportAttach(`一次最多发 ${MAX_FILES} 个文件`, trayName);
      return [];
    }
    const take = list.slice(0, room);
    if (list.length > room) reportAttach(`只取了前 ${room} 个文件，一次最多 ${MAX_FILES} 个`, trayName);

    const added = [];
    for (const file of take) {
      const rawName = String(file.name || '').trim() || '未命名文件';
      const resolved = resolveFileMime(file);
      if (!resolved.ok) {
        const reason = 'reason' in resolved ? resolved.reason : '';
        reportAttach(`「${rawName}」加不了：${reason}`, trayName);
        continue;
      }
      const tooBig = fileSizeProblem(file.size);
      if (tooBig) {
        reportAttach(`「${rawName}」加不了：${tooBig}`, trayName);
        continue;
      }
      state.attachSeq = (state.attachSeq || 0) + 1;
      added.push({
        id: `file-${state.attachSeq}`,
        kind: 'file',
        name: rawName,
        mimeType: resolved.mimeType,
        bytes: Number(file.size) || 0,
        // 原始 File 留着，发送时才读字节（见 FILE_READY_FLAG 的注释）
        file,
        base64: FILE_READY_FLAG,
      });
    }

    if (!added.length) return [];
    tray.replace([...(tray.items() || []), ...added]);
    renderAttachBar(trayName);
    syncSendButton();
    return added;
  }

  /**
   * 发送前把托盘里的文件传成会话文件。
   * 返回 true = 全都拿到 fileId（或者本来就没有文件）；false = 不要发。
   * 明确永久拒绝的文件从托盘移除；网络/服务端临时失败保留文件，用户可再次发送重试。
   */
  async function flushFileDocs() {
    const pending = (state.attach || []).filter((a) => isFileAttachment(a) && !a.fileId && a.file);
    if (!pending.length) return true;
    if (uploading) return false;

    const session = state.session;
    const sessionPath = session?.path;
    if (!sessionPath) {
      renderer.appendSystem('还没有会话，文件得先开个会话再发', true);
      return false;
    }

    uploading = true;
    syncSendButton();
    try {
      for (const a of pending) {
        if (!(state.attach || []).includes(a)) continue;
        a.uploading = true;
        a.uploadProgress = 0;
        renderAttachBar('chat');
        try {
          let lastPct = -1;
          const saved = await uploadSessionFile(a.file, {
            api: uploadApi,
            sessionPath,
            mimeType: a.mimeType,
            name: a.name,
            allowXhrProgress: typeof api !== 'function',
            onProgress: (pct) => {
              const rounded = Math.max(0, Math.min(99, Math.round(pct)));
              if (rounded === lastPct) return;
              lastPct = rounded;
              a.uploadProgress = rounded;
              renderAttachBar('chat');
            },
          });
          a.fileId = saved.fileId;
          a.sessionPath = sessionPath;
          if (saved.bytes) a.bytes = saved.bytes;
          if (saved.mimeType) a.mimeType = saved.mimeType;
          delete a.file;
        } catch (err) {
          if (state.session !== session) return false;
          if ((state.attach || []).includes(a)) {
            if (isPermanentUploadFailure(err)) {
              state.attach = (state.attach || []).filter((item) => item !== a);
            }
            renderer.appendSystem(`「${a.name || '文件'}」没传上去：${err?.message || err}`, true);
            return false;
          }
        } finally {
          a.uploading = false;
          delete a.uploadProgress;
          if (state.session === session) renderAttachBar('chat');
        }
        // 上传期间用户切了会话：这批文件属于旧会话，不能发给新会话
        if (state.session !== session) {
          renderer.appendSystem('会话已经切走了，文件没发出去，请重新发一次', true);
          return false;
        }
        syncSendButton();
      }
      return true;
    } finally {
      uploading = false;
      syncSendButton();
    }
  }

  async function addFiles(files, trayName = 'chat') {
    const list = Array.from(files || []).filter(Boolean);
    if (!list.length) return { requested: 0, accepted: 0, items: [] };
    // 按「本批真正收下的条目」计数，不按托盘总数差。
    //
    // 总数差是两个时刻的全局快照：并发分享（两批同时在跑）或用户同时增删都能把它
    // 搅乱——别批加进来的会被算到这一批头上，自己加进来又被用户删摸掉的则会被少算。
    // 两条子管线各自知道自己收下了哪些（文件同步 push、图片处理成功后替换占位），
    // 把那个身份集合汇总就行。
    const docs = addFileDocuments(list.filter((f) => !looksLikeImage(f)), trayName) || [];
    const images = (await addImageFiles(list.filter(looksLikeImage), trayName)) || [];
    const items = [...docs, ...images];
    return { requested: list.length, accepted: items.length, items };
  }

  async function addImageFiles(files, trayName = 'chat') {
    const tray = attachTray(trayName);
    const list = Array.from(files || []).filter(Boolean);
    if (!list.length) return [];

    // 容量必须原子预留：先把本批要占的槽位同步 push 进托盘，再逐个 await 处理。
    // 以前 room 只在函数开头算一次，两次并发调用会各自按旧数量通过检查，合起来突破
    // MAX_IMAGES，之后 validateForSend 把整批拒掉，用户一张也发不出去。
    // 额度只算图片：托盘里躺着的文件不占图片名额。
    const room = Math.max(0, MAX_IMAGES - countImages(trayName));
    if (room <= 0) {
      reportAttach(`一次最多发 ${MAX_IMAGES} 张图片`, trayName);
      return [];
    }
    const take = list.slice(0, room);
    if (list.length > room) reportAttach(`只取了前 ${room} 张，一次最多 ${MAX_IMAGES} 张`, trayName);

    const slots = [];
    for (const file of take) {
      state.attachSeq += 1;
      const slot = { id: `slot-${state.attachSeq}`, name: file.name || '', pending: true, file };
      tray.replace([...(tray.items() || []), slot]);
      slots.push(slot);
    }
    renderAttachBar(trayName);
    syncSendButton();

    const button = tray.button();
    if (button) button.classList.add('busy');
    // 真正变成附件的那些：处理失败会被移除，处理期间被用户拿掉的也不算。
    const succeeded = [];
    try {
      for (const slot of slots) {
        try {
          const att = await prepareImage(slot.file);
          const items = tray.items() || [];
          const idx = items.indexOf(slot);
          if (idx === -1) continue;   // 处理期间用户把这张移除了
          const next = items.slice();
          next[idx] = att;
          tray.replace(next);
          succeeded.push(att);
        } catch (err) {
          tray.replace((tray.items() || []).filter((item) => item !== slot));
          reportAttach(`「${slot.name || '图片'}」加不了：${err.message}`, trayName);
        }
        renderAttachBar(trayName);
        syncSendButton();
      }
    } finally {
      if (button) button.classList.remove('busy');
    }

    if (trayName === 'chat') renderer.scrollToBottom();
    return succeeded;
  }

  // 同一个图片来源选择面板服务两个入口；点谁就记下这一批图该进哪个托盘。
  /** @type {'home'|'chat'} */
  let attachTarget = 'chat';

  function openAttachSheet(show, target) {
    if (show && target) attachTarget = target === 'home' ? 'home' : 'chat';
    const sheet = getElement('attachSheet');
    if (sheet) sheet.hidden = !show;
  }

  /**
   * 消费一次返回键：仅在图片来源 sheet 展开时收起它并返回 true。
   * 已经关闭时返回 false，把返回权交还外层返回链。
   */
  function back() {
    const sheet = getElement('attachSheet');
    if (sheet && !sheet.hidden) {
      openAttachSheet(false);
      return true;
    }
    return false;
  }

  getElement('btnAttach').addEventListener('click', () => openAttachSheet(true, 'chat'));
  getElement('btnHomeAttach')?.addEventListener('click', () => openAttachSheet(true, 'home'));
  getElement('btnSkills')?.addEventListener('click', () => {
    openAttachSheet(false);
    if (typeof onPickSkills === 'function') onPickSkills('chat');
  });
  getElement('btnHomeSkills')?.addEventListener('click', () => {
    openAttachSheet(false);
    if (typeof onPickSkills === 'function') onPickSkills('home');
  });

  getElement('attachSheet').addEventListener('click', (e) => {
    const target = /** @type {Element|null} */ (e.target);
    const sheetItem = /** @type {HTMLElement|null} */ (target?.closest?.('.sheet-item'));
    const act = sheetItem?.dataset?.act;
    if (!act) {
      if (e.target === getElement('attachSheet')) openAttachSheet(false);
      return;
    }
    openAttachSheet(false);
    if (act === 'camera') getElement('pickCamera').click();
    else if (act === 'gallery') getElement('pickGallery').click();
    else if (act === 'document') getElement('pickDocument').click();
  });

  for (const id of ['pickCamera', 'pickGallery', 'pickDocument']) {
    getElement(id).addEventListener('change', (e) => {
      const picker = /** @type {HTMLInputElement} */ (e.target);
      const files = Array.from(picker.files || []);
      picker.value = '';
      if (files.length) addFiles(files, attachTarget);
    });
  }

  // 粘贴/拖入也走同一套分发：图片进压缩管线，其余看能不能传成会话文件
  bindFilePasteAndDrop({
    inputEl,
    dropEl: getElement('view-chat'),
    onFiles: (files) => addFiles(files, 'chat'),
  });

  /**
   * 外部往输入框里塞一段字（系统分享进来、以后也可能有别的来源）。
   * 不直接写 draft-store：先改 DOM 再主动派发 input，让草稿保存、发送按钮、计数这些
   * 已有监听全部跑一遍——否则同一件事会有两套保存逻辑，迟早不一致。
   */
  function setText(text) {
    const value = typeof text === 'string' ? text : '';
    if (!value) return false;
    inputEl.value = value;
    autoGrow(inputEl);
    syncSendButton();
    try {
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
      inputEl.focus();
    } catch {
      // 老 WebView 没有 Event 构造器：值已经进去了，草稿下次输入时再存
    }
    return true;
  }

  return {
    hasDraft,
    setBusy,
    syncSendButton,
    setText,
    abortTurn,
    sendMessage,
    sendPrepared,
    isSendEnter,
    sendController,
    // 附件托盘
    renderAttachBar,
    clearAttach,
    addFiles,
    openAttachSheet,
    attachTray,
    back,
  };
}
