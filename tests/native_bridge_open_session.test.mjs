/* tests/native_bridge_open_session.test.mjs — 「点通知进会话」下行的桥协议测试
 *
 * 与 native_bridge_share.test.mjs 同一套夹具与判定方式：假 window + 假端口，
 * 断言的是我们自己那份协议，不含真实 Android 行为：
 *
 * 1. onOpenSession 注册之前收到的打开请求要缓存（最多 1 条，后来的覆盖先来的），
 *    注册之后立即投递一次，且不会重复回放、重复注册互不影响、取消订阅后不再触发；
 *    ——「pending 投递一次后清空」就锁在这里。
 * 2. 下行 openSession 的单独校验：session / path 只取这两个字段、都为空整条丢、
 *    超长（> 16384）整条丢、版本不符丢、非 openSession 下行不触发 handler；
 * 3. 坐标按 TURN_SESSION_MAX（512）截断：超长说明上游给了个不像会话坐标的东西，
 *    截断比整条丢好，页面侧匹配不到会自己提示；
 * 4. session 与 path 原样透传（优先级判定在 app.js 的接线里，桥不做业务判断）；
 * 5. handler 抛错不弄坏桥；dispose 清掉订阅与缓存。
 *
 * 全部用例都是事件驱动（握手事件直接 dispatch、端口消息直接 emit），
 * 不靠固定 sleep 等状态。每个用例结束都 dispose，不留悬挂定时器。
 */

import assert from 'node:assert/strict';
import {
  createNativeBridge,
  TURN_SESSION_MAX,
} from '../web/native-bridge.js';

const ORIGIN = 'https://app.example';
const HELLO = '{"v":1,"bridge":"hana-native","max":2048}';
/** 下行报文的字符上限（协议常量，故意在测试里写死一份：改了必须有人确认）。 */
const INBOUND_MAX = 16384;

let total = 0;
let bad = 0;
async function t(name, fn) {
  total += 1;
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${String(err?.stack || err?.message || err)}`);
  }
}

/* ------------------------------------------------------------------ */
/* 夹具：假 window + 假端口（与 share 测试保持一致）                      */
/* ------------------------------------------------------------------ */

function fakeWindow(origin = ORIGIN) {
  const listeners = new Map();
  return {
    location: { origin },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) || [];
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    },
    dispatchMessage(event) {
      for (const fn of [...(listeners.get('message') || [])]) fn(event);
    },
  };
}

function fakePort() {
  const port = {
    sent: [],
    onmessage: null,
    started: false,
    closed: false,
    postMessage(data) {
      if (port.closed) throw new Error('端口已关闭');
      port.sent.push(data);
    },
    start() {
      port.started = true;
    },
    close() {
      port.closed = true;
    },
    /** 模拟「原生 → 页面」的一条消息。 */
    emit(data) {
      port.onmessage?.({ data });
    },
  };
  return port;
}

function helloEvent(win, port) {
  return { type: 'message', origin: ORIGIN, data: HELLO, ports: [port], source: win };
}

/** 握手已经完成的桥（端口已被页面接管），再加一个假原生端口好往里 emit。 */
function kit(overrides = {}) {
  const win = fakeWindow();
  const port = fakePort();
  const bridge = createNativeBridge({
    window: win,
    expectedOrigin: ORIGIN,
    handshakeTimeoutMs: 50,
    ...overrides,
  });
  win.dispatchMessage(helloEvent(win, port));
  return { win, port, bridge };
}

/** 原生会发出来的那种下行 openSession 报文。 */
function openSessionMessage(session, path = '') {
  return JSON.stringify({ v: 1, action: 'openSession', session, path });
}

/* ------------------------------------------------------------------ */
/* 1. onOpenSession：注册前缓存、注册后立即投递一次（投完即清）           */
/* ------------------------------------------------------------------ */

await t('注册之前收到的打开请求会缓存，onOpenSession 注册后立即投递一次', async () => {
  const { port, bridge } = kit();
  try {
    // 顺序和真机一样：页面先接管端口并回 hello，原生这时就把坐标投下来了，
    // 但 app.js 还没接线（onOpenSession 还没调）——这条必须留着。
    port.emit(openSessionMessage('sess-1', 'C:/sessions/one.jsonl'));
    const seen = [];
    const off = bridge.onOpenSession((coords) => seen.push(coords));
    assert.equal(seen.length, 1, '注册后应立刻收到缓存的那一条');
    assert.deepEqual(seen[0], { session: 'sess-1', path: 'C:/sessions/one.jsonl' });
    off();
  } finally {
    bridge.dispose();
  }
});

await t('pending 投递一次后清空：再注册一个订阅者不会重复回放同一条', async () => {
  const { port, bridge } = kit();
  try {
    port.emit(openSessionMessage('sess-1'));
    const first = [];
    const second = [];
    bridge.onOpenSession((coords) => first.push(coords.session));
    bridge.onOpenSession((coords) => second.push(coords.session));
    assert.deepEqual(first, ['sess-1']);
    assert.deepEqual(second, [], '缓存已经投递过，不该重复回放');
  } finally {
    bridge.dispose();
  }
});

await t('注册前的缓存最多 1 条：后来的覆盖先来的', async () => {
  const { port, bridge } = kit();
  try {
    port.emit(openSessionMessage('sess-old'));
    port.emit(openSessionMessage('sess-new'));
    const seen = [];
    bridge.onOpenSession((coords) => seen.push(coords.session));
    assert.deepEqual(seen, ['sess-new']);
  } finally {
    bridge.dispose();
  }
});

await t('有订阅者时立即投递，不进缓存（不会事后重复回放）', async () => {
  const { port, bridge } = kit();
  try {
    const seen = [];
    let off = bridge.onOpenSession((coords) => seen.push(coords.session));
    port.emit(openSessionMessage('sess-live'));
    assert.deepEqual(seen, ['sess-live']);
    off();
    off = bridge.onOpenSession((coords) => seen.push(coords.session));
    assert.deepEqual(seen, ['sess-live'], '重新注册时没有缓存可回放');
    off();
  } finally {
    bridge.dispose();
  }
});

/* ------------------------------------------------------------------ */
/* 2. session 与 path 的透传形状                                        */
/* ------------------------------------------------------------------ */

await t('session 与 path 原样透传，多余字段不会被用上', async () => {
  const { port, bridge } = kit();
  try {
    const seen = [];
    bridge.onOpenSession((coords) => seen.push(coords));
    port.emit(JSON.stringify({
      v: 1, action: 'openSession', session: 'sess-a', path: 'C:/x/a.jsonl',
      title: '多余', url: 'https://evil.example', run: 'anything',
    }));
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0], { session: 'sess-a', path: 'C:/x/a.jsonl' });
    assert.deepEqual(Object.keys(seen[0]).sort(), ['path', 'session']);
  } finally {
    bridge.dispose();
  }
});

await t('只有 path（无 session id）时也照常投递：退化路径由页面处理', async () => {
  const { port, bridge } = kit();
  try {
    const seen = [];
    bridge.onOpenSession((coords) => seen.push(coords));
    port.emit(openSessionMessage('', 'C:/sessions/only-path.jsonl'));
    assert.deepEqual(seen, [{ session: '', path: 'C:/sessions/only-path.jsonl' }]);
  } finally {
    bridge.dispose();
  }
});

await t('session 与 path 都为空的报文被丢弃：不投递也不占缓存', async () => {
  const { port, bridge } = kit();
  try {
    const seen = [];
    bridge.onOpenSession((coords) => seen.push(coords));
    port.emit(openSessionMessage('', ''));
    port.emit(openSessionMessage('   ', '   '));
    port.emit(JSON.stringify({ v: 1, action: 'openSession' }));
    assert.equal(seen.length, 0, '空坐标不该触发 handler');
    const late = [];
    bridge.onOpenSession((coords) => late.push(coords));
    assert.equal(late.length, 0, '空坐标也不该进缓存');
  } finally {
    bridge.dispose();
  }
});

/* ------------------------------------------------------------------ */
/* 3. 校验：版本 / 超长 / 截断 / 非 openSession                          */
/* ------------------------------------------------------------------ */

await t('超过下行上限（16384）的报文被整条丢弃，不截半条给页面', async () => {
  const { port, bridge } = kit();
  try {
    const seen = [];
    bridge.onOpenSession((coords) => seen.push(coords));
    const huge = openSessionMessage('sess-' + 'x'.repeat(INBOUND_MAX + 2000));
    assert.ok(huge.length > INBOUND_MAX, '用例前提：报文确实超长');
    port.emit(huge);
    assert.equal(seen.length, 0);
  } finally {
    bridge.dispose();
  }
});

await t('版本不符（v:2 / 缺 v）的打开请求被丢弃', async () => {
  const { port, bridge } = kit();
  try {
    const seen = [];
    bridge.onOpenSession((coords) => seen.push(coords));
    port.emit(JSON.stringify({ v: 2, action: 'openSession', session: 'sess-2' }));
    port.emit(JSON.stringify({ action: 'openSession', session: 'sess-no-v' }));
    assert.equal(seen.length, 0);
  } finally {
    bridge.dispose();
  }
});

await t('坐标超过 TURN_SESSION_MAX 时截断，不整条丢', async () => {
  const { port, bridge } = kit();
  try {
    const seen = [];
    bridge.onOpenSession((coords) => seen.push(coords));
    const longSession = 'sess-' + 'a'.repeat(TURN_SESSION_MAX + 100);
    const longPath = 'C:/' + 'b'.repeat(TURN_SESSION_MAX + 100) + '.jsonl';
    port.emit(openSessionMessage(longSession, longPath));
    assert.equal(seen.length, 1, '截断比整条丢好：页面匹配不到会自己提示');
    assert.equal(seen[0].session.length, TURN_SESSION_MAX);
    assert.equal(seen[0].path.length, TURN_SESSION_MAX);
  } finally {
    bridge.dispose();
  }
});

await t('非 openSession 下行不触发 handler（share / 权限 / turnDone 都不算）', async () => {
  const { port, bridge } = kit();
  try {
    const seen = [];
    bridge.onOpenSession((coords) => seen.push(coords));
    port.emit(JSON.stringify({ v: 1, action: 'share', kind: 'text', text: '分享' }));
    port.emit(JSON.stringify({ v: 1, reply: 'permission', id: 'p1', status: 'granted' }));
    port.emit(JSON.stringify({ v: 1, action: 'turnDone', session: 'sess-1' }));
    port.emit(JSON.stringify({ v: 1, action: 'openSessionX', session: 'sess-x' }));
    port.emit('这不是 json');
    port.emit(null);
    assert.equal(seen.length, 0);
  } finally {
    bridge.dispose();
  }
});

/* ------------------------------------------------------------------ */
/* 4. 订阅的取消、异常与 dispose                                        */
/* ------------------------------------------------------------------ */

await t('重复注册互不影响：取消旧订阅不会摘掉顶替它的新订阅', async () => {
  const { port, bridge } = kit();
  try {
    const first = [];
    const second = [];
    const offFirst = bridge.onOpenSession((coords) => first.push(coords.session));
    const offSecond = bridge.onOpenSession((coords) => second.push(coords.session));
    offFirst();                       // 旧的已经被顶替，取消它不该影响新的
    port.emit(openSessionMessage('sess-b'));
    assert.deepEqual(second, ['sess-b'], '新的订阅应该照收');
    assert.deepEqual(first, [], '被顶替的订阅不该再收到');
    offSecond();
  } finally {
    bridge.dispose();
  }
});

await t('取消订阅后不再触发 handler，重复取消也不报错', async () => {
  const { port, bridge } = kit();
  try {
    let calls = 0;
    const off = bridge.onOpenSession(() => {
      calls += 1;
    });
    port.emit(openSessionMessage('sess-1'));
    assert.equal(calls, 1);
    off();
    off();                            // 重复取消：幂等
    port.emit(openSessionMessage('sess-2'));
    assert.equal(calls, 1, '取消之后不该再收到');
  } finally {
    bridge.dispose();
  }
});

await t('handler 抛错不会弄坏桥：下一条照常投递', async () => {
  const { port, bridge } = kit();
  const realWarn = console.warn;
  console.warn = () => {};            // 预期内的告警，别混进测试输出
  try {
    let calls = 0;
    bridge.onOpenSession(() => {
      calls += 1;
      if (calls === 1) throw new Error('boom');
    });
    port.emit(openSessionMessage('sess-1'));
    port.emit(openSessionMessage('sess-2'));
    assert.equal(calls, 2);
  } finally {
    console.warn = realWarn;
    bridge.dispose();
  }
});

await t('dispose 会清掉订阅与缓存：之后注册收不到那条，端口也不再投递', async () => {
  const { port, bridge } = kit();
  try {
    port.emit(openSessionMessage('sess-cache'));  // 进缓存
  } catch (err) {
    bridge.dispose();
    throw err;
  }
  bridge.dispose();
  const seen = [];
  bridge.onOpenSession((coords) => seen.push(coords.session));
  port.emit(openSessionMessage('sess-after'));
  assert.deepEqual(seen, [], 'dispose 之后既不该回放缓存，也不该再收新消息');
  assert.equal(bridge.available, false);
});

await t('没有原生壳时 onOpenSession 也要能安全注册 / 取消', async () => {
  // 连 addEventListener 都没有：立刻判定没有原生，不会等握手超时
  const bridge = createNativeBridge({ window: {}, expectedOrigin: ORIGIN, handshakeTimeoutMs: 20 });
  try {
    assert.equal(bridge.available, false);
    const off = bridge.onOpenSession(() => {});
    assert.equal(typeof off, 'function');
    assert.equal(off(), undefined);
    // 非函数 handler 不该炸
    assert.equal(typeof bridge.onOpenSession(null), 'function');
  } finally {
    bridge.dispose();
  }
});

/* ------------------------------------------------------------------ */
/* 收尾                                                                */
/* ------------------------------------------------------------------ */

if (bad > 0) {
  console.log(`\nFAILED (${bad} tests failed)`);
  process.exit(1);
} else {
  console.log(`\nALL PASS（${total} 个用例）`);
}
