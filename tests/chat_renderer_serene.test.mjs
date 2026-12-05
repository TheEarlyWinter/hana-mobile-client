/* tests/chat_renderer_serene.test.mjs
 *
 * 沉静视图：每轮过程压成一行计数摘要。
 *
 * 这是父代理这边的验收测试：按事先定好的契约断言渲染器行为，
 * 工具名不再出现在摘要里、流式中追加「正在进行」、失败单独计数。
 * 纯文案规则在 tests/turn_summary.test.mjs 里测，这里测「接线是否真的接上」。
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';
import { createChatRenderer } from '../web/chat-renderer.js';
import { sereneSummary } from '../web/turn-summary.js';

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

function makeRenderer() {
  const h = createHarness({ debug: false });
  const state = { session: null, agentName: '小鲸鱼', replaying: false };
  const renderer = createChatRenderer({
    state,
    getElement: (id) => h.getEl(id),
    getHistoryView: () => null,
    cardController: null,
    fileUrls: () => ({}),
    paintAvatar: () => {},
    agentAvatarUrlById: () => null,
    userAvatarUrl: () => null,
    flash: () => {},
    onBusyChange: () => {},
    formatSereneSummary: sereneSummary,
  });
  const transcript = () => h.getEl('transcript');
  const meta = () => transcript().querySelector('.turn-meta');
  const summaryText = () => {
    const m = meta();
    if (!m || m.hidden) return '';
    const s = m.querySelector('summary');
    return s ? s.textContent : '';
  };
  return { h, state, renderer, transcript, meta, summaryText };
}

await t('沉静：思考与操作只报数，摘要里不出现工具名', () => {
  const { renderer, summaryText } = makeRenderer();
  renderer.setViewMode('serene');

  renderer.startAssistantTurn();
  renderer.addThinking('先看看文件结构');
  renderer.addTool('read', undefined, '运行中', 'c1');
  renderer.addTool('bash', undefined, '运行中', 'c2');

  const text = summaryText();
  assert.ok(text.includes('1 次思考'), `应有思考计数，实际：${text}`);
  assert.ok(text.includes('2 项操作'), `应有操作计数，实际：${text}`);
  assert.ok(!text.includes('read'), `沉静视图不该列工具名，实际：${text}`);
  assert.ok(!text.includes('bash'), `沉静视图不该列工具名，实际：${text}`);
});

await t('沉静：流式过程中追加「正在进行」', () => {
  const { renderer, summaryText } = makeRenderer();
  renderer.setViewMode('serene');

  renderer.startAssistantTurn();
  renderer.addThinking('想一想');
  renderer.addTool('read', undefined, '运行中', 'c1');

  const text = summaryText();
  assert.ok(text.endsWith('· 正在进行'), `流式中应提示正在进行，实际：${text}`);
});

await t('沉静：工具失败计入「n 项未成功」', () => {
  const { renderer, summaryText } = makeRenderer();
  renderer.setViewMode('serene');

  renderer.startAssistantTurn();
  renderer.addTool('read', undefined, '运行中', 'c1');
  renderer.addTool('bash', undefined, '运行中', 'c2');
  renderer.finishTool('c2', false);

  const text = summaryText();
  assert.ok(text.includes('2 项操作'), `操作数不该因失败减少，实际：${text}`);
  assert.ok(text.includes('1 项未成功'), `失败要单独计数，实际：${text}`);
});

await t('沉静：本轮结束后不再显示「正在进行」', () => {
  const { renderer, summaryText } = makeRenderer();
  renderer.setViewMode('serene');

  renderer.startAssistantTurn();
  renderer.addThinking('想一想');
  renderer.addAssistantText('结论是……');
  renderer.finishTurn();

  const text = summaryText();
  assert.ok(text.includes('1 次思考'), `结束后仍应保留计数，实际：${text}`);
  assert.ok(!text.includes('正在进行'), `结束后不该再说正在进行，实际：${text}`);
});

await t('沉静：一轮里只有正文、没有过程时，摘要行保持隐藏', () => {
  const { renderer, meta } = makeRenderer();
  renderer.setViewMode('serene');

  renderer.startAssistantTurn();
  renderer.addAssistantText('直接给答案');

  const m = meta();
  assert.ok(!m || m.hidden === true, '没有过程就不该出现摘要行');
});

await t('经典：切回经典后仍然逐个列出工具名（原行为不许被改坏）', () => {
  const { renderer, summaryText } = makeRenderer();
  renderer.setViewMode('classic');

  renderer.startAssistantTurn();
  renderer.addTool('read', undefined, '运行中', 'c1');
  renderer.addTool('bash', undefined, '运行中', 'c2');

  const text = summaryText();
  assert.ok(text.includes('read'), `经典视图应保留工具名，实际：${text}`);
  assert.ok(text.includes('bash'), `经典视图应保留工具名，实际：${text}`);
  assert.ok(!text.includes('项操作'), `经典视图不该用计数摘要，实际：${text}`);
});

await t('未知模式按沉静处理（非法值不能让渲染器崩）', () => {
  const { renderer, summaryText } = makeRenderer();
  renderer.setViewMode('weird');

  renderer.startAssistantTurn();
  renderer.addTool('read', undefined, '运行中', 'c1');

  const text = summaryText();
  assert.ok(text.includes('1 项操作'), `未知模式应落回沉静，实际：${text}`);
});

await t('沉静：历史回放已结束的「思考 + 正文」轮不能残余「正在进行」', () => {
  const { renderer, transcript, summaryText } = makeRenderer();
  renderer.setViewMode('serene');

  renderer.beginHistoryPage();
  const drew = renderer.renderEntry({
    role: 'assistant',
    timestamp: '2026-11-15T13:07:27.253Z',
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '先理清思路' },
        { type: 'text', text: '最终回复如下' },
      ],
    },
  });
  renderer.endHistoryPage();

  assert.equal(drew, true);
  const turn = transcript().querySelector('.turn.assistant');
  assert.ok(turn && !turn.classList.contains('streaming'), '回放轮不应保留 streaming 类');
  const text = summaryText();
  assert.ok(text.includes('1 次思考'), `应保留思考计数，实际：${text}`);
  assert.ok(!text.includes('正在进行'), `已结束的历史回放不应提示正在进行，实际：${text}`);
});

await t('沉静：历史回放连续消息「思考 + 工具」接正文后也不应残余「正在进行」', () => {
  const { renderer, transcript, summaryText } = makeRenderer();
  renderer.setViewMode('serene');

  renderer.beginHistoryPage();
  renderer.renderEntry({
    role: 'assistant',
    timestamp: '2026-11-15T11:00:10.000Z',
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '检查项目文件' },
        { type: 'toolCall', name: 'read', input: { path: 'package.json' } },
      ],
    },
  });
  renderer.renderEntry({
    role: 'assistant',
    timestamp: '2026-11-15T11:00:12.000Z',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: '已经检查完成。' }],
    },
  });
  renderer.endHistoryPage();

  const turn = transcript().querySelector('.turn.assistant');
  assert.ok(turn && !turn.classList.contains('streaming'), '合并后的回放轮不应保留 streaming 类');
  const text = summaryText();
  assert.ok(text.includes('1 次思考'), `应包含思考计数，实际：${text}`);
  assert.ok(text.includes('1 项操作'), `应包含操作计数，实际：${text}`);
  assert.ok(!text.includes('正在进行'), `已结束的历史回放不应提示正在进行，实际：${text}`);
});

/* ------------------------------------------------------------------ */
/* 沉静摘要拆成「步骤 label + 累计 counts」（Task 2 结构契约）              */
/* ------------------------------------------------------------------ */

/** 当前摘要行里的两个沉静子节点（缺了就返回 null，交给断言报）。 */
function partsOf(c) {
  const m = c.meta();
  if (!m) return { label: null, counts: null };
  return {
    label: m.querySelector('.meta-summary-label'),
    counts: m.querySelector('.meta-summary-counts'),
  };
}

await t('沉静结构：活跃轮的 summary 拆成步骤 label + 累计 counts', () => {
  const c = makeRenderer();
  c.renderer.setViewMode('serene');
  c.renderer.startAssistantTurn();
  c.renderer.addThinking('先看看这一轮的目录结构');

  const { label, counts } = partsOf(c);
  assert.ok(label, 'summary 里应有 .meta-summary-label');
  assert.ok(counts, 'summary 里应有 .meta-summary-counts');
  assert.equal(label.textContent, '思考了一阵', `思考中的步骤文案异常：${label.textContent}`);
  assert.equal(counts.textContent, '1 次思考 · 正在进行', `累计文案异常：${counts.textContent}`);
  assert.equal(c.meta().querySelectorAll('.meta-summary-label').length, 1, 'label 只能有一份');
  assert.equal(c.meta().querySelectorAll('.meta-summary-counts').length, 1, 'counts 只能有一份');
});

await t('沉静结构：加工具后 label 换成该工具现有的人话动词，不塞工具名/参数', () => {
  const c = makeRenderer();
  c.renderer.setViewMode('serene');
  c.renderer.startAssistantTurn();
  c.renderer.addThinking('先看看构建脚本');
  c.renderer.addTool('read', undefined, '运行中', 'c1', { file_path: 'web/app.js' });

  const row = c.meta().querySelector('.meta-tool');
  const verb = row.querySelector('.op-verb').textContent;
  const { label, counts } = partsOf(c);
  assert.equal(label.textContent, verb, `label 应直接复用 .op-verb 的动词：${label.textContent} vs ${verb}`);
  assert.ok(!label.textContent.includes('read'), `label 不能含工具名：${label.textContent}`);
  assert.ok(!label.textContent.includes('web/app.js'), `label 不能含参数：${label.textContent}`);
  assert.equal(counts.textContent, '1 次思考 · 1 项操作 · 正在进行', `累计文案异常：${counts.textContent}`);
});

await t('沉静结构：工具收尾换完成式动词，失败仍进 counts 且不丢操作数', () => {
  const c = makeRenderer();
  c.renderer.setViewMode('serene');
  c.renderer.startAssistantTurn();
  c.renderer.addTool('edit', undefined, '运行中', 'c1', { file_path: 'web/app.js' });
  c.renderer.addTool('read', undefined, '运行中', 'c2', { file_path: 'web/md.js' });
  c.renderer.finishTool('c2', false);

  const rows = c.meta().querySelectorAll('.meta-tool');
  const lastVerb = rows[rows.length - 1].querySelector('.op-verb').textContent;
  const { label, counts } = partsOf(c);
  assert.equal(label.textContent, lastVerb, `label 应跟随最后一条工具：${label.textContent} vs ${lastVerb}`);
  assert.equal(counts.textContent, '2 项操作 · 1 项未成功 · 正在进行', `累计文案异常：${counts.textContent}`);
});

await t('沉静结构：收尾后只留 counts，label 清空并隐藏', () => {
  const c = makeRenderer();
  c.renderer.setViewMode('serene');
  c.renderer.startAssistantTurn();
  c.renderer.addThinking('想一想');
  c.renderer.addTool('read', undefined, '运行中', 'c1', {});
  c.renderer.finishTool('c1', true);
  c.renderer.finishTurn();

  const { label, counts } = partsOf(c);
  assert.equal(label.textContent, '', `结束后不应再有步骤文案：${label.textContent}`);
  assert.equal(label.hidden, true, '结束后步骤节点必须隐藏');
  assert.equal(counts.textContent, '1 次思考 · 1 项操作', `结束后累计文案异常：${counts.textContent}`);
  assert.ok(!c.summaryText().includes('正在进行'), `结束后不应再说正在进行：${c.summaryText()}`);
});

await t('沉静结构：重复重画不复制 label/counts，像素花仍只一份', () => {
  const c = makeRenderer();
  c.renderer.setViewMode('serene');
  c.renderer.startAssistantTurn();
  c.renderer.addThinking('第一段');
  c.renderer.addThinking('第二段');
  const m = c.meta();
  c.renderer.paintMeta(m);
  c.renderer.paintMeta(m);
  c.renderer.paintMeta(m);

  assert.equal(m.querySelectorAll('.meta-summary-label').length, 1, '重画后 label 仍只能有一份');
  assert.equal(m.querySelectorAll('.meta-summary-counts').length, 1, '重画后 counts 仍只能有一份');
  assert.ok(m.querySelectorAll('.pixel-bloom').length <= 1, '像素花不能因重画多出一份');
  assert.equal(partsOf(c).counts.textContent, '1 次思考 · 正在进行', '重画不能重复计数');
});

await t('沉静结构：只有 thinking_start 的占位仍在 label 里显示「正在思考」', () => {
  const c = makeRenderer();
  c.renderer.setViewMode('serene');
  c.renderer.startAssistantTurn();
  c.renderer.startThinking();

  const { label, counts } = partsOf(c);
  assert.ok(label, '占位也要落在 label 上');
  assert.equal(label.textContent, '正在思考', `占位文案异常：${label.textContent}`);
  assert.equal(counts.textContent, '', '占位时不显示累计');
  assert.equal(c.summaryText(), '正在思考', `整行文本应只有占位：${c.summaryText()}`);
});

await t('沉静结构：切回经典后没有 label/counts，恢复原工具名文本', () => {
  const c = makeRenderer();
  c.renderer.setViewMode('serene');
  c.renderer.startAssistantTurn();
  c.renderer.addThinking('看一遍');
  c.renderer.addTool('read', undefined, '运行中', 'c1', {});
  c.renderer.addTool('bash', undefined, '运行中', 'c2', { command: 'ls' });

  c.renderer.setViewMode('classic');
  assert.equal(c.meta().querySelector('.meta-summary-label'), null, '经典模式不该留 label');
  assert.equal(c.meta().querySelector('.meta-summary-counts'), null, '经典模式不该留 counts');
  const text = c.summaryText();
  assert.ok(text.includes('read'), `经典应保留工具名：${text}`);
  assert.ok(text.includes('bash'), `经典应保留工具名：${text}`);
  assert.ok(!text.includes('项操作'), `经典不该用计数文案：${text}`);
});

if (bad > 0) {
  console.error(`\nFAILED: ${bad} tests failed.`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
