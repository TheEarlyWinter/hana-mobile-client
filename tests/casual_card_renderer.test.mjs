/**
 * `casual-card-renderer` 的契约测试：三条路径、降级不出裸 JSON、dispose 能 abort 在途 HEAD。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createCasualCardRenderer } from '../web/casual-card-renderer.js';

/* ---- 极简假 DOM（只需要 createElement / appendChild / textContent / parentNode） ---- */

function makeDoc() {
  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this._text = '';
      this.className = '';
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
  }
  return { createElement: (tag) => new FakeNode(tag) };
}

/** 记录调用的假渲染器。 */
function makeRenderers() {
  const calls = { card: [], byPath: [] };
  const renderCard = (html, options) => {
    const node = { tagName: 'DIV', kind: 'inline' };
    let disposed = 0;
    calls.card.push({ html, options, disposed: () => disposed });
    return { node, iframe: { tagName: 'IFRAME' }, dispose: () => { disposed += 1; } };
  };
  const renderCardByPath = (dirPath, options) => {
    const node = { tagName: 'DIV', kind: 'path' };
    let disposed = 0;
    calls.byPath.push({ dirPath, options, disposed: () => disposed });
    return { node, iframe: { tagName: 'IFRAME' }, dispose: () => { disposed += 1; } };
  };
  return { calls, renderCard, renderCardByPath };
}

function makeHead(resolver) {
  const calls = [];
  const fn = (url, init) => {
    calls.push({ url, init });
    return Promise.resolve(resolver(url, init));
  };
  fn.calls = calls;
  return fn;
}

/* ------------------------------------------------------------------ */

test('内联 code：直接交给 renderCard，不碰网络', () => {
  const doc = makeDoc();
  const r = makeRenderers();
  const head = makeHead(() => {
    throw new Error('不该请求网络');
  });
  const renderer = createCasualCardRenderer({ document: doc, ...r, locationHref: 'https://gw.example/', fetchImpl: head });
  const mount = doc.createElement('div');

  renderer.mountCard({ cardId: 'c1', title: '内联卡', block: { code: '<h1>hi</h1>' } }, mount);

  assert.equal(r.calls.card.length, 1);
  assert.equal(r.calls.card[0].html, '<h1>hi</h1>');
  assert.equal(r.calls.byPath.length, 0);
  assert.equal(head.calls.length, 0);
  assert.equal(mount.children.length, 1);
});

test('字符串 block 也算内联', () => {
  const doc = makeDoc();
  const r = makeRenderers();
  const renderer = createCasualCardRenderer({ document: doc, ...r, locationHref: 'https://gw.example/', fetchImpl: makeHead(() => assert.fail('no net')) });
  const mount = doc.createElement('div');
  renderer.mountCard({ cardId: 'c1', title: 't', block: '<p>x</p>' }, mount);
  assert.equal(r.calls.card[0].html, '<p>x</p>');
});

test('packageRef：HEAD 拿最终 URL 与源版本，再交给 renderCardByPath', async () => {
  const doc = makeDoc();
  const r = makeRenderers();
  const head = makeHead(() => ({
    ok: true,
    url: 'https://gw.example/gw/card-pkg/c%3A1/sess_1/sf_1/t_aaa/',
    headers: { get: (name) => (name === 'x-hana-card-source-version' ? 'sha256:abc' : null) },
  }));
  const renderer = createCasualCardRenderer({ document: doc, ...r, locationHref: 'https://gw.example/', fetchImpl: head });
  const mount = doc.createElement('div');

  renderer.mountCard(
    {
      cardId: 'c:1',
      title: '包卡',
      block: { packageRef: { fileId: 'sf_1', sessionId: 'sess_1', entryName: 'index.html' }, toolDeclarationHash: 'h1' },
    },
    mount,
  );

  assert.equal(head.calls.length, 1);
  assert.equal(head.calls[0].url, '/gw/card-pkg/c%3A1/sess_1/sf_1/');
  assert.equal(head.calls[0].init.method, 'HEAD');

  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(r.calls.byPath.length, 1);
  assert.equal(r.calls.byPath[0].dirPath, null);
  const opts = r.calls.byPath[0].options;
  assert.equal(opts.sourceUrl, 'https://gw.example/gw/card-pkg/c%3A1/sess_1/sf_1/t_aaa/');
  assert.equal(opts.context.cardEntityId, 'chat-card:c:1');
  assert.equal(opts.context.sessionId, 'sess_1');
  assert.equal(opts.context.sourceVersion, 'sha256:abc');
  assert.equal(opts.context.toolDeclarationHash, 'h1');
  assert.equal(mount.children.length, 1);
});

test('HEAD 404：降级成标题卡，不出裸 JSON，也不调渲染器', async () => {
  const doc = makeDoc();
  const r = makeRenderers();
  const head = makeHead(() => ({ ok: false, status: 404, url: '', headers: { get: () => null } }));
  const renderer = createCasualCardRenderer({ document: doc, ...r, locationHref: 'https://gw.example/', fetchImpl: head });
  const mount = doc.createElement('div');

  renderer.mountCard({ cardId: 'c1', title: '过期卡', block: { packageRef: { fileId: 'sf', sessionId: 's', entryName: 'index.html' } } }, mount);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(r.calls.byPath.length, 0);
  const text = mount.textContent;
  assert.ok(text.includes('过期卡'), '标题要留着');
  assert.ok(/过期|不可用/.test(text), '要给出人话原因');
  assert.equal(text.includes('"packageRef"'), false, '绝不能吐 JSON');
});

test('缺源版本头：同样降级，不拿半套上下文去渲染', async () => {
  const doc = makeDoc();
  const r = makeRenderers();
  const head = makeHead(() => ({ ok: true, url: '/x', headers: { get: () => null } }));
  const renderer = createCasualCardRenderer({ document: doc, ...r, locationHref: 'https://gw.example/', fetchImpl: head });
  const mount = doc.createElement('div');
  renderer.mountCard({ cardId: 'c1', title: 't', block: { packageRef: { fileId: 'sf', sessionId: 's' } } }, mount);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(r.calls.byPath.length, 0);
  assert.ok(/版本/.test(mount.textContent));
});

test('既无 code 又无合法 packageRef：直接降级，不请求网络', () => {
  const doc = makeDoc();
  const r = makeRenderers();
  const head = makeHead(() => assert.fail('不该请求'));
  const renderer = createCasualCardRenderer({ document: doc, ...r, locationHref: 'https://gw.example/', fetchImpl: head });
  const mount = doc.createElement('div');
  renderer.mountCard({ cardId: 'c1', title: '空卡', block: { type: 'interactive_card', code: '' } }, mount);
  assert.equal(head.calls.length, 0);
  assert.ok(mount.textContent.includes('空卡'));
});

test('dispose 会 abort 在途 HEAD，并在之后到达时不再渲染', async () => {
  const doc = makeDoc();
  const r = makeRenderers();
  let seenSignal = null;
  const head = makeHead((url, init) => {
    seenSignal = init.signal;
    return new Promise((resolve) => {
      setTimeout(() => {
        resolve({ ok: true, url: '/x', headers: { get: () => 'sha256:abc' } });
      }, 10);
    });
  });
  const renderer = createCasualCardRenderer({ document: doc, ...r, locationHref: 'https://gw.example/', fetchImpl: head });
  const mount = doc.createElement('div');
  const handle = renderer.mountCard({ cardId: 'c1', title: 't', block: { packageRef: { fileId: 'sf', sessionId: 's' } } }, mount);

  assert.ok(seenSignal, 'HEAD 必须带 signal');
  handle.dispose();
  assert.equal(seenSignal.aborted, true, 'dispose 必须 abort');

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(r.calls.byPath.length, 0, '已释放就不该再渲染');
});

test('dispose 幂等，并释放底层渲染器', () => {
  const doc = makeDoc();
  const r = makeRenderers();
  const renderer = createCasualCardRenderer({ document: doc, ...r, locationHref: 'https://gw.example/', fetchImpl: makeHead(() => assert.fail('no net')) });
  const mount = doc.createElement('div');
  const handle = renderer.mountCard({ cardId: 'c1', title: 't', block: '<p>x</p>' }, mount);

  handle.dispose();
  handle.dispose();
  assert.equal(r.calls.card[0].disposed(), 1, '底层 dispose 只该跑一次');
});
