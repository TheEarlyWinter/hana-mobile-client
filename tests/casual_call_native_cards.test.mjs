/**
 * 1.6.25 通话原生卡片：task_card / chat_note / 可保存判定（版块 2）
 *
 * 这两类卡片是**协议层原生类型**，不是 HTML，也不是卡片包：
 *   - 必须走原生 DOM 渲染，绝不塞进 iframe；
 *   - card_update 到达时只能原地 update()，不能重建外层、不能丢用户展开态；
 *   - 它们不能「保存到聊天」——服务端 saveCallCardToCasual 会把任意 blockJson
 *     改写成 interactive_card + code:''，存下去就是一张空卡。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createCasualCardRenderer,
  casualCardKindOf,
  isSaveableCallCard,
} from '../web/casual-card-renderer.js';

/* ---- 极简假 DOM ---- */

function makeDoc() {
  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this._text = '';
      this.className = '';
      this.hidden = false;
      this.disabled = false;
      this.type = '';
      this.dataset = {};
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) this.children.splice(i, 1);
      child.parentNode = null;
      return child;
    }
    set textContent(value) {
      this._text = String(value);
      for (const c of this.children) c.parentNode = null;
      this.children = [];
    }
    get textContent() {
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    setAttribute() {}
    addEventListener(type, fn) {
      this._listeners = this._listeners || {};
      (this._listeners[type] = this._listeners[type] || []).push(fn);
    }
    click() {
      for (const fn of (this._listeners && this._listeners.click) || []) fn();
    }
    /** 收集所有后代里 className 含某串的节点。 */
    findAll(needle) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (typeof c.className === 'string' && c.className.includes(needle)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    findByText(text) {
      const out = [];
      const walk = (n) => {
        if (n._text === text) out.push(n);
        for (const c of n.children) walk(c);
      };
      walk(this);
      return out;
    }
  }
  return { createElement: (tag) => new FakeNode(tag) };
}

function makeRenderer(overrides = {}) {
  const calls = { card: [], byPath: [] };
  const renderCard = (html) => {
    calls.card.push(html);
    const node = { tagName: 'DIV', kind: 'inline' };
    return { node, iframe: { tagName: 'IFRAME' }, dispose() {} };
  };
  const renderCardByPath = (dir, options) => {
    calls.byPath.push(options);
    return { node: { tagName: 'DIV', kind: 'pkg' }, iframe: { tagName: 'IFRAME' }, dispose() {} };
  };
  const doc = makeDoc();
  const renderer = createCasualCardRenderer({
    document: doc,
    renderCard,
    renderCardByPath,
    ...overrides,
  });
  return { renderer, calls, doc };
}

const mount = () => makeDoc().createElement('div');

/* ---- 种类判定 ---- */

test('casualCardKindOf：task_card 要 taskId，chat_note 要 text，其余归 interactive', () => {
  assert.equal(casualCardKindOf({ block: { type: 'task_card', taskId: 't1' } }), 'task_card');
  assert.equal(casualCardKindOf({ block: { type: 'task_card' } }), 'interactive', '缺 taskId 不算 task_card');
  assert.equal(casualCardKindOf({ block: { type: 'chat_note', text: 'hi' } }), 'chat_note');
  assert.equal(casualCardKindOf({ block: { type: 'chat_note' } }), 'interactive', '缺 text 不算 chat_note');
  assert.equal(casualCardKindOf({ block: { type: 'interactive_card', code: '<b/>' } }), 'interactive');
  assert.equal(casualCardKindOf({ block: '<b/>' }), 'interactive');
  assert.equal(casualCardKindOf(null), 'interactive');
});

test('isSaveableCallCard：只有 interactive 能存，原生两类一律不能', () => {
  assert.equal(isSaveableCallCard({ block: { type: 'task_card', taskId: 't1' } }), false);
  assert.equal(isSaveableCallCard({ block: { type: 'chat_note', text: 'x' } }), false);
  assert.equal(isSaveableCallCard({ block: { type: 'interactive_card', code: '<b/>' } }), true);
  assert.equal(isSaveableCallCard({ block: '<b/>' }), true);
});

/* ---- task_card ---- */

test('task_card：标题、四种中文状态、元信息、摘要都渲染出来', () => {
  const { renderer } = makeRenderer();
  const box = mount();
  renderer.mountCard(
    {
      cardId: 'task:t1',
      title: '后台任务',
      block: {
        type: 'task_card',
        taskId: 't1',
        title: '整理会议纪要',
        summary: '把三段录音合成一份纪要',
        status: 'running',
        targetAgentName: '小鲸鱼',
        targetDeviceName: 'MacBook',
      },
    },
    box,
  );

  const card = box.children[0];
  assert.ok(card.className.includes('casual-task-card'), '应挂上 task 卡样式');
  assert.match(card.textContent, /整理会议纪要/);
  assert.match(card.textContent, /进行中/);
  assert.match(card.textContent, /MacBook · 小鲸鱼/);
  assert.match(card.textContent, /把三段录音合成一份纪要/);

  const labels = { completed: '已完成', failed: '失败', aborted: '已中止' };
  for (const [status, label] of Object.entries(labels)) {
    const b = mount();
    const r = makeRenderer();
    r.renderer.mountCard(
      { cardId: 'task:t1', title: 'T', block: { type: 'task_card', taskId: 't1', title: 'T', status } },
      b,
    );
    assert.match(b.children[0].textContent, new RegExp(label), `${status} 应显示「${label}」`);
  }

  // 未知状态按 running 兜底
  const b2 = mount();
  const r2 = makeRenderer();
  r2.renderer.mountCard(
    { cardId: 'task:t2', title: 'T', block: { type: 'task_card', taskId: 't2', title: 'T', status: 'weird' } },
    b2,
  );
  assert.match(b2.children[0].textContent, /进行中/);
});

test('task_card：长结果默认折叠，点开展开后 update 不丢展开态', () => {
  const { renderer } = makeRenderer();
  const box = mount();
  const longResult = '结'.repeat(300);
  const handle = renderer.mountCard(
    {
      cardId: 'task:t1',
      title: 'T',
      block: { type: 'task_card', taskId: 't1', title: 'T', status: 'running', resultText: longResult },
    },
    box,
  );

  const card = box.children[0];
  const toggles = card.findAll('casual-native-toggle');
  assert.equal(toggles.length, 1, '长结果应有展开按钮');
  assert.equal(toggles[0].textContent, '展开全文');

  toggles[0].click();
  assert.equal(toggles[0].textContent, '收起', '点一次应展开');

  // card_update 到达：原地刷新，不能把用户展开的又收起来
  handle.update({
    cardId: 'task:t1',
    title: 'T',
    block: {
      type: 'task_card',
      taskId: 't1',
      title: 'T',
      status: 'completed',
      resultText: `${longResult}完成`,
    },
  });

  assert.equal(box.children[0], card, 'update 必须原地更新，不重建外层');
  assert.equal(box.children[0].findAll('casual-native-toggle')[0].textContent, '收起', '展开态要保留');
  assert.match(card.textContent, /已完成/);
});

test('task_card：复制结果与查看会话各自触发回调', () => {
  const copied = [];
  const opened = [];
  const { renderer } = makeRenderer({
    copyText: (t) => copied.push(t),
    onOpenSession: (id) => opened.push(id),
  });
  const box = mount();
  renderer.mountCard(
    {
      cardId: 'task:t1',
      title: 'T',
      block: {
        type: 'task_card',
        taskId: 't1',
        title: 'T',
        status: 'completed',
        summary: '摘要',
        resultText: '结果正文',
        targetSessionId: 'sess-9',
      },
    },
    box,
  );

  const card = box.children[0];
  const copyBtn = card.findByText('复制结果');
  assert.equal(copyBtn.length, 1);
  copyBtn[0].click();
  assert.deepEqual(copied, ['结果正文'], '有 resultText 就复制 resultText');

  const openBtn = card.findByText('查看会话');
  assert.equal(openBtn.length, 1);
  openBtn[0].click();
  assert.deepEqual(opened, ['sess-9']);
});

test('task_card：没有 resultText 时复制摘要；没有 targetSessionId 时不出查看会话按钮', () => {
  const copied = [];
  const { renderer } = makeRenderer({ copyText: (t) => copied.push(t), onOpenSession: () => {} });
  const box = mount();
  renderer.mountCard(
    {
      cardId: 'task:t1',
      title: 'T',
      block: { type: 'task_card', taskId: 't1', title: 'T', status: 'running', summary: '只有摘要' },
    },
    box,
  );
  const card = box.children[0];
  card.findByText('复制结果')[0].click();
  assert.deepEqual(copied, ['只有摘要']);
  assert.equal(card.findByText('查看会话').length, 0);
});

test('task_card update：status 变化只改徽章，不重建容器', () => {
  const { renderer } = makeRenderer();
  const box = mount();
  const handle = renderer.mountCard(
    { cardId: 'task:t1', title: 'T', block: { type: 'task_card', taskId: 't1', title: 'T', status: 'running' } },
    box,
  );
  const card = box.children[0];
  const badgeBefore = card.findAll('casual-native-badge')[0];

  handle.update({
    cardId: 'task:t1',
    title: 'T',
    block: { type: 'task_card', taskId: 't1', title: 'T', status: 'failed' },
  });

  const badgeAfter = card.findAll('casual-native-badge')[0];
  assert.equal(badgeAfter, badgeBefore, '徽章是同一个节点，只换文案');
  assert.equal(badgeAfter.textContent, '失败');
  assert.equal(badgeAfter.dataset.status, 'failed');
});

/* ---- chat_note ---- */

test('chat_note：标题、徽章、正文按纯文本渲染（不解析 HTML）', () => {
  const { renderer } = makeRenderer();
  const box = mount();
  renderer.mountCard(
    {
      cardId: 'note:n1',
      title: '便签',
      block: { type: 'chat_note', cardId: 'note:n1', title: '便签', text: '<img src=x onerror=alert(1)> 正文' },
    },
    box,
  );
  const card = box.children[0];
  assert.ok(card.className.includes('casual-note-card'));
  assert.match(card.textContent, /已发到聊天/);
  assert.ok(card.textContent.includes('<img src=x onerror=alert(1)> 正文'), '尖括号要原样当文本');
  assert.equal(card.findAll('img').length, 0, '不能真的建出 img');
});

test('chat_note：附件清单区分文件夹与普通文件', () => {
  const { renderer } = makeRenderer();
  const box = mount();
  renderer.mountCard(
    {
      cardId: 'note:n1',
      title: '便签',
      block: {
        type: 'chat_note',
        text: '看这几个',
        attachments: [
          { name: '纪要.md' },
          { name: '项目目录', isDirectory: true },
          { name: '数据目录', kind: 'directory' },
        ],
      },
    },
    box,
  );
  const card = box.children[0];
  const chips = card.findAll('casual-native-attachment').filter((n) =>
    String(n.className).split(/\s+/).includes('casual-native-attachment'));
  assert.equal(chips.length, 3);
  assert.match(card.textContent, /纪要\.md/);
  assert.match(card.textContent, /文件夹/, '文件夹要有明确标识');
});

test('chat_note：复制正文；update 原地刷新标题与正文', () => {
  const copied = [];
  const { renderer } = makeRenderer({ copyText: (t) => copied.push(t) });
  const box = mount();
  const handle = renderer.mountCard(
    { cardId: 'note:n1', title: '便签', block: { type: 'chat_note', title: '便签', text: '第一版' } },
    box,
  );
  const card = box.children[0];

  card.findByText('复制内容')[0].click();
  assert.deepEqual(copied, ['第一版']);

  handle.update({ cardId: 'note:n1', title: '便签', block: { type: 'chat_note', title: '改过的标题', text: '第二版' } });
  assert.equal(box.children[0], card, '不重建外层');
  assert.match(card.textContent, /改过的标题/);
  assert.match(card.textContent, /第二版/);
});

test('task_card 与 chat_note：block.title 缺省时 update 同步刷新外层 card.title', () => {
  const { renderer } = makeRenderer();
  const box1 = mount();
  const h1 = renderer.mountCard(
    { cardId: 'task:t9', title: '旧任务名', block: { type: 'task_card', taskId: 't9', status: 'running' } },
    box1,
  );
  assert.match(box1.children[0].textContent, /旧任务名/);
  h1.update({ cardId: 'task:t9', title: '新任务名', block: { type: 'task_card', taskId: 't9', status: 'completed' } });
  assert.match(box1.children[0].textContent, /新任务名/);
  assert.ok(!box1.children[0].textContent.includes('旧任务名'));

  const box2 = mount();
  const h2 = renderer.mountCard(
    { cardId: 'note:n9', title: '旧便签名', block: { type: 'chat_note', text: '内容' } },
    box2,
  );
  assert.match(box2.children[0].textContent, /旧便签名/);
  h2.update({ cardId: 'note:n9', title: '新便签名', block: { type: 'chat_note', text: '内容' } });
  assert.match(box2.children[0].textContent, /新便签名/);
  assert.ok(!box2.children[0].textContent.includes('旧便签名'));
});

/* ---- HTML / 卡片包不受影响 ---- */

test('内联 HTML 卡片保持原路径，且不提供 update', () => {
  const { renderer, calls } = makeRenderer();
  const box = mount();
  const handle = renderer.mountCard({ cardId: 'c1', title: 'HTML', block: { code: '<b>hi</b>' } }, box);
  assert.equal(calls.card.length, 1, '仍走 renderCard');
  assert.equal(typeof handle.update, 'undefined', 'HTML 卡片不给 update，避免重载 iframe');
  assert.equal(typeof handle.dispose, 'function');
});

test('卡片包引用保持原路径，且不提供 update', () => {
  const { renderer, calls } = makeRenderer({
    fetchImpl: async () => ({
      ok: true,
      url: 'https://x/gw/card-pkg/a/b/c/',
      headers: { get: () => 'v1' },
    }),
    locationHref: 'https://x/',
  });
  const box = mount();
  const handle = renderer.mountCard(
    { cardId: 'c1', title: 'PKG', block: { packageRef: { fileId: 'f1', sessionId: 's1' } } },
    box,
  );
  assert.equal(typeof handle.update, 'undefined');
  assert.ok(calls.byPath.length === 0, 'HEAD 是异步的，同步阶段还没挂');
});
