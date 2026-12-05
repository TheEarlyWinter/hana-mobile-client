/**
 * 会话文件托管：历史消息里的图片可能只存了路径，前端需要取回原图；
 * 会话文件卡里的文档与代码/网页产物（pdf/docx/xlsx/pptx/txt/md/csv/json/log/html 等）同样只有绝对路径可读。
 *
 * 可读范围 = HANA_HOME 下三个白名单目录 + 本机工作区挂载 + 当前 Cookie 对应的工作区根（见 file-roots.mjs）。
 * 路径一律先 realpath 再比根，防止软链接/junction 把「看着在白名单里」的路径指到外面。
 *
 * 授权分两层：Cookie 登录态（checkReadAuth）对全部根生效；HANA_HOME 三目录与本机挂载根
 * 不属于任何一个 Cookie（属主是本机 owner），所以账户网页会话另需一次 owner 判定。
 * 详见 isGlobalRootForbidden。
 *
 * 为什么文档必须走这条路：宿主对 agent 生成/外部存储的文件（storageKind: "external"）
 * 在 `/api/resources/<fileId>/content` 上回 400，手机端只有按路径读这一种办法。
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { HANA_HOME, UPSTREAM } from './config.mjs';
import { isEligibleOwnerPrincipal, loadLocalOwner } from './local-owner.mjs';
import { checkReadAuth, denyRead } from './upstream-access.mjs';
import { fileRoots, workspaceRoots } from './file-roots.mjs';
import { MIME, b64urlDecode, resolveInsideRoots, streamFileResponse } from './file-utils.mjs';

/** 图片原样保留（前端 <img> 直接用）。 */
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp']);

/** 预览面板能直接读的文档：xlsx/pptx/pdf 有内置预览，其余按文本/兜底处理。 */
const DOC_EXT = new Set(['.pdf', '.docx', '.xlsx', '.pptx', '.txt', '.md', '.csv', '.json', '.log']);

/**
 * 可执行或主动解释型前端文本（html/svg/xml/css/js）：允许作为源码/附件读取，
 * 但绝不能同源 inline 渲染，必须强制 attachment + 严格 sandbox CSP + nosniff。
 */
const SANDBOXED_WEB_EXT = new Set(['.html', '.htm', '.xhtml', '.svg', '.xml', '.css', '.js', '.mjs']);

/** 工作区常见纯文本/代码扩展名，统一按 attachment + sandbox CSP 供预览器 fetch。 */
const CODE_TEXT_EXT = new Set([
  '.markdown', '.tsv', '.yml', '.yaml', '.ini', '.conf', '.toml', '.sql',
  '.sh', '.ps1', '.py', '.ts', '.tsx', '.jsx', '.cjs', '.java',
  '.c', '.h', '.cpp', '.hpp', '.go', '.rs', '.rb',
]);

const SANDBOXED_EXT = new Set([...SANDBOXED_WEB_EXT, ...CODE_TEXT_EXT]);
const FILE_ALLOWED_EXT = new Set([...IMAGE_EXT, ...DOC_EXT, ...SANDBOXED_EXT]);

const SANDBOX_CSP = "sandbox; default-src 'none'; frame-ancestors 'none'";

const EXTRA_TEXT_MIME = {
  '.htm': 'text/html; charset=utf-8',
  '.xhtml': 'application/xhtml+xml; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
};

/**
 * HANA_HOME 三目录与本机挂载根不属于任何一个 Cookie：属主就是本机 owner。
 *
 * 为什么需要这一层：工作区根是拿「这次请求自己的 Cookie」去问上游的（file-roots.mjs），
 * 天然按身份隔离；而固定三目录和本机挂载是全局的，谁登录谁都能读。宿主一旦允许多身份
 * 登录，第二个账户就能凭自己的 Cookie 读到 owner 的会话文件与已挂载的任意目录。
 * 判据与 /gw/session-digest 完全一致（同一份 server-info.json，同一套资格函数）。
 *
 * 保留本机凭据与没有 principal 字段的旧宿主行为；明确是账户网页会话时，
 * 必须核实 owner 才能读全局根。记录不可用时仍可读取该会话自己的工作区。
 *
 * @param {object|null|undefined} principal 登录快照里的身份（checkReadAuth 透传）
 * @returns {boolean} true = 这个身份只能读它自己的工作区，不能读全局根
 */
function isGlobalRootForbidden(principal) {
  if (!principal || typeof principal !== 'object' || Array.isArray(principal)) return false;
  // 只有明确的账户网页会话才再对一次 owner；其它形态拿不到可比字段，不做推断。
  if (principal.kind !== 'account_user' || principal.credentialKind !== 'user_session') return false;

  const owner = loadLocalOwner({
    hanaHome: HANA_HOME,
    upstreamHost: UPSTREAM.host,
    upstreamPort: UPSTREAM.port,
  });
  return !owner?.ok || !isEligibleOwnerPrincipal(principal, owner.info);
}

/** 构造安全的 Content-Disposition：ASCII 兜底 + RFC 5987 filename*，防中文乱码与头注入。 */
function buildContentDisposition(dispositionType, name) {
  const safeName = String(name || '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '_');
  // encodeURIComponent 之后还留着 ' ( ) * 四个字符，它们不在 RFC 5987 的 attr-char 里。
  const encoded = encodeURIComponent(safeName).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  // 老客户端只认 filename=：给一个纯 ASCII 的替身，不参与实际解码。
  const ascii = safeName.replace(/[^\u0020-\u007e]/g, '_').replace(/["\\]/g, '_') || 'file';
  return `${dispositionType}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** 根据扩展名解析响应 Content-Type；新增纯文本/代码扩展名统一按 UTF-8 纯文本给出。 */
function mimeForSessionExt(ext) {
  if (MIME[ext]) return MIME[ext];
  if (EXTRA_TEXT_MIME[ext]) return EXTRA_TEXT_MIME[ext];
  if (CODE_TEXT_EXT.has(ext)) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

export async function serveSessionFile(req, res, pathname) {
  const auth = await checkReadAuth(req);
  if (!auth.ok) return denyRead(res, auth);

  let decoded;
  try {
    decoded = decodeURIComponent(pathname.slice('/gw/file/'.length));
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('bad path');
    return;
  }

  let requested;
  try {
    const rawTarget = b64urlDecode(decoded.replace(/\/$/, ''));
    if (!rawTarget || !rawTarget.trim() || rawTarget.includes('\0')) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('bad file id');
      return;
    }
    requested = path.resolve(rawTarget);
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('bad file id');
    return;
  }

  // 先按身份选可读根，再让同一组根约束请求路径与文件真实路径。
  const roots = await (isGlobalRootForbidden(auth.principal)
    ? workspaceRoots(req.headers.cookie)
    : fileRoots(req.headers.cookie));
  const fileCheck = await resolveInsideRoots(requested, roots, 'file root not allowed');
  if (!fileCheck.realPath) {
    res.writeHead(fileCheck.status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end(fileCheck.message);
    return;
  }
  const realPath = fileCheck.realPath;

  const ext = path.extname(realPath).toLowerCase();
  if (!FILE_ALLOWED_EXT.has(ext)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('file type not allowed');
    return;
  }

  // 会话图片/文档也可能很大：GET 直接流式发出，HEAD 只回元数据，不把整份文件读进内存。
  let stat;
  try {
    stat = await fsp.stat(realPath);
  } catch {
    stat = null;
  }
  if (!stat?.isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('404');
    return;
  }

  const headers = {
    'content-type': mimeForSessionExt(ext),
    'content-length': stat.size,
    'cache-control': 'no-store',
    // 按扩展名放行的是固定的字节：别让浏览器再猜一次类型。
    'x-content-type-options': 'nosniff',
  };
  if (SANDBOXED_EXT.has(ext)) {
    headers['content-disposition'] = buildContentDisposition('attachment', path.basename(realPath));
    headers['content-security-policy'] = SANDBOX_CSP;
    headers['referrer-policy'] = 'no-referrer';
  } else if (!IMAGE_EXT.has(ext)) {
    headers['content-disposition'] = buildContentDisposition('inline', path.basename(realPath));
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, headers).end();
    return;
  }
  await streamFileResponse(res, realPath, headers, stat.size);
}
