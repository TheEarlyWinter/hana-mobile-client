/* tests/tail_serve.test.mjs — 会话尾部快照的命中与刷新
 *
 * 这一层只做三件事：判定该不该管、命中就回包、后台换新。缓存本身由
 * tests/tail_cache.test.mjs 覆盖，所以这里用假缓存，专测「网关什么时候自己回包、
 * 回的是什么状态、什么时候该刷新、什么时候坚决不存」。
 *
 * 全部同步或微任务内完成：刷新用注入的假实现，不碰网络、不睡眠。
 * 例外只有「鉴权超时」那一条：超时就是定时器到点，只能在 20ms 量级上真等一下
 * （默认 1.5s 的常量本身不睡，注入 authTimeoutMs 就够验行为）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createTailCache } from '../gateway/tail-cache.mjs';
import { createSessionStat } from '../gateway/file-utils.mjs';
import { containsActiveWorkBlock, createTailServe } from '../gateway/tail-serve.mjs';

/* --------------------------- 假缓存 --------------------------- */

function createFakeCache({ entries = new Map() } = {}) {
  const refreshing = new Set();
  const calls = { get: 0, set: 0, beginRefresh: 0, endRefresh: 0 };
  return {
    entries,
    refreshing,
    calls,
    isTailRequest(method, path, query) {
      if (method !== 'GET' || path !== '/api/sessions/messages') return false;
      if (!query.get('sessionId')) return false;
      return !query.get('cursor') && !query.get('before');
    },
    parseTailRequest(method, path, query) {
      if (method !== 'GET' || path !== '/api/sessions/messages') return { ok: false, reason: 'path' };
      const sessionId = query.get('sessionId');
      if (!sessionId) return { ok: false, reason: 'no_session' };
      if (query.get('cursor') || query.get('before')) return { ok: false, reason: 'cursor' };
      const rawLimit = query.get('limit');
      const limit = rawLimit === null ? 50 : Number(rawLimit);
      if (!Number.isInteger(limit) || limit <= 0 || limit > 200) return { ok: false, reason: 'bad_limit' };
      return { ok: true, sessionId, limit };
    },
    key(cookieHash, sessionId, limit) {
      return `${cookieHash}|${sessionId}|${limit}`;
    },
    get(key) {
      calls.get += 1;
      const entry = entries.get(key);
      if (!entry) return { state: 'miss' };
      return { state: entry.state || 'fresh', entry };
    },
    set(key, body, meta = {}) {
      calls.set += 1;
      entries.set(key, { body: Buffer.from(body), storedAt: Date.now(), ...meta });
      return true;
    },
    beginRefresh(key) {
      calls.beginRefresh += 1;
      if (refreshing.has(key)) return false;
      refreshing.add(key);
      return true;
    },
    endRefresh(key) {
      calls.endRefresh += 1;
      refreshing.delete(key);
    },
  };
}

function makeReq({ method = 'GET', url = '/api/sessions/messages?sessionId=s1&limit=50', cookie = 'sid=abc', acceptEncoding } = {}) {
  const headers = { cookie };
  if (acceptEncoding !== undefined) headers['accept-encoding'] = acceptEncoding;
  return { method, url, headers };
}

function makeRes() {
  const res = {
    statusCode: 0,
    headers: null,
    body: null,
    writeHead(status, headers) {
      res.statusCode = status;
      res.headers = headers;
    },
    end(payload) {
      res.body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''));
    },
  };
  return res;
}

/** 刷新期间排队的微任务：让 scheduleRefresh 里的 then 链跑完。 */
async function flush(times = 8) {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

/* --------------------------- 用例表 --------------------------- */

const cases = [];
function test(name, fn) {
  cases.push({ name, fn });
}

test('不相关的请求一律不管：非 GET、别的路径、带游标', () => {
  const cache = createFakeCache();
  const serve = createTailServe({ cache });
  assert.equal(serve.tryServe(makeReq({ method: 'POST' }), makeRes()), false);
  assert.equal(serve.tryServe(makeReq({ url: '/api/sessions?limit=50' }), makeRes()), false);
  assert.equal(serve.tryServe(makeReq({ url: '/api/sessions/messages?sessionId=s1&before=100' }), makeRes()), false);
});

test('没有快照时交给反代，不写响应', () => {
  const cache = createFakeCache();
  const serve = createTailServe({ cache });
  const res = makeRes();
  assert.equal(serve.tryServe(makeReq(), res), false);
  assert.equal(res.statusCode, 0);
  assert.equal(res.body, null);
});

test('新鲜快照直接回包：200 + JSON + no-store + fresh 标记', () => {
  const body = Buffer.from(JSON.stringify({ messages: [{ id: 'm1' }] }));
  const cache = createFakeCache();
  const serve = createTailServe({ cache, refresh: () => assert.fail('新鲜的快照不该触发刷新') });
  const req = makeReq();
  cache.entries.set(serve.keyFor(req), { body });
  const res = makeRes();

  assert.equal(serve.tryServe(req, res), true);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['x-gw-tail-cache'], 'fresh');
  assert.equal(Number(res.headers['content-length']), body.length);
  assert.equal(res.body.toString(), body.toString());
  assert.equal(cache.calls.beginRefresh, 0);
});

test('旧快照先回包，并在后台刷新替换', async () => {
  const staleBody = Buffer.from(JSON.stringify({ messages: [] }));
  const freshBody = Buffer.from(JSON.stringify({ messages: [{ id: 'm2' }] }));
  const cache = createFakeCache();
  const seen = [];
  const serve = createTailServe({
    cache,
    refresh: async ({ sessionId, limit }) => {
      seen.push([sessionId, limit]);
      return { status: 200, body: freshBody, etag: 'e1' };
    },
  });
  const req = makeReq();
  const key = serve.keyFor(req);
  cache.entries.set(key, { body: staleBody, state: 'stale' });
  const res = makeRes();

  assert.equal(serve.tryServe(req, res), true);
  assert.equal(res.headers['x-gw-tail-cache'], 'stale');
  assert.equal(res.body.toString(), staleBody.toString());

  await flush();
  assert.equal(cache.calls.set, 1);
  assert.equal(cache.calls.endRefresh, 1);
  assert.equal(cache.refreshing.size, 0);
  assert.equal(cache.entries.get(key).body.toString(), freshBody.toString());
  assert.equal(cache.entries.get(key).etag, 'e1');
});

test('同一个键在刷新途中再来请求：只刷新一次', async () => {
  const cache = createFakeCache();
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const serve = createTailServe({
    cache,
    refresh: async () => {
      calls += 1;
      await gate;
      return { status: 200, body: Buffer.from('{"ok":1}') };
    },
  });

  const req = makeReq();
  cache.entries.set(serve.keyFor(req), { body: Buffer.from('{}'), state: 'stale' });
  serve.tryServe(req, makeRes());
  serve.tryServe(req, makeRes());
  await flush(10);
  assert.equal(calls, 1);
  assert.equal(cache.refreshing.size, 1);

  release();
  await flush();
  assert.equal(cache.refreshing.size, 0);
});

test('刷新失败不写缓存：宁可继续用旧快照', async () => {
  const cache = createFakeCache();
  const lines = [];
  const serve = createTailServe({
    cache,
    log: (line) => lines.push(line),
    refresh: async () => { throw new Error('ECONNRESET'); },
  });

  const req = makeReq();
  cache.entries.set(serve.keyFor(req), { body: Buffer.from('{"old":1}'), state: 'stale' });
  serve.tryServe(req, makeRes());
  await flush(6);
  assert.equal(cache.calls.set, 0);
  assert.equal(cache.calls.endRefresh, 1);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /ECONNRESET/);
});

test('只缓存 200 + JSON：错误响应与非 JSON 一律不存', () => {
  const cache = createFakeCache();
  const serve = createTailServe({ cache });
  const req = makeReq();
  const res = makeRes();
  const body = Buffer.from('{"messages":[]}');

  assert.equal(serve.capture(req, res, 502, { 'content-type': 'application/json' }, body), false);
  assert.equal(serve.capture(req, res, 200, { 'content-type': 'text/html' }, body), false);
  assert.equal(serve.capture(req, res, 200, { 'content-type': 'application/json' }, Buffer.alloc(0)), false);
  assert.equal(cache.calls.set, 0);

  assert.equal(serve.capture(req, res, 200, { 'content-type': 'application/json; charset=utf-8' }, body), true);
  assert.equal(cache.calls.set, 1);
});

test('带 gzip 的客户端拿到的响应解压后与快照一致', () => {
  const body = Buffer.from(JSON.stringify({ messages: Array.from({ length: 20 }, (_, i) => ({ id: `m${i}` })) }));
  const cache = createFakeCache();
  const serve = createTailServe({ cache, refresh: () => assert.fail('不该刷新') });
  cache.entries.set(serve.keyFor(makeReq()), { body });
  const res = makeRes();

  assert.equal(serve.tryServe(makeReq({ acceptEncoding: 'gzip, deflate' }), res), true);
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.equal(Number(res.headers['content-length']), res.body.length);
  assert.equal(gunzipSync(res.body).toString(), body.toString());

  const plain = makeRes();
  assert.equal(serve.tryServe(makeReq({ acceptEncoding: 'gzip;q=0, *' }), plain), true);
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.body.toString(), body.toString());
});

test('没有 cookie 也照常工作：键里用空串的哈希', () => {
  const cache = createFakeCache();
  const serve = createTailServe({ cache });
  const key = serve.keyFor(makeReq({ cookie: '' }));
  assert.ok(key);
  assert.match(key, /^[0-9a-f]{32}\|/);
  assert.equal(key, serve.keyFor(makeReq({ cookie: '' })), '同一个请求算出来的键必须稳定');
});

test('limit 缺省按 50，且 limit / path 不同就是不同的键', () => {
  const cache = createFakeCache();
  const serve = createTailServe({ cache });
  const base = serve.keyFor(makeReq({ url: '/api/sessions/messages?sessionId=s1' }));
  const explicit = serve.keyFor(makeReq({ url: '/api/sessions/messages?sessionId=s1&limit=50' }));
  const other = serve.keyFor(makeReq({ url: '/api/sessions/messages?sessionId=s1&limit=20' }));
  const withPath = serve.keyFor(makeReq({ url: '/api/sessions/messages?sessionId=s1&path=a.jsonl' }));
  const withOtherPath = serve.keyFor(makeReq({ url: '/api/sessions/messages?sessionId=s1&path=b.jsonl' }));

  assert.equal(base, explicit, '缺省 50 与显式 50 是同一份');
  assert.notEqual(base, other, 'limit 不同不能共用一个键');
  assert.notEqual(withPath, base, '带 path 与不带 path 不是同一份');
  assert.notEqual(withPath, withOtherPath, 'path 不同不是同一份');
});

test('_nc 只绕过读取，不影响写入：这条请求照旧能刷新快照', () => {
  const cache = createFakeCache();
  const serve = createTailServe({ cache });
  const body = Buffer.from('{"messages":[]}');
  const plain = makeReq({ url: '/api/sessions/messages?sessionId=s1&path=p.jsonl' });
  const bypass = makeReq({ url: '/api/sessions/messages?sessionId=s1&path=p.jsonl&_nc=1' });

  // 先存一份，否则下面「命中」无从谈起。
  assert.equal(serve.capture(plain, makeRes(), 200, { 'content-type': 'application/json' }, body), true);
  assert.equal(serve.keyFor(bypass), serve.keyFor(plain), '_nc 不参与键');
  assert.equal(serve.tryServe(bypass, makeRes()), false, '带 _nc 的请求必须走上游');
  assert.equal(serve.tryServe(plain, makeRes()), true, '不带 _nc 的请求照旧命中');
});

test('serve：命中前鉴权，通过后仍走快照；TTL 窗内只问一次上游', async () => {
  const cache = createFakeCache();
  let authCalls = 0;
  const serve = createTailServe({
    cache,
    checkAuth: async () => {
      authCalls += 1;
      return { ok: true };
    },
  });
  const req = makeReq();
  cache.entries.set(serve.keyFor(req), { body: Buffer.from('{"m":1}') });

  assert.equal(await serve.serve(req, makeRes()), true);
  assert.equal(await serve.serve(req, makeRes()), true);
  assert.equal(authCalls, 1, 'TTL 窗内同一个身份只问一次上游');
});

test('serve：鉴权不通过就不回包（交回反代），失败不进 TTL 缓存', async () => {
  const cache = createFakeCache();
  let authCalls = 0;
  const serve = createTailServe({
    cache,
    checkAuth: async () => {
      authCalls += 1;
      return { ok: false, status: 401 };
    },
  });
  const req = makeReq();
  cache.entries.set(serve.keyFor(req), { body: Buffer.from('{"m":1}') });
  const res = makeRes();

  assert.equal(await serve.serve(req, res), false);
  assert.equal(res.statusCode, 0, '没回包，交给反代去回 401');
  assert.equal(await serve.serve(req, makeRes()), false);
  assert.equal(authCalls, 2, '失败不缓存：下次重新问');
});

test('serve：未注入 checkAuth 时不拦（纯逻辑用法/单测）', async () => {
  const cache = createFakeCache();
  const serve = createTailServe({ cache });
  const req = makeReq();
  cache.entries.set(serve.keyFor(req), { body: Buffer.from('{"m":1}') });
  assert.equal(await serve.serve(req, makeRes()), true);
});

test('capture：上游自己压过的响应体不进缓存（命中时会当明文发）', () => {
  const cache = createFakeCache();
  const serve = createTailServe({ cache });
  const body = Buffer.from('{"messages":[]}');
  const json = { 'content-type': 'application/json' };

  assert.equal(
    serve.capture(makeReq(), makeRes(), 200, { ...json, 'content-encoding': 'gzip' }, body),
    false,
    'gzip/br 的字节存下来，命中时会被当明文 JSON 发给手机',
  );
  assert.equal(
    serve.capture(makeReq(), makeRes(), 200, { ...json, 'content-encoding': 'identity' }, body),
    true,
    'identity 就是明文，可以存',
  );
  assert.equal(cache.calls.set, 1);
});

test('capture 把会话坐标一起存进去（ws 层作废只靠这份坐标）', () => {
  const cache = createFakeCache();
  const serve = createTailServe({ cache });
  const req = makeReq({ url: '/api/sessions/messages?sessionId=s1&path=p.jsonl&limit=50' });
  const body = Buffer.from('{"messages":[]}');

  assert.equal(serve.capture(req, makeRes(), 200, { 'content-type': 'application/json' }, body), true);
  const entry = cache.entries.get(serve.keyFor(req));
  assert.equal(entry.sessionId, 's1', '没有坐标，ws 层就永远对不上号');
  assert.equal(entry.path, 'p.jsonl');
});

test('后台刷新写回快照时也带坐标：新内容照样能被 ws 层作废', async () => {
  const cache = createFakeCache();
  const serve = createTailServe({
    cache,
    refresh: async () => ({ status: 200, body: Buffer.from('{"messages":[{"id":"m2"}]}') }),
  });
  const req = makeReq({ url: '/api/sessions/messages?sessionId=s1&path=p.jsonl' });
  const key = serve.keyFor(req);
  cache.entries.set(key, { body: Buffer.from('{"messages":[]}'), state: 'stale' });
  serve.tryServe(req, makeRes());
  await flush();

  const entry = cache.entries.get(key);
  assert.equal(entry.body.toString(), '{"messages":[{"id":"m2"}]}');
  assert.equal(entry.sessionId, 's1');
  assert.equal(entry.path, 'p.jsonl');
});

test('invalidateSession：转给缓存的按会话作废；缓存没这个能力就什么都不做', () => {
  const seen = [];
  const cache = createFakeCache();
  cache.invalidateSession = (session) => {
    seen.push(session);
    return 2;
  };
  const serve = createTailServe({ cache });
  assert.equal(serve.invalidateSession({ sessionId: 's1', path: 'p.jsonl' }), 2);
  assert.deepEqual(seen, [{ sessionId: 's1', path: 'p.jsonl' }]);

  // 假缓存 / 旧实例没这个方法：不报错、不动作（只是不模拟失效）。
  const plain = createTailServe({ cache: createFakeCache() });
  assert.equal(plain.invalidateSession({ sessionId: 's1' }), 0);
  assert.equal(plain.invalidateSession(null), 0);
});

test('鉴权卡住：只等到 authTimeoutMs 就交回反代，并 abort 在途请求（不等全局 5s）', async () => {
  const cache = createFakeCache();
  let capturedSignal = null;
  let calls = 0;
  const serve = createTailServe({
    cache,
    authTimeoutMs: 20,
    checkAuth: (req, options) => {
      calls += 1;
      capturedSignal = options?.signal || null;
      return new Promise(() => {}); // 永远不 resolve：模拟鉴权服务卡住
    },
  });
  const req = makeReq();
  cache.entries.set(serve.keyFor(req), { body: Buffer.from('{"m":1}') });
  const res = makeRes();

  const startedAt = Date.now();
  assert.equal(await serve.serve(req, res), false, '超时按未通过处理：交回反代');
  const waited = Date.now() - startedAt;
  assert.equal(res.statusCode, 0, '自己没回包，交回反代才是与原行为一致');
  assert.ok(waited < 1000, `只该等 authTimeoutMs，实际等了 ${waited}ms`);
  assert.equal(calls, 1);
  assert.ok(capturedSignal, 'checkReadAuth 支持 signal，必须传下去才能拆在途请求');
  assert.equal(capturedSignal.aborted, true, '超时要 abort，不能留一条等到 5s 的僵尸连接');
});

test('鉴权在上限内正常返回时照旧走快照（超时不误伤正常路径）', async () => {
  const cache = createFakeCache();
  let authCalls = 0;
  const serve = createTailServe({
    cache,
    authTimeoutMs: 500,
    checkAuth: async (req, options) => {
      authCalls += 1;
      assert.ok(options?.signal, '正常路径也带着 signal（只是不会真的 abort）');
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { ok: true };
    },
  });
  const req = makeReq();
  cache.entries.set(serve.keyFor(req), { body: Buffer.from('{"m":1}') });
  const res = makeRes();

  assert.equal(await serve.serve(req, res), true);
  assert.equal(res.statusCode, 200);
  assert.equal(authCalls, 1);
});

test('端到端：ws 层按会话作废后，同一会话不再回旧快照（缺陷 1 的那一步）', async () => {
  // 这一条用真的 tail-cache（其他用例都是假缓存）：
  // 要验的就是「回复落库 → ws 帧到达 → invalidateSession → 下一次 open 命中不到旧内容」。
  const { createTailCache } = await import('../gateway/tail-cache.mjs');
  const cache = createTailCache();
  const serve = createTailServe({ cache });
  const req = makeReq({ url: '/api/sessions/messages?sessionId=s1&path=p.jsonl&limit=50' });

  assert.equal(
    serve.capture(req, makeRes(), 200, { 'content-type': 'application/json' }, Buffer.from('{"messages":[{"id":"m1"}]}')),
    true,
  );
  assert.equal(serve.tryServe(req, makeRes()), true, '先证明它确实能命中（新鲜窗口内）');

  // ws 帧里就只有这个坐标。
  assert.equal(serve.invalidateSession({ sessionId: 's1', path: 'p.jsonl' }), 1);
  assert.equal(
    serve.tryServe(req, makeRes()),
    false,
    '作废后必须走上游：用户再点开这条会话得看到完整首屏，而不是“少一条回复”',
  );
});

test('作废时卡住的刷新结果直接丢掉：不能再把作废前的内容写成新鲜快照', async () => {
  // 真实时序：旧快照 stale → 起后台刷新（上游 3 秒）→ 这一轮回复落库，ws 帧到，作废 →
  // 刷新才回来。如果这时还写回，用户看到的还是“少一条回复”，只是从旧快照换成了旧结果。
  const cache = createFakeCache();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const serve = createTailServe({
    cache,
    refresh: async () => {
      await gate;
      return { status: 200, body: Buffer.from('{"messages":[]}') };
    },
  });
  const req = makeReq({ url: '/api/sessions/messages?sessionId=s1&path=p.jsonl' });
  const key = serve.keyFor(req);
  cache.entries.set(key, { body: Buffer.from('{"old":1}'), state: 'stale' });
  serve.tryServe(req, makeRes());
  await flush(4);

  assert.equal(serve.invalidateSession({ sessionId: 's1' }), 0, '假缓存没有 invalidateSession：这一条只验打断刷新');
  release();
  await flush(10);

  assert.equal(cache.calls.set, 0, '作废前取到的内容写回去 = 旧快照复活，必须丢');
  assert.equal(cache.calls.endRefresh, 1, '刷新标记照旧要清，不然这个键再也起不了刷新');
  assert.equal(cache.refreshing.size, 0);
});

test('作废别的会话不打断这次刷新（不能一概取消）', async () => {
  const cache = createFakeCache();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const serve = createTailServe({
    cache,
    refresh: async () => {
      await gate;
      return { status: 200, body: Buffer.from('{"messages":[{"id":"m2"}]}') };
    },
  });
  const req = makeReq({ url: '/api/sessions/messages?sessionId=s1&path=p.jsonl' });
  const key = serve.keyFor(req);
  cache.entries.set(key, { body: Buffer.from('{"old":1}'), state: 'stale' });
  serve.tryServe(req, makeRes());
  await flush(4);

  assert.equal(serve.invalidateSession({ sessionId: 's2', path: 'other.jsonl' }), 0);
  release();
  await flush(10);

  assert.equal(cache.calls.set, 1, '不相干的会话不应影响这次刷新');
  assert.equal(cache.entries.get(key).body.toString(), '{"messages":[{"id":"m2"}]}');
});

test('containsActiveWorkBlock：仅在 subagent/workflow/wait 处于运行态时返回 true', () => {
  assert.equal(
    containsActiveWorkBlock(JSON.stringify({
      messages: [{ id: '1', role: 'assistant', content: [{ type: 'text', text: '"running" test' }] }],
      blocks: [{ type: 'subagent', status: 'done' }],
    })),
    false,
    '已完成子代理与文本字面量不能误判为运行态',
  );
  assert.equal(
    containsActiveWorkBlock(JSON.stringify({
      messages: [],
      blocks: [{ type: 'subagent', status: 'running', streamStatus: 'running' }],
    })),
    true,
  );
  assert.equal(
    containsActiveWorkBlock(JSON.stringify({
      messages: [{ id: '2', role: 'assistant', content: [{ type: 'workflow', status: 'pending' }] }],
      blocks: [],
    })),
    true,
  );
});

test('含运行中子代理块的响应不进缓存，并作废该会话既有静止态快照', async () => {
  const cache = createTailCache();
  const serve = createTailServe({
    cache,
    refresh: async () => ({
      status: 200,
      body: Buffer.from(JSON.stringify({
        messages: [],
        blocks: [{ type: 'subagent', status: 'running' }],
      })),
    }),
  });
  const req = makeReq({ url: '/api/sessions/messages?sessionId=s-run&path=p-run.jsonl' });
  const idleBody = Buffer.from(JSON.stringify({ messages: [{ id: '1' }], blocks: [] }));

  assert.equal(serve.capture(req, makeRes(), 200, { 'content-type': 'application/json' }, idleBody), true);
  assert.equal(cache.size, 1);

  const activeBody = Buffer.from(JSON.stringify({
    messages: [{ id: '1' }],
    blocks: [{ type: 'subagent', status: 'running' }],
  }));
  assert.equal(serve.capture(req, makeRes(), 200, { 'content-type': 'application/json' }, activeBody), false);
  assert.equal(cache.size, 0, 'capture 到运行态块后必须顺手清掉先前静止态缓存');
});

test('后台刷新若返回运行态子代理块：不落缓存并作废旧快照', async () => {
  let now = 1_000;
  const cache = createTailCache({ now: () => now, freshMs: 100, maxStaleMs: 1_000 });
  const serve = createTailServe({
    cache,
    refresh: async () => ({
      status: 200,
      body: Buffer.from(JSON.stringify({
        messages: [{ id: '1' }],
        blocks: [{ type: 'subagent', streamStatus: 'running' }],
      })),
    }),
  });
  const req = makeReq({ url: '/api/sessions/messages?sessionId=s-ref&path=p-ref.jsonl' });
  serve.capture(req, makeRes(), 200, { 'content-type': 'application/json' }, Buffer.from('{"messages":[],"blocks":[]}'));
  assert.equal(cache.size, 1);

  now += 200; // 进入 stale 窗口
  const res = makeRes();
  assert.equal(serve.tryServe(req, res), true);
  assert.equal(res.headers['x-gw-tail-cache'], 'stale');
  await flush(10);

  assert.equal(cache.size, 0, '后台刷新回来的运行态快照不得存留，且旧快照应被作废');
});

test('statSession 感知桌面端直接写盘：.jsonl 变更立即作废快照并防并发写脏', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hana-stat-'));
  try {
    const subDir = path.join(rootDir, 'sessions');
    fs.mkdirSync(subDir, { recursive: true });
    const sessionFile = path.join(subDir, 'desk.jsonl');
    const nonJsonl = path.join(subDir, 'note.txt');
    const outsideFile = path.join(os.tmpdir(), 'outside-desk.jsonl');
    fs.writeFileSync(sessionFile, '{"type":"user"}\n', 'utf8');
    fs.writeFileSync(nonJsonl, 'hello', 'utf8');
    fs.writeFileSync(outsideFile, '{"type":"user"}\n', 'utf8');

    const statSession = createSessionStat({ rootDir });
    assert.ok(statSession(sessionFile), '白名单内的 .jsonl 应返回指纹');
    assert.equal(statSession(nonJsonl), null, '非 .jsonl 必须拒绝');
    assert.equal(statSession(outsideFile), null, 'rootDir 之外的路径必须拒绝');

    const cache = createTailCache();
    const serve = createTailServe({ cache, statSession });
    const url = `/api/sessions/messages?sessionId=s-desk&path=${encodeURIComponent(sessionFile)}`;

    const req1 = makeReq({ url });
    assert.equal(await serve.serve(req1, makeRes()), false, '首次无缓存走上游');
    assert.equal(
      serve.capture(req1, makeRes(), 200, { 'content-type': 'application/json' }, Buffer.from('{"messages":[{"id":"1"}],"blocks":[]}')),
      true,
    );

    const hitRes = makeRes();
    assert.equal(serve.tryServe(makeReq({ url }), hitRes), true, '磁盘未变应命中缓存');
    assert.equal(hitRes.headers['x-gw-tail-cache'], 'fresh');

    // 模拟桌面端直接追加 .jsonl（不经过移动网关 WS）
    fs.appendFileSync(sessionFile, '{"type":"assistant"}\n', 'utf8');
    assert.equal(serve.tryServe(makeReq({ url }), makeRes()), false, '磁盘文件前进后必须立即失效重拉');
    assert.equal(cache.size, 0);

    // 并发保护：请求进网关看到 preStat=S1，反代回包前磁盘推进到 S2 -> capture 不能把旧内容写进缓存
    const req2 = makeReq({ url });
    assert.equal(await serve.serve(req2, makeRes()), false);
    fs.appendFileSync(sessionFile, '{"type":"assistant","turn":2}\n', 'utf8');
    assert.equal(
      serve.capture(req2, makeRes(), 200, { 'content-type': 'application/json' }, Buffer.from('{"messages":[{"id":"2"}],"blocks":[]}')),
      false,
      '在途期间源文件变更，不得缓存旧响应',
    );
    assert.equal(cache.size, 0);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(path.join(os.tmpdir(), 'outside-desk.jsonl'), { force: true });
  }
});

/* --------------------------- 跑测 --------------------------- */

let bad = 0;
for (const { name, fn } of cases) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}

if (bad === 0) console.log(`ALL PASS（${cases.length} 个用例）`);
else {
  console.log(`FAILED (${bad} tests failed)`);
  process.exitCode = 1;
}
