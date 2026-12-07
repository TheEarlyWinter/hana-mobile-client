/* 尾部快照的两处性能/正确性收尾（P1-14b/14c）
 *
 * 14b 每次命中都现做 gzipSync：手机几秒拉一次，同一份缓存体被反复压，而 gzipSync
 *     是同步 CPU 活，直接打在网关的主事件循环上。修法是按缓存条目记忆压缩结果。
 *
 * 14c 刷新路径入库时不看 content-encoding / content-type，而 capture 两条都查：
 *     同一份缓存，走「命中后后台刷新」写进来的可能是压缩体或非 JSON，命中时却按
 *     明文发出去，手机拿到「无法解码的 JSON」，一直错到条目过期。
 */

import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { createTailServe } from '../gateway/tail-serve.mjs';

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

const tick = () => new Promise((r) => setImmediate(r));

/** 最小缓存：命中固定条目，记录 set 调用。 */
function makeCache(entry) {
  const sets = [];
  return {
    sets,
    isTailRequest: () => true,
    parseTailRequest: () => ({ ok: true, sessionId: 's1', limit: 50 }),
    key: () => 'k1',
    get: () => ({ state: 'fresh', entry }),
    beginRefresh: () => true,
    endRefresh: () => {},
    isCurrentRefresh: () => true,
    set: (key, body, meta) => sets.push({ key, body, meta }),
  };
}

function makeReq(headers = {}) {
  return { method: 'GET', url: '/api/sessions/messages?sessionId=s1&limit=50', headers };
}

function makeRes() {
  const out = { payloads: [], headers: null };
  return {
    out,
    writeHead: (_status, headers) => { out.headers = headers; },
    end: (payload) => { out.payloads.push(payload); },
  };
}

await t('同一份缓存体被连续命中时复用同一份压缩结果', () => {
  const body = Buffer.from(JSON.stringify({ messages: [{ id: 1, content: 'x'.repeat(4096) }] }));
  const entry = { body, etag: 'e1', stat: '', sessionId: 's1', path: '' };
  const cache = makeCache(entry);
  const serve = createTailServe({ cache });

  const res1 = makeRes();
  assert.equal(serve.tryServe(makeReq({ 'accept-encoding': 'gzip' }), res1), true);
  const res2 = makeRes();
  assert.equal(serve.tryServe(makeReq({ 'accept-encoding': 'gzip' }), res2), true);

  const [p1] = res1.out.payloads;
  const [p2] = res2.out.payloads;
  assert.ok(Buffer.isBuffer(p1), '应给出压缩后的字节');
  assert.equal(res1.out.headers['content-encoding'], 'gzip');
  assert.equal(res1.out.headers.vary, 'accept-encoding');
  // 引用相等就是「没有重新压」：gzipSync 每次都返回新 Buffer。
  assert.equal(p1, p2, '同一份条目的第二次命中不该重新压缩');
  // 内容仍要正确
  assert.deepEqual(JSON.parse(gunzipSync(p2).toString('utf8')), JSON.parse(body.toString('utf8')));
});

await t('不同的缓存条目各压各的（记忆按条目而非按 body 内容）', () => {
  const bodyA = Buffer.from(JSON.stringify({ messages: [{ id: 1 }] }));
  const entryA = { body: bodyA, etag: 'a', stat: '', sessionId: 's1', path: '' };
  const cacheA = makeCache(entryA);
  const serveA = createTailServe({ cache: cacheA });

  const r1 = makeRes();
  serveA.tryServe(makeReq({ 'accept-encoding': 'gzip' }), r1);

  const entryB = { body: Buffer.from(JSON.stringify({ messages: [{ id: 2 }] })), etag: 'b', stat: '', sessionId: 's1', path: '' };
  const cacheB = makeCache(entryB);
  const serveB = createTailServe({ cache: cacheB });
  const r2 = makeRes();
  serveB.tryServe(makeReq({ 'accept-encoding': 'gzip' }), r2);

  const a = JSON.parse(gunzipSync(r1.out.payloads[0]).toString('utf8'));
  const b = JSON.parse(gunzipSync(r2.out.payloads[0]).toString('utf8'));
  assert.equal(a.messages[0].id, 1);
  assert.equal(b.messages[0].id, 2, '不同条目不能串');
});

await t('刷新路径丢弃上游压缩体，不写进缓存', async () => {
  const cache = makeCache(null);
  const serve = createTailServe({
    cache,
    refresh: async () => ({
      status: 200,
      body: Buffer.from(JSON.stringify({ messages: [{ id: 9 }] })),
      etag: 'e9',
      contentType: 'application/json',
      contentEncoding: 'gzip',
    }),
  });
  // 触发一次刷新：命中 stale 才会排后台任务，这里直接调 serve 的刷新入口不可达，
  // 所以走 tryServe 的 stale 分支。
  cache.get = () => ({ state: 'stale', entry: { body: Buffer.from('{"messages":[]}'), etag: '', stat: '', sessionId: 's1', path: '' } });
  const res = makeRes();
  assert.equal(serve.tryServe(makeReq(), res), true);
  await tick();
  await tick();
  assert.equal(cache.sets.length, 0, '压缩体不该进缓存');
});

await t('刷新路径丢弃非 JSON 响应，不写进缓存', async () => {
  const cache = makeCache(null);
  const serve = createTailServe({
    cache,
    refresh: async () => ({
      status: 200,
      body: Buffer.from('<html>oops</html>'),
      etag: '',
      contentType: 'text/html',
      contentEncoding: 'identity',
    }),
  });
  cache.get = () => ({ state: 'stale', entry: { body: Buffer.from('{"messages":[]}'), etag: '', stat: '', sessionId: 's1', path: '' } });
  const res = makeRes();
  serve.tryServe(makeReq(), res);
  await tick();
  await tick();
  assert.equal(cache.sets.length, 0, '非 JSON 不该进缓存');
});

await t('刷新路径正常 JSON 仍然入库（检查不能把正常路径也挡住）', async () => {
  const cache = makeCache(null);
  const serve = createTailServe({
    cache,
    refresh: async () => ({
      status: 200,
      body: Buffer.from('{"messages":[{"id":3}]}'),
      etag: 'e3',
      contentType: 'application/json; charset=utf-8',
      contentEncoding: 'identity',
    }),
  });
  cache.get = () => ({ state: 'stale', entry: { body: Buffer.from('{"messages":[]}'), etag: '', stat: '', sessionId: 's1', path: '' } });
  const res = makeRes();
  serve.tryServe(makeReq(), res);
  await tick();
  await tick();
  assert.equal(cache.sets.length, 1, '正常 JSON 应写入缓存');
});

if (bad > 0) {
  console.log(`\n${bad} 条失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
