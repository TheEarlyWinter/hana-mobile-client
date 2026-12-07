/* 续流要能作废旧快照，旧响应不许回填缓存（P1-07 收口）
 *
 * 两件事：
 *
 * 1. stream_resume 的豁免只写在导出的 describeSessionChange 里，而真正跑起来的
 *    扫描器自己内联了一遍 sessionCoordinates(..., { onlyWhenChanged: true })。于是
 *    「续流里带回未落盘事件 → 这个会话变了」这条判定只存在于测试里：实际运行时
 *    旧快照不会被作废，手机继续拿缓存里的旧历史。
 *
 * 2. capture 不检查「这次响应出发之后会话有没有变过」。请求 A 在路上时 WS 说会话
 *    有新内容，A 回来的是变化之前的旧内容——写进缓存等于把过期快照重新变成新鲜的。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createTailServe } from '../gateway/tail-serve.mjs';

const proxySrc = fs.readFileSync(fileURLToPath(new URL('../gateway/websocket-proxy.mjs', import.meta.url)), 'utf8');

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}

/* ------------------------- 1. 扫描器共用判定 ------------------------- */

await t('扫描器不再自己内联会话变更判定', () => {
  const at = proxySrc.indexOf('function makeWsFrameScanner');
  assert.ok(at > 0, '没找到 makeWsFrameScanner');
  const next = proxySrc.indexOf('\nfunction ', at + 10);
  const body = proxySrc.slice(at, next > 0 ? next : undefined);
  assert.ok(!/sessionCoordinates\(/.test(body), '扫描器里还在直接调 sessionCoordinates：stream_resume 的豁免会永远走不到');
  assert.match(body, /const activity = sessionChangeFromFrame\(frame, head\);/, '扫描器应调用 sessionChangeFromFrame（与 describeSessionChange 同一份）');
});

await t('drive：describeSessionChange 与扫描器现在指向同一个实现', () => {
  // 导出函数必须只是薄壳：它若再写一遍分支，就又有两条判定可以漂。
  const at = proxySrc.indexOf('export function describeSessionChange(payload)');
  assert.ok(at > 0, '没找到 describeSessionChange');
  const body = proxySrc.slice(at, at + 400);
  assert.match(body, /sessionChangeFromFrame\(describeSessionFrameHead\(head\), head\)/, '导出函数应只做转发');
});

/* ------------------------- 2. 旧响应不回填缓存 ------------------------ */

/** 最小缓存：get 可控，set 记录。 */
function makeCache({ hit = null } = {}) {
  const sets = [];
  return {
    sets,
    isTailRequest: () => true,
    parseTailRequest: () => ({ ok: true, sessionId: 's1', limit: 50 }),
    key: () => 'k1',
    get: () => hit,
    set: (key, body, meta) => {
      sets.push({ key, body, meta });
      return true;
    },
    beginRefresh: () => true,
    endRefresh: () => {},
    isCurrentRefresh: () => true,
    invalidateSession: () => 1,
  };
}

function makeReq() {
  return { method: 'GET', url: '/api/sessions/messages?sessionId=s1&limit=50', headers: {} };
}

function makeRes() {
  const out = { payloads: [] };
  return {
    out,
    writeHead: () => {},
    end: (payload) => out.payloads.push(payload),
  };
}

await t('请求在路上时会话被作废：回来的旧响应不进缓存', () => {
  const cache = makeCache({ hit: { state: 'miss' } });
  const serve = createTailServe({ cache });

  const req = makeReq();
  const res = makeRes();
  assert.equal(serve.tryServe(req, res), false, '未命中应放行给上游');

  // WS 说这个会话变了
  serve.invalidateSession({ sessionId: 's1', path: '' });

  const wrote = serve.capture(req, res, 200, { 'content-type': 'application/json' }, Buffer.from('{"messages":[{"id":1}]}'));
  assert.equal(wrote, false, '变化之前取到的响应不能写进缓存');
  assert.equal(cache.sets.length, 0);
});

await t('没有作废过的时候照常入库（检查不能把正常路径也挡住）', () => {
  const cache = makeCache({ hit: { state: 'miss' } });
  const serve = createTailServe({ cache });

  const req = makeReq();
  const res = makeRes();
  serve.tryServe(req, res);

  const wrote = serve.capture(req, res, 200, { 'content-type': 'application/json' }, Buffer.from('{"messages":[{"id":2}]}'));
  assert.equal(wrote, true, '正常响应应入库');
  assert.equal(cache.sets.length, 1);
});

await t('作废之后又来了新请求：新响应照常入库', () => {
  const cache = makeCache({ hit: { state: 'miss' } });
  const serve = createTailServe({ cache });

  serve.invalidateSession({ sessionId: 's1', path: '' });

  const req = makeReq();
  const res = makeRes();
  serve.tryServe(req, res); // 新请求在作废之后出发，代次已经是新的

  const wrote = serve.capture(req, res, 200, { 'content-type': 'application/json' }, Buffer.from('{"messages":[{"id":3}]}'));
  assert.equal(wrote, true, '作废之后发出的新请求应正常入库');
});

if (bad > 0) {
  console.log(`\n${bad} 条失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
