/* web/diagnostics.js
 *
 * 真机排障用的只读快照（C2）。
 *
 * 三条硬约束，改代码时别破坏：
 *   1. 只记**形状**不记内容：事件记 type，失败记方法/路径/状态码/耗时。
 *      消息正文、请求体、响应体一律不进这里。
 *   2. 路径一律裁掉 query 与 fragment。`/api/sessions/messages?sessionId=...&path=C:\...`
 *      里带着会话标识和本机绝对路径，原样显示等于把凭据和目录结构贴到屏幕上。
 *   3. 只活在内存里，页面刷新即清空。不落 localStorage、不往任何地方上报。
 *
 * 模块本身不认识 app / DOM / 网络：`now` 可注入，方便测试。
 */

/** 事件环形缓冲上限。定得比「能看的行数」大：流式 delta 会瞬间刷屏，
 *  真正的信号（session_idle / tool_start）得靠折叠后才浮上来。 */
const DEFAULT_MAX_EVENTS = 200;
/** 失败不刷屏（一次操作最多几条），保持小一点。 */
const DEFAULT_MAX_FAILURES = 30;

/**
 * 把请求地址裁成「路径」：去掉 query 和 fragment。
 *
 * 只保留第一个 `?` 或 `#` 之前的部分。空值或非字符串返回占位符，绝不把
 * 未识别的原始输入透出去。
 *
 * @param {unknown} pathname
 * @returns {string}
 */
export function sanitizePath(pathname) {
  if (typeof pathname !== 'string') return '(unknown)';
  const trimmed = pathname.trim();
  if (!trimmed) return '(unknown)';
  const cut = trimmed.split(/[?#]/)[0];
  return cut || '(unknown)';
}

/**
 * 把失败归成三类：超时、连不上、服务端回了非 2xx。
 * 界面和复制文本都按这三类展示，调用方不必各自拼字符串。
 */
export function classifyFailure({ status, code } = /** @type {any} */ ({})) {
  if (code === 'timeout') return 'timeout';
  if (typeof status === 'number' && status > 0) return 'http';
  return 'network';
}

/**
 * 建一个诊断收集器。
 *
 * @param {object} [options]
 * @param {number} [options.maxEvents] 事件环形缓冲上限
 * @param {number} [options.maxFailures] 失败环形缓冲上限
 * @param {() => number} [options.now] 时间源（测试注入固定时钟）
 */
export function createDiagnostics({ maxEvents = DEFAULT_MAX_EVENTS, maxFailures = DEFAULT_MAX_FAILURES, now = () => Date.now() } = {}) {
  /** @type {{ at: number, type: string }[]} */
  const events = [];
  /** @type {{ at: number, method: string, path: string, status: number|null, kind: string }[]} */
  const failures = [];

  return {
    /**
     * 记一条 WS 事件。只收类型名；空值与非字符串直接丢掉，
     * 免得把某个宿主版本多带的字段（可能是正文）一并存进来。
     */
    recordEvent(type) {
      if (typeof type !== 'string' || !type) return;
      events.push({ at: now(), type });
      if (events.length > maxEvents) events.shift();
    },

    /**
     * 记一条失败请求。
     *
     * @param {{ path?: unknown, method?: unknown, status?: unknown, code?: unknown }} input
     */
    recordFailure(input = {}) {
      const status = typeof input.status === 'number' && input.status > 0 ? input.status : null;
      const method = typeof input.method === 'string' && input.method ? input.method.toUpperCase() : 'GET';
      failures.push({
        at: now(),
        method,
        path: sanitizePath(input.path),
        status,
        kind: classifyFailure({ status, code: input.code }),
      });
      if (failures.length > maxFailures) failures.shift();
    },

    /** 当前缓冲的副本。返回值可安全交给渲染层，改它不影响内部状态。 */
    snapshot() {
      return { events: events.slice(), failures: failures.slice() };
    },

    clear() {
      events.length = 0;
      failures.length = 0;
    },
  };
}

/** 把毫秒时间戳格式成本地 `HH:MM:SS`；无效值给占位符。 */export function formatClock(at, pad = (n) => String(n).padStart(2, '0')) {
  if (!Number.isFinite(at) || at <= 0) return '--:--:--';
  const d = new Date(at);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const FAILURE_LABEL = {
  timeout: '超时',
  network: '连不上',
  http: 'HTTP 错误',
};

/**
 * 把资源地址裁成文件名：去掉协议、主机、凭据、目录、查询串与 fragment。
 * 屏幕上只给名字，避免把 token / 账号 / 本机目录结构带出去。
 *
 * @param {unknown} url
 * @returns {string|null}
 */
export function assetNameOf(url) {
  if (typeof url !== 'string') return null;
  const raw = url.trim();
  if (!raw) return null;
  let parsed;
  try {
    // 相对地址（/dist/app.js）也要能用：给个哑基准，只取 pathname。
    parsed = new URL(raw, 'http://localhost/');
  } catch {
    // 解析不了就到此为止：宁写「未知」，也不把可能带凭据的原文回显到屏幕上。
    return null;
  }
  const cut = parsed.pathname.split(/[?#]/)[0] || '';
  const name = cut.slice(cut.lastIndexOf('/') + 1);
  return name || null;
}

/**
 * 相邻同类型事件折叠成一组（带次数）。
 *
 * 纯函数，不碰原数组。流式输出一秒几十条 `*_delta`，平铺会把真正要看的
 * 状态切换（stream_turn_end / session_idle / tool_start）整屏淹掉。
 * 类型变了就开新组，所以事件序列仍然完整可读。
 *
 * @param {{ at: number, type: string }[]} events
 * @returns {{ at: number, lastAt: number, type: string, count: number }[]}
 */
export function foldAdjacentEvents(events) {
  const out = [];
  for (const e of Array.isArray(events) ? events : []) {
    const last = out[out.length - 1];
    if (last && last.type === e.type) {
      last.count += 1;
      last.lastAt = e.at;
    } else {
      out.push({ at: e.at, lastAt: e.at, type: e.type, count: 1 });
    }
  }
  return out;
}

/**
 * 把一份报告排成可直接粘贴的纯文本。
 *
 * 纯函数：入参齐全就输出，不读全局、不猜默认值。缺哪项就写「未知」，
 * 而不是省略——排障时「这一项没采到」本身就是信息。
 *
 * @param {object} report
 * @param {number} [report.at] 生成时刻
 * @param {{ js?: string|null, css?: string|null }} [report.assets] 本页已加载的前端资源
 * @param {{ js?: string|null, css?: string|null }} [report.publishedAssets] 服务器清单里的资源
 * @param {{ name?: string|null, code?: number|null }} [report.shell] 壳版本
 * @param {string|null} [report.session] 当前会话 id
 * @param {string|null} [report.agent] 当前 agent id
 * @param {boolean|null} [report.ws] WS 是否已连接
 * @param {number|null} [report.resumes] 最近一次回前台补拉的累计次数
 * @param {{ acked?: boolean|null, round?: number|null }} [report.bridge] 桥握手
 * @param {{ at: number, type: string }[]} [report.events]
 * @param {{ at: number, method: string, path: string, status: number|null, kind: string }[]} [report.failures]
 */
export function formatDiagnostics(report = /** @type {any} */ ({})) {
  const lines = [];
  const assets = report.assets || {};
  const publishedAssets = report.publishedAssets || {};
  const shell = report.shell || {};
  const bridge = report.bridge || {};
  const events = Array.isArray(report.events) ? report.events : [];
  const failures = Array.isArray(report.failures) ? report.failures : [];

  lines.push('Hana Mobile 诊断信息');
  lines.push(`生成时间：${formatClock(report.at)}`);
  lines.push('');
  lines.push('[版本]');
  lines.push(`本页资源：js=${assets.js || '未知'} / css=${assets.css || '未知'}`);
  lines.push(`服务器资源：js=${publishedAssets.js || '未知'} / css=${publishedAssets.css || '未知'}`);
  // 四项全齐才敢下结论：只有 JS 一致不能断定版本一致；缺一项就是未知。
  const sameVersion = assets.js && assets.css && publishedAssets.js && publishedAssets.css
    ? (assets.js === publishedAssets.js && assets.css === publishedAssets.css ? '一致' : '不同')
    : '未知';
  lines.push(`版本一致性：${sameVersion}`);
  const shellText = shell.name
    ? `${shell.name}${Number.isFinite(shell.code) ? `（versionCode ${shell.code}）` : ''}`
    : '未知（未连壳或壳版本较旧）';
  lines.push(`壳版本：${shellText}`);
  lines.push('');
  lines.push('[连接]');
  lines.push(`会话：${report.session || '无'}`);
  lines.push(`助手：${report.agent || '无'}`);
  lines.push(`WebSocket：${report.ws === true ? '已连接' : report.ws === false ? '未连接' : '未知'}`);
  const acked = bridge.acked;
  const bridgeText = acked === true
    ? `已握手${Number.isFinite(bridge.round) ? `（第 ${bridge.round} 轮）` : ''}`
    : acked === false ? '未握手' : '未知（不在壳内）';
  lines.push(`原生桥：${bridgeText}`);
  lines.push(`最近一次回前台补拉：${Number.isFinite(report.resumes) ? `${report.resumes} 次` : '未知'}`);
  lines.push('');

  const folded = foldAdjacentEvents(events);
  lines.push(`[最近事件] ${events.length} 条 → ${folded.length} 组（只记类型，相邻同类已折叠，最新在上）`);
  if (!folded.length) lines.push('（无）');
  for (let i = folded.length - 1; i >= 0; i -= 1) {
    const e = folded[i];
    lines.push(`${formatClock(e.at)}  ${e.type}${e.count > 1 ? ` ×${e.count}` : ''}`);
  }
  lines.push('');

  lines.push(`[请求失败] ${failures.length} 条（只记路径与状态，最新在上）`);
  if (!failures.length) lines.push('（无）');
  for (let i = failures.length - 1; i >= 0; i -= 1) {
    const f = failures[i];
    const label = FAILURE_LABEL[f.kind] || f.kind;
    const statusText = f.status ? ` ${f.status}` : '';
    lines.push(`${formatClock(f.at)}  ${f.method} ${f.path}  ${label}${statusText}`);
  }

  lines.push('');
  lines.push('说明：不含消息正文与凭据，路径已去掉查询参数；仅在内存中保留，刷新即清空。');
  return lines.join('\n');
}
