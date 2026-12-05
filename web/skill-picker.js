/* web/skill-picker.js — 技能选择器（运行态列表 + 输入框上方已选 chip）
 *
 * 管什么：
 *  - createSkillPicker({ document, api, getContext }) 造一个独立面板，返回
 *    { open(target), close(), back(), refresh(), clearAll(), capture(target), consume(snapshot), handoff(snapshot) }；
 *  - 只在 open 时读一次宿主运行态列表（GET /api/skills?agentId=…&runtime=1），
 *    归一化后只保留 name/description；选择只存页面内存，按身份 / 上下文 / 助手 / 会话隔离；
 *  - 关闭按钮、遮罩、Escape、back() 一律只关这个面板，不碰底层抽屉或会话。
 *
 * 不管什么：
 *  - 不发消息、不拼「Use skill」正文、不读技能文件、不改权限；
 *  - 不读全局 window、不 import app；样式在 web/skill-picker.css，类名是唯一契约；
 *  - 不建档、不落盘：刷新页面即丢失选择，这是设计取舍。
 *
 * 上下文契约：getContext(target) 返回 { principal, agentId, sessionId?, sessionPath? } 或 null。
 * principal 用对象引用比较（不序列化），其余字段按值比较；任何一项不同即为另一个上下文。
 * 选择版本用不可变记录对象本身充当令牌：改选换新对象，consume 只在记录仍是同一个对象时生效。
 */

import { blurFocusWithin } from './dom-focus.js';

const CHIP_BAR_ID = { home: 'homeSkillBar', chat: 'skillBar' };
const SKILL_BTN_ID = { home: 'btnHomeSkills', chat: 'btnSkills' };
const INPUT_ID = { home: 'homeInput', chat: 'input' };

/** 只读文案：面板各态。 */
const TEXT = {
  loading: '正在读取技能…',
  empty: '当前助手没有可用技能',
  noMatch: '没有匹配的技能',
  failed: '技能列表加载失败，请重试',
  broken: '技能列表格式异常，请重试',
  retry: '重试',
  title: '使用技能',
  search: '搜索技能',
  close: '关闭技能选择',
};

const STATUS = { loading: 'loading', ready: 'ready', error: 'error' };

function clearChildren(node) {
  for (const child of [...(node.children || [])]) node.removeChild?.(child);
}

/**
 * 面板骨架：独立创建、挂到 body，不依赖 index.html（Task 2 才接生产入口）。
 * @param {Document} doc
 */
function buildPanel(doc) {
  const el = (tag, cls, text) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  };

  const root = el('div', 'skill-picker');
  root.id = 'skillPicker';
  root.hidden = true;

  const mask = el('div', 'skill-picker-mask');
  const sheet = el('div', 'skill-picker-sheet');
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.setAttribute('aria-label', TEXT.title);

  const head = el('div', 'skill-picker-head');
  head.appendChild(el('span', 'skill-picker-title', TEXT.title));

  const closeBtn = el('button', 'skill-picker-close', '✕');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', TEXT.close);
  head.appendChild(closeBtn);

  const search = el('input', 'skill-picker-search');
  search.type = 'search';
  search.setAttribute('aria-label', TEXT.search);
  search.placeholder = TEXT.search;

  const status = el('div', 'skill-picker-status');
  const retry = el('button', 'skill-picker-retry');
  retry.type = 'button';
  retry.hidden = true;
  status.appendChild(retry);

  const list = el('div', 'skill-picker-list');
  list.setAttribute('role', 'list');

  sheet.appendChild(head);
  sheet.appendChild(search);
  sheet.appendChild(status);
  sheet.appendChild(list);
  root.appendChild(mask);
  root.appendChild(sheet);
  doc.body?.appendChild?.(root);

  return { root, mask, sheet, search, status, retry, closeBtn, list };
}

/**
 * 清洗技能卡片展示描述：剥离系统标记、代码块、反引号/Markdown 噪音与冗长机器触发词尾句，
 * 保留人类可读的核心摘要；若整段仅为触发条件或剥离后为空，则回退保留摘要文本。
 * 绝不剥离 HTML 字符，渲染侧统一经由 textContent 安全转义。
 * @param {string} raw
 * @returns {string}
 */
export function cleanSkillDescription(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.replace(/\r\n?/g, '\n').trim();
  if (!text) return '';

  text = text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/\[hana_reference\][\s\S]*?\[\/hana_reference\]/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ');

  text = text
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|mailto:|#|\/)[^)]*\)/gi, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|\n)\s{0,3}#{1,6}\s+/g, '$1')
    .replace(/(^|\n)\s*[-*•]\s+/g, '$1');

  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return '';

  const tailRe = /(?:^|[。！？.!?]\s*|\s+)(?:Also\s+trigger(?:\s+on)?\b|Trigger\s+(?:phrases|keywords|on)\s*[:：]|Use\s+this\s+skill\s+whenever\b|Do\s+not\s+(?:use|invoke)\b|Don't\s+use\b|Chinese\s+phrasings?\b|触发词\s*[:：]|适用场景\s*[:：]|不要用于\s*[:：]|请勿用于\s*[:：])/i;
  const tailMatch = tailRe.exec(text);
  if (tailMatch) {
    const firstChar = text[tailMatch.index] || '';
    const hasBoundaryPunct = /[。！？.!?]/.test(firstChar);
    const cut = hasBoundaryPunct ? tailMatch.index + 1 : tailMatch.index;
    const prefix = text.slice(0, cut).trim();
    const weightedLen = prefix.replace(/[\u4e00-\u9fff\u3040-\u30ff]/g, 'aa').length;
    if (weightedLen >= (hasBoundaryPunct ? 12 : 16)) {
      text = prefix.replace(/[，,;；:\s]+$/, '').trim();
    }
  }

  const secondaryMatch = /(?:[。！？.!?；;]\s+)(?:Use\s+when\b|When\s+the\s+user\b|If\s+the\s+user\b|Also\s+works?\s+for\b)/i.exec(text);
  if (secondaryMatch) {
    const prefix = text.slice(0, secondaryMatch.index + 1).trim();
    const weightedLen = prefix.replace(/[\u4e00-\u9fff\u3040-\u30ff]/g, 'aa').length;
    if (weightedLen >= 20) {
      text = prefix.replace(/[，,;；:\s]+$/, '').trim();
    }
  }

  if (text.length > 240) {
    text = `${text.slice(0, 239).trimEnd()}…`;
  }
  return text;
}

/**
 * 归一化宿主运行态列表：只在这里做一次，之后一律用内部形状。
 *
 * 每一行都是硬契约：非空字符串 name + 布尔 enabled/active。任意一行缺项或类型不对，
 * 说明宿主换了形状，整份响应按可重试坏契约处理（不能当成「这一项被关掉了」而静默过滤，
 * 否则全坏行的非空响应会伪装成正常空态）。enabled/active 明确为 false、hidden/shadowed
 * 明确为 true 是正常的不可选状态，正常过滤，不报错。
 *
 * @param {any} raw
 * @returns {{ name: string, description: string, searchText: string }[] | null}
 */
function normalizeSkillList(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.skills)) return null;
  const out = [];
  const seen = new Set();
  for (const item of raw.skills) {
    if (!item || typeof item !== 'object') return null;
    if (typeof item.name !== 'string' || !item.name.trim()) return null;
    if (typeof item.enabled !== 'boolean' || typeof item.active !== 'boolean') return null;
    if (!item.enabled || !item.active) continue;
    if (item.hidden === true || item.shadowed === true) continue;
    const name = item.name.trim();
    if (seen.has(name)) continue;
    seen.add(name);
    const rawDesc = typeof item.description === 'string' ? item.description : '';
    out.push({
      name,
      description: cleanSkillDescription(rawDesc),
      searchText: rawDesc,
    });
  }
  return out;
}

/** 两个上下文是否是同一个（principal 比引用，其余比值）。 */
function sameContext(a, b) {
  return Boolean(a) && Boolean(b)
    && a.principal === b.principal
    && a.target === b.target
    && a.agentId === b.agentId
    && a.sessionId === b.sessionId
    && a.path === b.path;
}

/**
 * 一次选择的快照。消费者只读 `skills`，其余字段当不透明令牌原样传回。
 *
 * @typedef {object} SkillSnapshot
 * @property {string[]} skills 已选技能名（独立数组）
 * @property {object} record 版本令牌（记录对象身份）
 * @property {any} principal 身份引用
 * @property {'home'|'chat'} target
 * @property {string} agentId
 * @property {string|null} sessionId
 * @property {string|null} path
 */

/**
 * @param {object} [options]
 * @param {Document} [options.document]
 * @param {(pathname: string) => Promise<any>} [options.api]
 * @param {(target: 'home'|'chat') => ({ principal: any, agentId: string, sessionId?: string, sessionPath?: string }|null)} [options.getContext]
 */
export function createSkillPicker({ document: doc, api, getContext } = {}) {
  if (!doc || typeof doc.createElement !== 'function') {
    throw new TypeError('createSkillPicker requires { document }');
  }
  if (typeof api !== 'function') throw new TypeError('createSkillPicker requires { api }');
  if (typeof getContext !== 'function') throw new TypeError('createSkillPicker requires { getContext }');

  const els = buildPanel(doc);

  /** 已选记录：每条一个上下文 + 一份不可变名称数组；改选换新对象。 */
  let records = [];
  /** 面板状态；null 表示关着。 */
  let panel = null;
  /** 在途列表的令牌：open / retry / clearAll 都会推进，晚到的响应一律丢弃。 */
  let listToken = 0;

  /** 读一次上下文并压成内部形状；宿主没有身份时返回 null。 */
  function readContext(target) {
    const raw = getContext(target);
    if (!raw) return null;
    return {
      principal: raw.principal,
      target,
      agentId: raw.agentId,
      sessionId: raw.sessionId ?? null,
      path: raw.sessionPath ?? null,
    };
  }

  function findRecord(context) {
    return records.find((record) => sameContext(record, context)) || null;
  }

  function selectedNames(context) {
    const record = findRecord(context);
    return record ? record.names : [];
  }

  /** 写选择：空列表即删记录；每次都是新记录对象（＝新的版本令牌）。names 已由入口校验。 */
  function writeSelection(context, names) {
    const next = [...names];
    const index = records.findIndex((record) => sameContext(record, context));
    if (!next.length) {
      if (index >= 0) records = records.filter((_, i) => i !== index);
    } else if (index >= 0) {
      records = records.map((record, i) => (i === index ? { ...context, names: next } : record));
    } else {
      records = [...records, { ...context, names: next }];
    }
    renderChips('home');
    renderChips('chat');
  }

  function renderChips(target) {
    const context = readContext(target);
    const names = context ? selectedNames(context) : [];
    const triggerBtn = doc.getElementById?.(SKILL_BTN_ID[target]);
    if (triggerBtn) {
      const hasSkills = names.length > 0;
      triggerBtn.classList?.toggle?.('has-skills', hasSkills);
      triggerBtn.setAttribute?.('aria-label', hasSkills ? `${TEXT.title}（已选 ${names.length} 个）` : TEXT.title);
    }
    const bar = doc.getElementById?.(CHIP_BAR_ID[target]);
    if (!bar) return;
    clearChildren(bar);
    if (!names.length) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    for (const name of names) {
      const chip = doc.createElement('button');
      chip.type = 'button';
      chip.className = 'skill-chip';
      chip.title = name;
      chip.setAttribute('aria-label', `移除技能 ${name}`);
      const text = doc.createElement('span');
      text.className = 'skill-chip-text';
      text.textContent = name;
      chip.appendChild(text);
      chip.addEventListener('click', () => {
        const live = readContext(target);
        if (!live) return;
        writeSelection(live, selectedNames(live).filter((item) => item !== name));
      });
      bar.appendChild(chip);
    }
  }

  function setStatus(message) {
    clearChildren(els.status);
    if (message) {
      const text = doc.createElement('span');
      text.className = 'skill-picker-status-text';
      text.textContent = message;
      els.status.appendChild(text);
    }
    els.status.appendChild(els.retry);
    // 正常的列表态不占一行：既没文案也没重试按钮时整块收起。
    els.status.hidden = !message && els.retry.hidden;
  }

  function isSelected(name) {
    if (!panel) return false;
    return selectedNames(panel.context).includes(name);
  }

  function renderList() {
    clearChildren(els.list);
    if (!panel) return;

    const showRetry = panel.status === STATUS.error;
    els.retry.hidden = !showRetry;
    els.retry.textContent = showRetry ? TEXT.retry : '';

    if (panel.status === STATUS.loading) {
      setStatus(TEXT.loading);
      return;
    }
    if (panel.status === STATUS.error) {
      setStatus(panel.message || TEXT.failed);
      return;
    }

    const query = panel.query.trim().toLowerCase();
    const visible = query
      ? panel.skills.filter((skill) => skill.name.toLowerCase().includes(query)
        || skill.description.toLowerCase().includes(query)
        || (skill.searchText && skill.searchText.toLowerCase().includes(query)))
      : panel.skills;

    if (!panel.skills.length) {
      setStatus(TEXT.empty);
      return;
    }
    if (!visible.length) {
      setStatus(TEXT.noMatch);
      return;
    }
    setStatus('');

    for (const skill of visible) {
      const selected = isSelected(skill.name);
      const row = doc.createElement('button');
      row.type = 'button';
      row.className = selected ? 'skill-picker-item is-selected' : 'skill-picker-item';
      row.setAttribute('aria-pressed', selected ? 'true' : 'false');

      const name = doc.createElement('span');
      name.className = 'skill-picker-item-name';
      name.textContent = skill.name;
      row.appendChild(name);

      if (skill.description) {
        const desc = doc.createElement('span');
        desc.className = 'skill-picker-item-desc';
        desc.textContent = skill.description;
        row.appendChild(desc);
      }

      row.addEventListener('click', () => {
        if (!panel) return;
        const live = readContext(panel.target);
        if (!live || !sameContext(live, panel.context)) {
          refresh();
          return;
        }
        const current = selectedNames(live);
        const next = current.includes(skill.name)
          ? current.filter((item) => item !== skill.name)
          : [...current, skill.name];
        writeSelection(live, next);
        // 选完即用：立刻收起面板露出输入框，并把焦点交给输入框方便接着打字。
        close({ focusInput: true });
      });

      els.list.appendChild(row);
    }
  }

  /** 拉一次列表：token + 上下文双重校验，晚到或串上下文的结果都不写回。 */
  async function loadList(context) {
    const token = ++listToken;
    const stillMine = () => panel !== null
      && sameContext(panel.context, context)
      && sameContext(readContext(context.target), context)
      && token === listToken;

    let raw;
    try {
      const parts = [`agentId=${encodeURIComponent(context.agentId)}`, 'runtime=1'];
      if (context.target === 'chat' && context.sessionId) parts.push(`sessionId=${encodeURIComponent(context.sessionId)}`);
      raw = await api(`/api/skills?${parts.join('&')}`);
    } catch {
      if (!stillMine()) return;
      panel.status = STATUS.error;
      panel.message = TEXT.failed;
      renderList();
      return;
    }
    if (!stillMine()) return;

    const skills = normalizeSkillList(raw);
    if (skills === null) {
      panel.status = STATUS.error;
      panel.message = TEXT.broken;
      renderList();
      return;
    }
    panel.skills = skills;
    panel.status = STATUS.ready;
    panel.query = '';
    els.search.value = '';

    // 成功刷新就把失效名称从已选区剪掉：运行时停用/隐藏掉的技能不能再进快照。
    // 只有真的少了名称才写新记录——没变就不换版本，免得已经发出去的旧快照 consume 不到。
    const available = new Set(skills.map((item) => item.name));
    const record = findRecord(context);
    if (record) {
      const kept = record.names.filter((name) => available.has(name));
      if (kept.length < record.names.length) writeSelection(context, kept);
    }

    renderList();
  }

  function retry() {
    if (!panel) return;
    panel.status = STATUS.loading;
    renderList();
    void loadList(panel.context);
  }

  /**
   * 打开面板：只在这一次读宿主列表。
   * @param {'home'|'chat'} target
   */
  async function open(target) {
    const context = readContext(target);
    if (!context) return;

    panel = { target, context, skills: [], query: '', status: STATUS.loading, message: '' };
    els.root.hidden = false;
    // 焦点落在关闭按钮上：不聚焦搜索框，免得一开面板就弹软键盘。
    els.closeBtn.focus?.();
    els.search.value = '';
    els.status.appendChild(els.retry);
    els.retry.hidden = true;
    renderList();
    renderChips(target);
    await loadList(context);
  }

  function close({ focusInput = false } = {}) {
    if (!panel) {
      els.root.hidden = true;
      return;
    }
    const target = panel.target;
    // 先退焦再隐藏：否则 WebView 会报 aria-hidden 上有焦点后代。
    blurFocusWithin(doc, els.root);
    els.root.hidden = true;
    panel = null;
    // 点选技能后直接回输入框打字；点遮罩/✕/返回键取消则回到触发按钮（✦）。
    const nextFocus = (focusInput && doc.getElementById?.(INPUT_ID[target]))
      || doc.getElementById?.(SKILL_BTN_ID[target]);
    if (nextFocus && typeof nextFocus.focus === 'function') nextFocus.focus();
  }

  function back() {
    if (!panel) return false;
    close();
    return true;
  }

  /**
   * 上下文可能变了：只重画 chip 区并在必要时收起旧面板，不发请求。
   */
  function refresh() {
    renderChips('home');
    renderChips('chat');
    if (!panel) return;
    const live = readContext(panel.target);
    if (!live || !sameContext(live, panel.context)) {
      listToken += 1;
      close();
    }
  }

  function clearAll() {
    records = [];
    listToken += 1;
    els.search.value = '';
    if (panel) close();
    renderChips('home');
    renderChips('chat');
  }

  /**
   * 取快照：消费者只读 skills，其余原样传回 consume / handoff。
   * @param {'home'|'chat'} target
   * @returns {SkillSnapshot|null}
   */
  function capture(target) {
    const context = readContext(target);
    if (!context) return null;
    const record = findRecord(context);
    if (!record || !record.names.length) return null;
    return {
      skills: record.names.slice(),
      record,
      principal: context.principal,
      target: context.target,
      agentId: context.agentId,
      sessionId: context.sessionId,
      path: context.path,
    };
  }

  /** 从快照还原它自己的上下文（不读 getContext，避免落到当前上下文上）。
   * @param {SkillSnapshot|null} snapshot
   */
  function contextFromSnapshot(snapshot) {
    if (!snapshot) return null;
    return {
      principal: snapshot.principal,
      target: snapshot.target,
      agentId: snapshot.agentId,
      sessionId: snapshot.sessionId,
      path: snapshot.path,
    };
  }

  /** 消费：只有当前记录仍是快照拿到的那个版本时才清，改选过就不动。
   * @param {SkillSnapshot|null} snapshot
   */
  function consume(snapshot) {
    const context = contextFromSnapshot(snapshot);
    if (!context) return;
    if (findRecord(context) !== snapshot.record) return;
    writeSelection(context, []);
  }

  /**
   * 首页首发安全移交：把首页快照给当前会话；首页源选择未改才消费首页。
   * @param {SkillSnapshot|null} snapshot
   */
  function handoff(snapshot) {
    if (!snapshot || !snapshot.skills.length) return;
    const chat = readContext('chat');
    if (!chat) return;
    writeSelection(chat, snapshot.skills);

    const home = contextFromSnapshot(snapshot);
    if (findRecord(home) === snapshot.record) writeSelection(home, []);
  }

  els.mask.addEventListener('click', () => close());
  els.closeBtn.addEventListener('click', () => close());
  els.retry.addEventListener('click', () => retry());
  els.search.addEventListener('input', () => {
    if (!panel) return;
    panel.query = String(els.search.value ?? '');
    renderList();
  });
  doc.addEventListener('keydown', (event) => {
    if (!panel) return;
    if (event?.key !== 'Escape') return;
    event.preventDefault?.();
    close();
  });

  // 构造时先把两个已选区压成空态：页面刷新/重建后不能留着上一次的 chip 残影。
  renderChips('home');
  renderChips('chat');

  return { open, close, back, refresh, clearAll, capture, consume, handoff };
}
