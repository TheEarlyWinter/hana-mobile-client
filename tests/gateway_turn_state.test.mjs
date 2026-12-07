/* tests/gateway_turn_state.test.mjs — 网关的「这个会话还在跑吗」
 *
 * 为什么单测这一层：手机壳在 WebView 被冻结时要靠它决定「该不该弹通知」，
 * 一次早报就是一次误响，一次漏报就是通知永远发不出来。四件事必须钉住：
 *
 * 1. 类型 → 语义：status/session_status 只看 isStreaming，turn_end/done/complete 是整轮终态，
 *    stream_turn_end 只是分段结束（不能当整轮结束，否则一次带工具的回复会响好几次）；
 * 2. 状态机：未知会话回 busy:false、会话 id 与会话路径两种坐标都认、过期即忘；
 * 3. 端点：登录 + owner 两道门槛、缺 session 参数回 400、响应不可缓存；
 * 4. 接线：上游 WS 帧真的会被代理喂进来（走真 socket + 假上游，不起真网关）。
 *
 * 不起真网关、不读真实 HANA_HOME：上游是本进程里的替身，端口用 0 让内核挑。
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}

async function waitFor(fn, timeoutMs = 2500, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(stepMs);
  }
  return Boolean(fn());
}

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

/* ------------------------------------------------------------------ */
/* 假 res：只实现 handler 用到的那几个方法                              */
/* ------------------------------------------------------------------ */

function fakeRes() {
  const res = {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) {
      res.status = status;
      res.headers = headers || {};
      return res;
    },
    end(text) {
      res.body = typeof text === 'string' ? text : '';
      return res;
    },
    json() {
      return JSON.parse(res.body);
    },
  };
  return res;
}

/** 一个「登录着的本机 owner」：与 gateway/local-owner.mjs 判据对齐的最小形状。 */
const OWNER_PRINCIPAL = {
  kind: 'account_user',
  credentialKind: 'user_session',
  authMethod: 'password',
  scopes: ['studio.owner'],
  serverNodeId: 'node-1',
  studioId: 'studio-1',
};
const OWNER_INFO = { serverNodeId: 'node-1', studioId: 'studio-1' };

/* ---- 以下替身必须在 import 任何 gateway 模块之前就绪 ---- */

const AUTH_BODY = JSON.stringify({ authenticated: true, principal: OWNER_PRINCIPAL });
const HEADER_101 =
  'HTTP/1.1 101 Switching Protocols\r\n' +
  'Upgrade: websocket\r\n' +
  'Connection: Upgrade\r\n' +
  'Sec-WebSocket-Accept: test\r\n\r\n';

/** 上游帧不带掩码。 */
function serverFrame(payload) {
  const body = Buffer.from(payload);
  const header = Buffer.alloc(body.length < 126 ? 2 : 4);
  header[0] = 0x81;
  if (body.length < 126) {
    header[1] = body.length;
  } else {
    header[1] = 126;
    header.writeUInt16BE(body.length, 2);
  }
  return Buffer.concat([header, body]);
}

const upstreamSockets = new Set();
let upstreamServer = null;

/**
 * 假上游：/api/web-auth/session 回一个登录着的 owner，其余 WS 升级后先发
 * status{isStreaming:true}，再发 status{isStreaming:false}。
 *
 * 为什么必须先于 import：config.mjs 在**模块加载时**读一次 HANA_UPSTREAM_PORT，
 * 先 import 再改环境变量不会生效，代理会去连默认端口。
 */
async function startUpstream() {
  upstreamServer = net.createServer((socket) => {
    upstreamSockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => upstreamSockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const head = buffer.subarray(0, headerEnd + 4).toString('latin1');
      const target = (head.split('\r\n')[0] || '').split(' ')[1] || '/';
      buffer = Buffer.alloc(0);

      if (target.startsWith('/api/web-auth/session')) {
        socket.end(
          'HTTP/1.1 200 OK\r\n'
            + 'Content-Type: application/json; charset=utf-8\r\n'
            + `Content-Length: ${Buffer.byteLength(AUTH_BODY)}\r\n`
            + 'Connection: close\r\n\r\n' + AUTH_BODY,
        );
        return;
      }

      socket.write(HEADER_101);
      // 真机 logcat 里的整轮起止就长这样：只有 sessionPath，没有 sessionId。
      socket.write(serverFrame(JSON.stringify({
        type: 'status',
        isStreaming: true,
        sessionPath: 'C:\\Users\\x\\.hana\\sessions\\probe.jsonl',
      })));
      setTimeout(() => {
        if (socket.destroyed) return;
        socket.write(serverFrame(JSON.stringify({
          type: 'status',
          isStreaming: false,
          sessionPath: 'C:\\Users\\x\\.hana\\sessions\\probe.jsonl',
        })));
      }, 120);
    });
  });
  const port = await listen(upstreamServer);
  process.env.HANA_UPSTREAM_HOST = '127.0.0.1';
  process.env.HANA_UPSTREAM_PORT = String(port);
}

await startUpstream();

async function loadModule() {
  return import('../gateway/turn-state.mjs');
}

const { classifyTurnSignal, createTurnState, TURN_STATE_PATH, TURN_STATE_TTL_MS, TURN_SEGMENT_SETTLE_MS } =
  await loadModule();

/* ------------------------------------------------------------------ */
/* 1. 类型 → 语义                                                      */
/* ------------------------------------------------------------------ */

await t('路径常量与两个窗口都是约定值（页面与壳按同一份数字对齐）', () => {
  assert.equal(TURN_STATE_PATH, '/gw/turn-state');
  assert.equal(TURN_STATE_TTL_MS, 10 * 60 * 1000);
  // 分段结束的静默窗口必须明显大于轮询间隔（5 秒），否则一拍就把它当成跑完了
  assert.ok(TURN_SEGMENT_SETTLE_MS >= 30_000, `静默窗口太小：${TURN_SEGMENT_SETTLE_MS}`);
});

await t('status / session_status 只看 isStreaming，缺失就不推断', () => {
  assert.equal(classifyTurnSignal('status', true), 'busy');
  assert.equal(classifyTurnSignal('status', false), 'idle');
  assert.equal(classifyTurnSignal('session_status', true), 'busy');
  assert.equal(classifyTurnSignal('session_status', false), 'idle');
  assert.equal(classifyTurnSignal('status', null), null, '没带 isStreaming 的 status 不能猜');
  assert.equal(classifyTurnSignal('session_status', null), null);
});

await t('整轮终态与「在跑」的信号各归各位', () => {
  for (const type of ['turn_end', 'done', 'complete', 'session_idle']) {
    assert.equal(classifyTurnSignal(type, null), 'idle', `${type} 应是整轮结束`);
  }
  for (const type of ['session_user_message', 'turn_start', 'stream_start']) {
    assert.equal(classifyTurnSignal(type, null), 'busy', `${type} 应是开新轮`);
  }
  // 分段结束不是整轮结束：它是「疑似结束」，要等静默窗口
  assert.equal(classifyTurnSignal('stream_turn_end', null), 'segment-end');
  assert.equal(classifyTurnSignal('text_delta', null), null);
  assert.equal(classifyTurnSignal('', null), null);
  assert.equal(classifyTurnSignal(null, true), null);
});

/* ------------------------------------------------------------------ */
/* 2. 状态机                                                          */
/* ------------------------------------------------------------------ */

function makeState({ ttlMs } = {}) {
  let clock = 5_000_000;
  const state = createTurnState({
    now: () => clock,
    ...(ttlMs === undefined ? {} : { ttlMs }),
  });
  return {
    state,
    advance(ms) { clock += ms; },
  };
}

await t('未知会话回 {busy:false}（壳靠「先看见过在跑」挡住这一拍的误报）', () => {
  const { state } = makeState();
  assert.deepEqual(state.read('sess_unknown'), { busy: false, explicit: false });
  assert.deepEqual(state.read(''), { busy: false, explicit: false });
  assert.deepEqual(state.read(null), { busy: false, explicit: false });
});

await t('在跑 → 不跑了：status 的两个方向都能读到', () => {
  const { state } = makeState();
  assert.equal(state.note({ type: 'status', sessionId: 'sess_1', streaming: true }), true);
  assert.equal(state.read('sess_1').busy, true);
  assert.equal(state.note({ type: 'status', sessionId: 'sess_1', streaming: false }), true);
  assert.equal(state.read('sess_1').busy, false);
  assert.equal(state.read('sess_1').signal, 'status:false', '信号名留给排障看');
});

await t('整轮终态帧也能把会话标成空闲', () => {
  for (const type of ['turn_end', 'done', 'complete', 'session_idle']) {
    const { state } = makeState();
    state.note({ type: 'session_user_message', sessionId: 'sess_1' });
    assert.equal(state.read('sess_1').busy, true, `${type} 之前应是在跑`);
    state.note({ type, sessionId: 'sess_1' });
    assert.equal(state.read('sess_1').busy, false, `${type} 应结束这一轮`);
  }
});

await t('会话 id 与会话路径两种坐标都能查到同一条记录', () => {
  const { state } = makeState();
  const path = 'C:\\Users\\x\\.hana\\sessions\\abc.jsonl';
  state.note({ type: 'status', sessionId: 'sess_1', path, streaming: true });
  assert.equal(state.read('sess_1').busy, true);
  assert.equal(state.read(path).busy, true, '真机上 status 帧常常只带 sessionPath');
  // 只有路径的帧以后，用 id 查也还是同一条记录
  state.note({ type: 'turn_end', path });
  assert.equal(state.read('sess_1').busy, false);
});

await t('双坐标查询取最新状态，双坐标帧把两份记录合为一份', () => {
  const { state, advance } = makeState();
  const path = 'C:/sessions/mixed.jsonl';
  state.note({ type: 'turn_start', sessionId: 'mixed' });
  advance(1);
  state.note({ type: 'status', path, streaming: false });
  assert.equal(state.read('mixed', path).busy, false);
  state.note({ type: 'turn_start', path });
  assert.equal(state.read('mixed', path).busy, true, '同毫秒也以最后一帧为准');
  state.note({ type: 'stream_turn_end', sessionId: 'mixed', path });
  advance(TURN_SEGMENT_SETTLE_MS);
  assert.equal(state.read('mixed').busy, false);
  state.note({ type: 'turn_start', path });
  assert.equal(state.read('mixed').busy, true);
});

await t('没有会话坐标的帧一律不记（不猜是谁变了）', () => {
  const { state } = makeState();
  assert.equal(state.note({ type: 'status', streaming: true }), false);
  assert.equal(state.note({ type: 'turn_end' }), false);
  assert.equal(state.note({ type: 'status', sessionId: 'x'.repeat(513), streaming: true }), false, '超长当无效');
  assert.equal(state.size(), 0);
});

await t('认不出的类型 / 坏输入不改变状态', () => {
  const { state } = makeState();
  state.note({ type: 'status', sessionId: 'sess_1', streaming: true });
  for (const frame of [{ type: 'text_delta', sessionId: 'sess_1' }, { type: 'status', sessionId: 'sess_1' }, null, 'nope']) {
    assert.equal(state.note(frame), false);
  }
  assert.equal(state.read('sess_1').busy, true, '不能因为一条看不懂的帧就当成跑完了');
});

await t('分段结束只是「疑似结束」：静默窗口内仍报在跑，窗口外才报空闲', () => {
  const { state, advance } = makeState();
  state.note({ type: 'status', sessionId: 'sess_1', streaming: true });
  state.note({ type: 'stream_turn_end', sessionId: 'sess_1' });
  assert.equal(state.read('sess_1').busy, true, '工具回合之间不能算跑完');
  advance(TURN_SEGMENT_SETTLE_MS - 1);
  assert.equal(state.read('sess_1').busy, true);
  advance(1);
  assert.equal(state.read('sess_1').busy, false, '宿主一直没发整轮终态时才靠这个兜底');
});

await t('新的「在跑」信号撤销待定的分段结束', () => {
  const { state, advance } = makeState();
  state.note({ type: 'status', sessionId: 'sess_1', streaming: true });
  state.note({ type: 'stream_turn_end', sessionId: 'sess_1' });
  advance(TURN_SEGMENT_SETTLE_MS - 1);
  state.note({ type: 'stream_start', sessionId: 'sess_1' });
  advance(5);
  assert.equal(state.read('sess_1').busy, true, '下一段已经开始了');
});

await t('没见过「在跑」时分段结束不制造记录', () => {
  const { state } = makeState();
  assert.equal(state.note({ type: 'stream_turn_end', sessionId: 'sess_stray' }), false);
  assert.equal(state.size(), 0);
});

await t('分段后的静默里还有帧：静默窗口从最后一帧重新算', () => {
  // 工具调用跑三分钟的典型形状：stream_turn_end 之后一段很长的静默，
  // 期间只有 text_delta / block_update 这类帧（认不出阶段，但会话确实还活着）。
  // 只按 segmentEndedAt 算窗口的话，第 60 秒就会报「不忙」，壳提前发完成通知。
  const { state, advance } = makeState();
  state.note({ type: 'status', sessionId: 'sess_live', streaming: true });
  state.note({ type: 'stream_turn_end', sessionId: 'sess_live' });

  advance(TURN_SEGMENT_SETTLE_MS - 1000);
  state.note({ type: 'text_delta', sessionId: 'sess_live' }); // 认不出阶段，但它在
  advance(2000);

  assert.equal(
    state.read('sess_live').busy,
    true,
    '刚过去的那条帧说明会话还在动，不能此到这个节点就报空闲',
  );

  advance(TURN_SEGMENT_SETTLE_MS);
  assert.equal(state.read('sess_live').busy, false, '真的一直静默才该靠兜底收尾');
});

await t('整轮终态帧一到就立刻报空闲，不等静默窗口', () => {
  const { state, advance } = makeState();
  state.note({ type: 'status', sessionId: 'sess_end', streaming: true });
  state.note({ type: 'stream_turn_end', sessionId: 'sess_end' });
  advance(100);
  state.note({ type: 'turn_end', sessionId: 'sess_end' });
  assert.equal(state.read('sess_end').busy, false, '明确的整轮终态不需要再利用静默兜底');
});

await t('只有分段结束、后面再无任何帧：报推断空闲，不是明确终态', () => {
  // 这是 P1-08B 的核心对照：静默兜底得出的 false 与「收到整轮终态」得出的 false
  // 必须在同一个字段上区分开。壳只拿 explicit 那一利弹完成通知。
  const { state, advance } = makeState();
  state.note({ type: 'status', sessionId: 'sess_quiet', streaming: true });
  state.note({ type: 'stream_turn_end', sessionId: 'sess_quiet' });

  advance(TURN_SEGMENT_SETTLE_MS - 1);
  assert.equal(state.read('sess_quiet').busy, true, '窗口内还应在跑');
  assert.equal(state.read('sess_quiet').explicit, false);

  advance(1);
  const idle = state.read('sess_quiet');
  assert.equal(idle.busy, false, '静默到点就报不忙（壳靠这个停止轮询）');
  assert.equal(
    idle.explicit,
    false,
    '但这不是整轮完成：长工具调用期间就是这个形状，不能据此弹完成通知',
  );
});

await t('明确终态之后：busy:false 且 explicit:true', () => {
  const { state } = makeState();
  state.note({ type: 'status', sessionId: 'sess_done', streaming: true });
  state.note({ type: 'turn_end', sessionId: 'sess_done' });
  const idle = state.read('sess_done');
  assert.equal(idle.busy, false);
  assert.equal(idle.explicit, true, '这一轮真的结束了，壳可以弹通知');
});

await t('明确终态之后又见在跑：不再是明确空闲', () => {
  const { state } = makeState();
  state.note({ type: 'status', sessionId: 'sess_next', streaming: true });
  state.note({ type: 'turn_end', sessionId: 'sess_next' });
  assert.equal(state.read('sess_next').explicit, true);
  state.note({ type: 'turn_start', sessionId: 'sess_next' });
  assert.equal(state.read('sess_next').busy, true);
  assert.equal(state.read('sess_next').explicit, false, '新的一轮开始了，上一轮的明确终态不能留着');
});

await t('过期就忘：10 分钟没更新视为空闲并释放记录', () => {
  const { state, advance } = makeState();
  state.note({ type: 'status', sessionId: 'sess_1', streaming: true });
  advance(TURN_STATE_TTL_MS - 1);
  assert.equal(state.read('sess_1').busy, true);
  advance(2);
  assert.deepEqual(state.read('sess_1'), { busy: false, explicit: false });
  assert.equal(state.size(), 0, '过期记录要被删掉，不然内存只会一直涨');
});

await t('条数上限：超出时丢最老的（忘了 disarm 的客户端不会拖垮网关）', () => {
  let clock = 0;
  const state = createTurnState({ now: () => clock, maxSessions: 2 });
  for (const id of ['a', 'b', 'c']) {
    clock += 10;
    state.note({ type: 'status', sessionId: id, streaming: true });
  }
  assert.equal(state.read('c').busy, true);
  assert.equal(state.read('a').busy, false, '最老的应被挤掉');
});

/* ------------------------------------------------------------------ */
/* 3. 端点                                                            */
/* ------------------------------------------------------------------ */

function makeHandler({ auth = { ok: true, principal: OWNER_PRINCIPAL }, owner = { ok: true, info: OWNER_INFO }, state } = {}) {
  const instance = state || createTurnState({
    now: () => Date.now(),
    checkAuth: async () => auth,
    deny: (res, denied) => res.writeHead(denied.status || 401, {}).end('denied'),
    loadOwner: () => owner,
  });
  return instance;
}

await t('没登录：照既有拒绝路径回 401', async () => {
  const state = makeHandler({ auth: { ok: false, status: 401, reason: 'unauthenticated' } });
  const res = fakeRes();
  await state.handle({ url: '/gw/turn-state?session=sess_1', headers: {} }, res);
  assert.equal(res.status, 401);
});

await t('读不到本机 owner 记录 → 502（没法判，不是不许看）', async () => {
  const state = makeHandler({ owner: { ok: false } });
  const res = fakeRes();
  await state.handle({ url: '/gw/turn-state?session=sess_1', headers: {} }, res);
  assert.equal(res.status, 502);
  assert.equal(res.json().error, 'turn_state_unavailable');
});

await t('登录了但不是 owner：403（不许拿它去探别人的会话动静）', async () => {
  // 同一个本机、但不是那个 owner 身份（serverNodeId 对不上）：判定交给 local-owner，这里验绝拒这条路
  const state = makeHandler({
    auth: { ok: true, principal: { ...OWNER_PRINCIPAL, serverNodeId: 'node-other' } },
    owner: { ok: true, info: OWNER_INFO },
  });
  const res = fakeRes();
  await state.handle({ url: '/gw/turn-state?session=sess_1', headers: {} }, res);
  assert.equal(res.status, 403);
  assert.equal(res.json().error, 'not_owner');
});

await t('缺 session 参数 → 400；给了就回 busy 与不可缓存头', async () => {
  const state = makeHandler();
  state.note({ type: 'status', sessionId: 'sess_1', streaming: true });

  const missing = fakeRes();
  await state.handle({ url: '/gw/turn-state', headers: {} }, missing);
  assert.equal(missing.status, 400);
  assert.equal(missing.json().error, 'session_required');

  const ok = fakeRes();
  await state.handle({ url: '/gw/turn-state?session=sess_1', headers: {} }, ok);
  assert.equal(ok.status, 200);
  assert.equal(ok.json().busy, true);
  assert.equal(typeof ok.json().updatedAt, 'number');
  assert.equal(ok.headers['cache-control'], 'no-store', '本人数据，不让中间层留');

  const unknown = fakeRes();
  await state.handle({ url: '/gw/turn-state?session=sess_none', headers: {} }, unknown);
  assert.equal(unknown.status, 200);
  assert.deepEqual(unknown.json(), { busy: false, explicit: false }, '未知会话就是空闲且不是明确终态，不多吐字段');
});

/* ------------------------------------------------------------------ */
/* 4. 接线：真 socket 走一遍代理                                         */
/* ------------------------------------------------------------------ */

await t('上游帧经代理喂进回合状态：在跑 → 不跑了（真 socket）', async () => {
  const { createWebsocketProxy } = await import('../gateway/websocket-proxy.mjs');
  const state = createTurnState();

  const proxy = createWebsocketProxy({
    isAllowedGatewayOrigin: () => true,
    onSessionFrame: (frame) => { state.note(frame); },
  });

  const gatewayServer = http.createServer((req, res) => res.writeHead(404).end('nope'));
  gatewayServer.on('upgrade', (req, socket, head) => proxy.handleUpgrade(req, socket, head));
  const gatewayPort = await listen(gatewayServer);
  const clientSockets = new Set();

  const socket = net.connect(gatewayPort, '127.0.0.1', () => {
    clientSockets.add(socket);
    socket.write([
      `GET /ws HTTP/1.1`,
      `Host: 127.0.0.1:${gatewayPort}`,
      'Connection: Upgrade',
      'Upgrade: websocket',
      'Sec-WebSocket-Version: 13',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
      `Origin: http://127.0.0.1:${gatewayPort}`,
      'Cookie: hana_session=valid',
      '', '',
    ].join('\r\n'));
  });
  socket.on('error', () => {});
  socket.setTimeout(4000, () => socket.destroy());

  try {
    const path = 'C:\\Users\\x\\.hana\\sessions\\probe.jsonl';
    assert.equal(
      await waitFor(() => state.read(path).busy === true),
      true,
      '上游的 status{isStreaming:true} 必须被记成「在跑」',
    );
    assert.equal(
      await waitFor(() => state.read(path).busy === false),
      true,
      '上游的 status{isStreaming:false} 必须被记成「不跑了」',
    );
  } finally {
    for (const item of clientSockets) item.destroy();
    await new Promise((resolve) => gatewayServer.close(resolve));
  }
});

/* ---- 收尾：替身都是本进程的 socket / server，不关掉进程不会自己退 ---- */

for (const socket of upstreamSockets) socket.destroy();
if (upstreamServer) await new Promise((resolve) => upstreamServer.close(resolve));

if (bad > 0) {
  console.log(`\n${bad} 个用例失败`);
  process.exitCode = 1;
} else {
  console.log('\nALL PASS');
}
