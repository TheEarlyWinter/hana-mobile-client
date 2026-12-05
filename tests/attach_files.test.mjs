/* 文档附件：宿主没有内联文档通道，只能「先上传成会话文件，再用 fileId 引用」。
 *
 * 这组用例锁的是那条路的端到端行为：
 *   1. 选文件 → 托盘出现一条带文件名/大小的文件项，**这时还不上传**（懒上传）；
 *   2. 点发送 → 先 POST /api/upload-blob 换 fileId，再把 fileId 放进 prompt 帧的
 *      sessionFileRefs（不是 images，也不是 text 里的假标记）；
 *   3. 只有文件、没有正文的消息也要能发出去（帧里补「请查看附件。」，输入框草稿照旧清空）；
 *   4. 超限/不支持/上传失败都要有中文提示，且不能把半成品发出去；
 *   5. 图片仍走原来的压缩管线，两条路各算各的上限。
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';
import { MAX_FILES, MAX_FILE_BYTES, FILE_READY_FLAG, ATTACH_ONLY_TEXT } from '../web/attach.js';

const h = createHarness();
h.installImagePipeline({ delayMs: 1 });

const uploads = [];
let uploadReply = null;

h.setFetch(async (url, init = {}) => {
  const path = String(url).split('?')[0];
  if (path === '/api/web-auth/session') return h.jsonRes({ authenticated: true, principal: { id: 'user-1' } });
  if (path === '/api/mobile/bootstrap') {
    return h.jsonRes({
      agents: [{ id: 'agent-1', name: 'Hana', isPrimary: true }],
      userName: 'qa',
      homeFolder: 'C:/work/workspace',
    });
  }
  if (path === '/api/sessions/messages') return h.jsonRes({ messages: [], blocks: [], hasMore: false });
  if (path === '/api/sessions') return h.jsonRes([]);
  if (path === '/api/sessions/new') return h.jsonRes({ path: 'C:/s/new.jsonl', sessionId: 's-new' });
  if (path === '/api/upload-blob') {
    const body = JSON.parse(init.body || '{}');
    uploads.push(body);
    if (typeof uploadReply === 'function') return uploadReply(body);
    return h.jsonRes({
      uploads: [{ fileId: `sf_${uploads.length}`, name: body.name, mime: body.mimeType, size: 2048 }],
      uploadsDir: 'C:/hana/session-files/x',
    });
  }
  throw new Error('unexpected fetch: ' + url);
});

const hana = await h.loadApp();
const S = hana.S;
await h.waitFor(() => S.currentAgent, 'boot 完成');

/* ------------------------------------------------------------------ */

const pick = (id, files) => h.getEl(id).dispatchEvent('change', { target: { files, value: '' } });

/** 假文件：只要 name/type/size/_b64，够 FileReader 桩读出来。 */
const makeFile = (name, { type = '', size = 2048, b64 = 'UERG' } = {}) => ({ name, type, size, _b64: b64 });

function resetChat() {
  S.attach = [];
  S.homeAttach = [];
  S.attachSeq = 0;
  S.busy = false;
  h.getEl('input').value = '';
  h.getEl('transcript').innerHTML = '';
  h.getEl('attachBar').hidden = true;
  uploads.length = 0;
  uploadReply = null;
}

function setupSession() {
  S.session = { path: 'C:/s/chat.jsonl', sessionId: 's-chat', title: '聊天' };
  const sent = [];
  S.ws = {
    readyState: 1,
    send(data) { sent.push(JSON.parse(String(data))); },
  };
  S.wsReady = true;
  return sent;
}

const attachBarText = () => h.textOf(h.getEl('attachBar'));
/** 正文补语（只有文档、没有有效正文时才补）在帧里的固定文案。 */
const ATTACH_ONLY = '请查看附件。';
assert.equal(ATTACH_ONLY_TEXT, ATTACH_ONLY, '导出的补语常量必须就是这一句');
const bubbleCount = (needle) => h.textOf(h.getEl('transcript')).split(needle).length - 1;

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

await t('选文档：托盘显示文件名和大小，这时先不上传', async () => {
  resetChat();
  setupSession();
  await hana.addFiles([makeFile('采购合同.pdf', { type: 'application/pdf', size: 2048 })], 'chat');

  assert.equal(uploads.length, 0, '选完不该立刻上传（发送时才传，省得传完又删）');
  assert.equal(S.attach.length, 1, `托盘应有 1 项，实际 ${S.attach.length}`);
  const item = S.attach[0];
  assert.equal(item.kind, 'file');
  assert.equal(item.name, '采购合同.pdf');
  assert.equal(item.base64, FILE_READY_FLAG, '文件项要带就绪标记，否则发送管线会把它当「还在处理」');
  assert.equal(item.fileId, undefined, '还没上传，当然没有 fileId');

  assert.equal(h.getEl('attachBar').hidden, false, '托盘应展开');
  const text = attachBarText();
  assert.ok(text.includes('采购合同.pdf'), `托盘要显示文件名，实际：${text}`);
  assert.ok(text.includes('2 KB'), `托盘要显示文件大小，实际：${text}`);
  S.session = null;
});

await t('发送文档：先上传换 fileId，再随 prompt 帧的 sessionFileRefs 发出去', async () => {
  resetChat();
  const sent = setupSession();
  h.getEl('input').value = '看下这份合同';
  await hana.addFiles([makeFile('采购合同.pdf', { type: 'application/pdf' })], 'chat');

  await hana.sendMessage();

  assert.equal(uploads.length, 1, '应当发一次上传');
  assert.equal(uploads[0].sessionPath, 'C:/s/chat.jsonl', '必须传到当前会话的文件区');
  assert.equal(uploads[0].name, '采购合同.pdf');
  assert.equal(uploads[0].base64Data, 'UERG');
  assert.equal(uploads[0].mimeType, 'application/pdf');
  assert.equal(uploads[0].presentation, 'attachment');

  assert.equal(sent.length, 1, `应当只发 1 帧，实际 ${sent.length}`);
  const frame = sent[0];
  assert.equal(frame.text, '看下这份合同');
  assert.equal(frame.displayMessage.text, '看下这份合同', '有正文时 displayMessage 也原样跟着走');
  assert.equal('images' in frame, false, '文档不能塞进 images');
  assert.deepEqual(frame.sessionFileRefs, [
    { fileId: 'sf_1', label: '采购合同.pdf', kind: 'attachment', sessionPath: 'C:/s/chat.jsonl', sessionId: 's-chat' },
  ]);
  assert.equal(
    frame.text.includes('SessionFile'),
    false,
    '不能把标记写进正文：宿主会按 sessionFileRefs 自己展开，写两遍就重复了',
  );

  assert.equal(S.attach.length, 0, '发送成功后托盘应清空');
  assert.equal(h.getEl('attachBar').hidden, true, '托盘清空后应收起');
  S.session = null;
});

await t('只有文件、没有正文时，帧里补「请查看附件。」', async () => {
  resetChat();
  const sent = setupSession();
  await hana.addFiles([makeFile('数据.xlsx', { type: '', size: 4096, b64: 'WExTWA==' })], 'chat');

  await hana.sendMessage();

  assert.equal(uploads.length, 1);
  assert.equal(
    uploads[0].mimeType,
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '浏览器给空 type 时要按扩展名补出真实 mime',
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, ATTACH_ONLY, '只有已上传文档、没有正文时补一句');
  assert.equal(sent[0].displayMessage.text, ATTACH_ONLY, '两处正文必须一致，本地气泡与回显才对得上');
  assert.equal('images' in sent[0], false);
  assert.equal(sent[0].sessionFileRefs.length, 1);
  assert.equal(sent[0].sessionFileRefs[0].label, '数据.xlsx');
  S.session = null;
});

/* 真机症状：只有文档、没写正文时，屏上自己那条气泡是空的；宿主回显回来又画一条。
 * 锁的是「本地气泡 / 去重记账 / 帧正文」三处同一句话。 */
await t('补的正文进本地气泡，且带发送 inputId 的回显不会画成第二条', async () => {
  resetChat();
  const sent = setupSession();
  await hana.addFiles([makeFile('报价.pdf', { type: 'application/pdf' })], 'chat');

  await hana.sendMessage();

  const frame = sent[0];
  assert.equal(frame.text, ATTACH_ONLY);
  assert.equal(frame.displayMessage.text, ATTACH_ONLY);
  assert.equal(h.getEl('input').value, '', 'tray 已清空，输入框照常清空');
  assert.equal(bubbleCount(ATTACH_ONLY), 1, `本地气泡应显示补的正文，实际：${h.textOf(h.getEl('transcript'))}`);

  // 宿主回显没带 inputId：只能靠正文认领，帧正文与气泡一致才不会画第二条。
  hana.handleEvent({
    type: 'session_user_message',
    sessionPath: 'C:/s/chat.jsonl',
    inputId: frame.inputId,
    message: { text: ATTACH_ONLY, content: ATTACH_ONLY },
  });
  await h.settle(3);
  assert.equal(bubbleCount(ATTACH_ONLY), 1, '同一条回显不能画成第二条用户消息');
  S.session = null;
});

await t('正文只有空白：按「没写正文」处理，草稿仍按 rawText 判断是否清空', async () => {
  resetChat();
  const sent = setupSession();
  h.getEl('input').value = '   \n ';
  await hana.addFiles([makeFile('空白.pdf', { type: 'application/pdf' })], 'chat');

  await hana.sendMessage();

  assert.equal(sent[0].text, ATTACH_ONLY, '只有空白等于没写正文');
  assert.equal(
    h.getEl('input').value,
    '',
    'commitSent 收到的 rawText 仍是输入框原文（不是补过的正文），草稿才会照常清空',
  );
  assert.equal(bubbleCount(ATTACH_ONLY), 1);
  S.session = null;
});

await t('缺少 fileId 的文档不算引用：不补正文', async () => {
  resetChat();
  const sent = setupSession();
  // 手工放一个「还在传 / 上传失败后残留」的文件项：base64 是就绪标记，但没有 fileId。
  S.attach = [{ id: 'att-dead', kind: 'file', name: '没传完.pdf', mimeType: 'application/pdf', base64: FILE_READY_FLAG }];

  await hana.sendMessage();

  assert.equal(sent.length, 1);
  assert.equal('sessionFileRefs' in sent[0], false, '没有 fileId 就进不了 sessionFileRefs');
  assert.equal(sent[0].text, '', '引用不合法时不能凭空补一句「请查看附件」');
  assert.equal(sent[0].displayMessage.text, '');
  assert.equal(S.attach.length, 0, '发送后托盘清空（既有行为不变）');
  S.session = null;
});

await t('图片和文档混选：图片走压缩管线进 images，文档进 sessionFileRefs', async () => {
  resetChat();
  const sent = setupSession();
  h.getEl('input').value = '两张材料';
  await hana.addFiles(
    [
      h.makeImageFile('shot.png', { b64: 'SU1H' }),
      makeFile('说明.docx', {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }),
    ],
    'chat',
  );

  await h.waitFor(() => S.attach.some((a) => a && a.kind === 'file'), '文件项应在托盘里');
  assert.equal(S.attach.length, 2, `托盘应有 2 项，实际 ${S.attach.length}`);

  await hana.sendMessage();

  const frame = sent[0];
  assert.equal(frame.images.length, 1, '图片仍走内联');
  assert.equal(frame.images[0].data, 'SU1H');
  assert.equal(frame.sessionFileRefs.length, 1);
  assert.equal(frame.sessionFileRefs[0].label, '说明.docx');
  S.session = null;
});

await t('图片和文档混发但没正文：不补正文，帧里只有图和引用', async () => {
  resetChat();
  const sent = setupSession();
  await hana.addFiles(
    [
      h.makeImageFile('mix.png', { b64: 'TUlY' }),
      makeFile('补充.docx', {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }),
    ],
    'chat',
  );
  await h.waitFor(() => S.attach.some((a) => a && a.kind === 'file'), '文件项应在托盘里');
  assert.equal(S.attach.length, 2);

  await hana.sendMessage();

  const frame = sent[0];
  assert.equal(frame.text, '', '图文档混发不补正文：图本身已经说明要干什么');
  assert.equal(frame.displayMessage.text, '');
  assert.equal(frame.images.length, 1);
  assert.equal(frame.sessionFileRefs.length, 1);
  assert.equal(bubbleCount(ATTACH_ONLY), 0, '没补正文就不该出现那句话');
  S.session = null;
});

await t('超出体积上限的文件在选中时就被挡下，并说清楚上限', async () => {
  resetChat();
  setupSession();
  await hana.addFiles([makeFile('超大.pdf', { type: 'application/pdf', size: MAX_FILE_BYTES + 1 })], 'chat');

  assert.equal(S.attach.length, 0, '超限文件不能进托盘');
  const text = h.textOf(h.getEl('transcript'));
  assert.ok(text.includes('超大.pdf'), `提示里要带文件名，实际：${text}`);
  assert.ok(/50\.0 MB/.test(text), `提示里要带上限，实际：${text}`);
  assert.equal(uploads.length, 0);
  S.session = null;
});

await t('不支持的类型在选中时就被挡下', async () => {
  resetChat();
  setupSession();
  await hana.addFiles([makeFile('evil.exe', { type: 'application/x-msdownload' })], 'chat');

  assert.equal(S.attach.length, 0);
  assert.ok(/不支持这种文件类型/.test(h.textOf(h.getEl('transcript'))));
  S.session = null;
});

await t('文件数量上限按文件算，不占图片额度', async () => {
  resetChat();
  setupSession();
  const files = Array.from({ length: MAX_FILES + 3 }, (_v, i) => makeFile(`f${i}.pdf`, { type: 'application/pdf' }));
  await hana.addFiles(files, 'chat');

  assert.equal(S.attach.length, MAX_FILES, `应只留 ${MAX_FILES} 个，实际 ${S.attach.length}`);
  assert.ok(/只取了前/.test(h.textOf(h.getEl('transcript'))));

  // 文件占满后，图片还能继续加
  await hana.addFiles([h.makeImageFile('still-ok.png')], 'chat');
  await h.waitFor(() => S.attach.some((a) => a && a.base64 && a.base64 !== FILE_READY_FLAG), '图片应能进托盘');
  assert.equal(S.attach.length, MAX_FILES + 1);
  S.session = null;
});

await t('临时上传失败：保留附件和草稿，重试成功后再发送', async () => {
  resetChat();
  const sent = setupSession();
  let attempts = 0;
  uploadReply = (body) => {
    attempts += 1;
    if (attempts === 1) throw new Error('ECONNRESET');
    return h.jsonRes({ uploads: [{ fileId: 'sf_retry', name: body.name, mime: body.mimeType, size: 2048 }] });
  };
  h.getEl('input').value = '断线后重试';
  await hana.addFiles([makeFile('可重试.pdf', { type: 'application/pdf' })], 'chat');
  const attachment = S.attach[0];

  await hana.sendMessage();

  assert.equal(sent.length, 0, '上传失败时不能发 prompt');
  assert.deepEqual(S.attach, [attachment], '网络失败不能丢掉用户文件');
  assert.equal(h.getEl('input').value, '断线后重试', '失败要保留正文草稿');

  await hana.sendMessage();

  assert.equal(attempts, 2, '第二次发送必须重试上传');
  assert.equal(sent.length, 1, '重试成功后才发一帧');
  assert.equal(sent[0].sessionFileRefs[0].fileId, 'sf_retry');
  assert.equal(S.attach.length, 0, '成功发送后附件照常消费');
  S.session = null;
});

await t('宿主返回临时上传错误：附件保留并可重试', async () => {
  resetChat();
  const sent = setupSession();
  let attempts = 0;
  uploadReply = (body) => {
    attempts += 1;
    if (attempts === 1) return h.jsonRes({ uploads: [{ error: 'temporary storage unavailable' }] });
    return h.jsonRes({ uploads: [{ fileId: 'sf_host_retry', name: body.name, mime: body.mimeType, size: 2048 }] });
  };
  await hana.addFiles([makeFile('临时故障.pdf', { type: 'application/pdf' })], 'chat');
  const attachment = S.attach[0];
  h.getEl('input').value = '稍后重试';

  await hana.sendMessage();

  assert.equal(sent.length, 0, '临时宿主错误不能放行发送');
  assert.deepEqual(S.attach, [attachment], '未识别为永久拒绝时必须保留附件');
  await hana.sendMessage();
  assert.equal(attempts, 2, '第二次发送应重新上传');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].sessionFileRefs[0].fileId, 'sf_host_retry');
  S.session = null;
});

await t('上传进行时移除文件：完成上传后该文件不得进入 prompt 帧', async () => {
  resetChat();
  const sent = setupSession();
  let releaseUpload;
  uploadReply = () => new Promise((resolve) => { releaseUpload = resolve; });
  h.getEl('input').value = '只发正文';
  await hana.addFiles([makeFile('删除中的.pdf', { type: 'application/pdf' })], 'chat');

  const sending = hana.sendMessage();
  await h.waitFor(() => typeof releaseUpload === 'function', '上传请求开始');
  const remove = h.find(h.getEl('attachBar'), '.attach-x');
  assert.ok(remove, '上传中的文件应仍可移除');
  remove.click();
  assert.equal(S.attach.length, 0, '点击移除后托盘立即清空');

  releaseUpload(h.jsonRes({ uploads: [{ fileId: 'sf-removed', name: '删除中的.pdf', mime: 'application/pdf' }] }));
  await sending;

  assert.equal(sent.length, 1, '移除文件后仍可发送保留的正文');
  assert.equal(sent[0].text, '只发正文');
  assert.equal('sessionFileRefs' in sent[0], false, '已移除的文件不能进入发送帧');
  S.session = null;
});

await t('明确永久拒绝：不发帧、托盘移除该文件、对话里有具体原因', async () => {
  resetChat();
  const sent = setupSession();
  uploadReply = () => h.jsonRes({ uploads: [{ error: 'unsupported mimeType' }] });
  h.getEl('input').value = '发个文件';
  await hana.addFiles([makeFile('合同.pdf', { type: 'application/pdf' })], 'chat');

  await hana.sendMessage();

  assert.equal(sent.length, 0, '上传失败时不能把消息发出去');
  assert.equal(S.attach.length, 0, '失败的文件应从托盘移除');
  assert.equal(h.find(h.getEl('attachBar'), '.attach-x'), null, '永久拒绝后屏幕不应残留失败文件');
  const text = h.textOf(h.getEl('transcript'));
  assert.ok(text.includes('合同.pdf'), `提示里要带文件名，实际：${text}`);
  assert.ok(text.includes('宿主不接受这种文件格式'), `提示里要有原因，实际：${text}`);
  assert.equal(h.getEl('input').value, '发个文件', '发不出去时草稿要留着');
  S.session = null;
});

await t('上传期间只上传一次：不会因为重复点发送传两遍', async () => {
  resetChat();
  const sent = setupSession();
  uploadReply = (body) => new Promise((resolve) => {
    setTimeout(() => resolve(h.jsonRes({
      uploads: [{ fileId: 'sf_slow', name: body.name, mime: body.mimeType, size: 2048 }],
    })), 5);
  });
  await hana.addFiles([makeFile('慢.pdf', { type: 'application/pdf' })], 'chat');

  const first = hana.sendMessage();
  const second = hana.sendMessage();
  await Promise.all([first, second]);

  assert.equal(uploads.length, 1, `同一个文件只该传一次，实际 ${uploads.length}`);
  assert.equal(sent.length, 1, `只该发一帧，实际 ${sent.length}`);
  S.session = null;
});

await t('首页选文件：进首页托盘，发送时传成当前（新建）会话的文件', async () => {
  resetChat();
  S.session = null;
  S.ws = null;
  S.wsReady = false;
  h.getEl('homeInput').value = '刚建会话就发文件';
  h.getEl('btnHomeAttach').dispatchEvent('click');
  pick('pickDocument', [makeFile('计划.docx', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  })]);

  assert.equal(S.homeAttach.length, 1, `首页托盘应有 1 项，实际 ${S.homeAttach.length}`);
  assert.equal(S.attach.length, 0, '首页选文件不能跑进聊天页托盘');
  assert.ok(h.textOf(h.getEl('homeAttachBar')).includes('计划.docx'), '首页托盘要显示文件名');

  const ws = new h.MockWebSocket('ws://localhost/ws');
  S.ws = ws;
  S.session = { path: 'C:/s/new.jsonl', sessionId: 's-new', title: '新对话' };
  S.wsReady = true;
  ws.readyState = 1;
  S.attach = S.homeAttach.slice();
  S.homeAttach = [];

  await hana.sendMessage();

  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].sessionPath, 'C:/s/new.jsonl', '要传到真正要发的那个会话里');
  const frame = ws.sent.find((f) => f.type === 'prompt');
  assert.ok(frame, '应发出 prompt 帧');
  assert.equal(frame.sessionFileRefs[0].label, '计划.docx');
  assert.equal(S.attach.length, 0, '发完托盘应清空');
  S.session = null;
  S.ws = null;
  S.wsReady = false;
});

const sendBtnText = () => h.textOf(h.getEl('btnSend')).trim();

await t('生成中带文件插话：选文件即切「插话」，移除后切回「停止」，点击插话先上传再发 steer 并画文件条', async () => {
  resetChat();
  const sent = setupSession();
  S.busy = true;

  await hana.addFiles([makeFile('supplement.pdf', { type: 'application/pdf', size: 10 * 1024 * 1024 })], 'chat');
  assert.equal(sendBtnText(), '插话', '生成中只挂了待发文件时主按钮也必须切成「插话」');

  const removeBtn = h.getEl('attachBar').querySelector('.attach-x');
  assert.ok(removeBtn, '托盘卡片应带移除按钮');
  removeBtn.dispatchEvent('click');
  assert.equal(S.attach.length, 0);
  assert.equal(sendBtnText(), '停止', '移除最后一个附件且无草稿时应回到「停止」');

  await hana.addFiles([makeFile('supplement2.pdf', { type: 'application/pdf', size: 10 * 1024 * 1024 })], 'chat');
  assert.equal(sendBtnText(), '插话');

  h.getEl('btnSend').dispatchEvent('click');
  await h.waitFor(() => sent.length === 1, '带文件插话应上传后发出 steer 帧');

  assert.equal(uploads.length, 1);
  assert.equal(sent[0].type, 'steer', '生成中发送带文件附件应发出 steer 帧');
  assert.equal(sent[0].text, ATTACH_ONLY, '空正文插话需补非空文本确保服务端进 interject');
  assert.equal(sent[0].sessionFileRefs.length, 1);
  assert.equal(sent[0].sessionFileRefs[0].label, 'supplement2.pdf');
  assert.equal(S.attach.length, 0, '插话发出后应清空托盘');
  assert.equal(S.busy, true, '插话不得提前结束生成态');
  assert.ok(h.textOf(h.getEl('transcript')).includes('supplement2.pdf'), '插话气泡应展示文件条');

  S.busy = false;
  S.session = null;
});

await t('生成中纯图片插话：无正文也切「插话」并发出非空 steer 帧，正文渲染缩略图', async () => {
  resetChat();
  const sent = setupSession();
  S.busy = true;

  await hana.addFiles([h.makeImageFile('steer.png', { b64: 'U1RFRVI=' })], 'chat');
  await h.waitFor(() => sendBtnText() === '插话', '图片处理完成后主按钮应切成「插话」');

  h.getEl('btnSend').dispatchEvent('click');
  await h.waitFor(() => sent.length === 1, '纯图片插话应发出 steer 帧');

  assert.equal(sent[0].type, 'steer');
  assert.equal(sent[0].text, ATTACH_ONLY);
  assert.equal(sent[0].images.length, 1);
  assert.equal(sent[0].images[0].data, 'U1RFRVI=');
  assert.ok(h.getEl('transcript').querySelector('img'), '插话气泡里应渲染图片缩略图');

  S.busy = false;
  S.session = null;
});

await t('生成中点击文件插话、上传结束前生成已停止：自动降级为普通 prompt 帧', async () => {
  resetChat();
  const sent = setupSession();
  S.busy = true;
  uploadReply = (body) => new Promise((resolve) => {
    setTimeout(() => {
      S.busy = false;
      resolve(h.jsonRes({ uploads: [{ fileId: 'sf_end', name: body.name, mime: body.mimeType, size: 2048 }] }));
    }, 5);
  });

  await hana.addFiles([makeFile('race.pdf', { type: 'application/pdf' })], 'chat');
  assert.equal(sendBtnText(), '插话');

  h.getEl('btnSend').dispatchEvent('click');
  await h.waitFor(() => sent.length === 1, '等待上传完成并写出 WS 帧');

  assert.equal(sent[0].type, 'prompt', '本轮已结束时不得继续发 steer，应自动降级为 prompt');
  S.busy = false;
  S.session = null;
});

if (bad > 0) {
  console.log(`\n${bad} TESTS FAILED`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
