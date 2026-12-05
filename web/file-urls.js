/* web/file-urls.js — 会话文件的「读地址」与「下载地址」
 *
 * 为什么必须分成两个（真机事实，别合并回去）：
 *   - 读内容走 fetch() / <img src>，是同源请求，壳不拦；`/api/resources/<fileId>/content`
 *     在 WebView 里读得通，也是只拿得到 fileId 的文件唯一的读法；
 *   - 「下载到本地」在壳里是**一次导航**（WebView 不吃 `<a download>`），而
 *     MainActivity.isWorkspaceContentUrl 只放行 `/api/mobile/workspace/content`，
 *     别的地址点了只会弹「只允许下载同源 workspace content 文件」。
 *
 * 所以：
 *   downloadUrl —— 只在能把文件映射到工作区时给，且一定是白名单地址，否则 null；
 *   readUrl     —— 优先用同一个工作区地址（少一条权限路径）；映射不上但有 filePath 时走
 *                  网关的按路径读 `/gw/file/<b64url(path)>`（宿主对 agent 生成/外部存储的
 *                  文件在 `/api/resources/<fileId>/content` 上回 400，那是真机上的 400 根因）；
 *                  都没有才退回资源地址。三者都没有才返回 null（真的没法读）。
 *                  `/gw/file/…` 只能读，不能当下载地址（壳的下载白名单只认工作区 content）。
 *   thumbUrl    —— 缩略图专用，只给「条目自带绝对路径的图片」`/gw/file/<b64url(path)>`。
 *                  缩略图是没人点也会自己发的请求，所以这一路**绝不退回资源地址**；
 *                  没有 filePath 就返回 null，卡片改画扩展名徽标（零请求 = 零 400）。见 thumbUrlFor。
 *
 * 纯逻辑 + 一个显式注入的 service；不碰 DOM、不读全局 S。
 */

import {
  buildWorkspaceContentUrl as defaultBuildWorkspaceContentUrl,
  isHanaStoragePath,
  matchAgentDeskPath,
  matchWorkspaceByLabel as defaultMatchWorkspaceByLabel,
  matchWorkspaceRoot,
  matchWorkspaceRootsByLabel,
  workspaceUrlForFile as defaultWorkspaceUrlForFile,
} from './file-source.js';

/** 会话文件（sf_… 这种 fileId）→ 服务端的资源内容地址。 */
export function resourceContentUrl(fileId) {
  if (typeof fileId !== 'string' || !fileId.trim()) return null;
  return `/api/resources/${encodeURIComponent(fileId.trim())}/content`;
}

/**
 * 任意字节串 → base64url（URL 安全，去填充）。
 *
 * 网关地址里的两个段子用的是同一种编码：`/gw/file/<b64url(path)>`（本模块）与
 * `web/card.js` 的 `/gw/card/<b64url(dir)>/`。所以实现只留这一份，卡片侧 import 过去。
 *
 * @param {string} value
 * @returns {string}
 */
export function b64url(value) {
  const bytes = new TextEncoder().encode(value);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 服务端存的绝对路径 → 网关上的可读地址（消息里的图片/文件引用用）。 */
export function fileUrlFor(realPath) {
  if (typeof realPath !== 'string' || !realPath.trim()) return null;
  return `/gw/file/${b64url(realPath.trim())}`;
}

/** 能画成缩略图的扩展名：与网关 /gw/file 放行的图片格式一致（svg 不在放行表里，别列）。 */
const THUMB_IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp']);

/** 扩展名：优先用宿主给的 ext，没有再取文件名最后一段。 */
function extOf(file) {
  const declared = String(file?.ext || '').replace(/^\./, '').trim().toLowerCase();
  if (declared) return declared;
  const label = String(file?.label || file?.filename || '');
  const dot = label.lastIndexOf('.');
  return dot > 0 && dot < label.length - 1 ? label.slice(dot + 1).toLowerCase() : '';
}

/**
 * 卡片缩略图的地址：只有「图片 + 条目自带绝对路径」才给，而且一定走
 * `/gw/file/<b64url(path)>`——正文图片用的就是这条路由（真机 200）。
 *
 * 为什么没有 filePath 就返回 null、不再退回资源地址（缺陷 H6e）：
 *   `/api/resources/<fileId>/content` 是宿主的资源接口，对 agent 生成/外部存储的文件
 *   （storageKind: "external"）回 400——真机日志里那条
 *   `GET /api/resources/sf_…/content → 400`、gateway/file-roots.mjs 与
 *   gateway/session-files.mjs 的注释指向的都是同一个原因。缩略图和用户点开预览不一样：
 *   它是**没人要求就自己发**的请求，拿一个可能 400 的地址去猜，代价就是控制台一直报错、
 *   屏幕上留一张空图。没有绝对路径时宁可不画缩略图——卡片本来就靠扩展名徽标认人。
 *
 * 为什么不做「从会话文件列表反查真实路径」：宿主给手机的两条读法一条按路径
 *   （`/gw/file/<b64url(path)>`）、一条按 fileId（`/api/resources/<id>/content`），没有
 *   fileId → path 的索引，也没有列会话文件目录的接口（gateway/session-files.mjs 只解析路径）。
 *   要补就得在 gateway/ 里加路由，超出这张卡的范围，所以这一版走「没有路径就不取」。
 *
 * 只读本地字段，不发请求：`/gw/file/…` 由宿主/网关自己去读盘。
 *
 * @param {{ext?: string, label?: string, filename?: string, filePath?: string}} [file]
 * @returns {string|null}
 */
export function thumbUrlFor(file) {
  if (!THUMB_IMAGE_EXTS.has(extOf(file))) return null;
  // fileUrlFor 只产出 /gw/file/…：结构上不可能退化成会 400 的资源地址。
  return fileUrlFor(file?.filePath);
}

/**
 * @typedef {object} FileUrlsSession
 * @property {string|null} [agentId]
 * @property {string|null} [workspaceMountId]
 * @property {string|null} [workspaceLabel]
 * @property {string|null} [folder]
 * @property {string|null} [cwd]
 */

/**
 * @typedef {object} FileUrlsRoot
 * @property {string} mountId
 * @property {string} path
 * @property {string} [label]
 * @property {boolean} [rootAvailable]
 */

/**
 * @typedef {object} FileUrlsPrincipal
 * @property {string|number} [id]
 * @property {string|number} [userId]
 * @property {string} [name]
 * @property {string} [email]
 */

/**
 * @param {object} [options]
 * @param {{ listRoots: () => Promise<any> }} [options.service] 工作区服务（/api/studio/workspaces）
 * @param {() => FileUrlsSession|null} [options.getSession] 当前会话（找 agentId / workspaceMountId / label）
 * @param {() => FileUrlsPrincipal|null} [options.getPrincipal] 当前登录身份（工作区根缓存按人隔离）
 * @param {(file: object, roots: Array<FileUrlsRoot>, agentId: string) => string|null} [options.workspaceUrlForFile]
 * @param {(filePath: string, label: string) => ({subdir: string, name: string}|null)} [options.matchWorkspaceByLabel]
 * @param {(parts: object) => string|null} [options.buildWorkspaceContentUrl]
 */
export function createSessionFileUrls({
  service,
  getSession = () => null,
  getPrincipal = () => null,
  workspaceUrlForFile = defaultWorkspaceUrlForFile,
  matchWorkspaceByLabel = defaultMatchWorkspaceByLabel,
  buildWorkspaceContentUrl = defaultBuildWorkspaceContentUrl,
} = {}) {
  if (!service || typeof service.listRoots !== 'function') {
    throw new TypeError('createSessionFileUrls requires { service.listRoots }');
  }

  let roots = null;            // 只缓存成功结果；失败不缓存，下一次调用还要再试
  let rootsOwner = '';         // roots 属于哪个身份；只有成功提交才更新
  let loading = null;
  let loadingOwner = '';       // 当前在途请求属于哪个身份
  let lastError = '';
  // 缓存代次：reset() 递增。在途请求只允许把结果写回自己发起时的代次，
  // 否则退出登录 / 换身份之后迟到的成功或失败会污染新身份的缓存与错误。
  let epoch = 0;

  /** 当前登录身份的可比较标记（principal 是对象，不能直接当缓存键）。 */
  function ownerKey() {
    const p = getPrincipal();
    if (!p) return '';
    return String(p.id ?? p.userId ?? p.name ?? p.email ?? '');
  }

  /** 登录身份变化 / 退出登录时丢掉工作区根缓存，别把上一个人的根用在这一回。 */
  function reset() {
    epoch += 1;
    roots = null;
    rootsOwner = '';
    loading = null;
    loadingOwner = '';
    lastError = '';
  }

  async function ensureRoots() {
    const owner = ownerKey();
    // 缓存只认「成功提交时记下的 owner」：当前请求换了身份，不能把上一个人留下的 roots
    // 当成新身份的缓存返回（此时 roots 还在，但 rootsOwner 不是这个人）。
    if (roots && rootsOwner === owner) return roots;
    // 在途请求只给同一身份用；身份换过就重新发一次，不能拿上一个人的根凑合。
    if (loading && loadingOwner === owner) return loading;

    const requestEpoch = epoch;
    const requestOwner = owner;
    // 提交前同时核对：还是当前这条请求、代次没变、owner 没换。
    // 只看 epoch / owner 会漏掉「A1 在途 → B1 → A2，owner 又回到 A」时的旧 A1：
    // 那时 epoch 没变、身份也确实是 A，但当前请求已经是 A2。
    const ownsCache = () => (
      loading === request
      && requestEpoch === epoch
      && loadingOwner === requestOwner
      && ownerKey() === requestOwner
    );

    loadingOwner = owner;
    const request = service.listRoots()
      .then((res) => {
        const list = (res?.workspaces || [])
          .filter((w) => w && typeof w.mountId === 'string' && w.rootAvailable !== false)
          .map((w) => ({
            mountId: w.mountId,
            path: typeof w.nativeRootPath === 'string' ? w.nativeRootPath : '',
            label: typeof w.label === 'string' ? w.label : '',
            rootAvailable: w.rootAvailable !== false,
          }));
        if (!ownsCache()) return list;   // 旧代次 / 旧身份 / 已被新请求接替：不写当前缓存
        roots = list;
        rootsOwner = requestOwner;
        lastError = '';
        return list;
      })
      .catch((err) => {
        // 取不到不等于「没有工作区」：不缓存空结果，下一次调用还要再试。
        if (ownsCache()) {
          lastError = String(err?.message || err);
          roots = null;
          rootsOwner = '';
        }
        throw err;
      })
      .finally(() => {
        if (loading === request) {
          loading = null;
          loadingOwner = '';
        }
      });
    loading = request;
    return request;
  }

  /** 只解析下载地址：映射到工作区才有，否则 null。 */
  async function downloadUrlFor(file) {
    // 先锁定这次解析所属的会话：等根回来期间用户可能已经切走，
    // 那之后不能拿新会话的 mountId / 目录名去映射旧文件。
    const session = getSession();
    let list = [];
    try {
      list = (await ensureRoots()) || [];
    } catch {
      list = [];   // 取根失败不阻断：还能靠会话自带的 mountId + 工作区目录名反推
    }
    const agentId = session?.agentId || '';
    const buildContentUrl = buildWorkspaceContentUrl || defaultBuildWorkspaceContentUrl;
    const targetPath = file?.filePath;
    // 1) 能枚举到带真实路径的工作区根，就精确匹配
    let url = workspaceUrlForFile ? workspaceUrlForFile(file, list, agentId) : null;
    // 2) Code 会话自带 cwd + workspaceMountId：即便宿主对手机隐去 listRoots 路径，也能精确匹配前缀
    if (!url && session?.workspaceMountId && session?.cwd && buildContentUrl) {
      const hit = matchWorkspaceRoot(targetPath, [{ mountId: session.workspaceMountId, path: session.cwd }]);
      if (hit) url = buildContentUrl({ ...hit, agentId });
    }
    // 3) 手机身份拿不到根路径：用会话自带的 mountId + 工作区目录名反推相对路径（排除 .hanako 内置附件目录）
    if (!url && session?.workspaceMountId && matchWorkspaceByLabel && buildContentUrl && !isHanaStoragePath(targetPath)) {
      const rel = matchWorkspaceByLabel(targetPath, session.workspaceLabel || session.folder);
      if (rel) url = buildContentUrl({ ...rel, mountId: session.workspaceMountId, agentId });
    }
    // 4) 会话未挂载工作区或文件落在另一已挂载工作区（如 Chat/Code 写入 MediaLib）：
    //    从可用挂载列表里，对未暴露 nativeRootPath 的根按 label 唯一匹配
    if (!url && list.length && buildContentUrl) {
      const hit = matchWorkspaceRootsByLabel(targetPath, list);
      if (hit) url = buildContentUrl({ ...hit, agentId });
    }
    // 5) Agent 默认桌面（.hanako/agents/<id>/desk/...）映射到 mountId=default
    if (!url && buildContentUrl) {
      const desk = matchAgentDeskPath(targetPath);
      if (desk) url = buildContentUrl(desk);
    }
    return url || null;
  }

  /**
   * 一个文件的两个地址。
   * @returns {Promise<{readUrl: string|null, downloadUrl: string|null}>}
   */
  async function forFile(file) {
    const downloadUrl = await downloadUrlFor(file);
    // 映射不到工作区、但条目自带绝对路径：按路径读（网关只读，不参与下载）。
    const pathUrl = downloadUrl ? null : fileUrlFor(file?.filePath);
    const readUrl = downloadUrl || pathUrl || resourceContentUrl(file?.fileId || file?.id);
    return { readUrl, downloadUrl };
  }

  return {
    forFile,
    downloadUrlFor,
    ensureRoots,
    reset,
    getError: () => lastError,
  };
}
