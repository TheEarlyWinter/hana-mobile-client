/* web/draft-wiring.js — 输入框草稿持久化、防抖落盘与会话切换还原（从 app.js 拆出）
 *
 * 管什么：
 *  - 聊天输入框（#input）按当前会话 path 隔离开防抖（400ms）与失焦即时保存；
 *    尚未归属任何会话时落到内部占位键 __chat-no-session__，绝不混入首页的 'home' 键；
 *  - 首页输入框（#homeInput）独立防抖存于 'home' 键，发送成功移交后调用
 *    settleHomeAfterHandoff(sentText) 做精确结算（等待期间新打的字不丢）；
 *  - flushAll() 供 Android 返回键 / 失焦落盘，clearAll() 供登出清稿并停掉两路防抖。
 */

const CHAT_DRAFT_NO_SESSION = '__chat-no-session__';
const DRAFT_DEBOUNCE_MS = 400;

/**
 * 创建草稿连线控制器。
 *
 * @param {object} options
 * @param {{ save: (k: string, v: string) => void, get: (k: string) => string|null|undefined, clear: (k: string) => void, list: () => Array<{ key: string }> }} options.draftStore
 * @param {(id: string) => (HTMLElement|Element|null|undefined)} options.getElement
 * @param {(el: any) => void} options.autoGrow
 * @param {() => void} [options.onClearQuote]
 * @param {() => void} [options.onSyncSendButton]
 */
export function createDraftWiring(options) {
  const {
    draftStore,
    getElement,
    autoGrow,
    onClearQuote = () => {},
    onSyncSendButton = () => {},
  } = options || {};

  if (!draftStore) throw new TypeError('createDraftWiring requires { draftStore }');
  if (typeof getElement !== 'function') throw new TypeError('createDraftWiring requires { getElement }');
  if (typeof autoGrow !== 'function') throw new TypeError('createDraftWiring requires { autoGrow }');

  let draftKey = CHAT_DRAFT_NO_SESSION;
  let draftTimer = null;
  let homeDraftTimer = null;
  let mounted = false;

  const chatInputEl = () => /** @type {HTMLTextAreaElement|null} */ (getElement('input') || null);
  const homeInputEl = () => /** @type {HTMLTextAreaElement|null} */ (getElement('homeInput') || null);

  function clearChatTimer() {
    if (!draftTimer) return;
    clearTimeout(draftTimer);
    draftTimer = null;
  }

  function clearHomeTimer() {
    if (!homeDraftTimer) return;
    clearTimeout(homeDraftTimer);
    homeDraftTimer = null;
  }

  function flushChat() {
    clearChatTimer();
    const input = chatInputEl();
    if (input) draftStore.save(draftKey, input.value);
  }

  function flushAll() {
    flushChat();
    clearHomeTimer();
    const home = homeInputEl();
    if (home) draftStore.save('home', home.value);
  }

  function scheduleChatSave() {
    const input = chatInputEl();
    if (!input) return;
    const text = input.value;
    clearChatTimer();
    draftTimer = setTimeout(() => {
      draftTimer = null;
      draftStore.save(draftKey, text);
    }, DRAFT_DEBOUNCE_MS);
  }

  /** 发出去/被手动清空的内容不该再从磁盘里复活。 */
  function clearDraft(key) {
    clearChatTimer();
    draftStore.clear(key || draftKey);
  }

  function clearAll() {
    clearChatTimer();
    clearHomeTimer();
    for (const item of draftStore.list()) draftStore.clear(item.key);
  }

  /** 会话切进来之后：先把上一份落盘，再换成目标会话的草稿。 */
  function restoreForSession(session) {
    const next = session && session.path ? session.path : CHAT_DRAFT_NO_SESSION;
    if (next === draftKey) {
      if (draftTimer) flushChat();
      return;
    }
    flushChat();
    draftKey = next;
    onClearQuote();
    const input = chatInputEl();
    if (!input) return;
    const saved = draftStore.get(next);
    input.value = saved || '';
    autoGrow(input);
    onSyncSendButton();
  }

  /**
   * 首页发送安全移交之后结算首页草稿。
   *  - 输入框仍是发出时那份：清空输入、删掉 'home' 草稿；
   *  - 等待期间用户又打了新内容：那份新内容归下一次发送，立即落盘保留。
   * @param {string} sentText
   */
  function settleHomeAfterHandoff(sentText) {
    const home = homeInputEl();
    if (!home) return;
    clearHomeTimer();
    const current = String(home.value || '');
    if (current.trim() === sentText) {
      home.value = '';
      draftStore.clear('home');
      return;
    }
    draftStore.save('home', current);
  }

  function mount() {
    if (mounted) return;
    mounted = true;

    const chat = chatInputEl();
    if (chat) {
      chat.addEventListener('input', scheduleChatSave);
      chat.addEventListener('blur', () => {
        if (draftTimer) flushAll();
      });
    }

    const home = homeInputEl();
    if (home) {
      const saveHomeDraft = () => {
        homeDraftTimer = null;
        draftStore.save('home', home.value);
      };
      home.addEventListener('input', () => {
        clearHomeTimer();
        homeDraftTimer = setTimeout(saveHomeDraft, DRAFT_DEBOUNCE_MS);
      });
      home.addEventListener('blur', () => {
        if (homeDraftTimer) {
          clearHomeTimer();
          saveHomeDraft();
        }
      });
      const savedHome = draftStore.get('home');
      if (savedHome && !home.value) home.value = savedHome;
    }
  }

  return {
    mount,
    flushChat,
    flushAll,
    clearDraft,
    clearAll,
    restoreForSession,
    settleHomeAfterHandoff,
  };
}
