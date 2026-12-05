/* WS 帧日志（I4-3）：默认只记元数据、正文要显式开关、帧流自己做轮转。
 *
 * 全部在本机进程内跑：mock 上游只认 /api/web-auth/session 与 WS 升级，端口都用 0，
 * 不读真实 HANA_HOME、不碰仓库里的 gateway/logs（轮转用临时目录）。
 *
 * 断言三条：
 *   1. 默认（HANA_GW_LOG_WS_BODY 未开）帧记录里没有 body，只有方向/帧类型/字节数/会话前缀；
 *   2. 正文开关打开时才有 body，且先截到上限（一帧可能带几十 MB 的内联图片）；
 *   3. ws-frames 这条流共用主日志的容量/保留参数：超过单文件上限会切段，段数按保留份数删。
 *
 * 另有 /ws/call（实时通话中继）的两条边界：帧照常双向透传、元数据照记，但不触发会话嗅探，
 * 也不会把语音正文写进日志（开关对这条路径强制关）。
 */

import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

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

const AUTH_BODY = JSON.stringify({ authenticated: true, principal: { kind: 'local_user' } });
const HEADER_101 =
  'HTTP/1.1 101 Switching Protocols\r\n' +
  'Upgrade: websocket\r\n' +
  'Connection: Upgrade\r\n' +
  'Sec-WebSocket-Accept: test\r\n\r\n';

/** 客户端帧必须带掩码；掩码固定，免得断言里出现随机值。 */
const MASK = [0x37, 0xfa, 0x21, 0x3d];

function clientFrame(opcode, payload) {
  const body = Buffer.from(payload);
  const header = Buffer.alloc(body.length < 126 ? 2 : 4);
  header[0] = 0x80 | opcode;
  if (body.length < 126) {
    header[1] = 0x80 | body.length;
  } else {
    header[1] = 0x80 | 126;
    header.writeUInt16BE(body.length, 2);
  }
  const masked = Buffer.from(body);
  for (let i = 0; i < masked.length; i += 1) masked[i] ^= MASK[i % 4];
  return Buffer.concat([header, Buffer.from(MASK), masked]);
}

/** 上游帧不带掩码。 */
function serverFrame(opcode, payload) {
  const body = Buffer.from(payload);
  const header = Buffer.alloc(body.length < 126 ? 2 : 4);
  header[0] = 0x80 | opcode;
  if (body.length < 126) {
    header[1] = body.length;
  } else {
    header[1] = 126;
    header.writeUInt16BE(body.length, 2);
  }
  return Buffer.concat([header, body]);
}

/** 大载荷帧：>65535 必须用 8 字节扩展长度（分包回归用的就是这一种）。 */
function serverFrameBig(opcode, body) {
  const header = Buffer.alloc(10);
  header[0] = 0x80 | opcode;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(body.length), 2);
  return Buffer.concat([header, body]);
}

/** 把一整段字节切成小片，模拟 TCP 不会按帧边界交货。 */
function slices(frame, size) {
  const out = [];
  for (let i = 0; i < frame.length; i += size) out.push(frame.subarray(i, Math.min(i + size, frame.length)));
  return out;
}

/**
 * 分包探针用的三条载荷（字节数就是断言里的数字，改这里要同步改用例）。
 * 第一条 200KB：按 7KB 分包 = 30 个左右 chunk，整帧只应被解析一次；
 * 第二条 8.1MB：超过 FRAME_LOG_MAX_BYTES，必须走精确跳过；
 * 第三条很小：放在大帧后面，用来证明跳过之后帧边界没有错位。
 */
const CHUNKED_TEXT = JSON.stringify({ type: 'text_delta', sessionId: 'sess_chunk_00001', text: 'x'.repeat(200_000) });
const CHUNKED_TEXT_BYTES = Buffer.byteLength(CHUNKED_TEXT, 'utf8');
const OVERSIZED_BYTES = 8_100_000;
const AFTER_BIG = JSON.stringify({ type: 'session_status', isStreaming: true, sessionId: 'sess_after_0002' });

/** 探针：一个大文本帧按小片写、一个超上限的二进制帧、最后一个小文本帧。 */
function writeChunkProbe(socket) {
  const frames = [
    ...slices(serverFrameBig(0x1, Buffer.from(CHUNKED_TEXT, 'utf8')), 7000),
    ...slices(serverFrameBig(0x2, Buffer.alloc(OVERSIZED_BYTES, 0x62)), 64 * 1024),
    serverFrame(0x1, AFTER_BIG),
  ];
  let index = 0;
  const push = () => {
    if (socket.destroyed || index >= frames.length) return;
    socket.write(frames[index]);
    index += 1;
    setTimeout(push, 1);
  };
  push();
}

/* ---- mock 上游：/api/web-auth/session + WS 升级后每个客户端帧回一帧 ---- */

let upstreamServer;
let upstreamPort;
let gatewayServer;
let gatewayPort;
const upstreamSockets = new Set();
const clientSockets = new Set();

async function startUpstream() {
  upstreamServer = net.createServer((socket) => {
    upstreamSockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => upstreamSockets.delete(socket));

    let buffer = Buffer.alloc(0);
    let upgraded = false;
    let boundaryProbe = false;
    socket.on('data', (chunk) => {
      if (upgraded) {
        // 收到客户端帧就回一帧，让 s2c 方向也有东西可记。
        socket.write(serverFrame(0x1, JSON.stringify({ type: 'text_delta', sessionId: 'sess_0123456789', text: '回复机密-ZXCV' })));
        if (boundaryProbe) {
          // 轮次边界帧：嗅探器还挂着就一定会触发；/ws/call 上必须一次都不触发。
          socket.write(
            serverFrame(
              0x1,
              JSON.stringify({ type: 'session_status', isStreaming: true, sessionId: 'sess_boundary_0001' }),
            ),
          );
        }
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const head = buffer.subarray(0, headerEnd + 4).toString('latin1');
      const target = (head.split('\r\n')[0] || '').split(' ')[1] || '/';
      const rest = buffer.subarray(headerEnd + 4);
      buffer = Buffer.alloc(0);

      if (target.startsWith('/api/web-auth/session')) {
        socket.end(
          'HTTP/1.1 200 OK\r\n' +
            'Content-Type: application/json; charset=utf-8\r\n' +
            `Content-Length: ${Buffer.byteLength(AUTH_BODY)}\r\n` +
            'Connection: close\r\n\r\n' +
            AUTH_BODY,
        );
        return;
      }

      upgraded = true;
      boundaryProbe = target.includes('probe=boundary');
      socket.write(HEADER_101);
      if (rest.length) socket.write(rest);
      // 探针：两个只在本次用例里用的上游行为，不影响其他用例。
      if (target.includes('probe=status')) {
        // 真机 logcat 里的整轮终态帧就是长这样：只有 sessionPath，没有 sessionId。
        socket.write(
          serverFrame(
            0x1,
            JSON.stringify({
              type: 'status',
              isStreaming: false,
              sessionPath: 'C:\\Users\\x\\.hana\\sessions\\probe.jsonl',
              streamId: 'st-probe',
            }),
          ),
        );
      } else if (target.includes('probe=chunks')) {
        writeChunkProbe(socket);
      }
    });
  });
  upstreamPort = await listen(upstreamServer);
}

function openSocket(query, path = '/ws') {
  return new Promise((resolve) => {
    const state = { data: Buffer.alloc(0), closed: false };
    const socket = net.connect(gatewayPort, '127.0.0.1', () => {
      clientSockets.add(socket);
      socket.write(
        [
          `GET ${path}${query} HTTP/1.1`,
          `Host: 127.0.0.1:${gatewayPort}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          `Origin: http://127.0.0.1:${gatewayPort}`,
          'Cookie: hana_session=valid',
          '',
          '',
        ].join('\r\n'),
      );
      resolve({ socket, state });
    });
    socket.on('data', (chunk) => {
      state.data = Buffer.concat([state.data, chunk]);
    });
    socket.on('close', () => {
      state.closed = true;
      clientSockets.delete(socket);
    });
    socket.on('error', () => {});
    socket.setTimeout(4000, () => socket.destroy());
  });
}

const tests = [];
function t(name, fn) {
  tests.push([name, fn]);
}

/* ---- 用例 ---- */

const frameEntries = [];
const logEntries = [];
/** 会话活动回调（尾部快照失效那条线）收到的东西。 */
const activityEntries = [];
/** 回合状态收到的帧（onSessionFrame）：/ws/call 上必须一直为空。 */
const turnFrames = [];

t('默认只记元数据：没有正文，但有方向/帧类型/字节数/会话前缀', async () => {
  const secret = '正文机密-QWERTY';
  const textFrame = JSON.stringify({ type: 'prompt', sessionId: 'sess_0123456789', text: secret });
  const { socket, state } = await openSocket('?client=mobile');
  assert.equal(
    await waitFor(() => state.data.includes(Buffer.from('101 Switching Protocols'))),
    true,
    '应先完成 101 握手',
  );

  socket.write(clientFrame(0x1, textFrame));
  socket.write(clientFrame(0x2, Buffer.from('BINARY机密-ASDF')));

  assert.equal(
    await waitFor(
      () =>
        frameEntries.filter((entry) => entry.dir === 'c2s').length >= 2 &&
        frameEntries.some((entry) => entry.dir === 's2c'),
    ),
    true,
    `两个方向的帧都应被记录，实际：${JSON.stringify(frameEntries)}`,
  );

  const c2sText = frameEntries.find((entry) => entry.dir === 'c2s' && entry.op === 'text');
  assert.equal(c2sText.msg, 'prompt', '帧类型要从帧里摘出来');
  assert.equal(c2sText.session, 'sess_012', '会话 id 只留前缀');
  assert.equal(c2sText.bytes, Buffer.byteLength(textFrame, 'utf8'), '字节数应是帧载荷长度');
  assert.equal('body' in c2sText, false, '默认不记正文');
  assert.equal(c2sText.cont, undefined, '完整帧不该带 cont');

  const c2sBinary = frameEntries.find((entry) => entry.dir === 'c2s' && entry.op === 'binary');
  assert.equal(c2sBinary.bytes, Buffer.byteLength('BINARY机密-ASDF', 'utf8'));
  assert.equal('body' in c2sBinary, false, '二进制帧永远不记内容');

  const s2c = frameEntries.find((entry) => entry.dir === 's2c' && entry.op === 'text');
  assert.equal(s2c.msg, 'text_delta');
  assert.equal('body' in s2c, false);

  // 整条记录（序列化后）里不能出现任何一方向的正文字符串。
  const serialized = JSON.stringify(frameEntries);
  assert.equal(serialized.includes(secret), false, `帧日志里不应出现客户端正文：${serialized}`);
  assert.equal(serialized.includes('回复机密-ZXCV'), false, '帧日志里不应出现上游正文');
  assert.equal(serialized.includes('BINARY机密-ASDF'), false, '帧日志里不应出现二进制正文');

  socket.destroy();
});

t('open 记录带脱敏后的 WS 地址（原来 OPEN 行提供的信息不丢）', async () => {
  const { socket, state } = await openSocket('?client=mobile&token=token-secret-42');
  assert.equal(
    await waitFor(() => state.data.includes(Buffer.from('101 Switching Protocols'))),
    true,
    '应先完成 101 握手',
  );
  assert.equal(await waitFor(() => logEntries.some((entry) => entry.event === 'open')), true, '应有 open 记录');

  const open = logEntries.find((entry) => entry.event === 'open');
  assert.equal(open.kind, 'ws');
  assert.ok(open.path.includes('client=mobile'), `地址要留着（分得清哪一端连的）：${open.path}`);
  assert.equal(open.path.includes('token-secret-42'), false, 'query 里的令牌必须脱敏');
  socket.destroy();
});

t('正文开关打开时才写 body，且先截到上限', async () => {
  const { describeFrame } = await import('../gateway/websocket-proxy.mjs');
  const { WS_FRAME_BODY_MAX } = await import('../gateway/logger.mjs');

  const payload = Buffer.from(JSON.stringify({ type: 'prompt', sessionId: 'sess_0123456789', text: '正文机密-QWERTY' }), 'utf8');
  const hidden = describeFrame({ dir: 'c2s', op: 'text', payload, fin: true });
  assert.equal('body' in hidden, false, 'withBody 默认 false');

  const shown = describeFrame({ dir: 'c2s', op: 'text', payload, fin: true, withBody: true });
  assert.ok(shown.body.includes('正文机密-QWERTY'), '开关打开后应有正文');

  // 长帧（例如带内联图片的 prompt）：正文截到上限，bytes 仍是真实大小，能看出被截了。
  const longText = JSON.stringify({ type: 'prompt', text: 'x'.repeat(WS_FRAME_BODY_MAX * 3) });
  const longEntry = describeFrame({
    dir: 'c2s',
    op: 'text',
    payload: Buffer.from(longText, 'utf8'),
    fin: true,
    withBody: true,
  });
  assert.equal(longEntry.body.length, WS_FRAME_BODY_MAX, '正文必须截到上限');
  assert.equal(longEntry.bytes, Buffer.byteLength(longText, 'utf8'), 'bytes 记真实字节数');

  // 分片帧只标 cont，不猜完整报文。
  const fragment = describeFrame({ dir: 's2c', op: 'text', payload: Buffer.from('{"ty', 'utf8'), fin: false });
  assert.equal(fragment.cont, 1);
  assert.equal('body' in fragment, false);
});

t('ws-frames 流共用容量/保留参数：超过上限切段，段数按 keepFiles 删', async () => {
  const { createLogger } = await import('../gateway/logger.mjs');
  const { describeFrame } = await import('../gateway/websocket-proxy.mjs');

  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hana-ws-frames-'));
  const KEEP = 3;
  try {
    // maxBytes 比一条记录还小：每条都新开一段，段数完全由记录条数决定，断言不依赖行宽。
    const logger = createLogger({
      dir,
      prefix: 'ws-frames',
      now: () => new Date(2026, 10, 10, 9, 0, 0, 0),
      maxBytes: 40,
      keepFiles: KEEP,
    });
    for (let i = 0; i < 6; i += 1) {
      logger.log(
        describeFrame({
          dir: 'c2s',
          op: 'text',
          payload: Buffer.from(JSON.stringify({ type: 'prompt', sessionId: 'sess_0123456789', n: i })),
          fin: true,
        }),
      );
    }
    await logger.flush();

    const names = (await fsp.readdir(dir)).sort();
    assert.equal(names.length, KEEP, `只该留 ${KEEP} 份，实际：${names.join(',')}`);
    for (const name of names) {
      assert.match(name, /^ws-frames-2026-11-10\.\d+\.jsonl$/, `段名必须是 ws-frames 前缀：${name}`);
    }
    // 记录格式仍是 JSONL：每行一条，能直接用 gateway-log.ps1 那套读。
    const newest = names[names.length - 1];
    const lines = (await fsp.readFile(path.join(dir, newest), 'utf8')).trim().split('\n');
    const record = JSON.parse(lines[lines.length - 1]);
    assert.equal(record.kind, 'ws');
    assert.equal(record.event, 'frame');
    assert.equal(record.dir, 'c2s');
    assert.equal(record.msg, 'prompt');
    assert.equal('body' in record, false);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

t('会话变更嗅探：只认轮次边界帧，sessionId / sessionPath 两种坐标都认', async () => {
  const { describeSessionChange } = await import('../gateway/websocket-proxy.mjs');
  const sniff = (obj) => describeSessionChange(Buffer.from(JSON.stringify(obj), 'utf8'));

  // 真机 logcat 的整轮终态：只有 sessionPath（JSON 里反斜杠是转义过的）。
  const status = sniff({ type: 'status', isStreaming: false, sessionPath: 'C:\\Users\\x\\.hana\\sessions\\abc.jsonl', streamId: 'st1' });
  assert.ok(status, '整轮终态帧必须认');
  assert.equal(status.sessionId, undefined);
  assert.equal(
    status.path,
    'C:\\Users\\x\\.hana\\sessions\\abc.jsonl',
    'JSON 转义要解开，否则和 query 里的 path 永远对不上',
  );

  // 带 sessionId 的两种写法。
  assert.deepEqual(sniff({ type: 'session_status', isStreaming: true, sessionId: 'sess_0123456789' }), {
    sessionId: 'sess_0123456789',
  });
  assert.deepEqual(sniff({ type: 'stream_turn_end', sessionId: 'sess_0123456789', streamId: 's2' }), {
    sessionId: 'sess_0123456789',
  });

  // 逐 token 的增量帧绝不能触发：否则生成期间每次打开都白跑一趟上游。
  for (const type of ['text_delta', 'thinking_delta', 'content_block', 'tool_start', 'tool_result']) {
    assert.equal(sniff({ type, sessionId: 'sess_1' }), null, `${type} 不该触发失效`);
  }

  // 轮次边界但没有会话坐标：不猜、也不全区清空。
  assert.equal(sniff({ type: 'status', isStreaming: false }), null);
  assert.equal(sniff({ type: 'status', sessionPath: '' }), null);
  // 坏 JSON / 空载荷一律 null，不抛。
  assert.equal(describeSessionChange(Buffer.from('{"type":')), null);
  assert.equal(describeSessionChange(Buffer.alloc(0)), null);
});

t('会话变更嗅探：子代理/后台任务/轮次开始及活跃 stream_resume 也触发快照失效', async () => {
  const { describeSessionChange } = await import('../gateway/websocket-proxy.mjs');
  const sniff = (obj) => describeSessionChange(Buffer.from(JSON.stringify(obj), 'utf8'));

  for (const type of ['turn_start', 'stream_start', 'block_update', 'agent_activity', 'session_background_task']) {
    assert.deepEqual(
      sniff({ type, sessionId: 'sess_sub', sessionPath: 'C:\\Users\\x\\.hana\\sessions\\sub.jsonl' }),
      { sessionId: 'sess_sub', path: 'C:\\Users\\x\\.hana\\sessions\\sub.jsonl' },
      `${type} 应触发尾快照失效`,
    );
  }

  // 非空 events 或显式 runtimeIsStreaming / isStreaming 的 stream_resume 必须失效，
  // 而全空闲（events: [], isStreaming: false）的 stream_resume 不误伤既有快照。
  assert.deepEqual(
    sniff({ type: 'stream_resume', sessionPath: 'C:\\Users\\x\\.hana\\sessions\\sub.jsonl', runtimeIsStreaming: true, events: [] }),
    { path: 'C:\\Users\\x\\.hana\\sessions\\sub.jsonl' },
  );
  assert.deepEqual(
    sniff({ type: 'stream_resume', sessionId: 'sess_sub', isStreaming: false, events: [{ type: 'subagent_started' }] }),
    { sessionId: 'sess_sub' },
  );
  assert.equal(
    sniff({ type: 'stream_resume', sessionId: 'sess_sub', isStreaming: false, runtimeIsStreaming: false, events: [] }),
    null,
  );
});

t('上游整轮终态帧经 WS 触发 onSessionActivity（只有 sessionPath 也能定位会话）', async () => {
  const { socket, state } = await openSocket('?client=mobile&probe=status');
  assert.equal(
    await waitFor(() => state.data.includes(Buffer.from('101 Switching Protocols'))),
    true,
    '应先完成 101 握手',
  );
  assert.equal(
    await waitFor(() => activityEntries.length >= 1),
    true,
    `sessionPath 命中的帧应交出会话坐标，实际：${JSON.stringify(activityEntries)}`,
  );
  assert.deepEqual(activityEntries[0], { path: 'C:\\Users\\x\\.hana\\sessions\\probe.jsonl' });
  socket.destroy();
});

t('大帧分包：整帧只解析一次、字节数不丢；超上限的帧精确跳过且后续帧不错位', async () => {
  const { socket, state } = await openSocket('?client=mobile&probe=chunks');
  assert.equal(
    await waitFor(() => state.data.includes(Buffer.from('101 Switching Protocols'))),
    true,
    '应先完成 101 握手',
  );
  assert.equal(
    await waitFor(() => frameEntries.some((entry) => entry.session === 'sess_aft')),
    true,
    `大帧之后的帧必须还能解析出来，实际：${JSON.stringify(frameEntries.map((entry) => [entry.msg, entry.bytes]))}`,
  );

  const chunked = frameEntries.filter((entry) => entry.session === 'sess_chu');
  assert.equal(chunked.length, 1, '一个跨三十多个 chunk 的帧只能被解析一次');
  assert.equal(chunked[0].msg, 'text_delta');
  assert.equal(chunked[0].bytes, CHUNKED_TEXT_BYTES, 'bytes 是整帧载荷长度，不是开头那一段');

  assert.equal(
    frameEntries.some((entry) => entry.op === 'binary' && entry.bytes > 8_000_000),
    false,
    '超过上限的帧不记（也不在内存里攒）',
  );
  assert.equal(
    frameEntries.filter((entry) => entry.session === 'sess_aft').length,
    1,
    '跳过 8.1MB 之后帧边界不能错位',
  );
  socket.destroy();
});

t('/ws/call：帧照常双向透传，但不触发会话嗅探也不进回合状态', async () => {
  const beforeActivity = activityEntries.length;
  const beforeTurns = turnFrames.length;
  const beforeFrames = frameEntries.length;
  const { socket, state } = await openSocket('?probe=boundary', '/ws/call');
  assert.equal(
    await waitFor(() => state.data.includes(Buffer.from('101 Switching Protocols'))),
    true,
    '应先完成 101 握手',
  );

  socket.write(clientFrame(0x1, JSON.stringify({ type: 'audio', data: 'CALL_AUDIO_SECRET' })));
  assert.equal(
    await waitFor(() => state.data.includes(Buffer.from('"type":"session_status"'))),
    true,
    '上游轮次边界帧必须透传到客户端（s2c）',
  );
  assert.equal(
    await waitFor(() => state.data.includes(Buffer.from('"type":"text_delta"'))),
    true,
    '上游对客户端帧的回复也必须透传（c2s 到上游、再回来）',
  );

  await sleep(150);
  assert.equal(activityEntries.length, beforeActivity, '/ws/call 不得触发尾部快照失效嗅探');
  assert.equal(turnFrames.length, beforeTurns, '/ws/call 的帧不得交给回合状态');

  // 帧日志仍在记元数据：扫描器留着只是为了元数据，不是变回会话嗅探。
  assert.equal(
    await waitFor(() => frameEntries.slice(beforeFrames).some((entry) => entry.msg === 'audio')),
    true,
    '/ws/call 的帧元数据仍应记录',
  );
  assert.equal(JSON.stringify(frameEntries).includes('CALL_AUDIO_SECRET'), false, '语音正文不得落盘');
  socket.destroy();
});

t('/ws 对照组：同样的帧会触发会话嗅探（证明上一条不是空转）', async () => {
  const beforeActivity = activityEntries.length;
  const beforeTurns = turnFrames.length;
  const { socket, state } = await openSocket('?probe=boundary', '/ws');
  assert.equal(
    await waitFor(() => state.data.includes(Buffer.from('101 Switching Protocols'))),
    true,
    '应先完成 101 握手',
  );
  socket.write(
    clientFrame(0x1, JSON.stringify({ type: 'prompt', sessionId: 'sess_control_001', text: 'CONTROL_BODY_SECRET' })),
  );
  assert.equal(
    await waitFor(() => activityEntries.length > beforeActivity),
    true,
    '/ws 上轮次边界帧必须触发尾部快照失效',
  );
  assert.equal(await waitFor(() => turnFrames.length > beforeTurns), true, '/ws 上帧必须交给回合状态');
  socket.destroy();
});

t('帧正文开关对 /ws/call 强制关闭：即使排障开关打开也不写正文', async () => {
  const { allowsWsFrameBody } = await import('../gateway/websocket-proxy.mjs');
  assert.equal(allowsWsFrameBody('/ws', true), true);
  assert.equal(allowsWsFrameBody('/ws?client=mobile', true), true);
  assert.equal(allowsWsFrameBody('/ws/call', true), false);
  assert.equal(allowsWsFrameBody('/ws/call?a=1', true), false);
  assert.equal(allowsWsFrameBody('/ws', false), false);
  assert.equal(allowsWsFrameBody('/ws/call', false), false);
});

/* ---- 运行 ---- */

let bad = 0;
try {
  await startUpstream();
  process.env.HANA_UPSTREAM_HOST = '127.0.0.1';
  process.env.HANA_UPSTREAM_PORT = String(upstreamPort);
  process.env.HANA_GW_LOG_WS = '';
  process.env.HANA_HOME = path.join(os.tmpdir(), 'hana-ws-frame-log-fake-home');

  const { createWebsocketProxy } = await import('../gateway/websocket-proxy.mjs');
  const proxy = createWebsocketProxy({
    isAllowedGatewayOrigin: () => true,
    log: (entry) => logEntries.push(entry),
    frameLog: (entry) => frameEntries.push(entry),
    onSessionActivity: (session) => activityEntries.push(session),
    onSessionFrame: (frame) => turnFrames.push(frame),
  });

  gatewayServer = http.createServer((req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });
  gatewayServer.on('upgrade', (req, socket, head) => proxy.handleUpgrade(req, socket, head));
  gatewayPort = await listen(gatewayServer);

  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`PASS  ${name}`);
    } catch (err) {
      bad += 1;
      console.log(`FAIL  ${name}\n      ${err.message}`);
    }
  }
} catch (err) {
  bad += 1;
  console.log(`FAIL  setup\n      ${err.stack || err.message}`);
} finally {
  for (const socket of clientSockets) socket.destroy();
  for (const socket of upstreamSockets) socket.destroy();
  if (gatewayServer) await new Promise((resolve) => gatewayServer.close(resolve));
  if (upstreamServer) await new Promise((resolve) => upstreamServer.close(resolve));
}

if (bad) {
  console.log(`\n${bad} 个用例失败`);
  process.exitCode = 1;
}
