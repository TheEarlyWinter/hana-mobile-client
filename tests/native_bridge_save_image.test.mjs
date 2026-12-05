/* tests/native_bridge_save_image.test.mjs — 存图动作（saveImage）的协议边界
 *
 * 跑法：node tests/native_bridge_save_image.test.mjs
 *
 * 真机上「点保存 → 壳写 MediaStore」这段没法在 node 里跑，这里锁的是**我们自己那份协议**：
 *  1. 没壳时安静降级：返回 {ok:false, error:'unsupported'}，不发报文、不抛错；
 *  2. 上行报文形状 {v:1, action:'saveImage', id, dataUrl, filename}，dataUrl 必须是
 *     base64 图片 data URL（壳按这个形状解码，别的一律在页面侧就拦掉）；
 *  3. 下行回执 {v:1, reply:'saveImage', id, ok, uri|error} → 解析成 {ok:true, uri} / {ok:false, error}；
 *     两个请求同时在途时按 id 各拿各的，绝不串台；
 *  4. 超长图片不发（发了也会被壳整条丢，然后白等超时），非法 dataUrl 不发；
 *  5. 回执坏了（id 不对 / 版本不对 / 超长 / 不是 JSON）一律当没收到，等的一方超时收尾；
 *  6. dispose 时在途请求立即收尾，不留 30 秒悬挂定时器。
 *
 * 注意：所有用例的握手/回执超时都调到几十毫秒，测试不等真时长。
 */

import assert from 'node:assert/strict';
import { createNativeBridge, SAVE_IMAGE_MAX_CHARS } from '../web/native-bridge.js';

const ORIGIN = 'https://app.example';
const HELLO = '{"v":1,"bridge":"hana-native","max":2048}';
const PNG = 'data:image/png;base64,iVBORw0KGgo=';

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${String(err && err.stack ? err.stack : err).split('\n').slice(0, 6).join('\n      ')}`);
  }
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------------------------- 夹具 ---------------------------- */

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
    postMessage(data) {
      port.sent.push(data);
    },
    start() {},
    close() {},
    /** 模拟「原生 → 页面」的一条消息。 */
    emit(data) {
      port.onmessage?.({ data });
    },
    /** 已发出的报文解析成对象（忽略解析不了的）。 */
    parsed() {
      return port.sent.map((raw) => {
        try {
          return JSON.parse(raw);
        } catch {
          return null;
        }
      }).filter(Boolean);
    },
    /** 除握手回执之外的上行报文。 */
    actions() {
      return port.parsed().filter((msg) => msg.action);
    },
  };
  return port;
}

function helloEvent(win, port) {
  return { type: 'message', origin: ORIGIN, data: HELLO, ports: [port], source: win };
}

/** 造一个已经握手成功的桥 + 它的端口。 */
async function readyBridge(overrides = {}) {
  const win = fakeWindow();
  const bridge = createNativeBridge({
    window: win,
    expectedOrigin: ORIGIN,
    handshakeTimeoutMs: 20,
    permissionReplyTimeoutMs: 40,
    saveImageReplyTimeoutMs: 40,
    ...overrides,
  });
  const port = fakePort();
  win.dispatchMessage(helloEvent(win, port));
  await tick(0);
  assert.equal(bridge.available, true, '夹具应当握手成功');
  return { bridge, port, win };
}

/* ---------------------------- 1. 没有壳 ---------------------------- */

await t('没有原生壳：saveImage 返回 unsupported，不发报文也不抛错', async () => {
  const win = fakeWindow();
  const bridge = createNativeBridge({ window: win, expectedOrigin: ORIGIN, handshakeTimeoutMs: 20 });
  const result = await bridge.saveImage(PNG, 'a.png');
  assert.deepEqual(result, { ok: false, error: 'unsupported' });
  assert.equal(bridge.available, false);
  bridge.dispose();
});

/* ---------------------------- 2. 报文形状 ---------------------------- */

await t('上行报文形状是 {v:1, action:"saveImage", id, dataUrl, filename}', async () => {
  const { bridge, port } = await readyBridge();
  const pending = bridge.saveImage(PNG, '结果图.png');
  await tick(0);   // 报文在等握手 promise 之后的微任务里才发出去

  const actions = port.actions();
  assert.equal(actions.length, 1, '除握手外应当只有一条报文');
  const msg = actions[0];
  assert.deepEqual(Object.keys(msg).sort(), ['action', 'dataUrl', 'filename', 'id', 'v']);
  assert.equal(msg.v, 1);
  assert.equal(msg.action, 'saveImage');
  assert.match(msg.id, /^i\d+$/, '存图 id 用 i 前缀，方便和权限的 p 前缀分开看日志');
  assert.equal(msg.dataUrl, PNG);
  assert.equal(msg.filename, '结果图.png');

  port.emit(JSON.stringify({ v: 1, reply: 'saveImage', id: msg.id, ok: true, uri: 'content://a/1' }));
  assert.deepEqual(await pending, { ok: true, uri: 'content://a/1' });
  bridge.dispose();
});

await t('合法的 jpeg / webp / gif 也照发（mime 白名单在壳里再拦一次）', async () => {
  const { bridge, port } = await readyBridge();
  for (const mime of ['image/jpeg', 'image/webp', 'image/gif']) {
    const url = `data:${mime};base64,AAAA`;
    const pending = bridge.saveImage(url, '');
    await tick(0);
    const msg = port.actions().pop();
    assert.equal(msg.dataUrl, url, `${mime} 应原样递过去`);
    port.emit(JSON.stringify({ v: 1, reply: 'saveImage', id: msg.id, ok: true, uri: 'content://x' }));
    assert.equal((await pending).ok, true);
  }
  bridge.dispose();
});

/* ---------------------------- 3. 回执解析 ---------------------------- */

await t('失败回执：{ok:false, error:"io"} 原样交给调用方', async () => {
  const { bridge, port } = await readyBridge();
  const pending = bridge.saveImage(PNG, 'a.png');
  await tick(0);   // 报文在等握手 promise 之后的微任务里才发出去
  const msg = port.actions()[0];
  port.emit(JSON.stringify({ v: 1, reply: 'saveImage', id: msg.id, ok: false, error: 'io' }));
  assert.deepEqual(await pending, { ok: false, error: 'io' });
  bridge.dispose();
});

await t('回执缺 error 字段时给一个非空错误码，不返回 undefined', async () => {
  const { bridge, port } = await readyBridge();
  const pending = bridge.saveImage(PNG, 'a.png');
  await tick(0);   // 报文在等握手 promise 之后的微任务里才发出去
  const msg = port.actions()[0];
  port.emit(JSON.stringify({ v: 1, reply: 'saveImage', id: msg.id, ok: false }));
  assert.deepEqual(await pending, { ok: false, error: 'failed' });
  bridge.dispose();
});

await t('两个请求同时在途：按 id 各拿各的回执，不串台', async () => {
  const { bridge, port } = await readyBridge();
  const first = bridge.saveImage(PNG, 'first.png');
  const second = bridge.saveImage(PNG, 'second.png');
  await tick(0);
  const [msgA, msgB] = port.actions();
  assert.notEqual(msgA.id, msgB.id, '两个请求的 id 必须不同');

  // 故意乱序回执
  port.emit(JSON.stringify({ v: 1, reply: 'saveImage', id: msgB.id, ok: true, uri: 'content://b' }));
  port.emit(JSON.stringify({ v: 1, reply: 'saveImage', id: msgA.id, ok: false, error: 'permission' }));

  assert.deepEqual(await first, { ok: false, error: 'permission' });
  assert.deepEqual(await second, { ok: true, uri: 'content://b' });
  bridge.dispose();
});

/* ---------------------------- 4. 入参拦截 ---------------------------- */

await t('非 base64 图片的 dataUrl 不发报文（error:"mime"）', async () => {
  const { bridge, port } = await readyBridge();
  const cases = [
    'https://cdn.example/x.png',
    '/gw/file/abc',
    'data:image/svg+xml;base64,PHN2Zy8+',
    'data:image/png,notbase64',
    'data:text/html;base64,PGgxPg==',
    '',
    42,
    null,
  ];
  for (const value of cases) {
    const result = await bridge.saveImage(value, 'x.png');
    assert.deepEqual(result, { ok: false, error: 'mime' }, `${String(value)} 应被拦下`);
  }
  assert.equal(port.actions().length, 0, '一条报文都不该发出去');
  bridge.dispose();
});

await t('超过 SAVE_IMAGE_MAX_CHARS 的图片不发报文（error:"too-large"）', async () => {
  const { bridge, port } = await readyBridge();
  // 造一个刚好超过上限的 dataUrl：这是唯一能验证「发出去也会被壳丢」的路径
  const huge = `data:image/png;base64,${'A'.repeat(SAVE_IMAGE_MAX_CHARS)}`;
  const result = await bridge.saveImage(huge, 'huge.png');
  assert.deepEqual(result, { ok: false, error: 'too-large' });
  assert.equal(port.actions().length, 0);
  bridge.dispose();
});

/* ---------------------------- 5. 坏回执 → 超时 ---------------------------- */

await t('回执 id 不匹配 / 版本不符 / 不是 JSON 都当没收到，最终超时', async () => {
  const { bridge, port } = await readyBridge({ saveImageReplyTimeoutMs: 30 });
  const pending = bridge.saveImage(PNG, 'a.png');
  await tick(0);   // 报文在等握手 promise 之后的微任务里才发出去
  const msg = port.actions()[0];

  port.emit(JSON.stringify({ v: 1, reply: 'saveImage', id: 'i999', ok: true, uri: 'content://wrong' }));
  port.emit(JSON.stringify({ v: 2, reply: 'saveImage', id: msg.id, ok: true, uri: 'content://wrong' }));
  port.emit('不是 JSON');
  port.emit(JSON.stringify({ v: 1, reply: 'permission', id: msg.id, status: 'granted' }));

  assert.deepEqual(await pending, { ok: false, error: 'timeout' }, '坏回执不该被当成成功');
  bridge.dispose();
});

await t('权限回执不会顶替存图的等待（两张表分开管）', async () => {
  const { bridge, port } = await readyBridge({ saveImageReplyTimeoutMs: 30, permissionReplyTimeoutMs: 30 });
  const permission = bridge.requestPermission();
  const save = bridge.saveImage(PNG, 'a.png');
  await tick(0);
  const saveMsg = port.actions().find((m) => m.action === 'saveImage');
  port.emit(JSON.stringify({ v: 1, reply: 'permission', id: 'p1', status: 'granted' }));

  assert.equal(await permission, 'granted');
  assert.deepEqual(await save, { ok: false, error: 'timeout' }, '存图仍在等，最终超时');
  assert.ok(saveMsg, '存图报文已经发出去过');
  bridge.dispose();
});

/* ---------------------------- 6. dispose ---------------------------- */

await t('dispose 时在途的存图请求立即收尾，不悬挂 30 秒定时器', async () => {
  const { bridge, port } = await readyBridge({ saveImageReplyTimeoutMs: 60000 });
  const pending = bridge.saveImage(PNG, 'a.png');
  await tick(0);   // 报文在等握手 promise 之后的微任务里才发出去
  assert.equal(port.actions().length, 1, '报文已发出');
  bridge.dispose();
  assert.deepEqual(await pending, { ok: false, error: 'unsupported' });
});

if (bad === 0) console.log('\nALL PASS');
else console.log(`\n${bad} FAILED`);
process.exit(bad === 0 ? 0 : 1);
