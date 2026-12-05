/* tests/home_companion_meta.test.mjs
 *
 * 验证 web/home-companion-meta.js：
 * - 记忆提示仅依据已知 memoryOn 开关渲染，不编造“记忆已加载”状态；
 * - 绝不读取 Agent 提示词猜角色，未配置助手使用通用兜底。
 */

import assert from 'node:assert/strict';
import {
  DEFAULT_GREETING,
  DEFAULT_INPUT_PLACEHOLDER,
  resolveCompanionMeta,
} from '../web/home-companion-meta.js';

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

await t('未配置预设时不读提示词猜角色，记忆状态按布尔开关真实输出', () => {
  const onMeta = resolveCompanionMeta({
    agent: { id: 'a1', name: '小鲸鱼', prompt: '我是代码专家', systemPrompt: 'coding agent' },
    memoryOn: true,
  });
  assert.equal(onMeta.greeting, DEFAULT_GREETING);
  assert.equal(onMeta.memoryHint, '新建 Chat 对话 · 参考长期记忆');
  assert.equal(onMeta.inputPlaceholder, '发消息给 小鲸鱼…');
  assert.equal('starters' in onMeta, false);

  const offMeta = resolveCompanionMeta({ agent: { id: 'a1', prompt: '我是代码专家' }, memoryOn: false });
  assert.equal(offMeta.memoryHint, '新建 Chat 对话 · 长期记忆未开启');
  assert.equal(offMeta.inputPlaceholder, DEFAULT_INPUT_PLACEHOLDER);

  const unknownMeta = resolveCompanionMeta({ agent: { id: 'a1' }, memoryOn: null });
  assert.equal(unknownMeta.memoryHint, '新建 Chat 对话');
  assert.equal(unknownMeta.inputPlaceholder, DEFAULT_INPUT_PLACEHOLDER);
  assert.ok(!unknownMeta.memoryHint.includes('已加载'));

  const presetMeta = resolveCompanionMeta({
    agent: { id: 'a1', name: '小鲸鱼' },
    presetsByAgentId: { a1: { placeholder: '  问问小鲸鱼今天的代码…  ' } },
  });
  assert.equal(presetMeta.inputPlaceholder, '问问小鲸鱼今天的代码…');
});

await t('显式传入稳定 Agent ID 轻配置时命中对应条目，否则走兜底', () => {
  const presets = {
    hakimi: {
      greeting: '从哪一处改起？',
    },
  };
  const hit = resolveCompanionMeta({
    agent: { agentId: 'hakimi' },
    memoryOn: true,
    presetsByAgentId: presets,
  });
  assert.equal(hit.greeting, '从哪一处改起？');

  const miss = resolveCompanionMeta({
    agent: { id: 'other' },
    memoryOn: true,
    presetsByAgentId: presets,
  });
  assert.equal(miss.greeting, DEFAULT_GREETING);
});

process.exit(bad ? 1 : 0);
