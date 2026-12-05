/* tests/slash_commands.test.mjs — web/slash-commands.js 契约与交互单测 */

import assert from 'node:assert/strict';
import {
  buildSlashSocketPayload,
  createSlashCommands,
  filterCommands,
  matchKnownSlashCommand,
  normalizeSlashCommands,
  parseSlashQuery,
} from '../web/slash-commands.js';

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err?.stack || err}`);
  }
}

function createMockDom({ width = 390, height = 844 } = {}) {
  const byId = new Map();
  const docListeners = new Map();
  const winListeners = new Map();

  class MockClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    add(...cls) { cls.forEach((c) => c && this.set.add(c)); }
    remove(...cls) { cls.forEach((c) => this.set.delete(c)); }
    toggle(c, force) {
      if (force === undefined) {
        if (this.set.has(c)) { this.set.delete(c); return false; }
        this.set.add(c); return true;
      }
      if (force) { this.set.add(c); return true; }
      this.set.delete(c); return false;
    }
    contains(c) { return this.set.has(c); }
    toString() { return [...this.set].join(' '); }
  }

  class MockElement {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this._id = '';
      this._className = '';
      this.classList = new MockClassList(this);
      this.style = {};
      this.children = [];
      this.parentNode = null;
      this.textContent = '';
      this.value = '';
      this.hidden = false;
      this.disabled = false;
      this.readOnly = false;
      this.type = '';
      this.attributes = new Map();
      this._listeners = new Map();
      this.focused = false;
      this.blurCount = 0;
      this.focusCount = 0;
      this.selectionStart = 0;
      this.selectionEnd = 0;
      this._rect = { left: 12, top: 720, width: width - 24, height: 84, right: width - 12, bottom: 804 };
    }
    set id(val) {
      this._id = val;
      if (val) byId.set(val, this);
    }
    get id() { return this._id; }
    set className(val) {
      this._className = String(val || '');
      this.classList.set = new Set(this._className.split(/\s+/).filter(Boolean));
    }
    get className() {
      return this.classList.toString() || this._className;
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    contains(node) {
      if (!node) return false;
      if (node === this) return true;
      return this.children.some((c) => c.contains(node));
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this._listeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    }
    async click() {
      if (this.disabled) return;
      for (const fn of [...(this._listeners.get('click') || [])]) {
        await fn({ type: 'click', target: this, currentTarget: this, preventDefault() {} });
      }
    }
    dispatchEvent(ev) {
      for (const fn of [...(this._listeners.get(ev.type) || [])]) {
        fn({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...ev });
      }
    }
    getBoundingClientRect() {
      return this._rect;
    }
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    }
    focus() {
      this.focused = true;
      this.focusCount += 1;
      doc.activeElement = this;
    }
    blur() {
      this.focused = false;
      this.blurCount += 1;
      if (doc.activeElement === this) doc.activeElement = body;
    }
    scrollIntoView() {}
    querySelectorAll(predicate) {
      const out = [];
      for (const c of this.children) {
        if (predicate(c)) out.push(c);
        out.push(...c.querySelectorAll(predicate));
      }
      return out;
    }
  }

  const body = new MockElement('body');
  const win = {
    innerWidth: width,
    innerHeight: height,
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const list = winListeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
  };
  const doc = {
    body,
    activeElement: null,
    documentElement: { clientWidth: width, clientHeight: height },
    defaultView: win,
    createElement: (tag) => new MockElement(tag),
    getElementById: (id) => byId.get(id) || null,
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const list = docListeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    dispatchDocEvent: (type, ev) => {
      for (const fn of [...(docListeners.get(type) || [])]) {
        fn({ type, preventDefault() {}, ...ev });
      }
    },
  };

  return { doc, body, win, byId, docListeners, winListeners };
}

const SAMPLE_COMMANDS = [
  { name: 'help', aliases: ['h', '?'], description: '查看可用命令列表' },
  { name: 'compact', aliases: ['c'], description: '压缩当前会话上下文' },
  { name: 'model', aliases: ['m'], description: '切换语言模型' },
  { name: 'clear', aliases: ['cls'], description: '清空或新建上下文' },
  { name: 'status', aliases: [], description: '查看当前会话 model 与上下文状态' },
];

await t('parseSlashQuery：仅识别以 / 开头的单行命令前缀，拒绝换行/空格/路径', () => {
  assert.equal(parseSlashQuery('/'), '');
  assert.equal(parseSlashQuery('/he'), 'he');
  assert.equal(parseSlashQuery('/model'), 'model');
  assert.equal(parseSlashQuery('/mcp:list'), 'mcp:list');

  assert.equal(parseSlashQuery(''), null);
  assert.equal(parseSlashQuery('hello'), null);
  assert.equal(parseSlashQuery(' /he'), null);
  assert.equal(parseSlashQuery('/he '), null);
  assert.equal(parseSlashQuery('/help me'), null);
  assert.equal(parseSlashQuery('/he\nworld'), null);
  assert.equal(parseSlashQuery('/he\r\n'), null);
  assert.equal(parseSlashQuery('/usr/bin/node'), null);
  assert.equal(parseSlashQuery(null), null);
  assert.equal(parseSlashQuery(123), null);
});

await t('filterCommands：精确 > 别名精确 > 前缀 > 别名前缀 > 子串 > 描述，稳定排序', () => {
  assert.deepEqual(
    filterCommands(SAMPLE_COMMANDS, '').map((c) => c.name),
    ['help', 'compact', 'model', 'clear', 'status'],
  );

  // query='m'：精确别名 'm' (model) > 名称子串 (compact) > 描述子串 (status)
  assert.deepEqual(
    filterCommands(SAMPLE_COMMANDS, 'm').map((c) => c.name),
    ['model', 'compact', 'status'],
  );

  // query='model'：name 精确命中 model 排在 description 命中 model 的 status 之前
  assert.deepEqual(
    filterCommands(SAMPLE_COMMANDS, 'model').map((c) => c.name),
    ['model', 'status'],
  );

  // query='/CLS'：支持前导 / 与大小写不敏感别名命中
  assert.deepEqual(
    filterCommands(SAMPLE_COMMANDS, '/CLS').map((c) => c.name),
    ['clear'],
  );

  // query='c'：前缀 compact、clear，然后 description/alias 匹配
  assert.deepEqual(
    filterCommands(SAMPLE_COMMANDS, 'c').map((c) => c.name),
    ['compact', 'clear'],
  );

  assert.deepEqual(filterCommands(SAMPLE_COMMANDS, 'not-exist'), []);
});

await t('matchKnownSlashCommand：精确匹配已知命令或别名，不误杀文件路径并默认排除 /compact', () => {
  const m1 = matchKnownSlashCommand('/help', SAMPLE_COMMANDS);
  assert.ok(m1);
  assert.equal(m1.name, 'help');
  assert.equal(m1.matchedBy, 'help');
  assert.equal(m1.args, '');

  const m2 = matchKnownSlashCommand('  /m  claude-sonnet  ', SAMPLE_COMMANDS);
  assert.ok(m2);
  assert.equal(m2.name, 'model');
  assert.equal(m2.matchedBy, 'm');
  assert.equal(m2.args, 'claude-sonnet');
  assert.equal(m2.text, '/m  claude-sonnet');

  // 不误杀文件路径与多行内容
  assert.equal(matchKnownSlashCommand('/usr/bin/node', SAMPLE_COMMANDS), null);
  assert.equal(matchKnownSlashCommand('/etc/hosts check', SAMPLE_COMMANDS), null);
  assert.equal(matchKnownSlashCommand('// TODO: fix this', SAMPLE_COMMANDS), null);
  assert.equal(matchKnownSlashCommand('/help\nsecond line', SAMPLE_COMMANDS), null);
  assert.equal(matchKnownSlashCommand('/unknown', SAMPLE_COMMANDS), null);
  assert.equal(matchKnownSlashCommand('plain text /help', SAMPLE_COMMANDS), null);
  assert.equal(matchKnownSlashCommand('/help', []), null);

  // 默认排除 /compact，交给 session-controls 优先处理
  assert.equal(matchKnownSlashCommand('/compact', SAMPLE_COMMANDS), null);
  assert.equal(matchKnownSlashCommand('/c', SAMPLE_COMMANDS), null);
  const mCompact = matchKnownSlashCommand('/compact', SAMPLE_COMMANDS, { excludeCompact: false });
  assert.equal(mCompact?.name, 'compact');
});

await t('normalizeSlashCommands 与 buildSlashSocketPayload 契约校验', () => {
  assert.equal(normalizeSlashCommands(null), null);
  assert.equal(normalizeSlashCommands({}), null);
  const norm = normalizeSlashCommands({
    commands: [
      { name: '/help', aliases: ['h', 'HELP', '/?'], description: ' 帮助 ' },
      { name: 'help', description: 'duplicate' },
      { name: '', description: 'bad' },
    ],
  });
  assert.equal(norm?.length, 1);
  assert.deepEqual(norm?.[0].aliases, ['h', '?']);
  assert.equal(norm?.[0].description, '帮助');

  assert.deepEqual(
    buildSlashSocketPayload(' /model gpt-4o ', { sessionId: 's1', path: '/tmp/s1.jsonl' }),
    { type: 'slash', sessionId: 's1', sessionPath: '/tmp/s1.jsonl', text: '/model gpt-4o' },
  );
  assert.equal(buildSlashSocketPayload('hello', { sessionId: 's1' }), null);
});

await t('createSlashCommands：按需加载缓存、浮层展示 aliases/desc、点击填入 /<name> 并回焦', async () => {
  const { doc } = createMockDom({ width: 320, height: 640 });
  const input = doc.createElement('textarea');
  input.id = 'input';
  const composer = doc.createElement('div');
  composer.id = 'composer';
  composer._rect = { left: 8, top: 500, width: 304, height: 88, right: 312, bottom: 588 };
  doc.body.appendChild(composer);
  composer.appendChild(input);

  let apiCalls = 0;
  const picked = [];
  const slash = createSlashCommands({
    document: doc,
    api: async (pathname) => {
      assert.equal(pathname, '/api/commands');
      apiCalls += 1;
      return { commands: SAMPLE_COMMANDS };
    },
    getInputEl: () => input,
    getAnchorEl: () => composer,
    onPickCommand: (cmd, ctx) => picked.push({ name: cmd.name, fillText: ctx.fillText }),
  });

  input.value = '/';
  await slash.syncFromInput();
  assert.equal(apiCalls, 1);
  assert.equal(slash.isOpen(), true);
  assert.equal(slash.root.hidden, false);

  // 窄屏 320px 下浮层宽度不超过视口安全边界（320 - 24 = 296）
  assert.equal(slash.root.style.width, '296px');
  assert.equal(slash.root.style.left, '12px');

  const items = slash.root.querySelectorAll((el) => el.classList.contains('slash-commands-item'));
  assert.equal(items.length, 5);
  assert.equal(items[0].getAttribute('data-command'), 'help');
  const aliasNodes = items[0].querySelectorAll((el) => el.classList.contains('slash-commands-alias'));
  assert.deepEqual(aliasNodes.map((n) => n.textContent), ['/h', '/?']);
  const descNode = items[0].querySelectorAll((el) => el.classList.contains('slash-commands-desc'))[0];
  assert.equal(descNode.textContent, '查看可用命令列表');

  // 再次输入命中内存缓存，不重复请求 /api/commands
  input.value = '/mo';
  await slash.syncFromInput();
  assert.equal(apiCalls, 1);
  const filteredItems = slash.root.querySelectorAll((el) => el.classList.contains('slash-commands-item'));
  assert.deepEqual(
    filteredItems.map((el) => el.getAttribute('data-command')),
    ['model', 'status'],
  );

  // 点击条目：填入 '/model ' 并回焦输入框，关闭浮层
  await filteredItems[0].click();
  assert.equal(input.value, '/model ');
  assert.equal(input.focused, true);
  assert.equal(slash.isOpen(), false);
  assert.equal(slash.root.hidden, true);
  assert.deepEqual(picked, [{ name: 'model', fillText: '/model ' }]);

  slash.dispose();
});

await t('createSlashCommands：键盘 ArrowDown/ArrowUp/Enter/Tab/Escape 与 onSelect 自定义接管', async () => {
  const { doc } = createMockDom();
  const input = doc.createElement('textarea');
  input.id = 'input';
  doc.body.appendChild(input);

  const selected = [];
  const slash = createSlashCommands({
    document: doc,
    api: async () => ({ commands: SAMPLE_COMMANDS }),
    getInputEl: () => input,
  });

  input.value = '/c';
  await slash.syncFromInput();
  assert.equal(slash.isOpen(), true);
  // 匹配 compact(0), clear(1)
  let items = slash.root.querySelectorAll((el) => el.classList.contains('slash-commands-item'));
  assert.equal(items.length, 2);
  assert.equal(items[0].classList.contains('is-active'), true);

  // ArrowDown 移动到 clear
  let prevented = false;
  assert.equal(slash.handleKeydown({ key: 'ArrowDown', preventDefault() { prevented = true; } }), true);
  assert.equal(prevented, true);
  assert.equal(items[0].classList.contains('is-active'), false);
  assert.equal(items[1].classList.contains('is-active'), true);

  // IME 组字态下 Enter 不拦截
  assert.equal(slash.handleKeydown({ key: 'Enter', isComposing: true, preventDefault() { throw new Error('should not prevent'); } }), false);

  // Enter 选中高亮项 clear，preventDefault 防止直接发出半截 /c
  let enterPrevented = false;
  assert.equal(slash.handleKeydown({ key: 'Enter', preventDefault() { enterPrevented = true; } }), true);
  assert.equal(enterPrevented, true);
  assert.equal(input.value, '/clear ');
  assert.equal(slash.isOpen(), false);

  // Tab 也可补全；无匹配时 Enter 不阻止默认提交
  input.value = '/nomatch';
  await slash.syncFromInput();
  assert.equal(slash.isOpen(), true);
  let noMatchPrevented = false;
  assert.equal(slash.handleKeydown({ key: 'Enter', preventDefault() { noMatchPrevented = true; } }), false);
  assert.equal(noMatchPrevented, false);

  // Escape 收起并回焦
  let escPrevented = false;
  assert.equal(slash.handleKeydown({ key: 'Escape', preventDefault() { escPrevented = true; } }), true);
  assert.equal(escPrevented, true);
  assert.equal(slash.isOpen(), false);
  assert.equal(input.focused, true);

  slash.dispose();

  // 验证传入 onSelect 时由调用方决定填入或触发
  const customSlash = createSlashCommands({
    document: doc,
    api: async () => ({ commands: SAMPLE_COMMANDS }),
    getInputEl: () => input,
    onSelect: (cmd, ctx) => selected.push({ name: cmd.name, fillText: ctx.fillText }),
  });
  input.value = '/he';
  await customSlash.syncFromInput();
  customSlash.handleKeydown({ key: 'Tab', preventDefault() {} });
  assert.deepEqual(selected, [{ name: 'help', fillText: '/help ' }]);
  // onSelect 接管时未自动改写 input.value
  assert.equal(input.value, '/he');
  customSlash.dispose();
});

await t('createSlashCommands：隐藏前退焦防 Blocked aria-hidden、外部点击与 back()', async () => {
  const { doc } = createMockDom();
  const input = doc.createElement('textarea');
  input.id = 'input';
  const outside = doc.createElement('div');
  doc.body.appendChild(input);
  doc.body.appendChild(outside);

  const slash = createSlashCommands({
    document: doc,
    api: async () => ({ commands: SAMPLE_COMMANDS }),
    getInputEl: () => input,
  });

  input.value = '/';
  await slash.syncFromInput();
  assert.equal(slash.isOpen(), true);

  // 模拟焦点落在浮层内的某一行
  const firstItem = slash.root.querySelectorAll((el) => el.classList.contains('slash-commands-item'))[0];
  firstItem.focus();
  assert.equal(doc.activeElement, firstItem);

  // back() 关闭前应先退掉浮层内焦点再 hidden=true
  assert.equal(slash.back(), true);
  assert.equal(firstItem.blurCount, 1);
  assert.equal(slash.root.hidden, true);
  assert.equal(slash.back(), false);

  // 重新打开并点外部关闭
  input.value = '/m';
  await slash.syncFromInput();
  assert.equal(slash.isOpen(), true);
  doc.dispatchDocEvent('pointerdown', { target: outside });
  assert.equal(slash.isOpen(), false);

  slash.dispose();
});

await t('createSlashCommands：加载失败降级与重试、登出 reset() 清缓存并作废在途响应', async () => {
  const { doc } = createMockDom();
  const input = doc.createElement('textarea');
  input.id = 'input';
  doc.body.appendChild(input);

  let mode = 'fail';
  const notices = [];
  let apiCount = 0;
  /** @type {(val: any) => void} */
  let resolveSlow = () => {};

  const slash = createSlashCommands({
    document: doc,
    api: async () => {
      apiCount += 1;
      if (mode === 'fail') throw new Error('network error');
      if (mode === 'slow') {
        return new Promise((resolve) => { resolveSlow = resolve; });
      }
      return { commands: SAMPLE_COMMANDS };
    },
    getInputEl: () => input,
    onNotice: (msg, opts) => notices.push({ msg, level: opts?.level }),
  });

  // 1. 失败降级：不抛异常、显示重试按钮、连续打字不重复刷通知
  input.value = '/';
  await slash.syncFromInput();
  assert.equal(slash.isOpen(), true);
  assert.equal(notices.length, 1);
  const retryBtn = slash.root.querySelectorAll((el) => el.classList.contains('slash-commands-retry'))[0];
  assert.equal(retryBtn.hidden, false);

  input.value = '/he';
  await slash.syncFromInput();
  assert.equal(apiCount, 1);
  assert.equal(notices.length, 1);

  // 2. 点击重试成功恢复
  mode = 'ok';
  await retryBtn.click();
  assert.equal(apiCount, 2);
  assert.equal(retryBtn.hidden, true);
  const items = slash.root.querySelectorAll((el) => el.classList.contains('slash-commands-item'));
  assert.equal(items.length, 1);
  assert.equal(items[0].getAttribute('data-command'), 'help');

  // 3. reset() 清理内存缓存
  slash.reset();
  assert.equal(slash.isOpen(), false);
  assert.deepEqual(slash.getCommands(), []);

  // 4. 在途请求在 reset() 之后才返回，不得污染新态缓存
  mode = 'slow';
  input.value = '/';
  const slowPromise = slash.syncFromInput();
  slash.reset();
  resolveSlow({ commands: [{ name: 'stale', description: 'should be ignored' }] });
  await slowPromise;
  assert.deepEqual(slash.getCommands(), []);

  slash.dispose();
});

if (bad > 0) {
  console.error(`\n${bad} test(s) failed`);
  process.exit(1);
}
console.log('\nAll slash_commands tests passed');
