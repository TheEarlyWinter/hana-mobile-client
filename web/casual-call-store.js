/* web/casual-call-store.js — 闲聊实时语音通话的状态机
 *
 * 只做一件事：把「用户点开始」「服务端推帧」「音频引擎回调」这三条输入，收敛成一份
 * 不可变快照，交给 UI 与装配层。它不碰 DOM、不直接 new WebSocket、不 import 任何模块：
 * 能力探测走注入的 casual client，建连走注入的 openSocket，音频走注入的 createAudio，
 * 原生保活走注入的 nativeBridge。这样单测能在一个进程里把整条通话流程跑完。
 *
 * 三条纪律（改之前先读完）：
 *   1. 代次防线：每次 startCall 推进 callGen，所有 await 回来后都要对一遍。换 Agent、
 *      连点开始、中途取消，任何一条迟到路径都不许把资源领回来。
 *   2. 清理只有一条路：teardown() 幂等，麦克风、AudioContext、WS、原生服务、定时器
 *      全在这里释放；失败分支与正常挂断走同一份，不各写一遍漏一处。
 *   3. 快照不可变：UI 靠引用比较决定是否重绘，所以每次都换新对象、字幕与卡片都换新数组。
 */

const DEFAULT_SAMPLE_RATE = 16000;
/** 服务端单路通话硬上限 30 分钟；到点前由服务端发 call_ended(timeout)。 */
const MAX_CALL_MS = 30 * 60 * 1000;
/** 挂断后等服务端 call_ended 的上限：超时就本地收尾，不能把 UI 挂在「正在挂断」。 */
const HANGUP_GRACE_MS = 1500;
/** 字幕只留最近这么多条：一通 30 分钟的电话能产生几百条，全留着没有意义。 */
const MAX_CAPTIONS = 200;
/** 打断模式持久化键（用户偏好，跨会话保留）。 */
const BARGE_IN_STORAGE_KEY = 'hana.casualCall.bargeInMode';

/** 服务端认得的能力缺口名；其它一律丢弃。 */
const CAPABILITY_GAPS = new Set(['streaming_asr', 'tts']);

/**
 * @typedef {{ canStreamRecord: boolean, canSpeak: boolean, missing: string[] }} CallCapability
 * @typedef {{ getItem?: (key: string) => string|null, setItem?: (key: string, value: string) => void }} CallStorage
 * @typedef {object} CallNativeBridge
 * @property {() => Promise<'granted'|'denied'|'unsupported'|'unknown'>} [requestMicPermission]
 * @property {(input?: { agentName?: string, route?: string }) => Promise<boolean>} [startVoiceCall]
 * @property {() => Promise<boolean>} [stopVoiceCall]
 * @property {(route: string) => Promise<boolean>} [setVoiceCallRoute]
 */

/**
 * @typedef {'idle'|'checking'|'connecting'|'active'|'ending'} CallPhase
 * @typedef {'listening'|'thinking'|'speaking'} AgentState
 * @typedef {'auto'|'manual'} BargeInMode
 * @typedef {'speaker'|'earpiece'} AudioRoute
 */

/**
 * @typedef {object} CallCaption
 * @property {string} id
 * @property {'user'|'assistant'} role
 * @property {string} text
 * @property {boolean} [unstable]
 * @property {boolean} live
 * @property {boolean} [interrupted]
 */

/**
 * @typedef {object} CallCard
 * @property {string} cardId
 * @property {string} title
 * @property {unknown} [block]
 * @property {boolean} [savedToChat]
 */

/**
 * 对外的通话快照（不可变）。UI 只读这一个对象，不直接碰状态机内部变量。
 *
 * @typedef {object} CallSnapshot
 * @property {CallPhase} phase
 * @property {string|null} agentId
 * @property {string} agentName
 * @property {string} avatarUrl
 * @property {string|null} callId
 * @property {AgentState} agentState
 * @property {boolean} muted
 * @property {boolean} captionsOpen
 * @property {boolean} collapsed
 * @property {BargeInMode} bargeInMode
 * @property {AudioRoute} audioRoute
 * @property {number} durationMs
 * @property {ReadonlyArray<Readonly<CallCaption>>} captions
 * @property {ReadonlyArray<Readonly<CallCard>>} cards
 * @property {number} activeCardIndex
 * @property {boolean} cardExpanded
 * @property {ReadonlyArray<'streaming_asr'|'tts'>|null} missingCapabilities
 * @property {string|null} error
 */

/**
 * @typedef {object} CallAudioEngine
 * @property {() => Promise<void>} startCapture
 * @property {(muted: boolean) => void} [setMuted]
 * @property {(mode: string) => void} [setBargeInMode]
 * @property {(utteranceId: string, mimeType?: string, sampleRate?: number) => void} handleTtsStart
 * @property {(utteranceId: string, base64: string) => void} handleTtsAudio
 * @property {(utteranceId: string, totalMs?: number) => void} handleTtsEnd
 * @property {(options?: { graceful?: boolean }) => { utteranceId: string, playedMs: number }} stopSpeechPlayback
 * @property {() => boolean} [isSpeaking]
 * @property {() => void} dispose
 */

function clampIndex(value, length) {
  if (!Number.isFinite(value) || length <= 0) return 0;
  return Math.min(Math.max(0, Math.trunc(value)), length - 1);
}

function asText(value) {
  return typeof value === 'string' ? value : '';
}

/** 快照里的数组一律深一层拷贝：UI 可能持有旧快照做比较。 */
function freezeCaption(caption) {
  return Object.freeze({ ...caption });
}

/** @param {CallCard} card */
// 快照必须能「稳定引用」：视图层靠在卡片对象引用上做「要不要原地 update」的判断，
// 每秒一次的 tick 如果都换新对象，就会每秒调一次 update。内部对象换掉（card_update）
// 才会得到新的 frozen，引用自然变了。
const frozenCards = new WeakMap();
function freezeCard(card) {
  const hit = frozenCards.get(card);
  if (hit) return hit;
  const frozen = Object.freeze({ ...card });
  frozenCards.set(card, frozen);
  return frozen;
}

/**
 * 从 storage 里读打断模式。读不到、读坏了、隐私模式禁写都退回默认 auto。
 * @param {CallStorage|null|undefined} storage
 * @returns {BargeInMode}
 */
function readBargeInMode(storage) {
  try {
    const value = storage?.getItem?.(BARGE_IN_STORAGE_KEY);
    return value === 'manual' ? 'manual' : 'auto';
  } catch {
    return 'auto';
  }
}

/**
 * @param {CallStorage|null|undefined} storage
 * @param {BargeInMode} mode
 */
function writeBargeInMode(storage, mode) {
  try {
    storage?.setItem?.(BARGE_IN_STORAGE_KEY, mode);
  } catch {
    // 隐私模式 / 配额满：偏好存不住不是通话错误
  }
}

/**
 * 创建一个通话状态机。
 *
 * @param {object} options
 * @param {{ loadCallCapability: (agentId?: string) => Promise<CallCapability> }} options.client 闲聊客户端（只用能力探测）
 * @param {Function} options.openSocket 版块 3 的 openCasualCallSocket
 * @param {Function} options.createAudio 版块 3 的 createCallAudioEngine 工厂
 * @param {CallNativeBridge|null} [options.nativeBridge] 原生桥（无壳时为 null）
 * @param {CallStorage|null} [options.storage] 默认 globalThis.localStorage
 * @param {boolean} [options.isSecureContext] 默认 globalThis.isSecureContext
 * @param {(snapshot: CallSnapshot) => void} [options.onState]
 * @param {(info: {agentId: string, callId: string|null, reason: string}) => void} [options.onCallEnded]
 * @param {(text: string, tone?: 'info'|'warn') => void} [options.onNotice]
 * @param {() => number} [options.now]
 * @param {(fn: Function, ms: number) => any} [options.setTimer]
 * @param {(handle: any) => void} [options.clearTimer]
 */
export function createCallStore({
  client,
  openSocket,
  createAudio,
  nativeBridge = null,
  storage = globalThis.localStorage ?? null,
  isSecureContext = globalThis.isSecureContext,
  onState,
  onCallEnded,
  onNotice,
  now = () => Date.now(),
  setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimer = (handle) => globalThis.clearTimeout(handle),
}) {
  if (!client || typeof client.loadCallCapability !== 'function') {
    throw new TypeError('createCallStore 需要注入带 loadCallCapability 的闲聊客户端');
  }
  if (typeof openSocket !== 'function') throw new TypeError('createCallStore 需要注入 openSocket');
  if (typeof createAudio !== 'function') throw new TypeError('createCallStore 需要注入 createAudio');

  let phase = /** @type {CallPhase} */ ('idle');
  let agentId = null;
  let agentName = '';
  let avatarUrl = '';
  let callId = null;
  let agentState = /** @type {AgentState} */ ('listening');
  let muted = false;
  let captionsOpen = true;
  let collapsed = false;
  let bargeInMode = readBargeInMode(storage);
  let audioRoute = /** @type {AudioRoute} */ ('speaker');
  let durationMs = 0;
  let captions = [];
  let cards = [];
  let activeCardIndex = 0;
  let cardExpanded = false;
  /**
   * 活跃审批的精简摘要：只进 view_state.cards，让桌面端知道手机这还有卡。
   * 不写进 cards：手机端顶部悬浮审批条自己有一套，叠进卡片相会重复。
   */
  let approvalSummaries = [];
  let missingCapabilities = null;
  let error = null;

  /** 每次 startCall 推进；所有 await 之后必须对得上。 */
  let callGen = 0;
  /**
   * 拨号取消代次：挂断时递增。
   *
   * 为什么不复用 callGen：帧回调（handleFrame）用 callGen 认「这是哪一通」，挂断之后
   * 还要靠它收回 call_ended。取消是另一件事——它只作废「还在路上的拨号流程」，不能把
   * 当前这通的帧也一起屏蔽掉。
   */
  let dialCancelSeq = 0;
  /**
   * 当前拨号的取消开关。
   *
   * dialCancelSeq 只让「晚到的检查」失效，握手本身还是会跑完；这个 controller 让
   * openSocket 在挂断的那一刻就把连接扔掉，不用等它建好再靠 stale 判定去关。
   * @type {AbortController|null}
   */
  let dialAbort = null;
  /** dispose 后不再往 UI 发快照（页面已经拆了）。 */
  let disposed = false;
  /** 进行中的通话资源（只在 active/connecting 时有值）。 */
  let audio = null;
  let socket = null;
  let startedAt = 0;
  let durationTimer = null;
  let endingTimer = null;
  /** hangup() 在等斗篷超时；reset / dispose 提前收尾时要它，不能把 Promise 挂死。 */
  let endingResolver = null;
  /** user 字幕的自增序号：ASR 没有稳定的 utteranceId。 */
  let asrSeq = 0;

  /* ---------------- 快照 ---------------- */

  function snapshot() {
    return /** @type {CallSnapshot} */ (Object.freeze({
      phase,
      agentId,
      agentName,
      avatarUrl,
      callId,
      agentState,
      muted,
      captionsOpen,
      collapsed,
      bargeInMode,
      audioRoute,
      durationMs,
      captions: Object.freeze(captions.map(freezeCaption)),
      cards: Object.freeze(cards.map(freezeCard)),
      activeCardIndex,
      cardExpanded,
      missingCapabilities: missingCapabilities ? Object.freeze([...missingCapabilities]) : null,
      error,
    }));
  }

  function emit() {
    if (disposed) return;
    if (typeof onState !== 'function') return;
    try {
      onState(snapshot());
    } catch {
      // UI 回调炸了不能反噬状态机（尤其是 WS 帧回调里）
    }
  }

  /**
   * @param {string} text
   * @param {'info'|'warn'} [tone]
   */
  function notice(text, tone = 'info') {
    if (typeof onNotice === 'function') {
      try {
        onNotice(text, tone);
      } catch {
        // 同上
      }
    }
  }

  /* ---------------- 字幕与卡片 ---------------- */

  function pushCaption(caption) {
    captions.push(caption);
    if (captions.length > MAX_CAPTIONS) captions = captions.slice(captions.length - MAX_CAPTIONS);
  }

  function findCaptionIndex(id) {
    for (let index = captions.length - 1; index >= 0; index -= 1) {
      if (captions[index].id === id) return index;
    }
    return -1;
  }

  function updateCaption(id, patch) {
    const index = findCaptionIndex(id);
    if (index === -1) return false;
    captions[index] = { ...captions[index], ...patch };
    return true;
  }

  /** ASR 的 live 字幕（同一时间只应有一条，用最后一条兜底）。 */
  function findLiveUserCaptionIndex() {
    for (let index = captions.length - 1; index >= 0; index -= 1) {
      if (captions[index].role === 'user' && captions[index].live) return index;
    }
    return -1;
  }

  /**
   * 卡片按 cardId 去重追加。
   *
   * 两种情形要分开：
   * - 首次追加：切到新卡并广播 view_state；
   * - 同 cardId 重推：只合并内容，不抢用户当前看的那一页，内容真变了才 emit。
   *
   * @param {{ cardId?: string, title?: string, blockJson?: unknown, block?: unknown, savedToChat?: boolean } | null | undefined} raw
   * @returns {{ added: boolean, updated: boolean }}
   */
  function appendCard(raw) {
    if (!raw || typeof raw !== 'object') return { added: false, updated: false };
    const id = asText(raw.cardId);
    if (!id) return { added: false, updated: false };
    const block = raw.blockJson !== undefined && raw.blockJson !== null ? raw.blockJson : raw.block;
    const title = asText(raw.title) || '卡片';
    const notesToChat = raw.savedToChat === true
      || Boolean(block && typeof block === 'object' && /** @type {any} */ (block).type === 'chat_note');

    for (let index = 0; index < cards.length; index += 1) {
      if (cards[index].cardId !== id) continue;
      const prev = cards[index];
      const changed = title !== prev.title
        || (block !== undefined && block !== prev.block)
        || (notesToChat && prev.savedToChat !== true);
      if (changed) {
        cards[index] = {
          ...prev,
          title,
          ...(block !== undefined ? { block } : {}),
          ...(notesToChat ? { savedToChat: true } : {}),
        };
      }
      return { added: false, updated: changed };
    }

    cards.push({
      cardId: id,
      title,
      ...(block !== undefined ? { block } : {}),
      ...(notesToChat ? { savedToChat: true } : {}),
    });
    activeCardIndex = cards.length - 1;
    return { added: true, updated: false };
  }

  /** 卡片在 view_state 里的摘要口径：官方只认 task:<status> 与 chat_note。 */
  function cardSummaryOf(card) {
    const block = card && card.block && typeof card.block === 'object' ? card.block : null;
    if (!block) return '';
    if (block.type === 'task_card') return `task:${asText(block.status) || 'running'}`;
    if (block.type === 'chat_note') return 'chat_note';
    return '';
  }

  /**
   * 把活跃审批摘要推给桌面端。
   * 只动 view_state，不改 cards：手机端卡片叠不能被审批条污染。
   */
  function setApprovalSummaries(list) {
    const next = Array.isArray(list)
      ? list
          .filter((item) => item && typeof item === 'object' && asText(item.cardId))
          .map((item) => ({
            cardId: asText(item.cardId).slice(0, 160),
            title: (asText(item.title) || '审批').slice(0, 240),
            summary: (asText(item.summary) || 'approval:pending').slice(0, 400),
          }))
      : [];
    const same = next.length === approvalSummaries.length
      && next.every((item, i) => item.cardId === approvalSummaries[i].cardId
        && item.title === approvalSummaries[i].title
        && item.summary === approvalSummaries[i].summary);
    if (same) return false;
    approvalSummaries = next;
    if (phase === 'active') broadcastViewState();
    return true;
  }

  function broadcastViewState() {
    if (!socket) return false;
    const viewCards = cards.map((card) => {
      const summary = cardSummaryOf(card);
      const base = {
        cardId: String(card.cardId || '').slice(0, 160),
        title: String(card.title || '').slice(0, 240),
      };
      return summary ? { ...base, summary } : base;
    });
    for (const item of approvalSummaries) {
      if (!viewCards.some((c) => c.cardId === item.cardId)) viewCards.push({ ...item });
    }
    return socket.sendViewState({
      cards: viewCards,
      activeIndex: activeCardIndex,
      expanded: cardExpanded,
    });
  }

  /* ---------------- 计时 ---------------- */

  function stopDurationTimer() {
    if (durationTimer !== null) {
      clearTimer(durationTimer);
      durationTimer = null;
    }
  }

  function tickDuration() {
    if (phase !== 'active') return;
    durationMs = Math.max(0, now() - startedAt);
    // 超时兜底：服务端 30 分钟会发 call_ended(timeout)，但网络断了就等不到。
    if (durationMs >= MAX_CALL_MS) {
      notice('本次通话已达时长上限，已自动挂断', 'warn');
      void hangup('timeout');
      return;
    }
    emit();
    durationTimer = setTimer(tickDuration, 1000);
  }

  function startDurationTimer() {
    stopDurationTimer();
    startedAt = now();
    durationMs = 0;
    durationTimer = setTimer(tickDuration, 1000);
  }

  /* ---------------- 清理 ---------------- */

  /**
   * 释放一次通话的全部资源。幂等：重复调用只做一遍。
   * 失败分支、挂断、换 Agent、dispose 都走这里，不各写一份。
   */
  function teardown() {
    stopDurationTimer();
    if (endingTimer !== null) {
      clearTimer(endingTimer);
      endingTimer = null;
    }
    if (endingResolver) {
      const resolve = endingResolver;
      endingResolver = null;
      resolve(undefined);
    }

    const currentAudio = audio;
    audio = null;
    if (currentAudio) {
      try {
        currentAudio.dispose();
      } catch {
        // 释放失败也要继续往下清，不能卡在第一步
      }
    }

    const currentSocket = socket;
    socket = null;
    if (currentSocket) {
      try {
        currentSocket.close();
      } catch {
        // 同上
      }
    }

    if (nativeBridge && typeof nativeBridge.stopVoiceCall === 'function') {
      try {
        Promise.resolve(nativeBridge.stopVoiceCall()).catch(() => {});
      } catch {
        // 无壳 / 旧壳失败不影响本地收尾
      }
    }
  }

  /**
   * 一次通话的终点：清资源 → 回 idle → 通知装配层去拉最新回执。
   * @param {string} reason
   * @param {{ keepError?: boolean }} [options] 因错误结束时要保留 error，否则 UI 只剩一句「已结束」
   */
  function finishCall(reason, { keepError = false } = {}) {
    if (phase === 'idle') return;
    const endedAgentId = agentId;
    const endedCallId = callId;

    // 先把状态归零，再 teardown：teardown 会关连接，而 client 的 close() 是**同步**
    // 回调 onClose（见 casual-call-client.js 的 notifyClose）。那一刻 phase 还是 active
    // 的话，onClose 会把「正常结束」当成掉线并重入本函数，于是对方挂断也报红横幅、
    // onCallEnded 可能触发两次。归零放在 teardown 之前是这条链路的唯一防线。
    phase = 'idle';
    callId = null;
    dialAbort = null;
    agentState = 'listening';
    muted = false;
    captions = [];
    cards = [];
    activeCardIndex = 0;
    approvalSummaries = [];
    cardExpanded = false;
    durationMs = 0;
    startedAt = 0;
    if (!keepError) error = null;

    teardown();
    emit();

    if (typeof onCallEnded === 'function') {
      try {
        onCallEnded({ agentId: endedAgentId || '', callId: endedCallId, reason });
      } catch {
        // 通知失败不影响状态已经回 idle 这个事实
      }
    }
  }

  /* ---------------- 服务端帧 ---------------- */

  /**
   * @param {any} frame
   * @param {number} gen 这条连接属于哪一代
   */
  function handleFrame(frame, gen) {
    if (gen !== callGen) return;
    if (!frame || typeof frame !== 'object') return;
    const type = asText(frame.type);
    if (!type) return;

    switch (type) {
      case 'agent_state': {
        const next = asText(frame.state);
        if (next === 'listening' || next === 'thinking' || next === 'speaking') {
          agentState = /** @type {AgentState} */ (next);
          emit();
        }
        break;
      }

      case 'asr_partial': {
        const text = asText(frame.text);
        const index = findLiveUserCaptionIndex();
        if (index === -1) {
          asrSeq += 1;
          pushCaption({
            id: `asr:${asrSeq}`,
            role: 'user',
            text,
            unstable: true,
            live: true,
          });
        } else {
          captions[index] = {
            ...captions[index],
            text,
            unstable: true,
            live: true,
          };
        }
        emit();
        break;
      }

      case 'asr_final': {
        const text = asText(frame.text);
        const index = findLiveUserCaptionIndex();
        if (index === -1) {
          asrSeq += 1;
          pushCaption({ id: `asr:${asrSeq}`, role: 'user', text, live: false });
        } else {
          captions[index] = { ...captions[index], text, live: false };
          delete captions[index].unstable;
        }
        emit();
        break;
      }

      case 'tts_start': {
        const utteranceId = asText(frame.utteranceId);
        if (!utteranceId) break;
        const id = `tts:${utteranceId}`;
        if (findCaptionIndex(id) === -1) {
          pushCaption({
            id,
            role: 'assistant',
            text: asText(frame.text),
            live: true,
          });
        } else {
          updateCaption(id, { text: asText(frame.text), live: true });
        }
        if (audio) {
          try {
            audio.handleTtsStart(utteranceId, asText(frame.mimeType) || undefined, frame.sampleRate);
          } catch {
            // 音频引擎拒绝这一轮不影响字幕与状态
          }
        }
        emit();
        break;
      }

      case 'tts_text': {
        const utteranceId = asText(frame.utteranceId);
        const id = `tts:${utteranceId}`;
        const text = asText(frame.text);
        if (!utteranceId) break;
        if (!updateCaption(id, { text, live: true })) {
          pushCaption({ id, role: 'assistant', text, live: true });
        }
        emit();
        break;
      }

      case 'tts_audio': {
        const utteranceId = asText(frame.utteranceId);
        const data = asText(frame.data);
        if (audio && utteranceId && data) {
          try {
            audio.handleTtsAudio(utteranceId, data);
          } catch {
            // 单包坏音频丢掉即可，不能中断整通电话
          }
        }
        break;
      }

      case 'tts_end': {
        const utteranceId = asText(frame.utteranceId);
        if (audio && utteranceId) {
          try {
            audio.handleTtsEnd(utteranceId, frame.totalMs);
          } catch {
            // 同上
          }
        }
        if (utteranceId) {
          updateCaption(`tts:${utteranceId}`, { live: false });
        }
        emit();
        break;
      }

      case 'tts_truncated': {
        const utteranceId = asText(frame.utteranceId);
        if (!utteranceId) break;
        const spokenText = asText(frame.spokenText);
        const id = `tts:${utteranceId}`;
        const index = findCaptionIndex(id);
        if (index !== -1) {
          captions[index] = {
            ...captions[index],
            text: spokenText || captions[index].text,
            live: false,
            interrupted: true,
          };
        } else if (spokenText) {
          pushCaption({ id, role: 'assistant', text: spokenText, live: false, interrupted: true });
        }
        if (audio) {
          try {
            audio.stopSpeechPlayback({ graceful: false });
          } catch {
            // 服务端已经裁掉了，本地停播失败也只是多播一小段
          }
        }
        emit();
        break;
      }

      case 'card_push': {
        const { added, updated } = appendCard(frame.card);
        if (added) {
          broadcastViewState();
          emit();
        } else if (updated) {
          // 同 cardId 重推：内容变了就刷新，但不抢用户当前看的那一页
          emit();
        }
        break;
      }

      case 'card_update': {
        // 后台任务进度/结果回传：不可变合并 block，状态变化会改写 view_state.summary。
        const cardId = asText(frame.cardId);
        const patch = frame.statePatch;
        if (!cardId || !patch || typeof patch !== 'object' || Array.isArray(patch)) break;
        const index = cards.findIndex((card) => card.cardId === cardId);
        if (index < 0) break;
        const prev = cards[index];
        const prevBlock = prev.block && typeof prev.block === 'object' ? prev.block : {};
        const nextBlock = { ...prevBlock, ...patch };
        const patchTitle = typeof patch.title === 'string' ? patch.title.trim() : '';
        const statusChanged = nextBlock.status !== prevBlock.status;
        cards[index] = { ...prev, title: patchTitle || prev.title, block: nextBlock };
        if (statusChanged) broadcastViewState();
        emit();
        break;
      }

      case 'call_ended': {
        const reason = asText(frame.reason) || 'user';
        if (reason === 'timeout') {
          notice('本次通话已达时长上限，已自动挂断', 'warn');
        } else if (reason === 'agent') {
          // 助手自己挂断是正常收尾，不是故障：给一句中性提示，不置 error。
          notice('对方已挂断', 'info');
        }
        finishCall(reason);
        break;
      }

      case 'error': {
        const code = asText(frame.code) || 'call_error';
        const missing = Array.isArray(frame.missing)
          ? frame.missing.filter((entry) => CAPABILITY_GAPS.has(entry))
          : [];
        error = asText(frame.message) || `通话中断（${code}）`;
        if (missing.length > 0) missingCapabilities = missing;
        emit();
        notice(error, 'warn');
        finishCall(code, { keepError: true });
        break;
      }

      default:
        // started 由建连层消费；未知帧安静忽略（服务端会加新帧，旧客户端不能因此崩）
        break;
    }
  }

  /* ---------------- 建连 ---------------- */

  /**
   * 这次拨号是不是已经作废。
   *
   * gen 管「有没有更新的一次拨号」，cancelAt 管「这一次是不是被挂断取消了」。两者都要对：
   * 挂了又立刻重拨时，旧的 startCall 醒来会发现两者都变了，但它绝不能拿新一次拨号
   * 的状态去收尾（那会把新通话的音频/连接拆掉）。
   */
  function isDialStale(gen, cancelAt) {
    return gen !== callGen || cancelAt !== dialCancelSeq;
  }

  async function checkCapability(targetAgentId) {
    const result = await client.loadCallCapability(targetAgentId);
    const missing = Array.isArray(result?.missing)
      ? result.missing.filter((entry) => CAPABILITY_GAPS.has(entry))
      : [];
    if (result?.canStreamRecord !== true && !missing.includes('streaming_asr')) missing.push('streaming_asr');
    if (result?.canSpeak !== true && !missing.includes('tts')) missing.push('tts');
    return missing;
  }

  /**
   * 拨号。
   * @param {{ agentId: string, agentName?: string, avatarUrl?: string }} input
   * @returns {Promise<{ ok: boolean, reason?: string }>}
   */
  async function startCall({ agentId: nextAgentId, agentName: nextAgentName = '', avatarUrl: nextAvatarUrl = '' }) {
    // 非 idle 直接返回：连点两下不能拨出两通电话
    if (phase !== 'idle') return { ok: false, reason: 'busy' };
    if (typeof nextAgentId !== 'string' || !nextAgentId) return { ok: false, reason: 'no_agent' };

    const gen = ++callGen;
    const cancelAt = dialCancelSeq;
    // 这一通自己的取消开关：挂断/切 agent 时 abort，正在跑的 WS 握手会被立即中止，
    // 不用等它自己建好再靠 stale 检查去关。
    dialAbort = typeof AbortController === 'function' ? new AbortController() : null;
    /**
     * 本通自己建出来的资源。
     *
     * 为什么不直接清模块级 audio/socket：挂断后立刻重拨时，旧的 startCall 还可能在
     * await 里；它晚到后若去 teardown()，拆的就是新一通的音频和连接。资源必须跟着
     * 创建它的那一通走，晚到的清理只能拆自己这一份。
     */
    let myAudio = null;
    let mySocket = null;
    const releaseMine = () => {
      if (myAudio) {
        const target = myAudio;
        myAudio = null;
        if (audio === target) audio = null;
        try { target.dispose(); } catch { /* 释放失败也要继续往下清 */ }
      }
      if (mySocket) {
        const target = mySocket;
        mySocket = null;
        if (socket === target) socket = null;
        try { target.close(); } catch { /* 同上 */ }
      }
    };
    /**
     * 只有「没有新一通接手」时才能停原生保活服务。
     * 新一通已经调过 startVoiceCall，旧拨号晚到再停一次会把它的通话从后台掐掉。
     */
    const releaseNativeVoice = () => {
      if (callGen !== gen) return;
      if (!nativeBridge || typeof nativeBridge.stopVoiceCall !== 'function') return;
      try {
        Promise.resolve(nativeBridge.stopVoiceCall()).catch(() => {});
      } catch {
        // 无壳 / 旧壳：不影响本地收尾
      }
    };
    agentId = nextAgentId;
    agentName = nextAgentName;
    avatarUrl = nextAvatarUrl;
    callId = null;
    captions = [];
    cards = [];
    activeCardIndex = 0;
    approvalSummaries = [];
    cardExpanded = false;
    durationMs = 0;
    agentState = 'listening';
    muted = false;
    collapsed = false;
    missingCapabilities = null;
    error = null;

    // 1) 明文 HTTP 下没有 mediaDevices：给中文指引，不抛裸 TypeError
    if (isSecureContext === false) {
      error = '当前地址不是安全上下文（HTTPS 或 localhost），浏览器不会开放麦克风。请用 https 地址打开。';
      emit();
      notice(error, 'warn');
      return { ok: false, reason: 'insecure_context' };
    }

    // 2) 能力探测
    phase = 'checking';
    emit();
    let missing = [];
    try {
      missing = await checkCapability(nextAgentId);
    } catch (cause) {
      if (isDialStale(gen, cancelAt)) return { ok: false, reason: 'stale' };
      error = `无法确认通话能力：${cause && cause.message ? cause.message : '网络异常'}`;
      phase = 'idle';
      emit();
      notice(error, 'warn');
      return { ok: false, reason: 'capability_failed' };
    }
    if (isDialStale(gen, cancelAt)) return { ok: false, reason: 'stale' };
    if (missing.length > 0) {
      missingCapabilities = missing;
      phase = 'idle';
      emit();
      return { ok: false, reason: 'missing_capability' };
    }

    // 3) 原生麦克风权限（无壳直接跳过）
    if (nativeBridge && typeof nativeBridge.requestMicPermission === 'function') {
      let status = 'unknown';
      try {
        status = await nativeBridge.requestMicPermission();
      } catch {
        status = 'unknown';
      }
      if (isDialStale(gen, cancelAt)) return { ok: false, reason: 'stale' };
      if (status === 'denied') {
        error = '未获得麦克风权限，请在系统设置中允许录音';
        phase = 'idle';
        emit();
        notice(error, 'warn');
        return { ok: false, reason: 'mic_denied' };
      }
    }

    // 4) 建音频 + 原生服务 + WS
    phase = 'connecting';
    emit();

    try {
      myAudio = createAudio({
        targetSampleRate: DEFAULT_SAMPLE_RATE,
        onPcmChunk: (pcm) => {
          if (isDialStale(gen, cancelAt) || phase !== 'active' || muted) return;
          if (socket) socket.sendAudioPcm16(pcm);
        },
        onBargeIn: ({ utteranceId, playedMs }) => {
          if (isDialStale(gen, cancelAt) || phase !== 'active') return;
          if (socket) socket.sendBargeIn(utteranceId, playedMs);
          // 被掐断的那一句要立刻在字幕上体现，并回到「在听你说话」；
          // 只发 barge_in 不改本地状态，会让 UI 停在「正在说话」直到下一帧
          if (utteranceId) {
            updateCaption(`tts:${utteranceId}`, { live: false, interrupted: true });
          }
          agentState = 'listening';
          emit();
        },
        onPlaybackProgress: (utteranceId, playedMs, totalMs) => {
          if (isDialStale(gen, cancelAt) || phase !== 'active') return;
          if (socket) socket.sendPlaybackProgress(utteranceId, playedMs, totalMs);
        },
        onError: (info) => {
          if (isDialStale(gen, cancelAt)) return;
          if (info && info.fatal) {
            error = asText(info.message) || '音频设备不可用';
            emit();
            notice(error, 'warn');
            finishCall(asText(info.code) || 'audio_error', { keepError: true });
          }
        },
      });
      audio = myAudio;
      audio.setBargeInMode(bargeInMode);
      await audio.startCapture();
    } catch (cause) {
      if (isDialStale(gen, cancelAt)) {
        releaseMine();
        return { ok: false, reason: 'stale' };
      }
      error = cause && cause.message ? cause.message : '无法启动麦克风';
      notice(error, 'warn');
      finishCall('audio_error', { keepError: true });
      return { ok: false, reason: 'audio_error' };
    }
    if (isDialStale(gen, cancelAt)) {
      releaseMine();
      releaseNativeVoice();
      return { ok: false, reason: 'stale' };
    }

    if (nativeBridge && typeof nativeBridge.startVoiceCall === 'function') {
      try {
        await nativeBridge.startVoiceCall({ agentName, route: audioRoute });
      } catch {
        // 保活起不来也要能通话（只是切后台可能被打断），不因此拒绝拨号
      }
      if (isDialStale(gen, cancelAt)) {
        releaseMine();
        releaseNativeVoice();
        return { ok: false, reason: 'stale' };
      }
    }

    try {
      mySocket = await openSocket({
        agentId: nextAgentId,
        sampleRate: DEFAULT_SAMPLE_RATE,
        // 挂断/切 agent 时这里会直接中止握手，不必等连接建好再靠 stale 检查丢
        signal: dialAbort ? dialAbort.signal : null,
        onFrame: (frame) => handleFrame(frame, gen),
        onClose: (info) => {
          if (isDialStale(gen, cancelAt)) return;
          // 本端主动关的连接（挂断、重置、切 agent）不是掉线。client 的 close() 同步回调，
          // 不拦这一下，正常结束都会被报成「通话连接已断开」。
          if (info && (info.intentional === true || info.code === 'client_closed')) return;
          if (phase === 'active' || phase === 'connecting') {
            error = '通话连接已断开';
            emit();
            notice(error, 'warn');
            finishCall('disconnected', { keepError: true });
          }
        },
      });
    } catch (cause) {
      if (isDialStale(gen, cancelAt) || (cause && cause.code === 'aborted')) {
        releaseMine();
        releaseNativeVoice();
        return { ok: false, reason: 'stale' };
      }
      error = cause && cause.message ? cause.message : '无法连接通话服务';
      const missingFromError = cause && Array.isArray(cause.missing)
        ? cause.missing.filter((entry) => CAPABILITY_GAPS.has(entry))
        : [];
      if (missingFromError.length > 0) missingCapabilities = missingFromError;
      notice(error, 'warn');
      finishCall('connect_failed', { keepError: true });
      return { ok: false, reason: 'connect_failed' };
    }
    if (isDialStale(gen, cancelAt)) {
      releaseMine();
      releaseNativeVoice();
      return { ok: false, reason: 'stale' };
    }

    socket = mySocket;
    callId = socket.callId || null;
    phase = 'active';
    agentState = 'listening';
    startDurationTimer();
    emit();
    return { ok: true };
  }

  /**
   * 挂断：先通知服务端，最多等 call_ended 1.5 秒，到点本地收尾。
   * @param {'user'|'timeout'} [reason]
   */
  async function hangup(reason = 'user') {
    if (phase === 'idle' || phase === 'ending') return false;
    const wasDialing = phase === 'checking' || phase === 'connecting';
    // 先让还在路上的拨号作废：能力探测、权限询问、开麦、建 WS 任何一步都可能在挂断
    // 之后才返回。它们回来时若只对 callGen，会一路通过检查把 phase 覆写回 active——
    // 用户点了挂断，电话反而接通了。
    cancelDial();
    phase = 'ending';
    emit();

    // 还在拨号：服务端连这通电话都不知道，没有 call_ended 可等。直接收尾，
    // 麦克风与原生服务交给 teardown（它们可能已经被建出来了）。
    if (wasDialing) {
      finishCall(reason);
      return true;
    }

    if (socket) {
      try {
        socket.hangup(reason);
      } catch {
        // 发送失败也照样收尾
      }
    }

    const gen = callGen;
    await new Promise((resolve) => {
      endingResolver = resolve;
      endingTimer = setTimer(() => {
        endingTimer = null;
        if (!endingResolver) return;
        const done = endingResolver;
        endingResolver = null;
        done(undefined);
      }, HANGUP_GRACE_MS);
    });
    if (gen !== callGen) return true;

    if (phase === 'ending') finishCall(reason);
    return true;
  }

  /* ---------------- 用户动作 ---------------- */

  /** 手动插话：不管当前是哪种模式，正在说话就能立刻掐断。 */
  function triggerManualBargeIn() {
    if (phase !== 'active') return false;
    const speaking = agentState === 'speaking' || (audio && audio.isSpeaking && audio.isSpeaking());
    if (!speaking) return false;

    let info = { utteranceId: '', playedMs: 0 };
    if (audio && typeof audio.stopSpeechPlayback === 'function') {
      try {
        info = audio.stopSpeechPlayback({ graceful: true }) || info;
      } catch {
        // 停播失败也要把 barge_in 发给服务端
      }
    }
    if (socket) socket.sendBargeIn(info.utteranceId, info.playedMs);
    if (info.utteranceId) {
      const id = `tts:${info.utteranceId}`;
      const index = findCaptionIndex(id);
      if (index !== -1) captions[index] = { ...captions[index], live: false, interrupted: true };
    }
    agentState = 'listening';
    emit();
    return true;
  }

  /** @param {BargeInMode} mode */
  function setBargeInMode(mode) {
    const next = mode === 'manual' ? 'manual' : 'auto';
    if (next === bargeInMode) return false;
    bargeInMode = next;
    writeBargeInMode(storage, next);
    if (audio && typeof audio.setBargeInMode === 'function') {
      try {
        audio.setBargeInMode(next);
      } catch {
        // 语音侧设置失败不影响 UI 上的模式标记
      }
    }
    emit();
    return true;
  }

  /** @param {boolean} next */
  function setMuted(next) {
    const value = next === true;
    if (value === muted) return false;
    muted = value;
    if (audio && typeof audio.setMuted === 'function') {
      try {
        audio.setMuted(value);
      } catch {
        // 同上
      }
    }
    if (socket) socket.sendMute(value);
    emit();
    return true;
  }

  /** @param {boolean} [next] */
  function setCaptionsOpen(next) {
    const value = next === true;
    if (value === captionsOpen) return false;
    captionsOpen = value;
    emit();
    return true;
  }

  /** @param {boolean} [next] */
  function setCollapsed(next) {
    const value = next === true;
    if (value === collapsed) return false;
    collapsed = value;
    emit();
    return true;
  }

  /** @param {'speaker'|'earpiece'} route */
  function setAudioRoute(route) {
    const next = route === 'earpiece' ? 'earpiece' : 'speaker';
    if (next === audioRoute) return false;
    audioRoute = next;
    if (nativeBridge && typeof nativeBridge.setVoiceCallRoute === 'function') {
      try {
        Promise.resolve(nativeBridge.setVoiceCallRoute(next)).catch(() => {});
      } catch {
        // 无壳 / 旧壳：路由切换不可用，保持 UI 状态即可
      }
    }
    emit();
    return true;
  }

  /**
   * @param {{ activeIndex?: number, expanded?: boolean }} [input]
   */
  function setCardNavigation({ activeIndex: nextIndex, expanded } = {}) {
    let changed = false;
    if (nextIndex !== undefined) {
      const clamped = clampIndex(nextIndex, cards.length);
      if (clamped !== activeCardIndex) {
        activeCardIndex = clamped;
        changed = true;
      }
    }
    if (expanded !== undefined) {
      const value = expanded === true;
      if (value !== cardExpanded) {
        cardExpanded = value;
        changed = true;
      }
    }
    if (!changed) return false;
    broadcastViewState();
    emit();
    return true;
  }

  /** @param {string} cardId */
  function markCardSaved(cardId) {
    if (!cardId) return false;
    let changed = false;
    cards = cards.map((card) => {
      if (card.cardId !== cardId || card.savedToChat === true) return card;
      changed = true;
      return { ...card, savedToChat: true };
    });
    if (!changed) return false;
    emit();
    return true;
  }

  /**
   * 只取消「本次拨号」：中止在途握手，并让晚到的检查一律失效。
   *
   * 挂断、换 Agent（reset）、页面销毁（dispose）必须走同一条路。以前取消写在
   * hangup 里，另外两条只递增了代次——握手照样跑完，建出一条没人认领的活连接，
   * 直到它自己回头发现「已经 stale」才关。那中间它一直是活的。
   *
   * @returns {boolean} 这次有没有真的中止一个在途拨号
   */
  function cancelDial() {
    dialCancelSeq += 1;
    const pending = dialAbort;
    dialAbort = null;
    if (!pending) return false;
    try {
      pending.abort();
      return true;
    } catch {
      // 取消失败就退回 stale 检查兜底
      return false;
    }
  }

  /** 换 Agent / 登出：强挂并清空（不等服务端回执）。 */
  function reset() {
    callGen += 1;
    // 在途拨号也要真正取消：换 Agent 时旧通话的手已经按下去了，
    // 不能等它自己回来发现过期。
    cancelDial();
    if (phase !== 'idle') {
      teardown();
      phase = 'idle';
    }
    agentId = null;
    agentName = '';
    avatarUrl = '';
    callId = null;
    agentState = 'listening';
    muted = false;
    collapsed = false;
    durationMs = 0;
    captions = [];
    cards = [];
    activeCardIndex = 0;
    approvalSummaries = [];
    cardExpanded = false;
    missingCapabilities = null;
    error = null;
    emit();
  }

  /** 释放（页面销毁）：等同 reset，但不再往 UI 发快照。 */
  function dispose() {
    callGen += 1;
    // 页面都没了，在途握手更没有存在的理由；不等它落定。
    cancelDial();
    if (phase !== 'idle') {
      teardown();
      phase = 'idle';
    }
    disposed = true;
  }

  return {
    startCall,
    hangup,
    triggerManualBargeIn,
    setBargeInMode,
    setMuted,
    setCaptionsOpen,
    setCollapsed,
    setAudioRoute,
    setCardNavigation,
    markCardSaved,
    setApprovalSummaries,
    reset,
    dispose,
    handleFrame,
    getState: snapshot,
    isActive: () => phase === 'active' || phase === 'connecting' || phase === 'ending',
  };
}
