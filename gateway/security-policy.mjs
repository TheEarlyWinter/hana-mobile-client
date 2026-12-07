/* 网关边界策略：只放纯函数，便于回归测试，不读取任何宿主凭据。 */

import fs from 'node:fs';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const DROP_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-auth-token',
  'x-access-token',
  'x-api-key',
  'api-key',
  'forwarded',
  'x-forwarded',
  'x-real-ip',
  'x-client-ip',
  'x-cluster-client-ip',
  'x-http-method-override',
  'x-method-override',
  'x-original-url',
  'x-rewrite-url',
]);

const ORIGIN_MAX_LENGTH = 255;

/**
 * 单项允许源校验：一个字符串只能是恰好一个 Origin（scheme://host[:port]）。
 *
 * 为什么连逗号都要拒绝：配置里的一项会变成会话里的一段文本，而下游按逗号拆成多个源。
 * 放行逗号就等于让“一项配置”偷偷变成“多个源”，写错一项就把别人的域名放行了。
 * 反斜杠也拒绝：`new URL` 对特殊协议会把 `\\` 当成 `/`，先挡在同一条判定里更省事。
 *
 * 返回 { ok: true, origin } 或 { ok: false, reason }；reason 只用于诊断，不含输入原文。
 */
export function validateAllowedOrigin(value) {
  if (typeof value !== 'string') return { ok: false, reason: 'not_a_string' };
  const text = value.trim();
  if (!text) return { ok: false, reason: 'empty' };
  if (text.length > ORIGIN_MAX_LENGTH) return { ok: false, reason: 'too_long' };
  if (text.includes(',')) return { ok: false, reason: 'comma' };
  if (/[\s\u0000-\u001f\u007f]/.test(text)) return { ok: false, reason: 'whitespace' };
  if (text.includes('\\')) return { ok: false, reason: 'backslash' };

  let url;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reason: 'relative' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, reason: 'scheme' };
  if (!url.hostname) return { ok: false, reason: 'host' };
  if (url.username || url.password) return { ok: false, reason: 'userinfo' };
  if (url.search) return { ok: false, reason: 'query' };
  if (url.hash) return { ok: false, reason: 'fragment' };
  if (url.pathname !== '/') return { ok: false, reason: 'path' };
  return { ok: true, origin: `${url.protocol}//${url.host}`.toLowerCase() };
}

function normalizeOrigin(value) {
  const result = validateAllowedOrigin(value);
  return result.ok ? result.origin : null;
}

/** 写请求：只把 GET / HEAD / OPTIONS 当只读，其余一律要求同源 Origin。 */
export function isWriteMethod(method) {
  return !SAFE_METHODS.has(String(method || '').toUpperCase());
}

/** 默认回环判定：localhost、127/8、::1。 */
export function isLoopbackHost(host) {
  const raw = String(host || '').trim().toLowerCase();
  const h = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (!h) return false;
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  if (h.startsWith('::ffff:')) return isLoopbackHost(h.slice('::ffff:'.length));
  if (net.isIP(h) === 4) return h.startsWith('127.');
  return false;
}

/**
 * 明文绑定策略：loopback 或 TLS 可以直接；非 loopback + 明文必须显式 opt-in。
 * 返回 insecureLan 让启动日志打印明文风险。
 */
export function evaluateBindPolicy({ host, tls = false, allowInsecureLan = false } = {}) {
  if (isLoopbackHost(host)) return { ok: true, insecureLan: false };
  if (tls) return { ok: true, insecureLan: false };
  if (allowInsecureLan === true) return { ok: true, insecureLan: true };
  return { ok: false, insecureLan: false };
}

/**
 * 解析显式允许源列表（逗号分隔的多项，每一项都必须是单个 Origin）。
 *
 * strict=false：非法项丢弃，不把坏配置当成放行（老行为）。
 * strict=true ：非法项直接抛错——启动脚本要的是“配错就起不来”，而不是“悄悄少一条”。
 */
export function parseAllowedOrigins(raw = '', { strict = false } = {}) {
  const out = new Set();
  for (const item of String(raw ?? '').split(',')) {
    const text = item.trim();
    if (!text) continue;
    const result = validateAllowedOrigin(text);
    if (result.ok) {
      out.add(result.origin);
      continue;
    }
    if (!strict) continue;
    const err = new Error(`invalid allowed origin (${result.reason})`);
    err.reason = result.reason;
    throw err;
  }
  return out;
}

/**
 * HTTP 写请求 / WebSocket 握手源校验：
 * - 缺省、空、null、带路径/userinfo 的 Origin 一律拒绝；
 * - 同源要求 scheme 与网关实际 scheme 一致，host 与本次请求 Host 一致；
 * - 或命中显式允许源列表；
 * - 不读取 X-Forwarded-Proto。
 */
export function isAllowedOrigin({ origin, host, scheme, allowedOrigins = new Set() } = {}) {
  if (typeof origin !== 'string' || !origin.trim() || origin.trim().toLowerCase() === 'null') return false;
  if (typeof host !== 'string' || !host.trim()) return false;

  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  if (allowedOrigins instanceof Set && allowedOrigins.has(normalized)) return true;

  const proto = String(scheme || '').toLowerCase();
  if (proto !== 'http' && proto !== 'https') return false;
  const expected = normalizeOrigin(`${proto}://${host}`);
  return Boolean(expected) && normalized === expected;
}

/**
 * 转发到上游前的头清理：
 * - 不把客户端 Authorization 变成上游凭据；
 * - 不把客户端伪造的转发/本机信任头带进上游；
 * - Cookie 保留，移动端只靠 Cookie 授权；
 * - Host 由调用方最后覆盖。
 */
export function sanitizeUpstreamHeaders(headers = {}) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!name || value === undefined) continue;
    const lower = name.toLowerCase();
    if (DROP_HEADERS.has(lower)) continue;
    if (lower.includes('forwarded')) continue;
    if (lower.startsWith('x-hana-') || lower === 'x-hana') continue;
    out[lower] = value;
  }
  delete out.host;
  return out;
}

/** 标准 hop-by-hop 头：只对单跳连接有意义，不能跨代理转发。 */
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/**
 * 剥离 hop-by-hop 头，连同 `Connection: xxx, yyy` 里点名的字段一起剥。
 *
 * WS 升级必需的 connection/upgrade 用 keepUpgrade 显式保留（代理普通 HTTP 用不到）。
 * 只删“描述本跳连接”的头，正文长度/类型/缓存类头一律不动。
 */
export function stripHopByHopHeaders(headers = {}, { keepUpgrade = false } = {}) {
  const listed = new Set();
  for (const [name, value] of Object.entries(headers)) {
    if (!name || name.toLowerCase() !== 'connection' || typeof value !== 'string') continue;
    for (const token of value.split(',')) {
      const field = token.trim().toLowerCase();
      if (field) listed.add(field);
    }
  }

  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!name || value === undefined) continue;
    const lower = name.toLowerCase();
    const upgradeField = lower === 'connection' || lower === 'upgrade';
    // 升级握手时 connection/upgrade 必须原样带到上游（包括 Connection 里点名的 upgrade）
    if (keepUpgrade && upgradeField) {
      out[lower] = value;
      continue;
    }
    if (listed.has(lower)) continue;
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    out[lower] = value;
  }
  return out;
}

function pathnameOf(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) return null;
  try {
    return new URL(rawUrl, 'http://localhost').pathname;
  } catch {
    return null;
  }
}

/**
 * 逐层解码后的 pathname + 解码是否可信：`{ pathname, untrusted }`。
 *
 * 三种情况必须分开（调用方据此决定是「正常判定」还是「失败关闭」）：
 * 1. 原始路径没有 `%`：根本不需要解码，pathname = 原文，untrusted = false；
 * 2. 能完整解码（≤5 层，解码后不再含 `%`）：pathname = 解到底的结果，untrusted = false；
 * 3. 解不干净（超过层数仍在变 / 请求本身不是合法 percent-encoding）：
 *    pathname = null，untrusted = true，由调用方按受保护路径处理。
 *
 * 为什么第 3 种不能返回半解结果、也不能让调用方当成「不是受保护路径」：半解字符串既不是
 * 原文也不是真路径，拿去比白名单就是失败放行；而「解不开就算无关」等于让 6 层以上编码的
 * 受保护路径（`/api/workspace/con%74ent` 再套几层）从精确命中与别名两条判定里同时溜过去。
 *
 * 为什么要解码：`new URL().pathname` 不会把 `%74` 变成 `t`，而上游（以及大多数
 * 服务端路由）会。只比原始路径就会漏掉 `/api/workspace/con%74ent` 这种“同一条路由的
 * 编码写法”，而安全相关的精确匹配（强制下载、logout 撤销）都是按字面路径判的。
 */
function resolvePathname(rawUrl) {
  const raw = pathnameOf(rawUrl);
  // 不是 origin-form 路径：本模块不判定它，交给上游/上层照常处理
  if (raw === null) return { pathname: null, untrusted: false };
  // 情况 1：没有百分号，解码是恒等变换，不必进循环
  if (!raw.includes('%')) return { pathname: raw, untrusted: false };
  let current = raw;
  for (let depth = 0; depth < 5; depth += 1) {
    let next;
    try {
      next = decodeURIComponent(current);
    } catch {
      // 顶层就解不开 = 请求本身不是合法 percent-encoding：网关和上游都无从判定，失败关闭。
      // 而解码结果里剩下的孤立 `%` 是客户端把字面百分号写成了 `%25`（如 `50%25.txt`），
      // 不是更深一层编码：这种串再解多少次都只含字面 `%`，不可能等于受保护路径（那些都不含 `%`），
      // 所以按「完整解码」处理，避免误杀文件名带百分号的正常请求。
      if (depth === 0) return { pathname: null, untrusted: true };
      return { pathname: current, untrusted: false };
    }
    if (next === current) return { pathname: current, untrusted: false };
    current = next;
  }
  // 刚好 5 层解到底：此时已不含 `%`，再解是恒等变换，可以正常判定
  if (!current.includes('%')) return { pathname: current, untrusted: false };
  return { pathname: null, untrusted: true };
}

/**
 * 逐层解码后的规范化 pathname（最多 5 层，抵双重/三层编码）；解不开返回 null。
 *
 * 只保留「拿到路径」这一面；「解码是否可信」由 resolvePathname 的 untrusted 表示，
 * 附加约束的判定必须用那一份，不能把这里的 null 当成「与受保护路径无关」。
 */
export function decodedPathname(rawUrl) {
  return resolvePathname(rawUrl).pathname;
}

/**
 * 精确路径比较用的归一化：去掉尾部 `/`（根路径本身保留）。
 *
 * 上游路由框架（Express 默认 strict routing: false）把 `/a/b/` 与 `/a/b` 当同一条路由，
 * 这里按字面比较就会漏掉「同一条路由的另一种写法」——而那正是网关附加了约束的那条
 * （强制下载、logout 撤销令牌、编码别名拒绝），所以这三处必须容忍尾部斜杠。
 * 只用于附加约束，不用于授予权限的匹配：isOwnerSessionCreatePath / isCreateSessionPath /
 * isWsPath 保持严格字面比较，尾部斜杠版本不得因此获得 owner bearer 或升级连接。
 */
function withoutTrailingSlash(value) {
  if (typeof value !== 'string' || value.length <= 1) return value;
  return value.replace(/\/+$/, '') || '/';
}

/** 实时通话中继的精确路径：多一个字符都不行（`/ws/call/`、`/ws/call/extra` 都不算）。 */
const CALL_WS_PATH = '/ws/call';

/**
 * WS 只放行两条精确路径：`/ws`（会话）与 `/ws/call`（实时通话中继），query 可以。
 *
 * 这里的比较必须保持严格字面：尾部斜杠、更深的子路径与百分号编码别名
 * （`/ws%2fcall`）都不得借同一条规则拿到升级连接——上游会按同一条路由处理，
 * 网关却认不出来，那一侧的鉴权与中继约束就全部落空。
 */
export function isWsPath(rawUrl) {
  const pathname = pathnameOf(rawUrl);
  return pathname === '/ws' || pathname === CALL_WS_PATH;
}

/**
 * 是不是实时通话中继（`/ws/call`）。
 *
 * 单独拿出来是因为这条路径要额外收窄：不挂会话帧嗅探（每秒几十帧 Base64 音频，
 * 本来也没有轮次帧）、帧正文永不落盘、升级后关 Nagle。
 */
export function isCallWsPath(rawUrl) {
  return pathnameOf(rawUrl) === CALL_WS_PATH;
}

/** 新建会话路径：可先做 Cookie 会话检查，但检查通过也不能提权。 */
export function isCreateSessionPath(rawUrl) {
  const pathname = pathnameOf(rawUrl);
  return pathname === '/api/sessions/new' || pathname === '/api/sessions/new-detached';
}

/**
 * 只匹配真正的 POST /api/sessions/new。
 * 绝不匹配 new-detached；owner bearer 只能用于这一个精确路径。
 */
export const OWNER_SESSION_CREATE_PATH = '/api/sessions/new';

export function isOwnerSessionCreatePath(rawUrl) {
  return pathnameOf(rawUrl) === OWNER_SESSION_CREATE_PATH;
}

/** 实际 logout 路径；仅在证据明确时用于撤销卡片令牌。 */
export function isLogoutPath(rawUrl) {
  return withoutTrailingSlash(pathnameOf(rawUrl)) === '/api/web-auth/logout';
}

const WEB_AUTH_PATHS = new Set([
  '/api/web-auth/session',
  '/api/web-auth/login',
  '/api/web-auth/logout',
]);

/** 网关接管的登录/登出/会话查询路径（均容忍尾部斜杠，但拒收编码别名）。 */
export function isWebAuthPath(rawUrl) {
  return WEB_AUTH_PATHS.has(withoutTrailingSlash(pathnameOf(rawUrl)));
}

/** 工作区内容读取路由（四个宿主别名）：必须强制下载，不能按扩展名 inline 渲染。 */
const WORKSPACE_CONTENT_PATHS = new Set([
  '/api/mobile/workspace/content',
  '/api/workspace/content',
  '/api/mobile/workbench/content',
  '/api/workbench/content',
]);

export function isWorkspaceContentPath(rawUrl) {
  const { pathname, untrusted } = resolvePathname(rawUrl);
  // 解码不可信：无法证明它不是工作区下载路由，按受保护处理（强制下载 + 拦 3xx），
  // 这只会多加强制下载约束，不会因此拒绝一个本来能用的路由。
  if (untrusted) return true;
  return pathname !== null && WORKSPACE_CONTENT_PATHS.has(withoutTrailingSlash(pathname));
}

/**
 * 网关自己附加了约束的精确路径：一旦用百分号编码别名命中这些路径，
 * 那套约束就会被绕过（强制下载头、logout 撤销令牌、owner 代办边界……）。
 */
/**
 * 闲聊主动发附件走的上传路径：二进制流可能持续很久，keep-alive 期间没有响应字节，
 * 必须和 /api/upload-blob 一样拿上传超时，否则大文件传到一半就被 60s idle 掐断。
 */
const SESSION_FILE_UPLOAD_PATH = '/api/session-files/upload';

const PROTECTED_EXACT_PATHS = new Set([
  ...WORKSPACE_CONTENT_PATHS,
  '/api/web-auth/session',
  '/api/web-auth/login',
  '/api/web-auth/logout',
  '/api/sessions/new',
  '/api/sessions/new-detached',
  '/api/card-host/tools/invoke',
  '/api/upload-blob',
  SESSION_FILE_UPLOAD_PATH,
]);

/**
 * 原始路径带 percent-encoding、解码后却落在受保护精确路径上 —— 编码别名。
 * 这类请求一律拒绝：上游会把它当成同一条路由，网关却认不出来。
 *
 * 解码不可信（超层数 / 请求本身不是合法编码）同样返回 true：那种情况下网关无法证明
 * 它“不是”受保护路径，而上游自己会解，放行就是把判定权交给对方。
 */
export function isEncodedAliasOfProtectedPath(rawUrl) {
  const raw = pathnameOf(rawUrl);
  if (typeof raw !== 'string' || !raw.includes('%')) return false;
  const { pathname, untrusted } = resolvePathname(rawUrl);
  // 解不干净（超层数 / 非法编码）：上游会自己去解，网关不能替它担保这不是受保护路径，
  // 所以按编码别名一律拒绝，而不是放行。
  if (untrusted) return true;
  return pathname !== null && PROTECTED_EXACT_PATHS.has(withoutTrailingSlash(pathname));
}

/** card-host 工具调用需要等待宿主第二道确认 + 工具执行，单独放宽 idle timeout。 */
const CARD_HOST_TOOL_INVOKE_PATH = '/api/card-host/tools/invoke';
const UPLOAD_BLOB_PATH = '/api/upload-blob';

export function isCardHostToolInvokePath(rawUrl) {
  return pathnameOf(rawUrl) === CARD_HOST_TOOL_INVOKE_PATH;
}

export function isUploadBlobPath(rawUrl) {
  const p = pathnameOf(rawUrl);
  return typeof p === 'string' && withoutTrailingSlash(p) === UPLOAD_BLOB_PATH;
}

/** 闲聊附件上传走上传级超时；只看精确路径，不接受相邻路径借用。 */
export function isSessionFileUploadPath(rawUrl) {
  const p = pathnameOf(rawUrl);
  return typeof p === 'string' && withoutTrailingSlash(p) === SESSION_FILE_UPLOAD_PATH;
}

/**
 * 只按精确路径选择上游 idle timeout；不接受调用方用其他路径借走长超时。
 * 默认值只作为策略参数，测试可注入短值。
 */
export function upstreamIdleTimeoutFor(rawUrl, { defaultMs = 60_000, toolInvokeMs = 160_000, uploadMs = 300_000 } = {}) {
  const tool = isCardHostToolInvokePath(rawUrl);
  const upload = !tool && (isUploadBlobPath(rawUrl) || isSessionFileUploadPath(rawUrl));
  const selected = Number(tool ? toolInvokeMs : (upload ? uploadMs : defaultMs));
  if (Number.isFinite(selected) && selected > 0) return selected;
  return tool ? 160_000 : (upload ? 300_000 : 60_000);
}

/**
 * 在 HTTPS 网关终止 TLS 时，上游 HTTP web-auth 签发的 Set-Cookie 不一定带 Secure。
 * 逐条保留原值并补 Secure；已有该属性（大小写不敏感）不重复；数组不按逗号拆分。
 */
export function secureSetCookieHeaders(setCookie, { secure = false } = {}) {
  if (!secure || setCookie == null) return setCookie;
  const secureOne = (value) => {
    if (typeof value !== 'string' || !value) return value;
    const hasSecure = value
      .split(';')
      .slice(1)
      .some((part) => part.trim().split('=')[0].trim().toLowerCase() === 'secure');
    if (hasSecure) return value;
    return `${value.replace(/;\s*$/, '')}; Secure`;
  };
  return Array.isArray(setCookie) ? setCookie.map(secureOne) : secureOne(setCookie);
}

/* ------------------------------------------------------------------ */
/* 本地认证模式下的严格 API 路由 + 方法白名单                          */
/* ------------------------------------------------------------------ */

const API_READ = Object.freeze(['GET', 'HEAD']);
const API_READ_POST = Object.freeze(['GET', 'HEAD', 'POST']);
const API_POST = Object.freeze(['POST']);
const API_PREF_CRUD = Object.freeze(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);

const MOBILE_EXACT_API_ROUTES = new Map([
  // Bootstrap / Avatars
  ['/api/mobile/bootstrap', API_READ],
  ['/api/mobile/avatars', API_READ],
  ['/api/avatar/user', API_READ],

  // Sessions
  ['/api/sessions', API_READ],
  ['/api/sessions/messages', API_READ],
  ['/api/sessions/search', API_READ],
  ['/api/sessions/archived', API_READ],
  ['/api/sessions/agent-activities', API_READ],
  ['/api/sessions/background-tasks', API_READ],
  ['/api/sessions/new', API_POST],
  ['/api/sessions/new-detached', API_POST],
  ['/api/sessions/rename', API_POST],
  ['/api/sessions/pin', API_POST],
  // 1.6.30-beta 会话色标：只给 POST（手机端不做拖拽改置顶序，pin-order 刻意不放行）
  ['/api/sessions/color-tag', API_POST],
  ['/api/sessions/archive', API_POST],
  ['/api/sessions/restore', API_POST],
  ['/api/sessions/archived/delete', API_POST],
  ['/api/sessions/turns/retry', API_POST],
  ['/api/sessions/latest-user-message/replay', API_POST],
  ['/api/sessions/sub-conversations', API_READ],
  ['/api/sessions/sub-conversation', API_POST],
  ['/api/sessions/fork', API_POST],

  // Session controls & approvals
  ['/api/session-thinking-level', API_READ_POST],
  ['/api/session-permission-mode', API_READ_POST],
  ['/api/session-service-tier', API_READ_POST],
  ['/api/session-config-options', API_READ_POST],
  ['/api/plan-mode', API_READ_POST],
  ['/api/mcp/session-permissions', API_POST],
  ['/api/pending-decisions', API_READ],

  // Models / Providers / Skills / Commands / Preferences
  ['/api/models', API_READ],
  ['/api/models/set', API_POST],
  ['/api/models/switch', API_POST],
  ['/api/model-catalog/refresh', API_POST],
  ['/api/providers/summary', API_READ],
  ['/api/providers/test', API_POST],
  ['/api/skills', API_READ],
  ['/api/commands', API_READ],
  ['/api/preferences/chat-ui', API_PREF_CRUD],
  ['/api/preferences/model-favorites', API_PREF_CRUD],
  ['/api/preferences/session-permission-default', API_PREF_CRUD],

  // Governance & Media
  ['/api/approval-rules', API_READ_POST],
  ['/api/permissions', API_READ],
  ['/api/approval-audit', API_READ],
  ['/api/media/tasks', API_READ],

  // Workspace / Code / Resources / Uploads (注：/api/upload 刻意不放行)
  ['/api/studio/workspaces', API_READ],
  ['/api/workspace/files', API_READ],
  ['/api/workspace/search', API_READ],
  ['/api/workspace/content', API_READ],
  ['/api/workspace/upload', API_POST],
  ['/api/workspace/actions', API_POST],
  ['/api/mobile/workspace/files', API_READ],
  ['/api/mobile/workspace/search', API_READ],
  ['/api/mobile/workspace/content-chunk', API_READ],
  ['/api/mobile/workspace/content', API_READ],
  ['/api/mobile/workspace/upload', API_POST],
  ['/api/mobile/workspace/actions', API_POST],
  ['/api/session-files/content', API_READ],
  ['/api/session-files/upload', API_POST],
  ['/api/upload-blob', API_POST],
  ['/api/code/branches', API_READ],
  ['/api/code/worktrees', API_READ],
  ['/api/code/status', API_READ],
  ['/api/code/changes', API_READ],
  ['/api/code/diff', API_READ],

  // Casual & Feed & Desk & Card Host
  ['/api/casual/stickers', API_READ],
  ['/api/casual/call-capability', API_READ],
  ['/api/feed/slate', API_READ],
  ['/api/feed/signals', API_POST],
  ['/api/feed/send/prepare', API_POST],
  ['/api/desk/activities', API_READ],
  ['/api/desk/cron', API_READ],
  ['/api/card-host/state/get', API_READ_POST],
  ['/api/card-host/data/read', API_READ_POST],
  ['/api/card-host/state/set', API_POST],
  ['/api/card-host/tools/invoke', API_POST],
  ['/api/card-host/events/prepare', API_POST],
  ['/api/card-host/events/emit', API_POST],
  ['/api/card-host/events/track', API_POST],
]);

const ID_64_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ID_64_COLON_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const ID_128_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ID_256_RE = /^[A-Za-z0-9._-]{1,256}$/;
/** 通话卡片 id：对齐 1.6.20-beta 服务端 160 字符上限（`:` 要留着，宿主会带命名空间前缀）。 */
const CALL_CARD_ID_RE = /^[A-Za-z0-9._:-]{1,160}$/;
const SAFE_SEGMENT_RE = /^[^\\\0\u0000-\u001f\u007f%]{1,256}$/;

function isSafeToken(value, pattern) {
  return (
    typeof value === 'string' &&
    value !== '.' &&
    value !== '..' &&
    pattern.test(value)
  );
}

function allowMethod(allowedList, method) {
  return Array.isArray(allowedList) && allowedList.includes(method);
}

/**
 * 本地认证模式下，网关会把请求替换成满权限 loopback_token 再转发给上游，
 * 因此必须在进代理前严格校验 HTTP 方法与路由，拒绝一切桌面端管理/中继/扩展接口与路径穿越。
 *
 * @param {string} method
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isAllowedMobileApiRoute(method, rawUrl) {
  const upperMethod = String(method || '').toUpperCase();
  if (!upperMethod || !API_PREF_CRUD.includes(upperMethod)) return false;
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) return false;
  if (/[\u0000-\u001f\u007f\\]/.test(rawUrl)) return false;

  // 注意：必须在 new URL(...) 规范化之前检查原始路径文本，否则 `/api/cards/c1/%2e%2e/studios`
  // 会被 URL 解析器静默折叠成 `/api/cards/studios` 从而绕过目录穿越检测。
  const rawPath = rawUrl.split('?')[0].split('#')[0];
  if (
    !rawPath ||
    rawPath.includes('..') ||
    /(?:^|\/)\.\.?(?:\/|$)/.test(rawPath) ||
    /%2[ef]|%5c/i.test(rawPath)
  ) {
    return false;
  }

  let decodedPath = rawPath;
  if (decodedPath.includes('%')) {
    for (let depth = 0; depth < 5; depth += 1) {
      let next;
      try {
        next = decodeURIComponent(decodedPath);
      } catch {
        if (depth === 0) return false;
        break;
      }
      if (next === decodedPath) break;
      decodedPath = next;
      if (/[\u0000-\u001f\u007f\\]/.test(decodedPath) || /(?:^|\/)\.\.?(?:\/|$)/.test(decodedPath)) {
        return false;
      }
    }
  }

  const rawPathname = pathnameOf(rawUrl);
  if (!rawPathname || rawPathname.includes('..') || /%2[ef]|%5c/i.test(rawPathname)) {
    return false;
  }

  const { pathname, untrusted } = resolvePathname(rawUrl);
  if (untrusted || !pathname || !pathname.startsWith('/api/')) return false;
  if (/[\u0000-\u001f\u007f\\]/.test(pathname)) return false;

  const normalized = withoutTrailingSlash(pathname);
  if (!normalized.startsWith('/api/')) return false;

  const exactMethods = MOBILE_EXACT_API_ROUTES.get(normalized);
  if (exactMethods) return allowMethod(exactMethods, upperMethod);

  const segments = normalized.slice('/api/'.length).split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || !SAFE_SEGMENT_RE.test(seg)) {
      return false;
    }
  }

  // /api/avatar/:role
  if (segments.length === 2 && segments[0] === 'avatar') {
    return isSafeToken(segments[1], ID_64_RE) && allowMethod(API_READ, upperMethod);
  }
  // /api/agents/:id/avatar
  if (segments.length === 3 && segments[0] === 'agents' && segments[2] === 'avatar') {
    return isSafeToken(segments[1], ID_64_COLON_RE) && allowMethod(API_READ, upperMethod);
  }
  // /api/confirm/:confirmId
  if (segments.length === 2 && segments[0] === 'confirm') {
    return isSafeToken(segments[1], ID_128_RE) && allowMethod(API_READ_POST, upperMethod);
  }
  // /api/pending-decisions/:kind/:id/answer
  if (segments.length === 4 && segments[0] === 'pending-decisions' && segments[3] === 'answer') {
    return isSafeToken(segments[1], ID_128_RE) && isSafeToken(segments[2], ID_128_RE) && upperMethod === 'POST';
  }
  // /api/node-operation-approvals/:confirmId
  if (segments.length === 2 && segments[0] === 'node-operation-approvals') {
    return isSafeToken(segments[1], ID_128_RE) && upperMethod === 'POST';
  }
  // /api/approval-rules/:id
  if (segments.length === 2 && segments[0] === 'approval-rules') {
    return isSafeToken(segments[1], ID_128_RE) && allowMethod(['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'], upperMethod);
  }
  // /api/permissions/:id
  if (segments.length === 2 && segments[0] === 'permissions') {
    return isSafeToken(segments[1], ID_128_RE) && allowMethod(['POST', 'DELETE'], upperMethod);
  }
  // /api/media/tasks/:id and :id/retry | :id/cancel
  if (segments[0] === 'media' && segments[1] === 'tasks') {
    if (segments.length === 3) {
      return isSafeToken(segments[2], ID_128_RE) && allowMethod(['GET', 'HEAD', 'POST', 'DELETE'], upperMethod);
    }
    if (segments.length === 4 && (segments[3] === 'retry' || segments[3] === 'cancel')) {
      return isSafeToken(segments[2], ID_128_RE) && upperMethod === 'POST';
    }
    return false;
  }
  // /api/media/generated/:id
  if (segments.length === 3 && segments[0] === 'media' && segments[1] === 'generated') {
    return isSafeToken(segments[2], /^[A-Za-z0-9._:-]{1,256}$/) && allowMethod(API_READ, upperMethod);
  }
  // /api/resources/:id and /api/resources/:id/content
  if (segments[0] === 'resources') {
    if (segments.length === 2) {
      return isSafeToken(segments[1], ID_128_RE) && allowMethod(API_READ, upperMethod);
    }
    if (segments.length === 3 && segments[2] === 'content') {
      return isSafeToken(segments[1], ID_128_RE) && allowMethod(API_READ, upperMethod);
    }
    return false;
  }
  // /api/casual/stickers/file/:pack/:file（1.6+ 贴纸文件）、/api/casual/stickers/:pack/:file 与 /api/casual/:agentId/...
  if (segments[0] === 'casual') {
    if (segments[1] === 'stickers') {
      if (segments.length === 4) {
        return isSafeToken(segments[2], ID_128_RE) && isSafeToken(segments[3], ID_256_RE) && allowMethod(API_READ, upperMethod);
      }
      if (segments.length >= 5 && segments.length <= 6 && segments[2] === 'file') {
        const packOk = isSafeToken(segments[3], ID_128_RE);
        const filePartsOk = segments.slice(4).every((part) => isSafeToken(part, ID_256_RE));
        return packOk && filePartsOk && allowMethod(API_READ, upperMethod);
      }
      return false;
    }
    // POST /api/casual/:agentId/call-cards/:cardId/save：实时通话产生的卡片落盘。
    // 只给 POST；agentId 与 cardId 都是字面 token（`%`、斜杠与 `..` 在更前面已被拒）。
    if (segments.length === 5 && segments[2] === 'call-cards' && segments[4] === 'save') {
      return (
        isSafeToken(segments[1], ID_128_RE) &&
        isSafeToken(segments[3], CALL_CARD_ID_RE) &&
        upperMethod === 'POST'
      );
    }
    if (segments.length === 3 && isSafeToken(segments[1], ID_128_RE)) {
      if (segments[2] === 'summary' || segments[2] === 'entries' || segments[2] === 'style') {
        return allowMethod(API_READ, upperMethod);
      }
      if (segments[2] === 'messages' || segments[2] === 'read' || segments[2] === 'attachment-session') {
        return upperMethod === 'POST';
      }
    }
    // GET /api/casual/:agentId/previews/:entryId/:index：闲聊附件的缩略预览。
    // 只有读；index 是非负十进制且不允许前导零（`01`、`-1`、`1.0` 一律不放）。
    if (segments.length === 5 && segments[2] === 'previews') {
      return (
        isSafeToken(segments[1], ID_128_RE) &&
        isSafeToken(segments[3], ID_128_RE) &&
        /^(?:0|[1-9]\d*)$/.test(segments[4]) &&
        allowMethod(API_READ, upperMethod)
      );
    }
    return false;
  }
  // /api/feed/items/:id and /api/feed/items/:id/:action
  if (segments[0] === 'feed' && segments[1] === 'items') {
    if (segments.length === 3) {
      return isSafeToken(segments[2], ID_128_RE) && allowMethod(API_PREF_CRUD, upperMethod);
    }
    if (segments.length === 4) {
      return isSafeToken(segments[2], ID_128_RE) && isSafeToken(segments[3], ID_64_RE) && allowMethod(API_PREF_CRUD, upperMethod);
    }
    return false;
  }
  // /api/cards/:id and /api/cards/:id/<subpath>
  if (segments[0] === 'cards' && segments.length >= 2) {
    return isSafeToken(segments[1], ID_128_RE) && allowMethod(API_READ, upperMethod);
  }
  // /api/desk/activities/:id/session and :id/promote
  if (segments.length === 4 && segments[0] === 'desk' && segments[1] === 'activities') {
    if (!isSafeToken(segments[2], ID_256_RE)) return false;
    if (segments[3] === 'session') return allowMethod(API_READ, upperMethod);
    if (segments[3] === 'promote') return upperMethod === 'POST';
    return false;
  }

  return false;
}

const MOBILE_TO_UPSTREAM_API_PATH = new Map([
  ['/api/mobile/workspace/files', '/api/workspace/files'],
  ['/api/mobile/workspace/search', '/api/workspace/search'],
  ['/api/mobile/workspace/content', '/api/workspace/content'],
  ['/api/mobile/workspace/upload', '/api/workspace/upload'],
  ['/api/mobile/workspace/actions', '/api/workspace/actions'],
]);

/**
 * 适配 1.6.2-beta：保留给已装机 APK（MainActivity.isWorkspaceContentUrl 固定校验
 * /api/mobile/workspace/content）及前端缓存请求的兼容路径，反代给上游前统一改写为
 * 官方 1.6.x 的 `/api/workspace/*`（原样保留 query）。
 *
 * @param {string} rawUrl
 * @returns {string}
 */
export function rewriteUpstreamApiPath(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) return rawUrl;
  const qIndex = rawUrl.indexOf('?');
  const rawPath = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
  const query = qIndex === -1 ? '' : rawUrl.slice(qIndex);
  const normalized = withoutTrailingSlash(pathnameOf(rawPath));
  if (!normalized) return rawUrl;
  const target = MOBILE_TO_UPSTREAM_API_PATH.get(normalized);
  return target ? `${target}${query}` : rawUrl;
}

/* ------------------------------------------------------------------ */
/* CLI：给 start.ps1 / 运维脚本复用同一份 Origin 校验                    */
/* ------------------------------------------------------------------ */
/**
 * PowerShell 里再写一份正则，迟早会和这里的判定漂移（一边放行一边拒绝最危险），
 * 所以 start.ps1 直接把每一项交给这里：
 *   node gateway/security-policy.mjs --check-origins   （stdin 一行一项）
 * 退出码 0 + stdout 输出逗号分隔的规范化列表；失败输出原因到 stderr，退出码 2。
 */
function runCli(argv) {
  if (argv.includes('--check-origins')) {
    // stdin 没人喂就必须立刻退出：否则 readFileSync(0) 会挂在控制台输入上，
    // 在 Windows 上表现为一个永远不关的黑色 node 窗口，而且没有超时。
    if (process.stdin.isTTY) {
      process.stderr.write('usage: node security-policy.mjs --check-origins < origins.txt\n');
      process.exitCode = 64;
      return;
    }
    const guard = setTimeout(() => {
      process.stderr.write('error: --check-origins 等 stdin 超时（上游没有关管道）\n');
      process.exit(64);
    }, 10_000);
    if (typeof guard.unref === 'function') guard.unref();
    const raw = fs.readFileSync(0, 'utf8');
    clearTimeout(guard);
    const okOrigins = [];
    const problems = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const result = validateAllowedOrigin(line);
      if (result.ok) okOrigins.push(result.origin);
      else problems.push(`${line.trim()} (${result.reason})`);
    }
    if (problems.length > 0) {
      process.stderr.write(`invalid allowed origin: ${problems.join('; ')}\n`);
      process.exitCode = 2;
      return;
    }
    process.stdout.write(`${okOrigins.join(',')}\n`);
    return;
  }

  process.stderr.write('usage: node security-policy.mjs --check-origins < origins.txt\n');
  process.exitCode = 64;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runCli(process.argv.slice(2));
}
