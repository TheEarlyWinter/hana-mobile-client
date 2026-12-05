/* web/message-menu-wiring.js — 消息长按/右键菜单与引用回填装配（从 app.js 拆出）
 *
 * 管什么：
 *  - messageRefFromTurn(turn)：从消息 DOM 提取纯净正文与最后条角色标记（过滤机器块）；
 *  - createMessageActionsMenu 挂载、quote / copy / retry / edit 动作执行与错误提示；
 *  - #transcript 容器上的 pointerdown（480ms 长按）与 contextmenu 委派监听。
 */

import { actionsForMessage, createMessageActionsMenu, runMessageAction } from './message-actions.js';
import { resolveAgentLabel } from './agent-label.js';

const LONG_PRESS_MS = 480;
const COPY_FEEDBACK_MS = 1100;

/**
 * 创建消息菜单装配控制器。
 *
 * @param {object} options
 * @param {any} options.state
 * @param {Document} options.document
 * @param {(id: string) => (HTMLElement|Element|null|undefined)} options.getElement
 * @param {(path: string, init?: object) => Promise<any>} options.api
 * @param {(msg: string, opts?: object) => any} options.flash
 * @param {{ set: Function }} options.quoteBar
 * @param {() => void} options.syncSendButton
 * @param {((payload: { text?: string, title?: string }) => Promise<boolean>)|null} [options.shareText]
 * @param {((content: string, filename?: string) => Promise<any>)|null} [options.saveTextFile]
 * @param {((kind: 'tap'|'longPress'|'success') => any)|null} [options.onHaptic]
 * @param {((turn: any) => ({ role: 'user', entryId: string } | { role: 'assistant_turn', turnInputEntryId: string } | null))|null} [options.getForkTarget]
 * @param {((messageContext: { session: any, target: any, sourceRole: 'user'|'assistant', quotedText: string }) => void | Promise<void>)|null} [options.onForkSession]
 * @param {((messageContext: { session: any, target: any, sourceRole: 'user'|'assistant', quotedText: string }) => void)|null} [options.onCreateSubConversation]
 */
export function createMessageMenuWiring(options) {
  const {
    state: S,
    document: doc,
    getElement,
    api,
    flash,
    quoteBar,
    syncSendButton,
    shareText = null,
    saveTextFile = null,
    onHaptic = null,
    getForkTarget = null,
    onForkSession = null,
    onCreateSubConversation = null,
  } = options || {};

  if (!S || !doc || typeof getElement !== 'function' || typeof api !== 'function') {
    throw new TypeError('createMessageMenuWiring requires { state, document, getElement, api }');
  }

  const transcriptEl = () => getElement('transcript') || null;

  /** 从一条消息的 DOM 还原出模块需要的形状：只留正文展示文本，过滤机器块。 */
  function messageRefFromTurn(turn) {
    if (!turn) return null;
    const bubble = turn.querySelector('.bubble-user');
    const body = turn.querySelector('.turn-body');
    const isUser = Boolean(bubble);

    let text = '';
    if (isUser) {
      text = (bubble.textContent || '').trim();
    } else if (body) {
      const clone = /** @type {HTMLElement} */ (body.cloneNode(true));
      clone.querySelectorAll('.mood-strip, .turn-meta, details, .card-frame, .file-card').forEach((n) => n.remove());
      text = (clone.textContent || '').trim();
    }
    if (!text) return null;

    const turns = Array.from(transcriptEl()?.querySelectorAll('.turn') || []);
    const lastOfRole = (asUser) => {
      for (let i = turns.length - 1; i >= 0; i -= 1) {
        if (turns[i].classList?.contains?.('pending-tip')) continue;
        if (Boolean(turns[i].querySelector('.bubble-user')) === asUser) return turns[i];
      }
      return null;
    };

    const forkTarget = typeof getForkTarget === 'function' ? getForkTarget(turn) : null;

    return {
      role: isUser ? 'user' : 'assistant',
      text,
      isLastUser: lastOfRole(true) === turn,
      isLastAssistant: lastOfRole(false) === turn,
      forkTarget,
    };
  }

  /** 把一段正文填回输入框并聚焦（不自动发送）。 */
  function fillComposer(text) {
    const input = /** @type {HTMLTextAreaElement|null} */ (getElement('input') || null);
    if (!input) return;
    input.value = text;
    try {
      const EventCtor = globalThis.Event;
      if (typeof EventCtor === 'function') {
        input.dispatchEvent(new EventCtor('input', { bubbles: true }));
      }
    } catch {
      // 假 DOM 下事件构造失败不影响输入框赋值
    }
    syncSendButton();
    input.focus?.();
  }

  /** @type {WeakMap<Element, any>} */
  const copyFeedbackTimers = new WeakMap();

  function buildActionContext() {
    const sessionSnapshot = S.session ? { ...S.session } : null;
    const enableSessionBranches = Boolean(
      typeof onForkSession === 'function' && typeof onCreateSubConversation === 'function',
    );
    return {
      session: sessionSnapshot,
      streaming: Boolean(S.busy),
      userName: S.userName,
      agentName: resolveAgentLabel({ session: sessionSnapshot, agents: S.agents, fallback: S.agentName }),
      enableExport: true,
      enableSessionBranches,
    };
  }

  /**
   * 执行单条已解析的消息动作（底部面板与尾注快捷按钮共用同一套契约）。
   * @param {any} action
   * @param {any} message
   * @returns {Promise<{ ok: boolean }>}
   */
  async function executeAction(action, message) {
    if (!action) return { ok: false };
    if (action.id === 'quote') {
      quoteBar.set(action.plan || { text: message?.text || '' });
      return { ok: true };
    }
    if (action.id === 'fork-session') {
      const plan = action.plan;
      if (plan && typeof onForkSession === 'function') {
        await onForkSession({
          session: plan.session,
          target: plan.target,
          sourceRole: plan.sourceRole,
          quotedText: plan.quotedText,
        });
      }
      return { ok: true };
    }
    if (action.id === 'create-sub-conversation') {
      const plan = action.plan;
      if (plan && typeof onCreateSubConversation === 'function') {
        onCreateSubConversation({
          session: plan.session,
          target: plan.target,
          sourceRole: plan.sourceRole,
          quotedText: plan.quotedText,
        });
      }
      return { ok: true };
    }
    const result = await runMessageAction(action, {
      api,
      fillComposer,
      shareText,
      saveTextFile,
      document: doc,
    });
    if (!result.ok) {
      flash(result.message || '操作失败');
      return { ok: false };
    }
    if (action.id === 'copy') flash('已复制', { level: 'info' });
    else if ((action.id === 'share' || action.id === 'save-md') && result.message) {
      flash(result.message, { level: 'info' });
    }
    return { ok: true };
  }

  function markCopyFeedback(btn) {
    if (!btn || !btn.classList) return;
    const prev = copyFeedbackTimers.get(btn);
    if (prev != null) clearTimeout(prev);
    btn.classList.add('is-copied');
    const timer = setTimeout(() => {
      copyFeedbackTimers.delete(btn);
      btn.classList?.remove?.('is-copied');
    }, COPY_FEEDBACK_MS);
    copyFeedbackTimers.set(btn, timer);
  }

  const host = doc?.body && typeof doc.body.appendChild === 'function' ? doc.body : null;
  const menu = host
    ? createMessageActionsMenu({
      document: doc,
      mount: host,
      onRun: async (/** @type {any} */ { action, message }) => {
        await executeAction(action, message);
      },
    })
    : null;

  function openForTurn(turn, { haptic = true } = {}) {
    if (!menu) return;
    const message = messageRefFromTurn(turn);
    if (!message) return;
    if (haptic) onHaptic?.('longPress');
    menu.open({
      message,
      context: buildActionContext(),
    });
  }

  function openBranchForTurn(turn, anchor = null) {
    if (!menu) return false;
    const message = messageRefFromTurn(turn);
    if (!message) return false;
    const context = buildActionContext();
    if (typeof menu.openBranchMenu === 'function') {
      return Boolean(menu.openBranchMenu({ message, context, anchor }));
    }
    return Boolean(menu.open({ message, context }));
  }

  async function handleFootAction(turn, footAction, btn) {
    if (!turn || !footAction) return;
    if (footAction === 'more') {
      onHaptic?.('tap');
      openForTurn(turn, { haptic: false });
      return;
    }
    if (footAction === 'branch') {
      onHaptic?.('tap');
      openBranchForTurn(turn, btn);
      return;
    }
    const message = messageRefFromTurn(turn);
    if (!message) return;
    const context = buildActionContext();
    const resolved = actionsForMessage(message, context);
    const action = resolved.actions.find((item) => item.id === footAction) || null;
    if (!action || action.hidden) return;
    onHaptic?.('tap');
    if (!action.available) {
      flash(action.reason || '当前不可用');
      return;
    }
    const res = await executeAction(action, message);
    if (footAction === 'copy' && res.ok) {
      markCopyFeedback(btn);
    }
  }

  let mounted = false;
  function mount() {
    if (mounted) return;
    mounted = true;
    const surface = transcriptEl();
    if (!surface) return;
    let pressTimer = null;
    const cancelPress = () => {
      if (pressTimer !== null) {
        clearTimeout(pressTimer);
        pressTimer = null;
      }
    };
    surface.addEventListener('pointerdown', (e) => {
      const target = /** @type {Element|null} */ (e.target);
      if (target?.closest?.('.turn-foot-actions')) return;
      const turn = target?.closest?.('.turn');
      if (!turn) return;
      cancelPress();
      pressTimer = setTimeout(() => {
        pressTimer = null;
        openForTurn(turn);
      }, LONG_PRESS_MS);
    });
    surface.addEventListener('pointerup', cancelPress);
    surface.addEventListener('pointercancel', cancelPress);
    surface.addEventListener('touchmove', cancelPress, { passive: true });
    surface.addEventListener('click', (e) => {
      const target = /** @type {Element|null} */ (e.target);
      const btn = target?.closest?.('.turn-foot-btn');
      if (!btn) return;
      const turn = btn.closest?.('.turn');
      if (!turn) return;
      const footAction = btn.getAttribute?.('data-foot-action') || '';
      if (!footAction) return;
      cancelPress();
      e.preventDefault?.();
      e.stopPropagation?.();
      void handleFootAction(turn, footAction, btn);
    });
    surface.addEventListener('scroll', () => {
      menu?.closeBranchMenu?.();
    }, { passive: true });
    surface.addEventListener('contextmenu', (e) => {
      const target = /** @type {Element|null} */ (e.target);
      const turn = target?.closest?.('.turn');
      if (!turn) return;
      e.preventDefault();
      cancelPress();
      openForTurn(turn);
    });
  }

  function close() {
    menu?.close?.();
  }

  function isOpen() {
    return Boolean(menu && typeof menu.isOpen === 'function' && menu.isOpen());
  }

  return {
    menu,
    mount,
    openForTurn,
    openBranchForTurn,
    close,
    isOpen,
  };
}
