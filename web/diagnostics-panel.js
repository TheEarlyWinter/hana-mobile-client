/* web/diagnostics-panel.js — C2 诊断面板与开发用原始事件抽屉（从 app.js 拆出）
 *
 * 管什么：
 *  - #diagnostics（C2 只读排障快照 + 一键复制）的开启、收集、渲染、关闭与拷贝；
 *  - #debug（开发排障「原始事件」抽屉）的开关、WS 原始帧日志追加与关闭；
 *  - 绑定 #btnMenu / #btnDebugClose / #btnDiagnosticsClose / #btnDiagnosticsCopy 与 Escape 键；
 *  - 通过 hideOverlaySafely / blurFocusWithin 确保面板隐藏前先退焦，避免 Blocked aria-hidden。
 *
 * 为什么单独提供 mount()：
 *  - settingsView 在同一 document 上监听 Escape，并借助 hooks.canCloseOnEscape() 让位给上层面板；
 *    mount() 在 settingsPanel 构造之后再挂 keydown 监听，保证按 1 下 Escape 只关掉顶层诊断/调试面板，
 *    第 2 下才关底层设置，不依赖「刚关完的同一事件内状态已变」竞态。
 */

import { blurFocusWithin, hideOverlaySafely } from './dom-focus.js';
import { assetNameOf, formatDiagnostics } from './diagnostics.js';
import { copyTextToClipboard } from './message-actions.js';

const DEBUG_LOG_TAIL_CHARS = 20000;

/**
 * 创建诊断与调试面板控制器。
 *
 * @param {object} options
 * @param {Document} options.document
 * @param {(id: string) => (HTMLElement|Element|null|undefined)} [options.getElement]
 * @param {boolean} [options.debug]
 * @param {{ snapshot: () => { events?: any[], failures?: any[] } }} options.diagnostics
 * @param {() => { sessionId?: string|null, agentId?: string|null, wsReady?: boolean|null, resumes?: number, nativeBridge?: any }} options.getContext
 * @param {string} [options.loadedJsUrl] 装配层传进来的应用入口 URL（app.js 里的 import.meta.url），用来证明本页跑的是哪份 JS
 * @param {(text: string) => Promise<{ ok?: boolean }>} [options.copyText]
 * @param {typeof fetch} [options.fetchFn]
 * @param {boolean} [options.bindMenuButton] 是否直接接管 #btnMenu（当 #btnMenu 交给 sessionExportWiring 时传 false）
 */
export function createDiagnosticsPanel(options) {
  const {
    document: doc,
    getElement = (id) => doc?.getElementById?.(id) || null,
    debug = false,
    diagnostics,
    getContext,
    loadedJsUrl = '',
    copyText = (text) => copyTextToClipboard(text, { document: doc }),
    fetchFn = typeof fetch === 'function' ? fetch : null,
    bindMenuButton = true,
  } = options || {};

  if (!doc) throw new TypeError('createDiagnosticsPanel requires { document }');
  if (!diagnostics || typeof diagnostics.snapshot !== 'function') {
    throw new TypeError('createDiagnosticsPanel requires { diagnostics }');
  }
  if (typeof getContext !== 'function') {
    throw new TypeError('createDiagnosticsPanel requires { getContext }');
  }

  let mounted = false;
  let copyTimer = null;

  function isOpen() {
    const panel = getElement('diagnostics');
    return Boolean(panel && /** @type {HTMLElement} */ (panel).hidden === false);
  }

  function isDebugOpen() {
    const drawer = getElement('debug');
    return Boolean(drawer && /** @type {HTMLElement} */ (drawer).hidden === false);
  }

  function close() {
    return hideOverlaySafely(doc, getElement('diagnostics'));
  }

  function openDebug() {
    const drawer = /** @type {HTMLElement|null} */ (getElement('debug'));
    if (!drawer) return;
    drawer.hidden = false;
  }

  function toggleDebug() {
    const drawer = /** @type {HTMLElement|null} */ (getElement('debug'));
    if (!drawer) return;
    if (drawer.hidden === false) closeDebug();
    else drawer.hidden = false;
  }

  function closeDebug() {
    return hideOverlaySafely(doc, getElement('debug'));
  }

  function closeAll() {
    close();
    closeDebug();
  }

  async function readAssetNames() {
    if (typeof fetchFn !== 'function') return { js: null, css: null };
    try {
      const res = await fetchFn('/dist/manifest.json', { cache: 'no-store' });
      if (!res.ok) return { js: null, css: null };
      const data = await res.json();
      // 清单里可能是完整 URL（带凭据/查询串）：在边界归一成文件名，不让原文进排版层。
      return {
        js: assetNameOf(data?.js),
        css: assetNameOf(data?.css),
      };
    } catch {
      return { js: null, css: null };
    }
  }

  /**
   * 本页已加载的主样式表文件名。
   *
   * 只看 document.styleSheets 已有的 href：不读 cssRules（跨域会抛），也不读几何。
   * 没真正加载的 <link> 不会进这个列表，所以「存在但没加载」不会被当成已加载。
   */
  function readLoadedCssName() {
    const sheets = doc?.styleSheets;
    if (!sheets || typeof sheets.length !== 'number') return null;
    for (let i = 0; i < sheets.length; i += 1) {
      const name = assetNameOf(sheets[i] && sheets[i].href);
      // 部署产物 app.<8hex>.css；未改写占位 app.css；源码直跑 style.css。
      if (name && (name === 'app.css' || name === 'style.css' || /^app\.[0-9a-f]{8}\.css$/i.test(name))) return name;
    }
    return null;
  }

  async function collectReport() {
    const ctx = getContext() || {};
    const bridge = ctx.nativeBridge || null;
    const [publishedAssets, shell] = await Promise.all([
      readAssetNames(),
      typeof bridge?.getVersion === 'function' ? bridge.getVersion() : Promise.resolve(null),
    ]);
    const snap = diagnostics.snapshot() || {};
    return {
      at: Date.now(),
      // 本页：JS 来自装配层注入的入口，CSS 来自当前文档已加载的样式表。
      // 采不到就留 null（显示「未知」），绝不用服务器清单顶替。
      assets: { js: assetNameOf(loadedJsUrl), css: readLoadedCssName() },
      publishedAssets,
      shell: shell || {},
      session: ctx.sessionId || null,
      agent: ctx.agentId || null,
      ws: typeof ctx.wsReady === 'boolean' ? ctx.wsReady : null,
      bridge: bridge && typeof bridge.status === 'function'
        ? { acked: bridge.status() === 'ready', round: null }
        : {},
      resumes: typeof ctx.resumes === 'number' ? ctx.resumes : 0,
      events: Array.isArray(snap.events) ? snap.events : [],
      failures: Array.isArray(snap.failures) ? snap.failures : [],
    };
  }

  async function open() {
    const panel = /** @type {HTMLElement|null} */ (getElement('diagnostics'));
    const bodyEl = getElement('diagnosticsBody');
    if (!panel || !bodyEl) return;
    // 诊断面板铺在设置抽屉之上：先清掉设置行按钮上的焦点，避免后续收设置时触发 Blocked aria-hidden。
    blurFocusWithin(doc, getElement('settingsContainer'));
    panel.hidden = false;
    bodyEl.textContent = '正在收集…';
    try {
      bodyEl.textContent = formatDiagnostics(await collectReport());
    } catch (err) {
      const msg = err && typeof err === 'object' && 'message' in err ? String(err.message) : '未知错误';
      bodyEl.textContent = `诊断信息收集失败：${msg || '未知错误'}`;
    }
  }

  function debugLog(dir, obj) {
    if (!debug) return;
    const body = getElement('debugBody');
    if (!body) return;
    const line = `${dir} ${JSON.stringify(obj)}\n`;
    body.textContent = (`${body.textContent || ''}${line}`).slice(-DEBUG_LOG_TAIL_CHARS);
    if ('scrollTop' in body && 'scrollHeight' in body) {
      body.scrollTop = body.scrollHeight;
    }
  }

  function mount() {
    if (mounted) return;
    mounted = true;

    // index.html 默认带 hidden；假 DOM 夹具未预设该节点 hidden，启动时统一补齐，避免误判已开。
    const diagnosticsEl = /** @type {HTMLElement|null} */ (getElement('diagnostics'));
    if (diagnosticsEl && diagnosticsEl.hidden !== true) diagnosticsEl.hidden = true;

    const debugBtn = /** @type {HTMLElement|null} */ (getElement('btnMenu'));
    if (bindMenuButton && debug && debugBtn) {
      debugBtn.hidden = false;
      debugBtn.addEventListener('click', () => {
        toggleDebug();
      });
    }

    getElement('btnDebugClose')?.addEventListener('click', () => { closeDebug(); });
    getElement('btnDiagnosticsClose')?.addEventListener('click', () => { close(); });

    doc.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (close()) return;
      closeDebug();
    });

    getElement('btnDiagnosticsCopy')?.addEventListener('click', async () => {
      const bodyEl = getElement('diagnosticsBody');
      const copyBtn = getElement('btnDiagnosticsCopy');
      const text = bodyEl?.textContent || '';
      if (!copyBtn || !text.trim()) return;
      const result = await copyText(text);
      const ok = Boolean(result && typeof result === 'object' ? result.ok : result);
      copyBtn.textContent = ok ? '已复制' : '复制失败';
      copyBtn.setAttribute('disabled', '');
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyTimer = null;
        copyBtn.textContent = '复制';
        copyBtn.removeAttribute('disabled');
      }, ok ? 1500 : 2500);
    });
  }

  return {
    mount,
    open,
    close,
    openDebug,
    toggleDebug,
    closeDebug,
    closeAll,
    isOpen,
    isDebugOpen,
    debugLog,
  };
}
