/* tests/skill_picker.test.mjs
 *
 * web/skill-picker.js 的视图/状态测试（Task 1）。
 * 跑法：node tests/skill_picker.test.mjs
 *
 * 只测独立模块：用 createHarness().doc 造假 DOM，不 loadApp、不碰 app.js。
 * 覆盖：运行态过滤与同名去重、只读 name/description、恶意 HTML 不执行、搜索、
 * 勾选/取消、chip 空态、关闭（遮罩 / ✕ / Escape / back）只关本层、安全退焦、
 * 403 与坏契约的可重试错误、旧请求、owner/助手/会话隔离、快照版本消费与改选保留、
 * 首页 handoff、refresh/clearAll，以及一条读 CSS 文本的样式契约。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHarness } from './support/app_harness.mjs';
import { createSkillPicker } from '../web/skill-picker.js';

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

/** 跑完当前微任务队列，不依赖真实时间。 */
async function tick(turns = 12) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const OWNER_A = { id: 'owner-a' };
const OWNER_B = { id: 'owner-b' };

/** 一条运行态有效的技能条目。 */
const skill = (name, extra = {}) => ({
  name,
  description: `${name} 的说明`,
  enabled: true,
  active: true,
  hidden: false,
  shadowed: false,
  ...extra,
});

const okList = (...names) => ({ skills: names.map((n) => skill(n)) });

/** 取一条 CSS 规则的声明块（从 `selector {` 到最近的 `}`）。 */
function cssBlock(css, selector) {
  const start = css.indexOf(`${selector} {`);
  assert.notEqual(start, -1, `CSS 里必须有 ${selector} 规则`);
  const end = css.indexOf('}', start);
  return css.slice(start, end);
}

function mount({ home = null, chat = null, api } = {}) {
  const h = createHarness();
  const doc = h.doc;
  h.getEl('homeSkillBar');
  h.getEl('skillBar');
  h.getEl('btnHomeSkills');
  h.getEl('btnSkills');

  const state = {
    home: home || { principal: OWNER_A, agentId: 'agent-1' },
    chat,
  };
  // 假 DOM 的 doc.dispatchEvent 只传 type，不传 key；这里自己收住注册的监听器，
  // 好让 Escape 用例用真事件形状调用面板注册的那个 handler。
  const docListeners = new Map();
  const addDocListener = doc.addEventListener.bind(doc);
  doc.addEventListener = (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
    addDocListener(type, fn);
  };
  const requests = [];
  const picker = createSkillPicker({
    document: doc,
    api: (pathname) => {
      requests.push(pathname);
      return api(pathname);
    },
    getContext: (target) => (target === 'home' ? state.home : state.chat),
  });

  const panel = () => h.allNodes.find((node) => node.id === 'skillPicker') || null;
  const rows = () => {
    const root = panel();
    return root ? h.findAll(root, '.skill-picker-item') : [];
  };
  const rowTexts = () => rows().map((row) => h.textOf(row));
  const chipTexts = (target) => {
    const bar = h.getEl(target === 'home' ? 'homeSkillBar' : 'skillBar');
    return (bar.children || []).map((child) => child.textContent);
  };
  const barHidden = (target) => h.getEl(target === 'home' ? 'homeSkillBar' : 'skillBar').hidden;
  const statusText = () => {
    const root = panel();
    const node = root ? h.find(root, '.skill-picker-status-text') : null;
    return node ? node.textContent : '';
  };
  const pressEscape = () => {
    for (const fn of docListeners.get('keydown') || []) fn({ type: 'keydown', key: 'Escape', preventDefault() {} });
  };
  const clickRow = (name) => {
    const row = rows().find((node) => node.textContent.includes(name));
    assert.ok(row, `必须能找到技能行：${name}`);
    row.dispatchEvent('click');
  };
  const search = (value) => {
    const root = panel();
    const input = h.find(root, '.skill-picker-search');
    assert.ok(input, '面板里必须有搜索框');
    input.value = value;
    input.dispatchEvent('input');
  };

  return { h, doc, picker, requests, state, panel, rows, rowTexts, chipTexts, barHidden, statusText, clickRow, search, pressEscape };
}

/* ---------------- 构造与面板 ---------------- */

test('构造：面板挂到 body、默认隐藏、id=skillPicker，两个 chip 区空态隐藏', () => {
  const m = mount();

  const panel = m.panel();
  assert.ok(panel, '构造函数必须创建 #skillPicker 并挂到 body');
  assert.equal(panel.hidden, true, '面板默认隐藏');
  assert.equal(panel.parentNode, m.doc.body, '面板挂在 body 上');
  assert.equal(m.barHidden('home'), true, '首页 chip 区空态隐藏');
  assert.equal(m.barHidden('chat'), true, '聊天 chip 区空态隐藏');
  assert.deepEqual(m.requests, [], '构造时不得发请求');
});

/* ---------------- open：请求、归一化与过滤 ---------------- */

test('open(home)：按 agentId 编码请求运行态列表，只渲染启用且运行态有效的项', async () => {
  const m = mount({
    api: async () => ({
      skills: [
        skill('写作'),
        skill('已停用', { enabled: false }),
        skill('未激活', { active: false }),
        skill('隐藏项', { hidden: true }),
        skill('被覆盖', { shadowed: true }),
        skill('写作'),
        skill('调研', { description: '查资料并汇总' }),
      ],
    }),
  });

  await m.picker.open('home');

  assert.deepEqual(m.requests, ['/api/skills?agentId=agent-1&runtime=1'], '只在此入口读一次运行态列表');
  assert.deepEqual(m.rowTexts(), ['写作 写作 的说明', '调研 查资料并汇总'], '过滤停用/未激活/隐藏/被覆盖项并去重，保留宿主顺序');
  assert.equal(m.panel().hidden, false, '打开后面板显示');
});

test('open(chat)：有 sessionId 时追加编码参数，没有时不追加', async () => {
  const withSession = mount({
    chat: { principal: OWNER_A, agentId: 'agent/1', sessionId: 'sess 1', sessionPath: 'C:/s/x.jsonl' },
    api: async () => okList('写作'),
  });
  await withSession.picker.open('chat');
  assert.deepEqual(withSession.requests, ['/api/skills?agentId=agent%2F1&runtime=1&sessionId=sess%201']);

  const noSession = mount({
    chat: { principal: OWNER_A, agentId: 'agent-1', sessionPath: 'C:/s/x.jsonl' },
    api: async () => okList('写作'),
  });
  await noSession.picker.open('chat');
  assert.deepEqual(noSession.requests, ['/api/skills?agentId=agent-1&runtime=1'], '没有 sessionId 时不追加参数');
});

test('列表只用 name/description：恶意 HTML 名称不执行，也不暴露 filePath', async () => {
  const evil = '<img src=x onerror="alert(1)">';
  const m = mount({
    api: async () => ({
      skills: [{ name: evil, description: '<b>粗体</b>', enabled: true, active: true, filePath: 'C:/secret/SKILL.md', body: '正文' }],
    }),
  });

  await m.picker.open('home');

  const row = m.rows()[0];
  assert.ok(row, '恶意名称也要渲染成一行');
  assert.equal(row.textContent.includes(evil), true, '名称按纯文本渲染');
  assert.equal(row.textContent.includes('<b>粗体</b>'), true, '描述按纯文本渲染');
  assert.equal(row.querySelector('img'), null, '名称里的 img 不得被解析成节点');
  assert.equal(row.querySelector('b'), null, '描述里的 b 不得被解析成节点');
  assert.equal(row.textContent.includes('secret'), false, '不得渲染宿主文件路径');
});

/* ---------------- 搜索 ---------------- */

test('搜索：按名称与描述过滤，无结果给出可读空态', async () => {
  const m = mount({
    api: async () => ({
      skills: [
        skill('写作', { description: '润色与改写' }),
        skill('调研', { description: '查资料' }),
      ],
    }),
  });
  await m.picker.open('home');

  m.search('润色');
  assert.deepEqual(m.rowTexts(), ['写作 润色与改写'], '描述命中也要保留');

  m.search('调研');
  assert.deepEqual(m.rowTexts(), ['调研 查资料'], '名称命中');

  m.search('不存在的词');
  assert.deepEqual(m.rows(), [], '没有匹配项时列表为空');
  assert.match(m.statusText(), /没有匹配|无匹配/, '搜索无结果要有可读提示');

  m.search('');
  assert.equal(m.rows().length, 2, '清空搜索恢复全量');
});

/* ---------------- 勾选 / 取消 / chip ---------------- */

test('点选即用并自动收起聚焦输入框，再开可叠加/反选，chip 也能移除', async () => {
  const m = mount({
    chat: { principal: OWNER_A, agentId: 'agent-1', sessionId: 'sess-1' },
    api: async () => okList('写作', '调研'),
  });
  const chatInput = m.h.getEl('input');
  let inputFocused = 0;
  chatInput.focus = () => { inputFocused += 1; m.doc.activeElement = chatInput; };

  await m.picker.open('chat');

  assert.equal(m.barHidden('chat'), true, '未选时 chip 区隐藏');

  m.clickRow('写作');
  assert.equal(m.panel().hidden, true, '点选技能后立刻收起面板露出输入框');
  assert.equal(inputFocused, 1, '点选技能后焦点交给对应输入框方便直接开打');
  assert.deepEqual(m.chipTexts('chat'), ['写作'], '选中后出现 chip');
  assert.equal(m.barHidden('chat'), false);
  assert.equal(m.barHidden('home'), true, '不要动另一个上下文的 chip 区');

  await m.picker.open('chat');
  m.clickRow('调研');
  assert.equal(m.panel().hidden, true, '再次点选仍自动收起');
  assert.deepEqual(m.chipTexts('chat'), ['写作', '调研'], '再开继续叠加多选按选择顺序排列');

  await m.picker.open('chat');
  m.clickRow('写作');
  assert.deepEqual(m.chipTexts('chat'), ['调研'], '再点一次取消该项并收起');

  const chip = m.h.doc.getElementById('skillBar').children[0];
  chip.dispatchEvent('click');
  assert.deepEqual(m.chipTexts('chat'), [], '点 chip 上的移除按钮也能取消');
  assert.equal(m.barHidden('chat'), true, '全空后 chip 区重新隐藏');
});

/* ---------------- 关闭：只关本层 ---------------- */

test('关闭：遮罩、✕、Escape、back 都只关技能面板，不动底层页面', async () => {
  const m = mount({ api: async () => okList('写作') });
  // 底层假抽屉：关闭技能面板不得改变它。
  const drawer = m.h.getEl('drawerPanel');
  drawer.classList.add('open');

  await m.picker.open('home');
  assert.equal(m.picker.back(), true, '打开时 back 必须消费并返回 true');
  assert.equal(m.panel().hidden, true, 'back 关闭面板');
  assert.equal(drawer.classList.contains('open'), true, '底层抽屉不受影响');
  assert.equal(m.picker.back(), false, '未打开时 back 返回 false');

  await m.picker.open('home');
  m.h.find(m.panel(), '.skill-picker-mask').dispatchEvent('click');
  assert.equal(m.panel().hidden, true, '点遮罩关闭');
  assert.equal(drawer.classList.contains('open'), true, '点遮罩不影响底层');

  await m.picker.open('home');
  m.h.find(m.panel(), '.skill-picker-close').dispatchEvent('click');
  assert.equal(m.panel().hidden, true, '点 ✕ 关闭');

  await m.picker.open('home');
  m.pressEscape();
  assert.equal(m.panel().hidden, true, 'Escape 关闭');
  assert.equal(drawer.classList.contains('open'), true, 'Escape 不影响底层');
});

test('安全退焦：焦点在面板内时先退焦，再归还到对应技能按钮', async () => {
  const m = mount({ api: async () => okList('写作') });
  await m.picker.open('home');

  const search = m.h.find(m.panel(), '.skill-picker-search');
  let blurred = false;
  search.blur = () => { blurred = true; m.doc.activeElement = null; };
  m.doc.activeElement = search;

  const skillBtn = m.h.getEl('btnHomeSkills');
  let focused = 0;
  skillBtn.focus = () => { focused += 1; m.doc.activeElement = skillBtn; };

  m.picker.close();

  assert.equal(blurred, true, '隐藏前必须先把面板内的焦点退掉');
  assert.equal(focused, 1, '关闭后焦点归还原技能按钮');
  assert.equal(m.panel().hidden, true);
});

test('open：同步把焦点放到关闭按钮，不自动聚焦搜索框', async () => {
  const m = mount({ api: async () => okList('写作') });
  const closeBtn = m.h.find(m.panel(), '.skill-picker-close');
  const search = m.h.find(m.panel(), '.skill-picker-search');
  let closeFocused = 0;
  let searchFocused = 0;
  closeBtn.focus = () => { closeFocused += 1; };
  search.focus = () => { searchFocused += 1; };

  const opening = m.picker.open('home');
  assert.equal(closeFocused, 1, 'open 同步聚焦关闭按钮（不拉软键盘）');
  assert.equal(searchFocused, 0, '不自动聚焦搜索框');
  await opening;
});

test('安全退焦：旧菜单触发器已隐藏时，关闭仍回技能按钮并随选择切换高亮态', async () => {
  const m = mount({ api: async () => okList('写作') });
  const trigger = m.h.getEl('attachMenuItem');
  trigger.className = 'attach-item';
  trigger.hidden = true;
  m.doc.activeElement = trigger;

  const skillBtn = m.h.getEl('btnHomeSkills');
  let focused = 0;
  skillBtn.focus = () => { focused += 1; m.doc.activeElement = skillBtn; };

  assert.equal(skillBtn.classList.contains('has-skills'), false, '未选技能不高亮');
  await m.picker.open('home');
  m.rows()[0].dispatchEvent('click');
  assert.equal(skillBtn.classList.contains('has-skills'), true, '选中技能后按钮带高亮类');
  assert.equal(skillBtn.getAttribute('aria-label'), '使用技能（已选 1 个）');
  m.picker.clearAll();
  assert.equal(skillBtn.classList.contains('has-skills'), false, '清空后取消高亮');
  assert.equal(skillBtn.getAttribute('aria-label'), '使用技能');

  focused = 0;
  await m.picker.open('home');
  m.picker.back();

  assert.equal(focused, 1, '关闭后焦点必须离开隐藏元素，回到技能按钮');
  assert.equal(m.panel().hidden, true);
});

/* ---------------- 失败与重试 ---------------- */

test('403：显示可重试错误，不改权限；重试成功后正常出列表', async () => {
  let attempt = 0;
  const m = mount({
    api: async () => {
      attempt += 1;
      if (attempt === 1) {
        const error = new Error('403 forbidden');
        error.status = 403;
        throw error;
      }
      return okList('写作');
    },
  });

  await m.picker.open('home');

  assert.match(m.statusText(), /失败|重试/, '403 要有可读错误提示');
  assert.equal(m.rows().length, 0, '失败时不展示任何技能');
  const retry = m.h.find(m.panel(), '.skill-picker-retry');
  assert.equal(retry.hidden, false, '失败时重试按钮可见');

  retry.dispatchEvent('click');
  await tick();

  assert.deepEqual(m.requests.length, 2, '重试会再请求一次');
  assert.deepEqual(m.rowTexts(), ['写作 写作 的说明'], '重试成功后出列表');
  assert.equal(retry.hidden, true, '成功后隐藏重试按钮');
});

test('损坏契约：skills 不是数组时按可重试错误处理，不当成成功空列表', async () => {
  for (const broken of [{}, { skills: 'nope' }, null]) {
    const m = mount({ api: async () => broken });
    await m.picker.open('home');
    assert.match(m.statusText(), /失败|重试|异常/, `契约 ${JSON.stringify(broken)} 必须报可重试错误`);
    assert.equal(m.h.find(m.panel(), '.skill-picker-retry').hidden, false, '可重试');
  }
});

test('空列表：合法空数组显示空态，不给重试错误', async () => {
  const m = mount({ api: async () => ({ skills: [] }) });
  await m.picker.open('home');
  assert.match(m.statusText(), /没有|暂无/, '空列表给空态文案');
  assert.equal(m.h.find(m.panel(), '.skill-picker-retry').hidden, true, '空列表不是错误');
});

test('坏行：任何一行缺 name/enabled/active 都按可重试坏契约处理', async () => {
  const cases = [
    [{ name: 'legacy-shape' }],
    [{ name: 'x', enabled: 'true', active: true }],
    [{ name: '', enabled: true, active: true }],
    [{ name: 'ok', enabled: true, active: true }, null],
  ];
  for (const skills of cases) {
    const m = mount({ api: async () => ({ skills }) });
    await m.picker.open('home');
    assert.match(m.statusText(), /失败|重试|异常/, `坏行 ${JSON.stringify(skills)} 必须报可重试错误`);
    assert.equal(m.h.find(m.panel(), '.skill-picker-retry').hidden, false, '重试按钮可见');
    assert.deepEqual(m.rows(), [], '坏契约不渲染任何行');
  }
});

test('正常关闭项：enabled/active=false 是正常过滤，不算坏契约', async () => {
  const m = mount({
    api: async () => ({ skills: [skill('停用', { enabled: false }), skill('未激活', { active: false })] }),
  });
  await m.picker.open('home');
  assert.match(m.statusText(), /没有|暂无/, '全部正常关闭时是空态');
  assert.equal(m.h.find(m.panel(), '.skill-picker-retry').hidden, true, '不是错误态');
  assert.deepEqual(m.rows(), []);
});

/* ---------------- 旧请求与上下文变化 ---------------- */

test('旧请求：切助手后打开新面板，迟到的旧响应不得显示', async () => {
  const slow = deferred();
  let calls = 0;
  const m = mount({
    api: async () => {
      calls += 1;
      return calls === 1 ? slow.promise : okList('新助手的技能');
    },
  });

  const first = m.picker.open('home');
  m.state.home = { principal: OWNER_A, agentId: 'agent-2' };
  await m.picker.open('home');
  assert.deepEqual(m.rowTexts(), ['新助手的技能 新助手的技能 的说明']);

  slow.resolve(okList('旧助手的技能'));
  await first;
  await tick();

  assert.deepEqual(m.rowTexts(), ['新助手的技能 新助手的技能 的说明'], '迟到响应不得覆盖当前列表');
});

test('旧请求：身份已切换但没重开面板，迟到响应同样丢弃', async () => {
  const slow = deferred();
  const m = mount({ api: async () => slow.promise });

  const pending = m.picker.open('home');
  m.state.home = { principal: OWNER_B, agentId: 'agent-1' };
  slow.resolve(okList('A 的技能'));
  await pending;
  await tick();

  assert.deepEqual(m.rows(), [], '身份变了就不显示别人的技能');
  assert.equal(m.picker.capture('home'), null, '也不得把别人的列表算成自己的选择');
});

/* ---------------- 隔离 ---------------- */

test('隔离：owner / 助手 / 会话的选择互不影响', async () => {
  const m = mount({
    chat: { principal: OWNER_A, agentId: 'agent-1', sessionId: 'sess-1' },
    api: async () => okList('写作', '调研'),
  });

  await m.picker.open('chat');
  m.clickRow('写作');
  assert.deepEqual(m.chipTexts('chat'), ['写作']);

  // 换会话：同一助手、不同 sessionId
  m.state.chat = { principal: OWNER_A, agentId: 'agent-1', sessionId: 'sess-2' };
  m.picker.refresh();
  assert.deepEqual(m.chipTexts('chat'), [], '换会话后不能继承上一个会话的选择');

  // 换回原会话：内存选择仍在
  m.state.chat = { principal: OWNER_A, agentId: 'agent-1', sessionId: 'sess-1' };
  m.picker.refresh();
  assert.deepEqual(m.chipTexts('chat'), ['写作'], '回到原会话恢复内存选择');

  // 换 owner（同 agentId / sessionId）：不能读别人的选择
  m.state.chat = { principal: OWNER_B, agentId: 'agent-1', sessionId: 'sess-1' };
  m.picker.refresh();
  assert.deepEqual(m.chipTexts('chat'), [], '换身份后必须为空');

  // 换助手
  m.state.chat = { principal: OWNER_A, agentId: 'agent-2', sessionId: 'sess-1' };
  m.picker.refresh();
  assert.deepEqual(m.chipTexts('chat'), [], '换助手后必须为空');
});

test('refresh：不发请求；上下文变化时收起旧面板并重画 chip 区', async () => {
  const m = mount({
    chat: { principal: OWNER_A, agentId: 'agent-1', sessionId: 'sess-1' },
    api: async () => okList('写作'),
  });
  await m.picker.open('chat');
  m.clickRow('写作');
  const before = m.requests.length;

  m.picker.refresh();
  assert.equal(m.requests.length, before, 'refresh 不得发请求');
  assert.deepEqual(m.chipTexts('chat'), ['写作']);

  m.state.chat = { principal: OWNER_A, agentId: 'agent-1', sessionId: 'sess-2' };
  m.picker.refresh();
  assert.equal(m.panel().hidden, true, '上下文变化时收起旧面板');
  assert.deepEqual(m.chipTexts('chat'), [], '新上下文 chip 区为空');
});

/* ---------------- 快照 ---------------- */

test('快照：capture 返回独立数组；同一版本 consume 清空，改选后旧快照不清新选择', async () => {
  const m = mount({
    chat: { principal: OWNER_A, agentId: 'agent-1', sessionId: 'sess-1' },
    api: async () => okList('写作', '调研'),
  });
  await m.picker.open('chat');

  assert.equal(m.picker.capture('chat'), null, '没有选择时快照为 null');

  m.clickRow('写作');
  const first = m.picker.capture('chat');
  assert.deepEqual(first.skills, ['写作'], '快照只暴露名称数组');
  first.skills.push('被外部改动');
  assert.deepEqual(m.picker.capture('chat').skills, ['写作'], '快照是独立数组，外部改动不影响内部');

  // 改选：重新打开选第二项，版本变化，旧快照不得清掉新选择
  await m.picker.open('chat');
  m.clickRow('调研');
  const second = m.picker.capture('chat');
  assert.deepEqual(second.skills, ['写作', '调研']);

  m.picker.consume(first);
  assert.deepEqual(m.picker.capture('chat').skills, ['写作', '调研'], '旧版本快照不得消费新选择');
  assert.deepEqual(m.chipTexts('chat'), ['写作', '调研']);

  m.picker.consume(second);
  assert.equal(m.picker.capture('chat'), null, '同一版本消费后清空');
  assert.deepEqual(m.chipTexts('chat'), [], 'chip 区同步清空并隐藏');
  assert.equal(m.barHidden('chat'), true);

  m.picker.consume(second);
  assert.equal(m.picker.capture('chat'), null, '重复消费是幂等的');
});

test('handoff：首页快照交给新会话；首页未改时消费首页，改过则保留', async () => {
  const m = mount({
    api: async () => okList('写作', '调研'),
  });

  await m.picker.open('home');
  m.clickRow('写作');
  const homeSnapshot = m.picker.capture('home');

  // 安全移交：新会话打开
  m.state.chat = { principal: OWNER_A, agentId: 'agent-1', sessionId: 'sess-new', sessionPath: 'C:/s/new.jsonl' };
  m.picker.handoff(homeSnapshot);

  assert.deepEqual(m.chipTexts('chat'), ['写作'], '新会话继承首页选择');
  assert.deepEqual(m.chipTexts('home'), [], '首页未改选时被消费清空');

  // 第二次：首页改选过，handoff 不得消费首页
  m.state.home = { principal: OWNER_A, agentId: 'agent-1' };
  await m.picker.open('home');
  m.clickRow('调研');
  const staleHome = m.picker.capture('home');
  await m.picker.open('home');
  m.clickRow('写作');
  const changedHome = m.picker.capture('home');

  m.state.chat = { principal: OWNER_A, agentId: 'agent-1', sessionId: 'sess-2' };
  m.picker.handoff(staleHome);
  assert.deepEqual(m.chipTexts('home'), ['调研', '写作'], '首页选择已变，不能被旧快照的消费清掉');

  m.picker.handoff(changedHome);
  assert.deepEqual(m.chipTexts('chat'), ['调研', '写作'], '新会话按快照继承');
});

/* ---------------- 刷新剪裁（B2） ---------------- */

test('刷新剪裁：成功拉取后已不在有效列表的已选项不得继续 capture', async () => {
  let round = 0;
  const m = mount({
    chat: { principal: OWNER_A, agentId: 'agent-1', sessionId: 'sess-1' },
    api: async () => {
      round += 1;
      return round <= 2 ? okList('stale-skill', 'keep') : okList('keep');
    },
  });

  await m.picker.open('chat');
  m.clickRow('stale-skill');
  await m.picker.open('chat');
  m.clickRow('keep');
  assert.deepEqual(m.chipTexts('chat'), ['stale-skill', 'keep']);

  await m.picker.open('chat');
  assert.deepEqual(m.chipTexts('chat'), ['keep'], '失效名称要从已选区剪掉');
  assert.deepEqual(m.picker.capture('chat').skills, ['keep'], '快照里不能带失效技能');
});

test('刷新失败：403 / 坏契约 / 网络错误都不清已选草稿', async () => {
  const failures = [
    async () => { const error = new Error('403'); error.status = 403; throw error; },
    async () => ({ skills: [{ name: 'legacy-shape' }] }),
    async () => { throw new Error('network down'); },
  ];

  for (const fail of failures) {
    let round = 0;
    const m = mount({
      chat: { principal: OWNER_A, agentId: 'agent-1', sessionId: 'sess-1' },
      api: async () => {
        round += 1;
        return round === 1 ? okList('写作') : fail();
      },
    });

    await m.picker.open('chat');
    m.clickRow('写作');
    await m.picker.open('chat');

    assert.deepEqual(m.chipTexts('chat'), ['写作'], '失败时不清草稿');
    assert.deepEqual(m.picker.capture('chat').skills, ['写作']);
  }
});

test('刷新未改选：选择没变就不换版本，旧快照仍可消费', async () => {
  const m = mount({
    chat: { principal: OWNER_A, agentId: 'agent-1', sessionId: 'sess-1' },
    api: async () => okList('写作', '调研'),
  });
  await m.picker.open('chat');
  m.clickRow('写作');
  const snapshot = m.picker.capture('chat');

  await m.picker.open('chat');
  assert.deepEqual(m.chipTexts('chat'), ['写作'], '选择原样保留');

  m.picker.consume(snapshot);
  assert.equal(m.picker.capture('chat'), null, '未改选时成功刷新不得换版本，旧发送仍能 consume');
});

/* ---------------- clearAll ---------------- */

test('clearAll：清选择、收面板、在途列表失效', async () => {
  const slow = deferred();
  const m = mount({ api: async () => slow.promise });

  const pending = m.picker.open('home');
  m.picker.clearAll();
  assert.equal(m.panel().hidden, true, 'clearAll 收面板');

  slow.resolve(okList('写作'));
  await pending;
  await tick();

  assert.deepEqual(m.rows(), [], '在途响应在 clearAll 后不得写回');
  assert.equal(m.picker.capture('home'), null);
});

/* ---------------- 样式契约 ---------------- */

test('CSS 契约：面板 z-index 250、列表内部滚动、chip 不撑宽、只用主题变量', () => {
  const cssPath = fileURLToPath(new URL('../web/skill-picker.css', import.meta.url));
  const css = readFileSync(cssPath, 'utf8');

  assert.match(css, /\.skill-picker\s*\{[^}]*z-index:\s*250/, '面板层级 250');
  assert.match(css, /\.skill-picker-list\s*\{[^}]*overflow-y:\s*auto/, '列表内部滚动');
  assert.match(css, /\.skill-picker-list\s*\{[^}]*min-height:\s*0/, '列表在 flex 里要能收缩');
  assert.match(css, /\.skill-chip[^}]*max-width/, 'chip 必须有最大宽度');
  assert.match(css, /\.skill-chip[^}]*text-overflow:\s*ellipsis|\.skill-chip-text[^}]*text-overflow:\s*ellipsis/, 'chip 长名称截断');
  assert.match(css, /var\(--/, '必须沿用主题变量而不是新硬编码配色');
  assert.equal(/#[0-9a-fA-F]{6}/.test(css), false, '不新增硬编码十六进制配色');
});

test('CSS 契约：底边跟随软键盘（--kb）、限高扣掉键盘与安全区、长文本真实换行', () => {
  const cssPath = fileURLToPath(new URL('../web/skill-picker.css', import.meta.url));
  const css = readFileSync(cssPath, 'utf8');
  const root = cssBlock(css, '.skill-picker');
  const sheet = cssBlock(css, '.skill-picker-sheet');
  const name = cssBlock(css, '.skill-picker-item-name');
  const desc = cssBlock(css, '.skill-picker-item-desc');

  assert.match(root, /bottom:\s*var\(--kb, 0px\)/, '面板底边要跟随 --kb 让出键盘');
  assert.equal(/inset:\s*0/.test(root), false, '不能再用 inset: 0 把底边钉在物理视口');
  assert.match(sheet, /max-height:[^;]*var\(--kb/, '限高必须扣掉键盘占位');
  assert.match(sheet, /max-height:[^;]*72vh/, '保留 72vh 上限');
  assert.match(sheet, /max-height:[^;]*560px/, '保留 560px 上限');
  assert.match(sheet, /max-height:[^;]*var\(--safe-top/, '同时扣掉顶部安全区');
  assert.match(name, /overflow-wrap:\s*anywhere/, '无空格长名称必须换行');
  assert.match(desc, /overflow-wrap:\s*anywhere/, '无空格长描述必须换行');
});

/* ---------------- 跑测 ---------------- */

let bad = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (error) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${error?.stack || error}`);
  }
}

console.log(`\n${tests.length - bad}/${tests.length} 通过`);
if (bad > 0) process.exitCode = 1;
