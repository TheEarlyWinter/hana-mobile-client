/**
 * 网关配置：环境变量、TLS、绑定策略。
 *
 * 这些值在进程启动时读一次就固定；不合法就在启动时退出，不带着半套配置起服务。
 *
 * 环境变量：
 *   HANA_UPSTREAM_HOST  上游地址，默认 127.0.0.1
 *   HANA_UPSTREAM_PORT  上游端口，默认 23917
 *   HANA_GW_PORT        监听端口，默认 24000
 *   HANA_GW_HOST        监听地址，默认 127.0.0.1
 *   HANA_GW_ALLOW_INSECURE_LAN  非回环 + 明文时必需设为 1
 *   HANA_GW_ALLOWED_ORIGINS     逗号分隔的显式允许 Origin（每一项都必须是单个 Origin）
 *   HANA_GW_EXTERNAL_HTTPS      设 1 表示公网 TLS 在网关外终止（隧道/反代），Set-Cookie 补 Secure
 *   HANA_GW_TLS_CERT_FILE / HANA_GW_TLS_KEY_FILE  同时提供才启用 HTTPS
 *   HANA_GW_LOG_WS      设 1 则把 WebSocket 帧写进结构化日志的 ws-frames 流（不含正文）
 *   HANA_GW_LOG_WS_BODY 配合上一个用：设 1 则帧正文也写（含用户输入，仅排障）
 *   HANA_GATEWAY_LOG    设 off 则整体关闭结构化日志（gateway/logs/*.jsonl）
 *   HANA_GATEWAY_LOG_DIR  结构化日志目录，默认 <仓库>/gateway/logs
 *   HANA_GATEWAY_LOG_MAX_BYTES  单文件上限，默认 5242880（5MB），超过就滚动到下一段
 *   HANA_GATEWAY_LOG_KEEP_FILES  只留最近多少份，默认 5；与单文件上限相乘就是日志目录的硬上限（见 logger.mjs）
 *   HANA_GW_CARD_HOST_TOOL_IDLE_MS  card-host 工具调用 idle timeout，默认 160000（测试可调短）
 *   HANA_GW_WS_UPSTREAM_TIMEOUT_MS  WS 上游连接/握手、拒绝响应收尾各自的最长等待，默认 10000
 *   HANA_GW_AUTH_MODE   认证模式：auto（默认，存在 auth 文件则用 local）| local | upstream
 *   HANA_GW_AUTH_FILE   本地认证凭据文件，默认 <仓库>/gateway/auth.local.json
 *   HANA_GW_SESSION_FILE  本地会话持久化文件；设 off 关闭持久化，默认同目录下 sessions.local.json
 *   HANA_GW_SESSION_TTL_MS  本地会话有效期（毫秒），默认 30 天
 *   HANA_HOME           宿主数据目录，默认 ~/.hanako
 *
 * 卡片令牌的 TTL/上限、读取鉴权超时等细节配置放在用到它们的模块里。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateBindPolicy, parseAllowedOrigins } from './security-policy.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 启动期配置错误：打印一行就退出，不降级、不猜测。 */
export function startupError(message) {
  console.error(`[hana-mobile] ${message}`);
  process.exit(1);
}

export const WEB_ROOT = path.resolve(__dirname, '..', 'web');
/** WS 帧日志开关：默认只记方向/类型/字节数/会话前缀，正文要另开 HANA_GW_LOG_WS_BODY。 */
export const LOG_WS = process.env.HANA_GW_LOG_WS === '1';
export const LOG_WS_BODY = LOG_WS && process.env.HANA_GW_LOG_WS_BODY === '1';

/** 结构化日志：默认落 gateway/logs，`HANA_GATEWAY_LOG=off` 整体关闭。 */
export const LOG_ENABLED = String(process.env.HANA_GATEWAY_LOG || '').trim().toLowerCase() !== 'off';
export const LOG_DIR = process.env.HANA_GATEWAY_LOG_DIR
  ? path.resolve(process.env.HANA_GATEWAY_LOG_DIR)
  : path.join(__dirname, 'logs');

/** 正整数环境变量；不合法就用默认值（不因为写错一个数变成无限增长）。 */
function positiveIntEnv(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

/**
 * 端口环境变量：不合法就启动失败，不允许默默变成 NaN。
 * 为什么不能放任 NaN：HANA_GW_PORT 是 NaN 时 server.listen 抛 RangeError（裸栈崩溃，
 * 守护会反复重启）；HANA_UPSTREAM_PORT 是 NaN 时网关“启动成功”，但每个代理请求都失败。
 * 0 仍然合法：那是 Node 的“让内核挑一个空闲端口”（测试与临时调试在用，别改）。
 */
function portEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    startupError(`${name} must be an integer between 0 and 65535, got ${JSON.stringify(raw)}`);
    return fallback;
  }
  return value;
}

/**
 * 轮转参数：单文件上限 × 保留份数 = 日志目录的单进程硬上限（默认 5 × 5MB = 25MB）。
 * 默认值写在 logger.mjs 里；这里只在环境变量确实给了合法值时覆盖。
 */
export const LOG_MAX_BYTES = positiveIntEnv('HANA_GATEWAY_LOG_MAX_BYTES', 5 * 1024 * 1024);
export const LOG_KEEP_FILES = positiveIntEnv('HANA_GATEWAY_LOG_KEEP_FILES', 5);

export const UPSTREAM = {
  host: process.env.HANA_UPSTREAM_HOST || '127.0.0.1',
  port: portEnv('HANA_UPSTREAM_PORT', 23917),
};

export const LISTEN = {
  host: process.env.HANA_GW_HOST || '127.0.0.1',
  port: portEnv('HANA_GW_PORT', 24000),
};

export const ALLOW_INSECURE_LAN = process.env.HANA_GW_ALLOW_INSECURE_LAN === '1';

/**
 * 显式允许源：逗号分隔的多项，但每一项都必须是单个 Origin。
 * 配错就启动失败，不降级成“少一条”或“多一条”——静默丢掉非法项会让人以为生效了。
 */
export const ALLOWED_ORIGINS = (() => {
  const raw = process.env.HANA_GW_ALLOWED_ORIGINS || '';
  try {
    return parseAllowedOrigins(raw, { strict: true });
  } catch (err) {
    startupError(
      `HANA_GW_ALLOWED_ORIGINS 有非法项（每一项只许是一个 Origin：scheme://host[:port]，不含逗号/路径/查询/片段/空白/userinfo）：${err?.message || err}`,
    );
    return new Set();
  }
})();

const TLS_CERT_FILE = process.env.HANA_GW_TLS_CERT_FILE || '';
const TLS_KEY_FILE = process.env.HANA_GW_TLS_KEY_FILE || '';

/**
 * 公网 TLS 在网关外终止（隧道/反代）时由启动脚本显式注入。
 * 为什么不看 X-Forwarded-Proto：那个头客户端也能伪造，用它加 Secure 等于让
 * “谁都能决定网关把 Cookie 当成不是 Secure 的”，或者反过来把明文连接当成 HTTPS。
 */
export const EXTERNAL_HTTPS = process.env.HANA_GW_EXTERNAL_HTTPS === '1';

const tls = (() => {
  if (Boolean(TLS_CERT_FILE) !== Boolean(TLS_KEY_FILE)) {
    startupError('HANA_GW_TLS_CERT_FILE and HANA_GW_TLS_KEY_FILE must both be set');
  }
  if (!TLS_CERT_FILE) return { options: null, scheme: 'http' };
  try {
    return {
      options: {
        cert: fs.readFileSync(TLS_CERT_FILE),
        key: fs.readFileSync(TLS_KEY_FILE),
      },
      scheme: 'https',
    };
  } catch (err) {
    startupError(`failed to read TLS certificate/key: ${err?.message || err}`);
    return { options: null, scheme: 'http' };
  }
})();

export const TLS_OPTIONS = tls.options;
export const GATEWAY_SCHEME = tls.scheme;

/**
 * 浏览器地址栏里看到的 scheme（「对外 scheme」）：网关自己终止 TLS 时就是
 * GATEWAY_SCHEME，公网 TLS 在网关外终止（隧道/反代）时被 HANA_GW_EXTERNAL_HTTPS
 * 提升成 https。
 * 只用于拼给浏览器用的绝对地址（卡片 CSP 的源码前缀）和 Cookie Secure；同源判定
 * 不用它 —— 同源看的是本次连接真实的 scheme，见 security-policy.mjs 的 isAllowedOrigin。
 */
export const EXTERNAL_SCHEME = EXTERNAL_HTTPS ? 'https' : GATEWAY_SCHEME;

const bindPolicy = evaluateBindPolicy({
  host: LISTEN.host,
  tls: Boolean(TLS_OPTIONS),
  allowInsecureLan: ALLOW_INSECURE_LAN,
});
if (!bindPolicy.ok) {
  startupError(
    'refusing plaintext HTTP on a non-loopback HANA_GW_HOST; set HANA_GW_ALLOW_INSECURE_LAN=1 to accept the LAN plaintext risk',
  );
}
if (bindPolicy.insecureLan) {
  console.warn(
    `[hana-mobile] WARNING: plaintext HTTP bound to non-loopback host ${LISTEN.host}; HANA_GW_ALLOW_INSECURE_LAN=1 is in effect`,
  );
}

/** 反代到上游的空闲超时。普通请求 60s；card-host 工具确认/执行 160s；文件上传放宽到 300s。 */
export const UPSTREAM_IDLE_MS = 60_000;
export const CARD_HOST_TOOL_IDLE_MS = (() => {
  const raw = Number(process.env.HANA_GW_CARD_HOST_TOOL_IDLE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 160_000;
})();
export const UPLOAD_IDLE_MS = (() => {
  const raw = Number(process.env.HANA_GW_UPLOAD_IDLE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 300_000;
})();

/** WS 上游握手和非 101 正文收尾的时间上限；成功升级后不中断连接。 */
export const WS_UPSTREAM_TIMEOUT_MS = (() => {
  const raw = Number(process.env.HANA_GW_WS_UPSTREAM_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 10_000;
})();

/** 宿主数据目录：卡片、会话文件、上传都在它下面。 */
export const HANA_HOME = process.env.HANA_HOME || path.join(os.homedir(), '.hanako');

/**
 * 网关自管认证配置（适配 HanaAgent 1.6.x 移除 /api/web-auth/*）。
 *
 * auto（默认）：如果存在 AUTH_FILE 则启用 local，否则维持 upstream 透传模式；
 * local：强制由网关自管账号密码与 Cookie，转发上游时注入 loopback_token；
 * upstream：强制沿用旧版上游 /api/web-auth/session Cookie 透传（测试/老宿主用）。
 */
const RAW_AUTH_FILE = typeof process.env.HANA_GW_AUTH_FILE === 'string'
  ? process.env.HANA_GW_AUTH_FILE.trim()
  : '';
export const AUTH_FILE = RAW_AUTH_FILE
  ? path.resolve(RAW_AUTH_FILE)
  : path.join(__dirname, 'auth.local.json');

const RAW_AUTH_MODE = typeof process.env.HANA_GW_AUTH_MODE === 'string'
  ? process.env.HANA_GW_AUTH_MODE.trim().toLowerCase()
  : 'auto';
const AUTH_MODE_INPUT = RAW_AUTH_MODE || 'auto';
if (AUTH_MODE_INPUT !== 'auto' && AUTH_MODE_INPUT !== 'local' && AUTH_MODE_INPUT !== 'upstream') {
  startupError(`HANA_GW_AUTH_MODE must be one of auto, local, upstream; got ${JSON.stringify(process.env.HANA_GW_AUTH_MODE)}`);
}
export const AUTH_MODE = (() => {
  if (AUTH_MODE_INPUT === 'local') return 'local';
  if (AUTH_MODE_INPUT === 'upstream') return 'upstream';
  if (RAW_AUTH_FILE) return 'local';
  return fs.existsSync(AUTH_FILE) ? 'local' : 'upstream';
})();

const RAW_SESSION_FILE = typeof process.env.HANA_GW_SESSION_FILE === 'string'
  ? process.env.HANA_GW_SESSION_FILE.trim()
  : '';
export const SESSION_FILE = (() => {
  if (RAW_SESSION_FILE.toLowerCase() === 'off') return null;
  if (RAW_SESSION_FILE) return path.resolve(RAW_SESSION_FILE);
  return path.join(path.dirname(AUTH_FILE), 'sessions.local.json');
})();

export const SESSION_TTL_MS = positiveIntEnv('HANA_GW_SESSION_TTL_MS', 30 * 24 * 60 * 60 * 1000);
