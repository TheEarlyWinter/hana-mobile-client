/* web/shell-bridge-wiring.js — 原生桥分享、通知跳转会话与真机只读调试出口（从 app.js 拆出）
 *
 * 管什么：
 *  - nativeBridge.onTurnAnnounced：壳已播报完成通知时抑制页面重复提醒；
 *  - armShellNotice()：在回合真正开始或回到前台且正在生成时让壳托管盯梢；
 *  - nativeBridge.onShare：把外部系统分享文本填入当前会话或首页草稿，绝不自动发送；
 *  - nativeBridge.onShareFiles：等启动就绪后按一次性同源令牌拉取分享文件，放进发送托盘，绝不自动发送；
 *  - nativeBridge.onOpenSession：点开完成通知后等待 bootReady 按 sessionId / path 打开会话；
 *  - window.__hanaDebug：真机排障只读检查接口（无消息正文、无凭据）。
 */

/**
 * 创建原生桥业务接线控制器。
 *
 * @param {object} options
 * @param {any} options.state
 * @param {Window|typeof globalThis|null} [options.window]
 * @param {(id: string) => (HTMLElement|Element|null|undefined)} options.getElement
 * @param {any} options.nativeBridge
 * @param {any} options.notifications
 * @param {{ snapshot: () => { events?: any[], failures?: any[] }, clear: () => void }} options.diagnostics
 * @param {{ setText: (text: string) => void, addFiles?: (files: File[], trayName?: 'home'|'chat') => any }} options.composer
 * @param {(viewId: string) => void} options.show
 * @param {(session: object) => any} options.openSession
 * @param {() => Promise<any>|null} options.getBootReady
 * @param {() => number} options.getResumes
 * @param {(msg: string, opts?: object) => any} options.flash
 * @param {Function|null} [options.fetchImpl]
 */
export function createShellBridgeWiring(options) {
  const {
    state: S,
    window: win = typeof window !== 'undefined' ? window : null,
    getElement,
    nativeBridge,
    notifications,
    diagnostics,
    composer,
    show,
    openSession,
    getBootReady,
    getResumes,
    flash,
    fetchImpl = null,
  } = options || {};

  if (!S || !nativeBridge || !notifications || typeof getElement !== 'function') {
    throw new TypeError('createShellBridgeWiring requires { state, nativeBridge, notifications, getElement }');
  }

  /** 把当前这一轮交给壳盯（切后台被冻结时也能报完成）。 */
  function armShellNotice() {
    const session = S.session;
    if (!session) return;
    void notifications.arm({
      sessionId: session.sessionId || '',
      sessionPath: session.path || '',
    });
  }

  /** 点开「回复已完成」通知：等启动就绪后按 sessionId 优先、path 兜底打开对应会话。 */
  async function openSessionFromNotification({ session, path } = /** @type {{session?: string, path?: string}} */ ({})) {
    const sessionId = typeof session === 'string' ? session.trim() : '';
    const sessionPath = typeof path === 'string' ? path.trim() : '';
    if (!sessionId && !sessionPath) return;
    const readyPromise = getBootReady();
    if (readyPromise) await readyPromise;
    const norm = (p) => (typeof p === 'string' ? p.trim().replace(/\\/g, '/').toLowerCase() : '');
    const list = Array.isArray(S.sessions) ? S.sessions : [];
    let target = null;
    if (sessionId) target = list.find((s) => s && s.sessionId === sessionId) || null;
    if (!target && sessionPath) {
      const want = norm(sessionPath);
      target = list.find((s) => s && norm(s.path) === want) || null;
    }
    if (!target) {
      flash('那条会话已不在列表里', { level: 'info' });
      return;
    }
    void openSession(target);
  }

  /** 当前用户是否站在可见聊天页（且已绑定会话）；否则落回首页。 */
  function resolveActiveTray() {
    const chatView = /** @type {HTMLElement|null} */ (getElement('view-chat') || null);
    return Boolean(chatView && !chatView.hidden && S.session) ? 'chat' : 'home';
  }

  /** 追加外部分享文字，保留用户已有草稿，并用换行分隔两段。 */
  function appendSharedText(current, incoming) {
    const existing = typeof current === 'string' ? current : '';
    if (!existing.trim()) return `${existing}${incoming}`;
    return `${existing}${existing.endsWith('\n') ? '' : '\n'}${incoming}`;
  }

  /** 把随分享进来的文字追加到当前对话或首页输入框（绝不自动发送）。 */
  function fillSharedDraft(text, trayName = resolveActiveTray()) {
    const value = typeof text === 'string' ? text.trim() : '';
    if (!value) return false;
    if (trayName === 'chat') {
      const input = /** @type {HTMLTextAreaElement|null} */ (getElement('input') || null);
      composer.setText(appendSharedText(input?.value, value));
      return true;
    }
    show('view-list');
    const home = /** @type {HTMLTextAreaElement|null} */ (getElement('homeInput') || null);
    if (home) {
      home.value = appendSharedText(home.value, value);
      try {
        const EventCtor = globalThis.Event;
        if (typeof EventCtor === 'function') {
          home.dispatchEvent(new EventCtor('input', { bubbles: true }));
        }
        home.focus?.();
      } catch {
        // 值已经写进去了，事件派发不了不影响使用
      }
    }
    return true;
  }

  /** 从原生同源流式端点逐个拉回分享的文件并塞进托盘（一次最多 10 项）。 */
  async function receiveSharedFiles({ files = [], text = '', title = '' } = /** @type {{files?: Array<{token:string,name:string,mime:string,size?:number}>, text?: string, title?: string}} */ ({})) {
    const list = Array.isArray(files) ? files : [];
    if (!list.length) return;
    const readyPromise = getBootReady?.();
    if (readyPromise) await readyPromise;

    const doFetch = typeof fetchImpl === 'function'
      ? fetchImpl
      : (typeof win?.fetch === 'function' ? win.fetch.bind(win) : globalThis.fetch);
    if (typeof doFetch !== 'function') return;

    /** @type {File[]} */
    const loaded = [];
    let failed = 0;
    for (const item of list) {
      if (!item || typeof item.token !== 'string') continue;
      try {
        const res = await doFetch(`/__hana_share/${encodeURIComponent(item.token)}`, { cache: 'no-store' });
        if (!res || !res.ok) {
          failed += 1;
          continue;
        }
        const blob = await res.blob();
        const type = item.mime || blob.type || 'application/octet-stream';
        const fileName = item.name || 'shared-file';
        loaded.push(new File([blob], fileName, { type }));
      } catch {
        failed += 1;
      }
    }

    const trayName = resolveActiveTray();
    if (trayName === 'home') show('view-list');
    // 收下几个就是几个：addFiles 会按托盘上限截断、也会因 mime / 体积 / 压缩失败
    // 逐条丢，所以只能用它的返回值回报，不能用「下载成功几个文件」。
    let accepted = loaded.length;
    if (loaded.length && typeof composer?.addFiles === 'function') {
      const result = await composer.addFiles(loaded, trayName);
      const n = Number(result?.accepted);
      if (Number.isFinite(n) && n >= 0) accepted = n;
    }
    if (text) fillSharedDraft(text, trayName);

    if (accepted > 0 && accepted >= loaded.length && failed === 0) {
      flash(title ? `已收到分享（${accepted} 项）：${title}` : `已加入 ${accepted} 个分享文件，确认后发送`, { level: 'info' });
    } else if (accepted > 0) {
      const reasons = [];
      const short = loaded.length - accepted;
      if (short > 0) reasons.push(`${short} 个超出上限或格式不支持`);
      if (failed > 0) reasons.push(`${failed} 个未能读取`);
      flash(`已加入 ${accepted} 个分享文件，${reasons.join('、')}`, { level: 'info' });
    } else if (failed > 0) {
      flash('分享的文件已过期或无法读取，请重新分享一次', { level: 'error' });
    } else {
      // 下载都成功但一个也没进托盘：全是超大文件、格式不支持或托盘已满。
      // 不能报「已加入」——用户会以为发出去了。
      flash('分享的文件都没能放进发送栏，检查大小和格式后重试', { level: 'error' });
    }
  }

  let mounted = false;
  function mount() {
    if (mounted) return;
    mounted = true;

    nativeBridge.onTurnAnnounced(({ session } = /** @type {{session?: string}} */ ({})) => {
      notifications.noteShellAnnounced({ sessionId: session || '' });
    });

    nativeBridge.onShare(({ text, title } = /** @type {{text?: string, title?: string}} */ ({})) => {
      if (!fillSharedDraft(text)) return;
      flash(title ? `已收到分享：${title}` : '已收到分享内容，确认后发送', { level: 'info' });
    });

    nativeBridge.onShareFiles?.((payload) => {
      void receiveSharedFiles(payload);
    });

    nativeBridge.onOpenSession((coords) => {
      void openSessionFromNotification(coords);
    });

    nativeBridge.onInsets?.(({ top = 0, bottom = 0 } = /** @type {{top?: number, bottom?: number}} */ ({})) => {
      try {
        const rootStyle = win?.document?.documentElement?.style;
        if (!rootStyle || typeof rootStyle.setProperty !== 'function') return;
        rootStyle.setProperty('--native-safe-top', `${Math.max(0, Number(top) || 0)}px`);
        rootStyle.setProperty('--native-safe-bottom', `${Math.max(0, Number(bottom) || 0)}px`);
      } catch {
        // 测试桩或受限文档没有 style 属性时安静忽略
      }
    });

    if (win) {
      /** @type {any} */ (win).__hanaDebug = {
        state: () => ({
          sessionId: S.session?.sessionId || null,
          sessionPath: S.session?.path || null,
          wsReady: Boolean(S.wsReady),
          agent: S.currentAgent?.id || null,
        }),
        events: () => (diagnostics.snapshot().events || []).map((e) => e.type),
        report: () => diagnostics.snapshot(),
        resumes: () => getResumes(),
        clear: () => diagnostics.clear(),
      };
    }
  }

  return {
    mount,
    armShellNotice,
    openSessionFromNotification,
  };
}
