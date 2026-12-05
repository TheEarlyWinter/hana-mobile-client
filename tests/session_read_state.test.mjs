/* tests/session_read_state.test.mjs — 会话未读状态（B5，web/session-read-state.js）
 *
 * 这个模块只有一条核心规则：**消息数比上次看到的多就是未读**。
 * 测试重点在几条容易踩的边界：
 *   - 第一次见到不能标红（否则新装/新会话整屏红）
 *   - 条数没变不能再写盘（列表一次渲染会碰几十个会话）
 *   - 存储坏了不能崩（一条脏记录不该废掉整个功能）
 * 时钟与存储都注入，不碰真 localStorage。
 */

import assert from 'node:assert/strict';
import {
  createSessionReadState,
  sessionKeyOf,
  formatUnread,
} from '../web/session-read-state.js';

let passed = 0;
function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`PASS  ${name}`);
    return;
  }
  console.error(`FAIL  ${name}`);
  if (detail !== undefined) console.error('      ' + detail);
  process.exitCode = 1;
}

/** 假存储：能数写盘次数，也能模拟坏数据与配额爆掉。 */
function fakeStorage(initial = null) {
  const data = new Map();
  if (initial != null) data.set('hana-mobile:session-read', initial);
  let writes = 0;
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { writes += 1; data.set(k, v); },
    removeItem: (k) => { data.delete(k); },
    get writes() { return writes; },
    raw: () => data.get('hana-mobile:session-read'),
  };
}

const s = (path, count) => ({ path, messageCount: count });

/* --------------------------- sessionKeyOf --------------------------- */

check('路径优先作为标识', sessionKeyOf({ path: 'C:/a/b.jsonl', sessionId: 'x' }) === 'C:/a/b.jsonl');
check('没有路径退到 sessionId', sessionKeyOf({ sessionId: 'sess_1' }) === 'sess_1');
check('空白路径不算', sessionKeyOf({ path: '   ', sessionId: 'sess_2' }) === 'sess_2');
check('都没有给 null', sessionKeyOf({}) === null && sessionKeyOf(null) === null);

/* ---------------------------- formatUnread ---------------------------- */

check('0 与非法值不显示', formatUnread(0) === '' && formatUnread(-1) === '' && formatUnread(NaN) === '');
check('普通数字原样', formatUnread(7) === '7');
check('超过 99 显示 99+', formatUnread(100) === '99+' && formatUnread(99) === '99');

/* ---------------------------- 首次见到 ---------------------------- */

{
  const store = fakeStorage();
  let clock = 1000;
  const state = createSessionReadState({ storage: store, now: () => clock });

  check('首次见到按已读处理', state.unreadOf(s('a.jsonl', 50)) === 0);
  check('首次见到会记下当前条数', state.size() === 1);
  state.flush();
  check('记下后写盘一次', store.writes === 1, `writes=${store.writes}`);

  clock = 2000;
  state.unreadOf(s('a.jsonl', 50));
  check('条数没变不重复写盘', store.writes === 1, `writes=${store.writes}`);
}

/* ---------------------------- 未读计算 ---------------------------- */

{
  const store = fakeStorage();
  const state = createSessionReadState({ storage: store, now: () => 1000 });
  state.unreadOf(s('a.jsonl', 10));       // 记住 10

  check('多出 3 条算 3 条未读', state.unreadOf(s('a.jsonl', 13)) === 3);
  check('条数减少不报负数', state.unreadOf(s('a.jsonl', 5)) === 0);
  check('没有 messageCount 时不判定', state.unreadOf({ path: 'b.jsonl' }) === 0);

  check('markRead 后归零', (() => {
    const changed = state.markRead(s('a.jsonl', 13));
    return changed === true && state.unreadOf(s('a.jsonl', 13)) === 0;
  })());

  check('再 markRead 同一条数返回 false', state.markRead(s('a.jsonl', 13)) === false);
  check('看到更多后再来新消息仍能判定', (() => {
    state.markRead(s('a.jsonl', 15));
    return state.unreadOf(s('a.jsonl', 18)) === 3;
  })());
}

/* ---------------------------- 持久化 ---------------------------- */

{
  const store = fakeStorage();
  const a = createSessionReadState({ storage: store, now: () => 1 });
  a.unreadOf(s('a.jsonl', 10));
  a.markRead(s('a.jsonl', 12));
  a.flush();

  const b = createSessionReadState({ storage: store, now: () => 2 });
  check('重新加载后记得已读位置', b.unreadOf(s('a.jsonl', 15)) === 3, JSON.stringify(store.raw()));
}

check('坏 JSON 不崩，按空处理', (() => {
  const state = createSessionReadState({ storage: fakeStorage('{不是 json'), now: () => 1 });
  return state.size() === 0 && state.unreadOf(s('a.jsonl', 5)) === 0;
})());

check('脏字段被跳过', (() => {
  const bad = JSON.stringify({ good: { count: 3, at: 1 }, bad: { count: 'x' }, bad2: null });
  const state = createSessionReadState({ storage: fakeStorage(bad), now: () => 1 });
  return state.size() === 1 && state.unreadOf(s('good', 10)) === 7;
})());

check('配额写满也不抛', (() => {
  const store = fakeStorage();
  store.setItem = () => { throw new Error('QuotaExceeded'); };
  const state = createSessionReadState({ storage: store, now: () => 1 });
  state.unreadOf(s('a.jsonl', 10));
  state.markRead(s('a.jsonl', 20));
  return state.unreadOf(s('a.jsonl', 20)) === 0;
})());

/* ------------------------- 清理与整体操作 ------------------------- */

{
  const store = fakeStorage();
  const state = createSessionReadState({ storage: store, now: () => 1 });
  state.markRead(s('a.jsonl', 5));
  state.markRead(s('b.jsonl', 8));
  state.clear();
  check('clear 后从零开始', state.size() === 0);
  state.flush();
  check('clear 会删掉存储键', store.raw() === undefined);
}

{
  const state = createSessionReadState({ storage: fakeStorage(), now: () => 1 });
  state.unreadOf(s('a.jsonl', 1));
  state.unreadOf(s('b.jsonl', 1));
  const changed = state.markAllRead([s('a.jsonl', 9), s('b.jsonl', 4), s('c.jsonl', 2)]);
  check('markAllRead 批量标记', changed === true && state.unreadOf(s('a.jsonl', 9)) === 0);
}

console.log(`\n${process.exitCode ? '有失败' : 'ALL PASS'}（${passed} 项通过）`);
