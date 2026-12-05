/* web/shell-setup.js — 「切换接入方式（hana-setup://）」的宿主边界判定
 *
 * 为什么单独拆出：
 *   登录页与设置页共用「切接入方式」意图。只有在 Android MainActivity WebView 壳内，
 *   `hana-setup://edit-url` 才会被 shouldOverrideUrlLoading 拦截并弹出原生配置框；
 *   在独立浏览器（桌面 / 手机 Chrome / Safari / 第三方 WebView）里直接赋值 location.href
 *   会触发 `ERR_DISALLOWED_URL`。
 *
 *   这里同时守住一条时序硬约束：MainActivity 要求 `request.hasGesture()` 为真，
 *   因此判定必须完全同步——不能 `await bridge.whenReady()` 后再跳 location.href。
 */

export const SHELL_SETUP_URL = 'hana-setup://edit-url';
export const SHELL_ONLY_SETUP_HINT = '只有在 Hana App 里才能切换接入方式，浏览器请直接访问目标地址';

/**
 * 判断 User-Agent 是否来自 Android WebView（含 `; wv)` 标记）。
 * 独立桌面/手机浏览器（Chrome / Firefox / Safari / Edge）均不带该标记。
 *
 * @param {string} [ua]
 * @returns {boolean}
 */
export function isAndroidWebViewUserAgent(ua = '') {
  return typeof ua === 'string' && /;\s*wv\)/i.test(ua);
}

/**
 * 同步判断当前是否允许触发原生 `hana-setup://` 协议导航：
 *   1. `bridge.available === true`（`ready`）：已与 Hana 原生壳完成 WebMessagePort 握手，放行；
 *   2. `bridge.status() === 'unavailable'`：已确认无壳（含第三方 Android WebView 超时），拦截；
 *   3. `bridge.status() === 'waiting'`：仅当 UA 确为 Android WebView 时放行同步手势导航，
 *      独立浏览器即使在页面起跑前 3 秒内点击也立即拦截。
 *
 * @param {{
 *   bridge?: { available?: boolean, status?: () => string } | null,
 *   userAgent?: string,
 * }} [options]
 * @returns {boolean}
 */
export function canTriggerShellSetup({ bridge = null, userAgent = '' } = {}) {
  if (!bridge) return false;
  if (bridge.available) return true;
  const status = typeof bridge.status === 'function' ? bridge.status() : 'unavailable';
  return status === 'waiting' && isAndroidWebViewUserAgent(userAgent);
}

/**
 * 创建「接入方式」动作执行器，供登录页与设置页共用。
 *
 * @param {{
 *   getBridge?: () => ({ available?: boolean, status?: () => string } | null),
 *   navigate?: (url: string) => void,
 *   getUserAgent?: () => string,
 *   flash?: (text: string, opts?: { level?: 'info' | 'error' }) => void,
 * }} [options]
 * @returns {{ open: () => boolean, canTrigger: () => boolean }}
 */
export function createShellSetup({
  getBridge = () => null,
  navigate = () => {},
  getUserAgent = () => (typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' ? navigator.userAgent : ''),
  flash = () => {},
} = {}) {
  function canTrigger() {
    return canTriggerShellSetup({
      bridge: typeof getBridge === 'function' ? getBridge() : null,
      userAgent: typeof getUserAgent === 'function' ? getUserAgent() : '',
    });
  }

  function open() {
    if (canTrigger()) {
      navigate(SHELL_SETUP_URL);
      return true;
    }
    flash(SHELL_ONLY_SETUP_HINT, { level: 'info' });
    return false;
  }

  return { open, canTrigger };
}
