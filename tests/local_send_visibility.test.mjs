/* 刚发出的消息必须活过整页替换（真机 2026-11-10 发现）
 *
 * 现场：手机上发一条长消息 → 回会话列表 → 再点进来。openSession 先清屏，再整页渲染
 * 网关给的那一页；如果那一页停在发送之前（尾部快照 / 宿主还没落盘），乐观画好的用户
 * 气泡就随清屏一起没了，屏上只剩助手正在跑的那一轮。
 *
 * 锁的行为（web/conversation-controller.js keepLocalSendVisible）：
 *   1. 本端刚发的消息不在这一页历史里 → 补回屏上，且只补一条；
 *   2. 这一页本来就有它 → 不补（不许出现两条一样的用户消息）；
 *   3. 超过兜底窗口（默认 120s）不再补：那时历史一定已经包含它，补就是重复；
 *   4. 翻更早页（prepend）不走这条兜底——它不是整页替换，气泡还在屏上；
 *   5. 换会话（新建对话 / 切到别的会话）不补：兜底只对「发出去的那个会话」生效。
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';

const h = createHarness();
h.installImagePipeline({ delayMs: 1 });

const PATH = 'C:/sessions/local-send';

const OLD_TURNS = [
  { id: '1', role: 'user', content: '上一轮的问题', timestamp: '2026-11-10T00:40:00.000Z' },
  { id: '2', role: 'assistant', content: '上一轮的回复', timestamp: '2026-11-10T00:41:00.000Z' },
];

/** 发送前那一刻的旧页：只有历史，没有刚发的那条。 */
const beforeSend = (hasMore = false) => ({ messages: OLD_TURNS, blocks: [], hasMore });

/** 发送后宿主落盘、网关刷新过：页里带着那条。 */
const withSent = (text) => ({
  messages: [...OLD_TURNS, { id: '3', role: 'user', content: text, timestamp: '2026-11-10T01:15:36.000Z' }],
  blocks: [],
  hasMore: false,
});

const hist = { page: beforeSend(), older: null };
/** /api/sessions/new 造出来的会话计数：每个新会话一个独立 path。 */
let createdSeq = 0;

h.setFetch(async (url) => {
  const path = String(url).split('?')[0];
  if (path === '/api/web-auth/session') return h.jsonRes({ authenticated: true, principal: { id: 'user-1' } });
  if (path === '/api/mobile/bootstrap') {
    return h.jsonRes({ agents: [{ id: 'agent-1', name: 'Hana', isPrimary: true }], userName: 'qa', homeFolder: 'C:/work/workspace' });
  }
  if (path === '/api/sessions/new') {
    createdSeq += 1;
    const sid = `sess-created-${createdSeq}`;
    return h.jsonRes({ path: `${PATH}/${sid}.jsonl`, sessionId: sid });
  }
  if (path === '/api/sessions/messages') {
    if (/[?&]before=\d+/.test(String(url)) && hist.older) return h.jsonRes(hist.older);
    return h.jsonRes(hist.page);
  }
  if (path === '/api/sessions') return h.jsonRes([]);
  if (path === '/api/skills') {
    return h.jsonRes({
      skills: [
        { name: 'summary', description: '实验总结', enabled: true, active: true, hidden: false, shadowed: false },
      ],
    });
  }
  throw new Error('unexpected fetch: ' + url);
});

const hana = await h.loadApp();
const S = hana.S;
await h.waitFor(() => S.currentAgent, 'boot 完成');

const transcript = () => h.getEl('transcript');
const transcriptText = () => h.textOf(transcript());
const countOf = (needle) => transcriptText().split(needle).length - 1;
const userBubbleTexts = () => transcript().querySelectorAll('.turn.user')
  .map((turn) => h.textOf(turn.querySelector('.bubble-user')));

/** 打开一个会话并等历史落屏；每个用例用独立 sessionId，互不继承屏上内容。 */
async function open(sid, page) {
  hist.page = page;
  await hana.openSession({ sessionId: sid, path: `${PATH}/${sid}.jsonl`, title: sid, agentId: 'agent-1' });
  await h.waitFor(() => transcriptText().length > 0, '历史页渲染完成', 3000);
  // 发消息要求 WS 已开：给一个 readyState=1 的替身（与 attach_files 同一套做法），
  // 不然 composer 会停在「等待连接」而不画气泡。
  S.ws = { readyState: 1, send() {} };
  S.wsReady = true;
  await h.settle(2);
}

async function send(text) {
  h.getEl('input').value = text;
  h.getEl('input').dispatchEvent({ type: 'input' });
  const done = hana.sendMessage();
  await h.settle(3);
  await done;
  await h.settle(3);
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

await t('发完之后回列表再进来：那一页停在发送之前，气泡也必须还在', async () => {
  const text = '丰川祥子：立冬这天的南北对比，一条竖线分两半。';
  await open('sess-send-1', beforeSend());
  assert.ok(transcriptText().includes('上一轮的回复'), '夹具：旧历史应已上屏');

  await send(text);
  assert.equal(countOf(text), 1, '发送后应有一条自己的气泡');

  // 回列表再点进来：网关这一页还没有那条消息。
  await open('sess-send-1', beforeSend());

  assert.equal(countOf(text), 1, `整页替换后那条消息不能消失：${transcriptText().slice(0, 200)}`);
});

await t('那一页本来就带着它：不许补成两条', async () => {
  const text = '这次宿主已经落盘了。';
  await open('sess-send-2', beforeSend());
  await send(text);
  assert.equal(countOf(text), 1, '发送后一条');

  await open('sess-send-2', withSent(text));
  assert.equal(countOf(text), 1, '页里有就别再补');
});

await t('已落盘的消息含 SessionFile 标记时，完整正文仍匹配', async () => {
  const text = '请看这份完整文档。';
  const marker = '[SessionFile] {"fileId":"sf_qa","name":"qa.pdf","mimeType":"application/pdf"}';
  await open('sess-send-file-marked', beforeSend());
  await send(text);
  await open('sess-send-file-marked', withSent(`${marker}\n${text}`));
  assert.equal(userBubbleTexts().filter((value) => value === text).length, 1);
});

await t('短正文不能被历史中更长的相同前缀误判为已落盘', async () => {
  await open('sess-send-short-prefix', beforeSend());
  await send('好');
  hist.page = {
    messages: [...OLD_TURNS, { id: 'old-long', role: 'user', content: '好的', timestamp: '2026-11-10T01:00:00.000Z' }],
    blocks: [],
    hasMore: false,
  };

  await open('sess-send-short-prefix', hist.page);

  const texts = userBubbleTexts();
  assert.equal(texts.filter((text) => text === '好').length, 1, `新发短句必须补回：${JSON.stringify(texts)}`);
  assert.equal(texts.filter((text) => text === '好的').length, 1, '旧的长句必须保留且不与短句混淆');
});

await t('翻更早页不是整页替换：不补、不重复', async () => {
  const text = '翻页时也别把我那条补第二遍。';
  hist.older = {
    messages: [{ id: '0', role: 'assistant', content: 'OLDER-PAGE', timestamp: '2026-11-09T23:00:00.000Z' }],
    blocks: [],
    hasMore: false,
  };
  await open('sess-send-3', beforeSend(true));
  await send(text);
  assert.equal(countOf(text), 1, '发送后一条');

  await hana.loadOlderPage();
  await h.settle(5);
  assert.equal(countOf(text), 1, 'prepend 之后仍是一条');
  assert.ok(transcriptText().includes('OLDER-PAGE'), '更早那页应已上屏');
});

/* 真机 2026-11-11：新建对话后，上一个会话刚发的那条出现在空会话里。
 * 同一个兜底在「换会话」时也必须收手：新会话的整页是空的，只按「发过 + 这页没有」判断
 * 就会把上一个会话的气泡搬过来。 */
await t('新建对话：上一个会话刚发的消息不能被带进空会话', async () => {
  const text = '上一个会话里刚说的一句话。';
  await open('sess-send-5', beforeSend());
  await send(text);
  assert.equal(countOf(text), 1, '发送后一条');

  // 宿主新建一个空会话：历史为空、没有更早页。
  hist.page = { messages: [], blocks: [], hasMore: false };
  await hana.newSession('home');
  await h.settle(8);

  assert.equal(S.session?.path, `${PATH}/sess-created-1.jsonl`, '应已进入新建的会话');
  assert.equal(countOf(text), 0, `新会话不该出现上一个会话的消息：${transcriptText().slice(0, 200)}`);
  assert.ok(transcriptText().includes('这个会话还没有消息'), '空会话应显示占位提示');
});

await t('兜底只在短窗口内生效：隔了很久就不再凭记忆补', async () => {
  const text = '十分钟以后就不该再补了。';
  const realNow = Date.now;
  await open('sess-send-4', beforeSend());
  await send(text);
  try {
    // 把时钟推过窗口：这时宿主历史一定已经包含它，再补就是凭空多一条。
    Date.now = () => realNow() + 10 * 60 * 1000;
    await open('sess-send-4', beforeSend());
  } finally {
    Date.now = realNow;
  }
  assert.equal(countOf(text), 0, '超出窗口后不该补');
});

await t('带图片发送后整页替换：历史还没落盘时，图片预览也要一起补回（含仅发图无文字）', async () => {
  const mediaImgs = () => transcript().querySelectorAll('.user-media')
    .flatMap((box) => box.querySelectorAll('img'));

  await open('sess-send-img', beforeSend());
  await hana.addFiles([h.makeImageFile('sample.png')], 'chat');
  await h.waitFor(() => S.attach.some((a) => a && a.base64), '图片处理就绪');
  await send('看看这张图');

  const imgsAfterSend = mediaImgs();
  assert.equal(imgsAfterSend.length, 1, '发送后应立刻显示 1 张图');
  assert.equal(imgsAfterSend[0].decoding, 'sync', 'data: 预览图应同步解码避免尺寸折叠');

  // 宿主历史还没落盘，发生整页替换：文字和图片必须一起保住。
  await open('sess-send-img', beforeSend());
  assert.equal(countOf('看看这张图'), 1, '文字气泡必须保留');
  assert.equal(mediaImgs().length, 1, '整页替换后图片也必须保住，不能等回复完成才显示');

  // 纯图片无正文场景
  await open('sess-send-img-only', beforeSend());
  await hana.addFiles([h.makeImageFile('only.png')], 'chat');
  await h.waitFor(() => S.attach.some((a) => a && a.base64), '纯图处理就绪');
  await send('');
  assert.equal(mediaImgs().length, 1);

  await open('sess-send-img-only', beforeSend());
  assert.equal(mediaImgs().length, 1, '纯图整页替换后也必须保住');

  // 宿主已落盘带图消息后，不再补成两份。
  await open('sess-send-img-only', {
    messages: [
      ...OLD_TURNS,
      {
        id: '3',
        role: 'user',
        content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }],
        timestamp: '2026-11-10T01:16:00.000Z',
      },
      { id: '4', role: 'assistant', content: '看到了。', timestamp: '2026-11-10T01:17:00.000Z' },
    ],
    blocks: [],
    hasMore: false,
  });
  assert.equal(mediaImgs().length, 1, '图片后的助手回复不能让去重退化成重复补图');
});

await t('停止/完成刷新历史：已落盘的 [attached_image: ...] 与 input_image 不得被误判缺失并重复补图', async () => {
  const mediaImgs = () => transcript().querySelectorAll('.user-media')
    .flatMap((box) => box.querySelectorAll('img'));
  const attachedMarker = '[attached_image: C:\\Users\\demo\\.hanako\\attachments\\shot.jpg]';

  // 1) 纯图片落盘为字符串 [attached_image: ...]
  await open('sess-send-attached-marker', beforeSend());
  await hana.addFiles([h.makeImageFile('shot.jpg')], 'chat');
  await h.waitFor(() => S.attach.some((a) => a && a.base64), '纯图就绪');
  await send('');
  assert.equal(mediaImgs().length, 1);

  await open('sess-send-attached-marker', {
    messages: [
      ...OLD_TURNS,
      { id: '3', role: 'user', content: attachedMarker, timestamp: '2026-11-10T01:18:00.000Z' },
      { id: '4', role: 'assistant', content: '正在思考但被停止了。', timestamp: '2026-11-10T01:18:10.000Z' },
    ],
    blocks: [],
    hasMore: false,
  });
  assert.equal(mediaImgs().length, 1, '纯图片落盘为 [attached_image: ...] 后刷新历史不能再补第二张');
  assert.equal(
    transcript().querySelectorAll('.turn.user').length,
    2,
    '用户气泡只能有旧历史 1 条 + 本次图片 1 条，绝不能多出重复尾气泡',
  );

  // 2) 纯图片落盘为 input_image 块
  await open('sess-send-input-image', beforeSend());
  await hana.addFiles([h.makeImageFile('input.png')], 'chat');
  await h.waitFor(() => S.attach.some((a) => a && a.base64), 'input_image 就绪');
  await send('');

  await open('sess-send-input-image', {
    messages: [
      ...OLD_TURNS,
      {
        id: '3',
        role: 'user',
        content: [{ type: 'input_image', data: 'AAAA', mimeType: 'image/png' }],
        timestamp: '2026-11-10T01:19:00.000Z',
      },
      { id: '4', role: 'assistant', content: '收到。', timestamp: '2026-11-10T01:19:10.000Z' },
    ],
    blocks: [],
    hasMore: false,
  });
  assert.equal(mediaImgs().length, 1, '纯图片落盘为 input_image 后刷新历史不能再补第二张');

  // 3) 文字 + 图片落盘为字符串 [attached_image: ...]\n文字，以及块数组格式
  for (const [sid, persistedContent] of [
    ['sess-send-txt-img-str', `${attachedMarker}\n看看这张图`],
    ['sess-send-txt-img-arr', [{ type: 'text', text: `${attachedMarker}\n看看这张图` }]],
  ]) {
    await open(sid, beforeSend());
    await hana.addFiles([h.makeImageFile('combo.jpg')], 'chat');
    await h.waitFor(() => S.attach.some((a) => a && a.base64), '图文就绪');
    await send('看看这张图');

    await open(sid, {
      messages: [
        ...OLD_TURNS,
        { id: '3', role: 'user', content: persistedContent, timestamp: '2026-11-10T01:20:00.000Z' },
        { id: '4', role: 'assistant', content: '停止前只写了半句。', timestamp: '2026-11-10T01:20:10.000Z' },
      ],
      blocks: [],
      hasMore: false,
    });
    assert.equal(countOf('看看这张图'), 1, `${sid}: 正文只能出现 1 次`);
    assert.equal(mediaImgs().length, 1, `${sid}: 图片只能出现 1 张`);
  }
});

await t('带技能发送并刷新历史：胶囊展示技能、不把宿主 [Use skill: ...] 误判缺失并在回复后补出假气泡', async () => {
  const skillPillTexts = () => transcript().querySelectorAll('.user-skill-chip-name')
    .map((node) => h.textOf(node).trim());

  await open('sess-send-with-skill', beforeSend());

  // 通过真实技能入口选中 summary
  const btnSkills = h.getEl('btnSkills');
  btnSkills.dispatchEvent('click');
  await h.waitFor(() => h.allNodes.some((n) => n && n.id === 'skillPicker' && n.hidden === false), '技能面板应打开');
  const panel = h.allNodes.find((n) => n && n.id === 'skillPicker');
  await h.waitFor(() => h.findAll(panel, '.skill-picker-item').length > 0, '技能项应渲染');
  h.findAll(panel, '.skill-picker-item')[0].dispatchEvent('click');
  await h.settle(2);

  // 发送带技能的正文（与真机场景一致：正文不含 [Use skill: summary]，由宿主落盘拼接）
  await send('这周主要对方达两倍的实验进行复刻');
  assert.deepEqual(S.lastLocalUser?.skills, ['summary'], 'echoGuard 应记录本次发送的技能名');
  assert.deepEqual(skillPillTexts(), ['summary'], '发送当下本地用户气泡上方应立即展示技能胶囊');
  assert.equal(
    userBubbleTexts().at(-1).includes('[Use skill:'),
    false,
    '用户气泡正文中不得暴露原始 [Use skill: ...] 文本',
  );

  // 1) 历史尚未落盘时整页重刷：keepLocalSendVisible 兜底补回且保留技能胶囊
  await open('sess-send-with-skill', beforeSend());
  assert.equal(countOf('这周主要对方达两倍的实验进行复刻'), 1, '历史未落盘时必须兜底补回 1 条');
  assert.deepEqual(skillPillTexts(), ['summary'], '兜底补回的气泡也必须保留技能胶囊');

  // 2) 宿主按真实格式落盘 `[Use skill: summary]\\n正文` 且模型已回复完毕后整页重刷：
  //    绝不能把原话再补画在模型回复后面！
  await open('sess-send-with-skill', {
    messages: [
      ...OLD_TURNS,
      {
        id: '3',
        role: 'user',
        content: '[Use skill: summary]\n[SessionFile] {"fileId":"sf_sum","label":"上周总结.pdf","kind":"attachment"}\n这周主要对方达两倍的实验进行复刻',
        timestamp: '2026-12-05T14:03:00.000Z',
      },
      {
        id: '4',
        role: 'assistant',
        content: '本周实验工作总结',
        timestamp: '2026-12-05T14:04:00.000Z',
      },
    ],
    blocks: [],
    hasMore: false,
  });
  assert.equal(countOf('这周主要对方达两倍的实验进行复刻'), 1, '带技能消息落盘后绝不能在模型回复后再重复显示一遍');
  assert.equal(transcript().querySelectorAll('.turn.user').length, 2, '用户轮只能有旧历史 1 条 + 本次 1 条');
  assert.deepEqual(skillPillTexts(), ['summary'], '历史回放的用户消息应将 [Use skill: summary] 渲染为胶囊');
  assert.equal(
    userBubbleTexts().at(-1),
    '这周主要对方达两倍的实验进行复刻',
    '历史回放的用户气泡正文应剥离 [Use skill: summary] 前缀',
  );
  const allTurns = transcript().querySelectorAll('.turn');
  assert.equal(
    allTurns[allTurns.length - 1].classList.contains('assistant'),
    true,
    '模型回复必须是最后一个 turn，后面不能挂着假用户气泡',
  );

  // 3) 随后未选技能发同文：旧带技能历史不应误吞这次普通发送的兜底
  await open('sess-plain-after-skill', {
    messages: [
      { id: '1', role: 'user', content: '[Use skill: summary]\n同一句话', timestamp: '2026-12-05T14:05:00.000Z' },
      { id: '2', role: 'assistant', content: '摘要好了', timestamp: '2026-12-05T14:05:30.000Z' },
    ],
    blocks: [],
    hasMore: false,
  });
  await send('同一句话');
  await open('sess-plain-after-skill', {
    messages: [
      { id: '1', role: 'user', content: '[Use skill: summary]\n同一句话', timestamp: '2026-12-05T14:05:00.000Z' },
      { id: '2', role: 'assistant', content: '摘要好了', timestamp: '2026-12-05T14:05:30.000Z' },
    ],
    blocks: [],
    hasMore: false,
  });
  assert.equal(countOf('同一句话'), 2, '未选技能的新消息在历史未落盘时不应被更早的带技能同文消息误判为已存在');
});

if (bad) {
  console.log(`\n${bad} 个用例失败`);
  process.exitCode = 1;
}
