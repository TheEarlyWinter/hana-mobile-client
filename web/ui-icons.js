/* web/ui-icons.js — 轻量 UI 描边图标构造器
 *
 * 只构造固定白名单里的静态 SVG 节点，不接触任何服务端文本、也不用 innerHTML：
 * - 在浏览器 DOM 里优先走 createElementNS('http://www.w3.org/2000/svg', ...)，保证矢量图形真实渲染；
 * - 在测试用的极简假 DOM 里缺 createElementNS 时平滑退回 doc.createElement(...)，
 *   并且绝不写入 textContent，保持按钮原有的 button.textContent 契约不被图标污染。
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * @typedef {{
 *   viewBox: string,
 *   fillMode?: 'solid',
 *   paths?: string[],
 *   polylines?: string[],
 *   rects?: Array<Record<string, string|number>>,
 *   lines?: Array<Record<string, string|number>>,
 *   circles?: Array<Record<string, string|number|undefined>>,
 * }} IconPreset
 */

/**
 * 图标白名单。新增图标必须同时登记在这里的名字列表，否则调用方拼错只会得到空图形。
 *
 * 导航：arrow-left / chevron-right / minimize / x
 * 操作：refresh / archive / more-dots / smile
 * 闲聊：phone / phone-off / mic / mic-off / captions / volume-2 / earpiece
 *
 * @type {Record<string, IconPreset>}
 */
const ICON_PRESETS = Object.freeze({
  'arrow-left': {
    viewBox: '0 0 24 24',
    paths: ['M15 18l-6-6 6-6'],
  },
  refresh: {
    viewBox: '0 0 24 24',
    paths: ['M21 12a9 9 0 1 1-2.64-6.36', 'M21 4v5h-5'],
  },
  'chevron-right': {
    viewBox: '0 0 24 24',
    paths: ['M9 18l6-6-6-6'],
  },
  archive: {
    viewBox: '0 0 24 24',
    polylines: ['21 8 21 21 3 21 3 8'],
    rects: [{ x: 1, y: 3, width: 22, height: 5, rx: 1 }],
    lines: [{ x1: 10, y1: 12, x2: 14, y2: 12 }],
  },
  'more-dots': {
    viewBox: '0 0 24 24',
    fillMode: 'solid',
    circles: [
      { cx: 5, cy: 12, r: 1.6 },
      { cx: 12, cy: 12, r: 1.6 },
      { cx: 19, cy: 12, r: 1.6 },
    ],
  },
  smile: {
    viewBox: '0 0 24 24',
    circles: [
      { cx: 12, cy: 12, r: 9 },
      { cx: 9.2, cy: 10.2, r: 0.8, fill: 'currentColor', stroke: 'none' },
      { cx: 14.8, cy: 10.2, r: 0.8, fill: 'currentColor', stroke: 'none' },
    ],
    paths: ['M8.5 14.3c1 1.4 2.2 2 3.5 2s2.5-.6 3.5-2'],
  },
  phone: {
    viewBox: '0 0 24 24',
    paths: [
      'M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z',
    ],
  },
  x: {
    viewBox: '0 0 24 24',
    paths: ['M18 6 6 18', 'M6 6l12 12'],
  },
  'phone-off': {
    viewBox: '0 0 24 24',
    paths: [
      'M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z',
      'M2 2l20 20',
    ],
  },
  mic: {
    viewBox: '0 0 24 24',
    rects: [{ x: 9, y: 2, width: 6, height: 11, rx: 3 }],
    paths: ['M19 10v1a7 7 0 0 1-14 0v-1'],
    lines: [{ x1: 12, y1: 18, x2: 12, y2: 22 }],
  },
  'mic-off': {
    viewBox: '0 0 24 24',
    rects: [{ x: 9, y: 2, width: 6, height: 11, rx: 3 }],
    paths: ['M19 10v1a7 7 0 0 1-12.2 4.6', 'M12 19v3', 'M2 2l20 20'],
  },
  captions: {
    viewBox: '0 0 24 24',
    rects: [{ x: 2, y: 5, width: 20, height: 14, rx: 2 }],
    paths: ['M7 15h4', 'M15 15h2', 'M7 11h2', 'M13 11h4'],
  },
  minimize: {
    viewBox: '0 0 24 24',
    paths: ['M4 14h6v6', 'M20 10h-6V4', 'M14 10l7-7', 'M3 21l7-7'],
  },
  'volume-2': {
    viewBox: '0 0 24 24',
    paths: [
      'M11 5L6 9H2v6h4l5 4V5z',
      'M15.54 8.46a5 5 0 0 1 0 7.07',
      'M19.07 4.93a10 10 0 0 1 0 14.14',
    ],
  },
  earpiece: {
    viewBox: '0 0 24 24',
    paths: ['M3 18v-6a9 9 0 0 1 18 0v6'],
    rects: [
      { x: 1, y: 14, width: 5, height: 7, rx: 2 },
      { x: 18, y: 14, width: 5, height: 7, rx: 2 },
    ],
  },
});

/**
 * 构造统一描边（或实心圆点）SVG 图标节点。
 *
 * @param {Document} doc
 * @param {'arrow-left'|'refresh'|'chevron-right'|'archive'|'more-dots'|'smile'|'phone'|'x'} name
 * @param {{ width?: number, height?: number, strokeWidth?: number, className?: string }} [options]
 * @returns {Element}
 */
export function createSvgIcon(doc, name, {
  width = 18,
  height = 18,
  strokeWidth = 1.8,
  className = '',
} = {}) {
  const preset = ICON_PRESETS[name];
  if (!preset) throw new RangeError(`未知图标预设: ${name}`);

  const mk = (tag) => (typeof doc.createElementNS === 'function'
    ? doc.createElementNS(SVG_NS, tag)
    : doc.createElement(tag));

  const svg = mk('svg');
  if (className) {
    if (typeof svg.setAttribute === 'function') svg.setAttribute('class', className);
    else svg.className = className;
  }
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  svg.setAttribute('viewBox', preset.viewBox);
  if (preset.fillMode === 'solid') {
    svg.setAttribute('fill', 'currentColor');
  } else {
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', String(strokeWidth));
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
  }
  svg.setAttribute('aria-hidden', 'true');

  const appendShape = (tag, attrs) => {
    const node = mk(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value !== undefined && value !== null) node.setAttribute(key, String(value));
    }
    svg.appendChild(node);
  };

  for (const d of preset.paths || []) appendShape('path', { d });
  for (const points of preset.polylines || []) appendShape('polyline', { points });
  for (const attrs of preset.rects || []) appendShape('rect', attrs);
  for (const attrs of preset.lines || []) appendShape('line', attrs);
  for (const attrs of preset.circles || []) appendShape('circle', attrs);

  return svg;
}

/**
 * 构造外层 44x44 透明热区里的 36x36 统一液态玻璃圆形视觉核。
 *
 * @param {Document} doc
 * @param {'arrow-left'|'refresh'|'chevron-right'|'archive'|'more-dots'|'smile'|'phone'|'x'} iconName
 * @param {{ width?: number, height?: number, strokeWidth?: number }} [iconOptions]
 * @returns {Element}
 */
export function createTopbarOrb(doc, iconName, iconOptions) {
  const orb = doc.createElement('span');
  orb.className = 'liquid-btn';
  orb.setAttribute('aria-hidden', 'true');
  orb.appendChild(createSvgIcon(doc, iconName, iconOptions));
  return orb;
}
