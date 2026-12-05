/* file-card.js — 会话文件卡片
 *
 * 宿主把 stage_files 的结果推成两路，形状不一样：
 *   实时：content_block 事件，block.type === 'file'
 *   历史：blocks 里的 {type:'file'} 投影（锚在 afterIndex 上）
 *
 * 桌面端拿到就画一张文件卡（图标 + 文件名 + 类型 + 大小 + 打开）。手机端原来只画了
 * 折叠的工具行，文件本身没有落点，用户看到助手写「已经推给你了」，却找不到那个文件。
 *
 * 卡片两个可点区域：
 *   左侧正文 → 预览（file-preview.js）
 *   右侧箭头 → 下载（href 由调用方解析，晚到也能补上）
 *
 * 左侧图标槽里放缩略图还是扩展名缩写，只看条目有没有真实路径：
 *   有 filePath 的图片 → `/gw/file/<b64url(path)>`（正文图片用的同一条路由，真机 200）；
 *   只有 fileId      → 扩展名徽标，**一个请求也不发**。
 * 这条分界是缺陷 H6e 的修法（a）：卡片不能再拿 fileId 去猜
 * `/api/resources/<fileId>/content`，宿主对 agent 生成/外部存储的文件在那条上回 400，
 * 而卡片是没人点也会自己渲染的东西，不能靠“大概率能读”去刷控制台。
 *
 * 本模块只管「一份文件描述 → 一个 DOM 卡片」，不碰网络也不读写全局状态。
 */

import { formatBytes } from './attach.js';
import { thumbUrlFor } from './file-urls.js';

/* 扩展名 → 人话。没有的就不显示类型，不硬编「未知文件」。 */
const TYPE_LABEL = {
  doc: 'Word', docx: 'Word', rtf: 'Rich Text',
  pdf: 'PDF',
  xls: 'Excel', xlsx: 'Excel', csv: 'CSV', tsv: 'TSV',
  ppt: 'PowerPoint', pptx: 'PowerPoint',
  md: 'Markdown', markdown: 'Markdown', txt: '文本', log: '日志',
  json: 'JSON', yml: 'YAML', yaml: 'YAML', xml: 'XML',
  html: '网页', htm: '网页', xhtml: '网页', css: '样式',
  ini: '配置', conf: '配置', toml: '配置', sql: 'SQL',
  js: '代码', mjs: '代码', cjs: '代码', ts: '代码', tsx: '代码', jsx: '代码',
  py: '代码', java: '代码', c: '代码', h: '代码', cpp: '代码', hpp: '代码',
  go: '代码', rs: '代码', rb: '代码', ps1: '脚本', sh: '脚本',
  png: '图片', jpg: '图片', jpeg: '图片', gif: '图片', webp: '图片', bmp: '图片', svg: '图片', avif: '图片',
  mp4: '视频', mov: '视频', mp3: '音频', wav: '音频',
  zip: '压缩包', '7z': '压缩包', rar: '压缩包',
  apk: 'Android 包', exe: '程序',
};

const DOWNLOAD_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor"'
  + ' stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M12 4v11"/><path d="M7.5 10.5 12 15l4.5-4.5"/><path d="M5 19h14"/></svg>';

function basenameOf(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  return s.split(/[\\/]/).pop() || '';
}

function resolveCardExt(file) {
  const explicit = String(file?.ext || '').trim().replace(/^\./, '').toLowerCase();
  if (explicit) return explicit;
  const base = basenameOf(file?.label || file?.filename || file?.filePath);
  const dot = base.lastIndexOf('.');
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : '';
}

/** 从 toolResult 条目的 details.files 取文件描述；不是这种形状就返回空数组。 */
export function fileCardsOf(entry) {
  const files = entry?.details?.files;
  if (!Array.isArray(files)) return [];
  return files.filter((f) => f && typeof f === 'object' && (f.fileId || f.id || f.filePath));
}

/** 这份文件的一行说明：类型 · 大小。缺什么就不写什么，不留空的分隔点。 */
export function fileMetaText(file) {
  const ext = resolveCardExt(file);
  const parts = [];
  if (TYPE_LABEL[ext]) parts.push(TYPE_LABEL[ext]);
  if (ext) parts.push(ext.toUpperCase());
  if (Number.isFinite(file?.size) && file.size > 0) parts.push(formatBytes(file.size));
  return parts.join(' · ');
}

/** 图标槽里放扩展名缩写（没有缩略图时的默认样子）。 */
function paintExtBadge(icon, ext) {
  // 有扩展名就把缩写在图标里写出来，比一个通用文档图标好认
  icon.textContent = ext ? ext.slice(0, 4).toUpperCase() : '?';
}

/** 图标槽里放缩略图。地址来自真实路径，不可能是宿主的资源地址（见 file-urls.js）。 */
function paintThumb(icon, src, ext) {
  const img = document.createElement('img');
  img.className = 'file-card-thumb';
  img.src = src;
  img.alt = '';
  img.setAttribute('aria-hidden', 'true');
  // 图标槽本身是 32×32 + overflow:hidden（style.css 的 .file-card-icon），
  // 这里把图撑满再裁齐；样式表不在本次改动范围，所以尺寸走内联。
  img.style.width = '100%';
  img.style.height = '100%';
  img.style.objectFit = 'cover';
  img.style.display = 'block';
  // 文件被删或网关拒绝时 <img> 只会静默失败（既没图也没提示）：换回扩展名徽标，不把破图留在卡片上。
  img.addEventListener('error', () => paintExtBadge(icon, ext));
  icon.appendChild(img);
}

/**
 * 宿主的文件描述。
 * @typedef {object} FileCardDescriptor
 * @property {string} [fileId]
 * @property {string} [id]
 * @property {string} [label]
 * @property {string} [filename]
 * @property {string} [ext]
 * @property {number} [size]
 * @property {string} [filePath]
 */

/**
 * 一份文件 → 一张卡片。
 *
 * @param {FileCardDescriptor|null} file  宿主的文件描述（fileId/label/ext/size）
 * @param {object} [opts]
 * @param {string|null} [opts.href]    下载地址；没有就先不显示下载按钮
 * @param {Function|null} [opts.onOpen] 点卡片正文时的回调（打开预览）
 * @param {Function|null} [opts.onDownload] 点下载按钮时的回调；不传就退回 href 直接跳转
 */
export function renderFileCard(file, { href = null, onOpen = null, onDownload = null } = {}) {
  const label = String(file?.label || file?.filename || basenameOf(file?.filePath) || '未命名文件');
  const ext = resolveCardExt(file);

  const card = document.createElement('div');
  card.className = 'file-card';
  card.title = label;

  const icon = document.createElement('span');
  icon.className = 'file-card-icon';
  // 缩略图只从真实路径来：条目只有 fileId 时 thumbUrlFor 返回 null，直接画徽标。
  // 不能退到 /api/resources/<fileId>/content —— 那是 H6e 的 400 源头，理由见 file-urls.js。
  const thumbSrc = thumbUrlFor(file);
  if (thumbSrc) paintThumb(icon, thumbSrc, ext);
  else paintExtBadge(icon, ext);
  card.appendChild(icon);

  const main = document.createElement('button');
  main.type = 'button';
  main.className = 'file-card-main';
  const name = document.createElement('span');
  name.className = 'file-card-name';
  name.textContent = label;
  main.appendChild(name);
  const metaText = fileMetaText(file);
  if (metaText) {
    const meta = document.createElement('span');
    meta.className = 'file-card-meta';
    meta.textContent = metaText;
    main.appendChild(meta);
  }
  main.addEventListener('click', () => {
    if (typeof onOpen === 'function') onOpen();
  });
  card.appendChild(main);

  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'file-card-action';
  action.innerHTML = DOWNLOAD_ICON;
  action.setAttribute('aria-label', '下载 ' + label);
  action.hidden = !href;
  if (href) card.dataset.href = href;
  action.addEventListener('click', (e) => {
    e.stopPropagation();
    const target = card.dataset.href;
    if (target && typeof onDownload === 'function') onDownload(target);
  });
  card.appendChild(action);

  return card;
}

/** 地址晚到（要先查工作区根）：把下载地址补进已经渲染好的卡片。 */
export function setFileCardHref(card, href) {
  const action = card?.querySelector?.('.file-card-action');
  if (!action || !href) return;
  card.dataset.href = href;
  action.hidden = false;
}
