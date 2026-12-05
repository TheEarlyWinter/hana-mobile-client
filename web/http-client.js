/* 浏览器同源 HTTP 客户端：从 web/app.js 的 api() 原样抽出。
 *
 * 只负责 JSON 请求/解析与超时，不持业务状态、不碰 DOM。默认 fetch 在每次
 * 调用时读取 globalThis.fetch，方便测试替换，也让宿主运行时可以换实现。
 */

/**
 * @typedef {object} ApiRequestInit
 * @property {string} [method]
 * @property {any} [body]
 * @property {Record<string, string>} [headers]
 * @property {AbortSignal|null} [signal]
 * @property {RequestCredentials} [credentials]
 */

/**
 * 取消语义：内部那份 AbortController 负责超时；调用方 `init.signal` 里带进来的 signal
 * 与它合并（任一 abort 都中断请求），不再被覆盖。两者产出的错误用 code 区分：
 *   timeout → 「等太久」（调用方可以决定不再重试）；aborted → 调用方自己取消。
 *
 * @param {object} [options]
 * @param {Function} [options.fetchImpl] 自定义 fetch；缺省用调用时的 globalThis.fetch
 * @param {number} [options.timeoutMs] 覆盖 fetch + res.text 的总超时，默认 15000
 * @param {((info: {path: string, method: string, status?: number, code?: string}) => void)|null} [options.onFailure]
 *   失败旁路（C2 诊断用）：超时、连不上、非 2xx 会各调一次。回调自己抛错不得影响请求结果。
 * @returns {(pathname: string, init?: ApiRequestInit) => Promise<any>}
 */
export function createApiClient({ fetchImpl, timeoutMs = 15000, onFailure = null } = {}) {
  // 诊断是旁路：采集失败绝不能变成新的故障点，所以吞掉回调自己的异常。
  /** @param {{path: string, method: string, status?: number, code?: string}} info */
  const reportFailure = (info) => {
    if (typeof onFailure !== 'function') return;
    try { onFailure(info); } catch { /* 忽略：旁路不影响主流程 */ }
  };
  /** 调用方取消不是失败，不记；这里只取请求方法，未给时按 GET。 */
  const methodOf = (init) => (typeof init?.method === 'string' && init.method ? init.method.toUpperCase() : 'GET');
  return async function api(pathname, init = {}) {
    const headers = {
      Accept: 'application/json',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers || {}),
    };
    // 千万别再带 X-Hana-Input-Draft-Owner。服务端会对这个头做严格比对：
    // 必须是 S3e(principal, runtimeContext) 算出来的 `hana.input-draft-owner.v1:<sha256>`，
    // 随便填个字符串会直接被 409 input_owner_changed 挡掉（新建会话就是这么挂的）。
    // 服务端对「不带这个头」是放行的，而我们本来也不用服务端的草稿槽。
    const ctrl = new AbortController();
    /** 调用方取消（不是超时）：name 保持 AbortError，供调用方按标准名字识别。 */
    const cancelledError = () => {
      /** @type {Error & {code?: string}} */
      const err = new Error(`请求已取消：${pathname}`);
      err.name = 'AbortError';
      err.code = 'aborted';
      return err;
    };
    // 调用方的 signal 以前是被 `signal: ctrl.signal` 直接覆盖掉的，于是调用方（如
    // session-actions 的 timeoutMs）设的取消能力实际是死代码。现在改成合并：任一 abort
    // 都中断请求。转发监听只在本函数存活期间挂着，结束（成功/失败/超时）必须摘掉——
    // 调用方常拿一个长生命周期 signal（导航级 / 页面级）反复发请求，不解绑就是监听器泄漏。
    /** @type {AbortSignal|null} */
    const callerSignal = /** @type {any} */ (init).signal || null;
    /** 区分「调用方取消」与「我们等超时」：两者都表现为 fetch 的 AbortError。 */
    let cancelledByCaller = false;
    const onCallerAbort = () => {
      cancelledByCaller = true;
      ctrl.abort();
    };
    if (callerSignal) {
      // 起始就已是 aborted 的 signal 不会有 abort 事件再来，标记下就够了（下面直接失败、不发请求）。
      if (callerSignal.aborted) cancelledByCaller = true;
      else callerSignal.addEventListener('abort', onCallerAbort);
    }
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    let raw;
    try {
      // 调用方在调用前就取消了：不发请求，直接按取消收场。
      if (cancelledByCaller) throw cancelledError();
      // 默认每次调用时再取 globalThis.fetch，不在工厂初始化时捕获
      const doFetch = fetchImpl || globalThis.fetch;
      res = await doFetch(pathname, { credentials: 'same-origin', ...init, headers, signal: ctrl.signal });
      raw = await res.text();
    } catch (err) {
      if (err && err.name === 'AbortError') {
        // 调用方主动取消不等于「等太久」：给 code='aborted'，别让它伪装成超时。
        if (cancelledByCaller) throw cancelledError();
        // 超时不是 HTTP 响应：带 code='timeout' 让调用方能把「等太久」和「服务端报错」
        // 分开处理（历史分页靠它决定不再重试），message 保持中文原样给界面直接展示，
        // 不填 status/body，否则会被当成服务端真实报错去重试。
        /** @type {Error & {code?: string}} */
        const timeout = new Error(`请求超时：${pathname}`);
        timeout.code = 'timeout';
        reportFailure({ path: pathname, method: methodOf(init), code: 'timeout' });
        throw timeout;
      }
      reportFailure({ path: pathname, method: methodOf(init) });
      throw err;
    } finally {
      clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
    }

    let body;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }

    if (!res.ok) {
      const msg = (body && (body.detail || body.error || body.message)) || body || res.statusText;
      /** @type {Error & {status?: number, body?: any}} */
      const err = new Error(`${res.status} ${msg}`);
      err.status = res.status;
      err.body = body;
      reportFailure({ path: pathname, method: methodOf(init), status: res.status });
      throw err;
    }
    return body;
  };
}
