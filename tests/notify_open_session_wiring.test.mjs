/* 「点通知进会话」在装配层（web/app.js）的行为回归。
 *
 * 桥协议本身已有 native_bridge_open_session.test.mjs；这里锁「app 真的接上了」，
 * 而且走真实的打开路径（conv.openSession → loadHistory → connectWS）：
 *   - 冷启动时序：原生在桥握手后立即投递，此刻 boot() 还在拉列表——
 *     页面必须等启动完成再匹配，而不是报「找不到」；
 *   - session 与 path 都带时按 session id 优先；
 *   - 只有 path 时按会话路径兜底；
 *   - 找不到（会话已删除 / 不在列表）不崩、不切走、不建连接。
 *
 * 不启动浏览器、不连网关：fetch 全走假路由，WebSocket 用 harness 的 MockWebSocket。
 * 原生侧无法在无设备环境复现，MainActivity 的 extra / pending 行为由静态检查与真机覆盖。
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';

/* 草稿库读 globalThis.localStorage；装一个进程内假实现，避免受宿主环境影响。 */
const backing = new Map();
globalThis.localStorage = {
  getItem: (key) => (backing.has(key) ? backing.get(key) : null),
  setItem: (key, value) => {
    backing.set(key, String(value));
  },
  removeItem: (key) => {
    backing.delete(key);
  },
  clear: () => backing.clear(),
  key: (index) => [...backing.keys()][index] ?? null,
  get length() {
    return backing.size;
  },
};

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.stack || err.message}`);
  }
}

const h = createHarness();
h.getEl('homeScroll').appendChild(h.getEl('sessionList'));

/* index.html 里引用条挂在 .composer-card 上沿；没有这个挂载点 quoteBar 会整体降级，
 * 装配不至于失败。必须在 loadApp 之前建好。 */
const composerCard = h.makeNode('div', '');
composerCard.className = 'composer-card';
h.body.appendChild(composerCard);

const sessionA = {
  path: 'C:/sessions/quote-a.jsonl',
  sessionId: 'sess-quote-a',
  title: '会话 A',
  agentId: 'agent-1',
  namespace: 'home',
};
const sessionB = {
  path: 'C:/sessions/quote-b.jsonl',
  sessionId: 'sess-quote-b',
  title: '会话 B',
  agentId: 'agent-1',
  namespace: 'home',
};

h.setFetch(async (url) => {
  const path = String(url).split('?')[0];
  if (path === '/api/web-auth/session') {
    return h.jsonRes({ authenticated: true, principal: { id: 'user-1' } });
  }
  if (path === '/api/mobile/bootstrap') {
    return h.jsonRes({
      agents: [{ id: 'agent-1', name: '助手1' }],
      currentAgent: { id: 'agent-1', name: '助手1' },
      sessions: [sessionA, sessionB],
      homeFolder: 'C:/work',
      auth: { token: 't-1' },
    });
  }
  if (path === '/api/web-auth/logout') return h.jsonRes({ ok: true });
  if (path.startsWith('/api/sessions/list') || path === '/api/sessions') {
    return h.jsonRes({ ok: true, sessions: [sessionA, sessionB] });
  }
  if (path === '/api/sessions/messages') return h.jsonRes({ entries: [], hasMore: false });
  return h.jsonRes({});
});

const hana = await h.loadApp();
const S = hana.S;

/* ------------------------------------------------------------------ */
/* 原生侧替身：握手 + 下行注入                                          */
/* ------------------------------------------------------------------ */

const ORIGIN = 'http://localhost:8080';
const HELLO = '{"v":1,"bridge":"hana-native","max":2048}';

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
    /** 模拟「原生 → 页面」的一条下行消息。 */
    emit(data) {
      port.onmessage?.({ data });
    },
  };
  return port;
}

const nativePort = fakePort();

/** 桥握手（原生递端口），随后页面会回 hello 并接管端口。 */
function shellHandsOver() {
  h.fireWindow('message', {
    origin: ORIGIN,
    data: HELLO,
    ports: [nativePort],
    source: h.window,
  });
}

/** 原生投下来的 openSession 报文。 */
function emitOpenSession(session, path) {
  nativePort.emit(JSON.stringify({ v: 1, action: 'openSession', session, path }));
}

/** 把 ensurePermission 留下的权限请求清掉，别让 20 秒回执超时拖住测试进程。 */
function drainPermissionReply() {
  for (const raw of [...nativePort.sent]) {
    try {
      const msg = JSON.parse(raw);
      if (msg && msg.action === 'requestPermission' && msg.id) {
        nativePort.emit(JSON.stringify({ v: 1, reply: 'permission', id: msg.id, status: 'granted' }));
      }
    } catch {
      // 非 JSON 的上行（不会有）忽略
    }
  }
  nativePort.sent.length = 0;
}

/* 冷启动的真实顺序：模块接线完成（loadApp 返回）→ 原生递端口（onPageFinished）
 * → 原生立即投递 openSession → 此刻 boot() 还在拉列表。 */
shellHandsOver();
emitOpenSession('sess-quote-b', sessionA.path);

await h.waitFor(() => S.currentAgent, 'boot 完成');
drainPermissionReply();

/* ------------------------------------------------------------------ */
/* 1. 冷启动投递 + session 优先                                         */
/* ------------------------------------------------------------------ */

await t('冷启动投递早于 boot 完成：等列表就绪后落到会话；session 与 path 同时给时按 session 优先', async () => {
  // 上面已经在 boot 完成前投了 session=B、path=A：必须打开 B，不是 A。
  await h.waitFor(() => S.session?.sessionId === 'sess-quote-b', '落到会话 B');
  assert.equal(S.session.path, sessionB.path);
  // boot 完成后列表视图已上屏；打开会话后应切到聊天页。
  assert.equal(h.getEl('view-chat').hidden, false, '应切到聊天视图');
  assert.equal(h.getEl('view-list').hidden, true);
});

/* ------------------------------------------------------------------ */
/* 2. 只有 path：按会话路径兜底                                         */
/* ------------------------------------------------------------------ */

await t('只有会话路径时按路径兜底匹配，并从当前会话切换过去', async () => {
  assert.equal(S.session?.sessionId, 'sess-quote-b', '用例前提：当前在 B');
  drainPermissionReply();
  emitOpenSession('', sessionA.path);
  await h.waitFor(() => S.session?.sessionId === 'sess-quote-a', '按 path 切到会话 A');
  assert.equal(S.session.path, sessionA.path);
});

/* ------------------------------------------------------------------ */
/* 3. 找不到会话：不崩、不切走、不建连接                                 */
/* ------------------------------------------------------------------ */

await t('坐标对不上列表里的任何会话：保持当前会话，不新建连接', async () => {
  assert.equal(S.session?.sessionId, 'sess-quote-a', '用例前提：当前在 A');
  drainPermissionReply();
  const beforeWs = h.MockWebSocket.instances.length;
  emitOpenSession('sess-gone', 'C:/sessions/gone.jsonl');
  await h.settle(8);
  assert.equal(S.session?.sessionId, 'sess-quote-a', '不该切走');
  assert.equal(h.MockWebSocket.instances.length, beforeWs, '不该为不存在的会话建连接');
});

/* ------------------------------------------------------------------ */
/* 4. 空坐标：桥侧就丢，页面无反应                                      */
/* ------------------------------------------------------------------ */

await t('session 与 path 都为空的下行不会触发打开', async () => {
  drainPermissionReply();
  const beforeWs = h.MockWebSocket.instances.length;
  emitOpenSession('', '');
  emitOpenSession('   ', '   ');
  await h.settle(8);
  assert.equal(S.session?.sessionId, 'sess-quote-a', '不该切走');
  assert.equal(h.MockWebSocket.instances.length, beforeWs, '不该新建连接');
});

/* ------------------------------------------------------------------ */
/* 收尾                                                                */
/* ------------------------------------------------------------------ */

if (bad > 0) {
  console.log(`\nFAILED (${bad} tests failed)`);
  process.exit(1);
} else {
  console.log('\nALL PASS（4 个用例）');
}
