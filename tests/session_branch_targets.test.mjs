/* tests/session_branch_targets.test.mjs — 历史消息可靠节点身份（getForkTarget）回归测试
 *
 * 核实：
 *   - user target 严格取 DTO 原始 entryId，不串用显示序号 id 或本地 turnKey；
 *   - 合并助手轮严格取整组一致的 turnInputEntryId，不降级用组首 assistant entryId；
 *   - 组内缺失、非字符串、冲突后恢复永久失效，无串组、无跨会话残留；
 *   - 原有 dataset.turnKey 与续流规则保持不变。
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';
import { createChatRenderer } from '../web/chat-renderer.js';
import { createHistoryPaginationView } from '../web/history-pagination-view.js';
import { sereneSummary } from '../web/turn-summary.js';

let bad = 0;
function t(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.stack || err.message}`);
  }
}

function boot() {
  const h = createHarness({ debug: false });
  const transcript = h.getEl('transcript');
  transcript.innerHTML = '';

  const state = {
    session: { sessionId: 'sess-branch-1', path: 'C:/sessions/branch-1.jsonl' },
    agentName: 'Hana',
    userName: '你',
    turn: null,
    turnBody: null,
    turnFootEl: null,
    turnMeta: null,
    thinkAt: 0,
    textEl: null,
    streamingRaw: '',
    moodEl: null,
    moodRaw: '',
    replaying: false,
    busy: false,
    turnStart: 0,
    firstTokenMs: 0,
    charCount: 0,
    speed: 0,
  };

  const historyView = createHistoryPaginationView({
    document: h.doc,
    container: transcript,
    onLoadOlder: () => {},
  });

  const renderer = createChatRenderer({
    state,
    getElement: (id) => h.getEl(id),
    getHistoryView: () => historyView,
    cardController: { render: () => h.makeNode('div') },
    fileUrls: { forFile: async () => ({ readUrl: null, downloadUrl: null }) },
    paintAvatar: () => {},
    agentAvatarUrlById: () => '',
    userAvatarUrl: () => '',
    flash: () => {},
    onBusyChange: () => {},
    formatSereneSummary: sereneSummary,
  });

  const allTurns = () => transcript
    .querySelectorAll('.turn')
    .filter((node) => !node.classList.contains('pending-tip'));
  const userTurns = () => allTurns().filter((node) => node.classList.contains('user'));
  const assistantTurns = () => allTurns().filter((node) => node.classList.contains('assistant'));

  return { h, state, renderer, historyView, transcript, allTurns, userTurns, assistantTurns };
}

t('user_target_uses_entryId_not_display_id', () => {
  const { renderer, userTurns } = boot();
  assert.equal(typeof renderer.getForkTarget, 'function', 'renderer 必须导出 getForkTarget(turn)');

  renderer.beginHistoryPage();
  renderer.renderEntry({
    id: '42',
    entryId: 'raw-u-6',
    role: 'user',
    content: '带原始节点身份的用户消息',
  });
  renderer.renderEntry({
    id: '43',
    message: {
      entryId: 'raw-u-nested-7',
      role: 'user',
      content: '嵌套形状的用户消息',
    },
  });
  renderer.renderEntry({
    id: '44',
    role: 'user',
    content: '只有展示序号的用户消息',
  });
  renderer.endHistoryPage();

  // 实时追加的用户消息（只有本地 tN turnKey）
  const liveTurn = renderer.appendUser('实时发送的用户消息');

  const turns = userTurns();
  assert.equal(turns.length, 4);

  assert.equal(turns[0].dataset.turnKey, 'm:42', '旧 turnKey 必须保留 m:<displayId>');
  assert.deepEqual(renderer.getForkTarget(turns[0]), {
    role: 'user',
    entryId: 'raw-u-6',
  });

  assert.equal(turns[1].dataset.turnKey, 'm:43');
  assert.deepEqual(renderer.getForkTarget(turns[1]), {
    role: 'user',
    entryId: 'raw-u-nested-7',
  });

  assert.equal(turns[2].dataset.turnKey, 'm:44');
  assert.equal(renderer.getForkTarget(turns[2]), null, '仅有 id/turnKey 缺少 entryId 时必须返回 null');

  assert.equal(renderer.getForkTarget(liveTurn), null, '实时用户消息必须返回 null');
  assert.equal(renderer.getForkTarget(null), null);
});

t('merged_assistant_uses_turn_input', () => {
  const { renderer, assistantTurns } = boot();

  renderer.beginHistoryPage();
  renderer.renderEntry({
    id: '42',
    entryId: 'raw-u-6',
    role: 'user',
    content: '请检查代码并总结',
  });
  renderer.renderEntry({
    id: '43',
    entryId: 'raw-a-7',
    turnInputEntryId: 'raw-u-6',
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: '先查看关键文件' },
      { type: 'toolCall', name: 'read_file', input: { path: 'a.js' } },
    ],
  });
  renderer.renderEntry({
    id: '44',
    entryId: 'raw-a-8',
    turnInputEntryId: 'raw-u-6',
    role: 'assistant',
    content: '检查完成，结论如下。',
  });
  renderer.endHistoryPage();

  const turns = assistantTurns();
  assert.equal(turns.length, 1, '同轮多条 assistant entry 应合并成一个气泡');
  assert.equal(turns[0].dataset.turnKey, 'm:43', '合并气泡仍保持组首 turnKey');

  const target = renderer.getForkTarget(turns[0]);
  assert.deepEqual(target, {
    role: 'assistant_turn',
    turnInputEntryId: 'raw-u-6',
  });
  assert.equal(Object.prototype.hasOwnProperty.call(target, 'entryId'), false, '不能包含组首 assistant entryId');
});

t('missing_or_conflicting_group_id_stays_poisoned', () => {
  const { renderer, userTurns, assistantTurns, transcript, historyView } = boot();

  renderer.beginHistoryPage();

  // 1. 首条缺失，后续补上有效值 -> 整组永久失效
  renderer.renderEntry({ id: '1', entryId: 'raw-u-1', role: 'user', content: 'u1' });
  renderer.renderEntry({ id: '2', entryId: 'raw-a-1', role: 'assistant', content: '首条缺 turnInputEntryId' });
  renderer.renderEntry({ id: '3', entryId: 'raw-a-2', turnInputEntryId: 'raw-u-1', role: 'assistant', content: '后续补值不能洗白' });

  // 2. 首条有效，中途缺失 -> 整组失效
  renderer.renderEntry({ id: '4', entryId: 'raw-u-2', role: 'user', content: 'u2' });
  renderer.renderEntry({ id: '5', entryId: 'raw-a-3', turnInputEntryId: 'raw-u-2', role: 'assistant', content: '首条有效' });
  renderer.renderEntry({ id: '6', entryId: 'raw-a-4', role: 'assistant', content: '中途缺失' });

  // 3. 首条有效，中途冲突，第三条又恢复原值 -> 整组永久失效
  renderer.renderEntry({ id: '7', entryId: 'raw-u-3', role: 'user', content: 'u3' });
  renderer.renderEntry({ id: '8', entryId: 'raw-a-5', turnInputEntryId: 'raw-u-3', role: 'assistant', content: '段1' });
  renderer.renderEntry({ id: '9', entryId: 'raw-a-6', turnInputEntryId: 'raw-u-conflict', role: 'assistant', content: '段2冲突' });
  renderer.renderEntry({ id: '10', entryId: 'raw-a-7', turnInputEntryId: 'raw-u-3', role: 'assistant', content: '段3恢复原值也不能洗白' });

  // 4. 非字符串 / 纯空白 ID -> 全部 null
  renderer.renderEntry({ id: '11', entryId: 999, role: 'user', content: '数字 entryId' });
  renderer.renderEntry({ id: '12', entryId: 'raw-a-8', turnInputEntryId: 999, role: 'assistant', content: '数字 turnInputEntryId' });
  renderer.renderEntry({ id: '13', entryId: '   ', role: 'user', content: '空白 entryId' });
  renderer.renderEntry({ id: '14', entryId: 'raw-a-9', turnInputEntryId: '   ', role: 'assistant', content: '空白 turnInputEntryId' });

  // 5. 紧跟一个完整有效轮 -> 不受前组污染串组
  renderer.renderEntry({ id: '15', entryId: 'raw-u-clean', role: 'user', content: '干净用户轮' });
  renderer.renderEntry({ id: '16', entryId: 'raw-a-10', turnInputEntryId: 'raw-u-clean', role: 'assistant', content: '干净助手段1' });
  renderer.renderEntry({ id: '17', entryId: 'raw-a-11', turnInputEntryId: 'raw-u-clean', role: 'assistant', content: '干净助手段2' });

  renderer.endHistoryPage();

  const uTurns = userTurns();
  const aTurns = assistantTurns();
  assert.equal(uTurns.length, 6);
  assert.equal(aTurns.length, 6);

  assert.equal(renderer.getForkTarget(aTurns[0]), null, '首条缺失应为 null');
  assert.equal(renderer.getForkTarget(aTurns[1]), null, '中途缺失应为 null');
  assert.equal(renderer.getForkTarget(aTurns[2]), null, '冲突后恢复仍应为 null');
  assert.equal(renderer.getForkTarget(uTurns[3]), null, '非字符串 user entryId 应为 null');
  assert.equal(renderer.getForkTarget(aTurns[3]), null, '非字符串 turnInputEntryId 应为 null');
  assert.equal(renderer.getForkTarget(uTurns[4]), null, '空白 user entryId 应为 null');
  assert.equal(renderer.getForkTarget(aTurns[4]), null, '空白 turnInputEntryId 应为 null');

  assert.deepEqual(renderer.getForkTarget(uTurns[5]), { role: 'user', entryId: 'raw-u-clean' });
  assert.deepEqual(renderer.getForkTarget(aTurns[5]), { role: 'assistant_turn', turnInputEntryId: 'raw-u-clean' });

  // 6. prepend 更早页：保留已有轮身份且新前插轮也正确，不跨页串组
  const cleanUserTurn = uTurns[5];
  const cleanAssistantTurn = aTurns[5];
  renderer.beginHistoryPage({ preserveLiveTurn: true });
  historyView.beginPrepend();
  renderer.renderEntry({ id: '0', entryId: 'raw-u-older', role: 'user', content: '更早一页用户' });
  renderer.renderEntry({ id: '0a', entryId: 'raw-a-older', turnInputEntryId: 'raw-u-older', role: 'assistant', content: '更早一页助手' });
  renderer.endHistoryPage();
  historyView.endPrepend();

  assert.deepEqual(renderer.getForkTarget(cleanUserTurn), { role: 'user', entryId: 'raw-u-clean' });
  assert.deepEqual(renderer.getForkTarget(cleanAssistantTurn), { role: 'assistant_turn', turnInputEntryId: 'raw-u-clean' });
  assert.deepEqual(renderer.getForkTarget(userTurns()[0]), { role: 'user', entryId: 'raw-u-older' });
  assert.deepEqual(renderer.getForkTarget(assistantTurns()[0]), { role: 'assistant_turn', turnInputEntryId: 'raw-u-older' });

  // 7. 跨会话整页替换：旧会话的 turn 引用必须全部失效，无残留
  transcript.innerHTML = '';
  renderer.beginHistoryPage();
  renderer.renderEntry({ id: '1', entryId: 'raw-s2-u1', role: 'user', content: '新会话消息' });
  renderer.endHistoryPage();

  assert.equal(renderer.getForkTarget(cleanUserTurn), null, '跨会话旧 user turn 引用不能残留 target');
  assert.equal(renderer.getForkTarget(cleanAssistantTurn), null, '跨会话旧 assistant turn 引用不能残留 target');
  assert.deepEqual(renderer.getForkTarget(userTurns()[0]), { role: 'user', entryId: 'raw-s2-u1' });
});

if (bad) {
  console.error(`\nFAILED: ${bad} tests failed.`);
  process.exit(1);
} else {
  console.log('\nAll session branch target tests passed.');
}
