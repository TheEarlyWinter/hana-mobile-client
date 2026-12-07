/**
 * 闲聊与通话共用的卡片挂载器。
 *
 * 三种输入，一个出口：
 *   1. 内联 HTML（`block` 是字符串，或 `block.code` 非空）→ `renderCard(code)`
 *   2. 卡片包引用（`block.packageRef`）→ `HEAD /gw/card-pkg/...` 换成同源令牌 URL → `renderCardByPath(null, { sourceUrl })`
 *   3. 两样都没有 → 降级标题卡（**绝不**把 block 序列化成人看的 JSON）
 *
 * 为什么包引用要先 HEAD：网关的 `/gw/card-pkg/` 入口是「鉴权 → 上游注册 → 302 到令牌路径」，
 * iframe 直接指过去也能跑，但那样拿不到最终 URL，也就拿不到 `x-hana-card-source-version`
 * （卡片能力要它），失败时也无法区分「过期」与「网络问题」。HEAD 一次把两者都拿到。
 *
 * 生命周期纪律：返回的 `dispose()` 幂等；在途 HEAD 必须被 abort，底层渲染器的 dispose
 * （解桥注册 + 取消首帧定时器）必须被执行，否则卡片换掉后桥里会留下野登记。
 */

const DEFAULT_HEAD_TIMEOUT_MS = 10_000;
const PKG_ROUTE = '/gw/card-pkg/';

/** task_card 的状态文案：未知值一律按 running 兜底，不把服务端的新枚举直接甩给用户。 */
const TASK_STATUS_LABEL = Object.freeze({
  running: '进行中',
  completed: '已完成',
  failed: '失败',
  aborted: '已中止',
});

function taskStatusLabel(status) {
  return TASK_STATUS_LABEL[String(status || '')] || TASK_STATUS_LABEL.running;
}

/**
 * 判定一张通话卡属于哪种：原生任务卡 / 原生便签 / 其余（HTML 与卡片包都算 interactive）。
 * `taskId` 与 `text` 是这两类卡的识别凭据，缺了就当普通卡，避免把半成品当原生卡渲染。
 */
export function casualCardKindOf(card) {
  const block = card && card.block;
  if (block && typeof block === 'object') {
    if (block.type === 'task_card' && typeof block.taskId === 'string') return 'task_card';
    if (block.type === 'chat_note' && typeof block.text === 'string') return 'chat_note';
  }
  return 'interactive';
}

/**
 * 能不能「保存到聊天」。
 *
 * 服务端 saveCallCardToCasual 会把任意 blockJson 强行改写成 interactive_card + code:''，
 * 所以 task_card / chat_note 一旦被保存，用户得到的就是一张空白卡。
 * 这两类卡片的保存入口必须在通话层与历史抽屉两侧都收掉。
 */
export function isSaveableCallCard(card) {
  return casualCardKindOf(card) === 'interactive';
}

/**
 * @param {object} deps
 * @param {Document} deps.document
 * @param {{ register?: Function, unregister?: Function } | null} [deps.cardBridge]
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {(html: string, options?: object) => { node: HTMLElement, iframe: HTMLIFrameElement, dispose: () => void }} deps.renderCard
 * @param {(dirPath: string | null, options?: object) => { node: HTMLElement, iframe: HTMLIFrameElement, dispose: () => void }} deps.renderCardByPath
 * @param {string | null} [deps.locationHref] 当前页面地址；不传就读全局 location
 * @param {number} [deps.headTimeoutMs]
 * @param {(sessionId: string) => void} [deps.onOpenSession] task_card 的「查看会话」
 * @param {(text: string) => void} [deps.copyText] 复制结果 / 便签正文
 * @param {(text: string) => void} [deps.onNotice] 环境不支持时的轻提示
 */
export function createCasualCardRenderer({
  document: doc,
  cardBridge = null,
  fetchImpl = null,
  renderCard,
  renderCardByPath,
  locationHref = null,
  headTimeoutMs = DEFAULT_HEAD_TIMEOUT_MS,
  onOpenSession = null,
  copyText = null,
  onNotice = null,
}) {
  if (!doc) throw new TypeError('createCasualCardRenderer 需要 document');
  if (typeof renderCard !== 'function') throw new TypeError('createCasualCardRenderer 需要 renderCard');
  if (typeof renderCardByPath !== 'function') throw new TypeError('createCasualCardRenderer 需要 renderCardByPath');

  const head = typeof fetchImpl === 'function' ? fetchImpl : (typeof fetch === 'function' ? fetch : null);

  /** 内联源码：block 是字符串，或 block.code 有内容。 */
  function inlineCodeOf(block) {
    if (typeof block === 'string') return block.trim() ? block : '';
    if (block && typeof block === 'object' && typeof block.code === 'string') {
      return block.code.trim() ? block.code : '';
    }
    return '';
  }

  /**
   * 包引用：只接受 index.html 入口（宿主目前只产出这一种）。
   * @returns {{ cardId: string, sessionId: string, fileId: string } | null}
   */
  function packageRefOf(card) {
    const block = card && card.block;
    if (!block || typeof block !== 'object') return null;
    const ref = block.packageRef;
    if (!ref || typeof ref !== 'object') return null;
    const cardId = String(card.cardId || block.cardId || '').trim();
    const fileId = String(ref.fileId || '').trim();
    const sessionId = String(ref.sessionId || block.sessionId || '').trim();
    const entryName = String(ref.entryName || '').trim();
    if (!cardId || !fileId || !sessionId) return null;
    if (entryName && entryName !== 'index.html') return null;
    return { cardId, sessionId, fileId };
  }

  /** 取卡的 block（可能是任意值，先收窄成对象）。 */
  /** @param {any} card @returns {Record<string, any> | null} */
  function blockOf(card) {
    const block = card && card.block;
    return block && typeof block === 'object' ? /** @type {Record<string, any>} */ (block) : null;
  }

  function el(tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  /**
   * 降级卡：标题 + 一句原因。绝不出现裸 JSON。
   * @param {HTMLElement} mount
   * @param {{ title?: string, reason?: string, onRetry?: () => void }} opts
   * @returns {HTMLElement}
   */
  function mountFallback(mount, { title, reason, onRetry } = {}) {
    const box = el('div', 'casual-card-fallback');
    box.appendChild(el('div', 'casual-card-fallback-title', title || '卡片'));
    if (reason) box.appendChild(el('div', 'casual-card-fallback-reason', reason));
    if (typeof onRetry === 'function') {
      const retry = el('button', 'casual-card-retry', '重试');
      retry.type = 'button';
      retry.addEventListener('click', () => onRetry());
      box.appendChild(retry);
    }
    mount.appendChild(box);
    return box;
  }

  /**
   * 原生任务卡：后台活的进度与结果。
   * 返回的 update() 只改文本与属性，不重建外层——card_update 会反复来，重建会把用户的展开态抹掉。
   */
  function mountTaskCard(card, mount) {
    const RESULT_CLAMP = 180;
    const root = el('div', 'casual-native-card casual-task-card');
    const head = el('div', 'casual-native-head');
    const titleEl = el('div', 'casual-native-title');
    const badge = el('span', 'casual-native-badge');
    head.appendChild(titleEl);
    head.appendChild(badge);
    const metaEl = el('div', 'casual-native-meta');
    const summaryEl = el('div', 'casual-native-summary');
    const resultWrap = el('div', 'casual-native-result');
    const resultTextEl = el('div', 'casual-native-result-text');
    const toggleBtn = el('button', 'casual-native-toggle', '展开全文');
    toggleBtn.type = 'button';
    resultWrap.appendChild(resultTextEl);
    resultWrap.appendChild(toggleBtn);
    const actions = el('div', 'casual-native-actions');
    const copyBtn = el('button', 'casual-native-action', '复制结果');
    copyBtn.type = 'button';
    actions.appendChild(copyBtn);
    const openBtn = el('button', 'casual-native-action', '查看会话');
    openBtn.type = 'button';

    root.appendChild(head);
    root.appendChild(metaEl);
    root.appendChild(summaryEl);
    root.appendChild(resultWrap);
    root.appendChild(actions);

    /** @type {{ title?: string, status?: string, targetDeviceName?: string, targetAgentName?: string,
     *   summary?: string, resultText?: string, targetSessionId?: string }} */
    let block = {};
    let currentCard = card;
    let expanded = false;
    let copyTimer = null;
    let disposed = false;

    const paint = () => {
      const b = block && typeof block === 'object' ? block : {};
      titleEl.textContent = String(b.title || (currentCard && currentCard.title) || '后台任务');
      const status = String(b.status || 'running');
      badge.textContent = taskStatusLabel(status);
      badge.dataset.status = status;
      const meta = [b.targetDeviceName, b.targetAgentName]
        .filter((v) => typeof v === 'string' && v.trim())
        .join(' · ');
      metaEl.textContent = meta;
      metaEl.hidden = !meta;
      const summary = typeof b.summary === 'string' ? b.summary : '';
      summaryEl.textContent = summary;
      summaryEl.hidden = !summary;
      const result = typeof b.resultText === 'string' ? b.resultText : '';
      const long = result.length > RESULT_CLAMP;
      resultTextEl.textContent = long && !expanded ? `${result.slice(0, RESULT_CLAMP)}…` : result;
      resultWrap.hidden = !result;
      toggleBtn.hidden = !long;
      toggleBtn.textContent = expanded ? '收起' : '展开全文';
      const canOpen = Boolean(b.targetSessionId) && typeof onOpenSession === 'function';
      if (canOpen && !openBtn.parentNode) actions.appendChild(openBtn);
      if (!canOpen && openBtn.parentNode) actions.removeChild(openBtn);
      openBtn.hidden = !canOpen;
    };

    toggleBtn.addEventListener('click', () => {
      expanded = !expanded;
      paint();
    });
    copyBtn.addEventListener('click', () => {
      const b = block && typeof block === 'object' ? block : {};
      const text = String(b.resultText || b.summary || '');
      if (typeof copyText === 'function') {
        try {
          copyText(text);
        } catch {
          // 复制失败不影响卡片本身
        }
      } else if (typeof onNotice === 'function') {
        onNotice('当前环境不支持复制');
      }
      copyBtn.textContent = '已复制';
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyTimer = null;
        if (!disposed) copyBtn.textContent = '复制结果';
      }, 1500);
      if (copyTimer && typeof copyTimer.unref === 'function') copyTimer.unref();
    });
    openBtn.addEventListener('click', () => {
      const b = block && typeof block === 'object' ? block : {};
      if (!b.targetSessionId || typeof onOpenSession !== 'function') return;
      onOpenSession(String(b.targetSessionId));
    });

    block = card && card.block && typeof card.block === 'object' ? card.block : {};
    paint();
    mount.appendChild(root);

    return {
      dispose() {
        if (disposed) return;
        disposed = true;
        if (copyTimer) clearTimeout(copyTimer);
        copyTimer = null;
        mount.textContent = '';
      },
      update(nextCard) {
        if (disposed) return;
        currentCard = nextCard;
        block = nextCard && nextCard.block && typeof nextCard.block === 'object' ? nextCard.block : {};
        paint();
      },
    };
  }

  /** 原生便签卡：助手把内容发到闲聊后的只读回执。 */
  function mountChatNote(card, mount) {
    const root = el('div', 'casual-native-card casual-note-card');
    const head = el('div', 'casual-native-head');
    const titleEl = el('div', 'casual-native-title');
    const badge = el('span', 'casual-native-badge', '已发到聊天');
    head.appendChild(titleEl);
    head.appendChild(badge);
    const bodyEl = el('div', 'casual-native-text');
    const attachWrap = el('div', 'casual-native-attachments');
    const actions = el('div', 'casual-native-actions');
    const copyBtn = el('button', 'casual-native-action', '复制内容');
    copyBtn.type = 'button';
    actions.appendChild(copyBtn);

    root.appendChild(head);
    root.appendChild(bodyEl);
    root.appendChild(attachWrap);
    root.appendChild(actions);

    /** @type {{ title?: string, text?: string, attachments?: Array<{ name?: string, isDirectory?: boolean, mime?: string, kind?: string }> }} */
    let block = {};
    let currentCard = card;
    let disposed = false;

    const paintAttachments = () => {
      attachWrap.textContent = '';
      const list = Array.isArray(block.attachments) ? block.attachments : [];
      attachWrap.hidden = list.length === 0;
      for (const item of list) {
        const isDir = Boolean(item && (item.isDirectory === true || item.kind === 'directory'));
        const chip = el('div', isDir ? 'casual-native-attachment is-directory' : 'casual-native-attachment');
        chip.appendChild(el('span', 'casual-native-attachment-name', String((item && item.name) || '附件')));
        if (isDir) chip.appendChild(el('span', 'casual-native-attachment-tag', '文件夹'));
        attachWrap.appendChild(chip);
      }
    };

    const paint = () => {
      const b = block && typeof block === 'object' ? block : {};
      titleEl.textContent = String(b.title || (currentCard && currentCard.title) || '便签');
      const text = typeof b.text === 'string' ? b.text : '';
      bodyEl.textContent = text;
      bodyEl.hidden = !text;
      copyBtn.hidden = !text;
      paintAttachments();
    };

    copyBtn.addEventListener('click', () => {
      const b = block && typeof block === 'object' ? block : {};
      const text = typeof b.text === 'string' ? b.text : '';
      if (typeof copyText === 'function') {
        try {
          copyText(text);
        } catch {
          // 复制失败不影响卡片本身
        }
      } else if (typeof onNotice === 'function') {
        onNotice('当前环境不支持复制');
      }
    });

    block = card && card.block && typeof card.block === 'object' ? card.block : {};
    paint();
    mount.appendChild(root);

    return {
      dispose() {
        if (disposed) return;
        disposed = true;
        mount.textContent = '';
      },
      update(nextCard) {
        if (disposed) return;
        currentCard = nextCard;
        block = nextCard && nextCard.block && typeof nextCard.block === 'object' ? nextCard.block : {};
        paint();
      },
    };
  }

  /**
   * 把一张卡片挂进 mount。
   * @param {{ cardId?: string, title?: string, block?: unknown }} card
   * @param {HTMLElement} mount
   * @returns {{ dispose: () => void }}
   */
  function mountCard(card, mount) {
    if (!mount || typeof mount.appendChild !== 'function') {
      throw new TypeError('mountCard 需要一个可挂载的元素');
    }

    const title = (card && card.title) || '卡片';
    const cardId = (card && card.cardId) || '';

    // 协议层原生卡优先：它们不是 HTML，也不该进 iframe。
    const kind = casualCardKindOf(card);
    if (kind === 'task_card') return mountTaskCard(card, mount);
    if (kind === 'chat_note') return mountChatNote(card, mount);

    let disposed = false;
    /** @type {{ node: HTMLElement, dispose?: () => void } | null} */
    let rendered = null;
    /** @type {AbortController | null} */
    let controller = null;
    /** @type {HTMLElement | null} */
    let loadingNode = null;

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      if (controller) {
        try {
          controller.abort();
        } catch {
          // 已结束
        }
        controller = null;
      }
      if (rendered && typeof rendered.dispose === 'function') {
        try {
          rendered.dispose();
        } catch {
          // 释放失败不能拦住后续清理
        }
      }
      rendered = null;
      if (loadingNode && loadingNode.parentNode) loadingNode.parentNode.removeChild(loadingNode);
      loadingNode = null;
      mount.textContent = '';
    };

    /* ---- 路径 A：内联 HTML ---- */
    const code = inlineCodeOf(card && card.block);
    if (code) {
      rendered = renderCard(code, { title, hostBridge: cardBridge });
      mount.appendChild(rendered.node);
      return { dispose };
    }

    /* ---- 路径 B：卡片包 ---- */
    const ref = packageRefOf(card);
    if (!ref) {
      mountFallback(mount, { title, reason: '这张卡片暂无可用内容' });
      return { dispose };
    }
    if (!head) {
      mountFallback(mount, { title, reason: '当前环境不支持读取卡片' });
      return { dispose };
    }

    const pkgUrl = `${PKG_ROUTE}${encodeURIComponent(ref.cardId)}/${encodeURIComponent(ref.sessionId)}/${encodeURIComponent(ref.fileId)}/`;
    loadingNode = el('div', 'casual-card-loading');
    loadingNode.appendChild(el('div', 'casual-card-loading-title', title));
    loadingNode.appendChild(el('div', 'casual-card-loading-hint', '正在载入卡片…'));
    mount.appendChild(loadingNode);

    const showFallback = (reason, retry) => {
      if (disposed) return;
      if (loadingNode && loadingNode.parentNode) loadingNode.parentNode.removeChild(loadingNode);
      loadingNode = null;
      mount.textContent = '';
      mountFallback(mount, {
        title,
        reason,
        onRetry: retry
          ? () => {
              if (disposed) return;
              mount.textContent = '';
              // 重试先恢复「载入中」骨架：直接空白会让人以为点坏了
              loadingNode = el('div', 'casual-card-loading');
              loadingNode.appendChild(el('div', 'casual-card-loading-title', title));
              loadingNode.appendChild(el('div', 'casual-card-loading-hint', '正在载入卡片…'));
              mount.appendChild(loadingNode);
              const again = new AbortController();
              controller = again;
              runHead(again);
            }
          : undefined,
      });
    };

    /** @param {AbortController} signalOwner */
    function runHead(signalOwner) {
      const timer = setTimeout(() => {
        try {
          signalOwner.abort();
        } catch {
          // 已结束
        }
      }, headTimeoutMs);

      head(pkgUrl, {
        method: 'HEAD',
        credentials: 'same-origin',
        redirect: 'follow',
        signal: signalOwner.signal,
      })
        .then(async (res) => {
          clearTimeout(timer);
          if (disposed) return;
          if (!res || !res.ok) {
            showFallback('卡片已过期或暂不可用', true);
            return;
          }
          const finalUrl = res.url || pkgUrl;
          let sourceVersion = res.headers.get('x-hana-card-source-version') || '';
          if (!sourceVersion) {
            // HEAD 被中间层剥了头：拿不到源版本就当不可用，否则卡片能力会静默降级
            showFallback('卡片版本信息缺失', true);
            return;
          }
          // 最终 URL 必须是同源：否则 renderCardByPath 会把它当外链回退到 cardUrlFor(null)，
          // 结果是 iframe 指向一个拼错的地址。
          try {
            const base = locationHref
              || (typeof location !== 'undefined' && location && location.href) || '';
            if (base) {
              const resolved = new URL(finalUrl, base);
              const here = new URL(base);
              if (resolved.origin !== here.origin) {
                showFallback('卡片地址异常，已阻止载入', true);
                return;
              }
            }
          } catch {
            showFallback('卡片地址异常，已阻止载入', true);
            return;
          }
          if (loadingNode && loadingNode.parentNode) loadingNode.parentNode.removeChild(loadingNode);
          loadingNode = null;

          const context = {
            cardId: ref.cardId,
            cardEntityId: `chat-card:${ref.cardId}`,
            sessionId: ref.sessionId,
            sourceVersion,
            toolDeclarationHash: blockOf(card)?.toolDeclarationHash || null,
          };
          rendered = renderCardByPath(null, {
            title,
            hostBridge: cardBridge,
            context,
            sourceUrl: finalUrl,
          });
          mount.textContent = '';
          mount.appendChild(rendered.node);
        })
        .catch(() => {
          clearTimeout(timer);
          if (disposed) return;
          showFallback('卡片载入失败', true);
        });
    }

    controller = new AbortController();
    runHead(controller);

    return { dispose };
  }

  return { mountCard, mountFallback };
}
