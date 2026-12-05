/* web/home-send.js — 首页大输入岛直发新会话流程（从 app.js 拆出）
 *
 * 管什么：
 *  - 锁单飞（homeSending + homeSendToken），防止连点重开多条新会话；
 *  - 每个 await 后复核身份（principal）、导航代次（navigationEpoch）与所选助手（agentId），
 *    任何一条变化都放弃页面接管并保留首页草稿；
 *  - 安全移交附件快照、文字草稿与所选技能（skillPicker.handoff），再调用 composer.sendMessage()；
 *  - 提供 reset() 供 logout 清理在途发送锁并恢复发送按钮。
 */

/**
 * 创建首页直发控制器。
 *
 * @param {object} options
 * @param {any} options.state
 * @param {(id: string) => (HTMLElement|Element|null|undefined)} options.getElement
 * @param {(path: string, init?: object) => Promise<any>} options.api
 * @param {(msg: string, opts?: object) => any} options.flash
 * @param {(el: any) => void} options.autoGrow
 * @param {{ renderAttachBar: (target: 'home'|'chat') => void, syncSendButton: () => void, sendMessage: () => Promise<any> }} options.composer
 * @param {{ capture: (target: 'home'|'chat') => any, handoff: (snap: any) => void }} options.skillPicker
 * @param {{ loadSessions: (ns?: string) => Promise<any> }} options.sessionPanel
 * @param {{ navigationEpoch: () => number, openSession: (s: object) => Promise<any> }} options.conv
 * @param {(sentText: string) => void} options.settleHomeDraft
 * @param {(() => void)|null} [options.onAfterSendReset]
 * @param {((agentId?: string|null) => boolean|null|undefined)|null} [options.getDraftMemoryEnabled]
 */
export function createHomeSend(options) {
  const {
    state: S,
    getElement,
    api,
    flash,
    autoGrow,
    composer,
    skillPicker,
    sessionPanel,
    conv,
    settleHomeDraft,
    onAfterSendReset = null,
    getDraftMemoryEnabled = null,
  } = options || {};

  if (!S || typeof getElement !== 'function' || typeof api !== 'function') {
    throw new TypeError('createHomeSend requires { state, getElement, api }');
  }

  let homeSending = false;
  let homeSendToken = null;

  function reset() {
    homeSending = false;
    homeSendToken = null;
    const sendBtn = /** @type {HTMLButtonElement|null} */ (getElement('btnHomeSend') || null);
    if (sendBtn) sendBtn.disabled = false;
    onAfterSendReset?.();
  }

  async function send() {
    if (homeSending) return;
    const owner = S.principal;
    const agentId = S.currentAgent?.id || null;
    const agentName = S.currentAgent?.name || S.currentAgent?.agentName || S.agentName;
    const homeSkillSnapshot = skillPicker.capture('home');
    const input = /** @type {HTMLTextAreaElement|null} */ (getElement('homeInput') || null);
    const text = input ? input.value.trim() : '';
    const homeAttach = S.homeAttach || [];
    const homeReady = homeAttach.filter((a) => a && a.base64);
    const stillWorking = homeAttach.some((a) => !a || !a.base64);
    if (!text && !homeReady.length) return;
    if (stillWorking) {
      flash('图片还在处理，稍等一下再发');
      return;
    }

    const token = {};
    homeSending = true;
    homeSendToken = token;
    const sendBtn = /** @type {HTMLButtonElement|null} */ (getElement('btnHomeSend') || null);
    if (sendBtn) sendBtn.disabled = true;
    const epoch = conv.navigationEpoch();
    const imageSnapshot = homeReady.slice();
    const agentChanged = () => (S.currentAgent?.id || null) !== agentId;

    try {
      /** @type {{ agentId?: string, memoryEnabled?: boolean }} */
      const body = agentId ? { agentId } : {};
      const memoryEnabled = typeof getDraftMemoryEnabled === 'function' ? getDraftMemoryEnabled(agentId) : null;
      if (typeof memoryEnabled === 'boolean') body.memoryEnabled = memoryEnabled;
      const created = await api('/api/sessions/new', { method: 'POST', body: JSON.stringify(body) });
      if (S.principal !== owner) return;
      if (conv.navigationEpoch() !== epoch) return;
      if (agentChanged()) return;

      const listed = await sessionPanel.loadSessions('home');
      if (!Array.isArray(listed)) {
        if (S.principal === owner && conv.navigationEpoch() === epoch) {
          flash('会话列表加载失败，草稿已保留在首页');
        }
        return;
      }
      if (S.principal !== owner) return;
      if (conv.navigationEpoch() !== epoch) return;
      if (agentChanged()) return;

      // 记忆是会话级、建完就定：响应里的布尔优先，响应没这个字段就回退本次请求的布尔值。
      const createdMemory = typeof created?.memoryEnabled === 'boolean'
        ? created.memoryEnabled
        : (typeof memoryEnabled === 'boolean' ? memoryEnabled : null);
      const opening = conv.openSession({
        path: created?.path,
        sessionId: created?.sessionId,
        title: '新对话',
        agentId: created?.agentId || agentId,
        agentName: created?.agentName || agentName,
        ...(createdMemory === null ? {} : { memoryEnabled: createdMemory }),
      });
      const openedSession = S.session;
      await opening;
      if (S.principal !== owner || S.session !== openedSession) return;

      const chatInput = /** @type {HTMLTextAreaElement|null} */ (getElement('input') || null);
      if (!chatInput) return;
      if (chatInput.value || (S.attach || []).length || skillPicker.capture('chat')) {
        flash('你已开始编辑新会话，首页草稿已保留');
        return;
      }

      if (imageSnapshot.length) {
        S.attach = imageSnapshot.slice();
        S.homeAttach = (S.homeAttach || []).filter((item) => !imageSnapshot.includes(item));
        composer.renderAttachBar('home');
        composer.renderAttachBar('chat');
        composer.syncSendButton();
      }

      chatInput.value = text;
      autoGrow(chatInput);
      composer.syncSendButton();

      settleHomeDraft(text);

      if (homeSkillSnapshot) {
        const targetAgentId = S.session?.agentId || null;
        if (S.principal === owner && homeSkillSnapshot.principal === owner && targetAgentId === homeSkillSnapshot.agentId) {
          skillPicker.handoff(homeSkillSnapshot);
        }
      }

      if (S.principal !== owner || S.session !== openedSession) return;
      await composer.sendMessage();
    } catch (err) {
      if (S.principal === owner) {
        const msg = err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err);
        flash('开启新对话失败：' + msg);
      }
    } finally {
      if (homeSendToken === token) {
        homeSending = false;
        homeSendToken = null;
        if (sendBtn) sendBtn.disabled = false;
        onAfterSendReset?.();
      }
    }
  }

  return { send, reset, isSending: () => homeSending };
}
