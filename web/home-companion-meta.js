/* web/home-companion-meta.js
 *
 * 首页陪伴区文案与占位符解析（纯逻辑，可单测）。
 *
 * 原则：
 *   - 不读取 Agent 提示词猜角色，不展示无依据的“记忆已加载”状态；
 *   - 按稳定 Agent ID（agent.id || agent.agentId）查外部注入的轻配置，未配置走简洁通用兜底。
 */

export const DEFAULT_GREETING = '有什么需要帮忙的吗？';
export const DEFAULT_INPUT_PLACEHOLDER = '想说什么都可以…';

function agentIdOf(agent) {
  if (!agent || typeof agent !== 'object') return '';
  const raw = agent.id || agent.agentId || '';
  return typeof raw === 'string' ? raw.trim() : '';
}

function agentNameOf(agent) {
  if (!agent || typeof agent !== 'object') return '';
  const raw = agent.name || agent.agentName || '';
  return typeof raw === 'string' ? raw.trim() : '';
}

function resolveInputPlaceholder(agent, preset) {
  if (typeof preset?.placeholder === 'string' && preset.placeholder.trim()) {
    return preset.placeholder.trim();
  }
  const name = agentNameOf(agent);
  return name ? `发消息给 ${name}…` : DEFAULT_INPUT_PLACEHOLDER;
}

function formatMemoryHint(memoryOn) {
  if (memoryOn === true) return '新建 Chat 对话 · 参考长期记忆';
  if (memoryOn === false) return '新建 Chat 对话 · 长期记忆未开启';
  return '新建 Chat 对话';
}

/**
 * 解析当前选中 Agent 在首页显示的简洁元数据。
 *
 * @param {object} [params]
 * @param {object|null} [params.agent]
 * @param {boolean|null} [params.memoryOn]
 * @param {Record<string, { greeting?: string, hintSuffix?: string, placeholder?: string }>} [params.presetsByAgentId]
 * @returns {{ agentId: string, greeting: string, memoryHint: string, inputPlaceholder: string }}
 */
export function resolveCompanionMeta({
  agent = null,
  memoryOn = null,
  presetsByAgentId = {},
} = {}) {
  const id = agentIdOf(agent);
  const preset = id && presetsByAgentId && typeof presetsByAgentId === 'object'
    ? presetsByAgentId[id]
    : null;

  const greeting = typeof preset?.greeting === 'string' && preset.greeting.trim()
    ? preset.greeting.trim()
    : DEFAULT_GREETING;

  const baseHint = formatMemoryHint(memoryOn);
  const suffix = typeof preset?.hintSuffix === 'string' ? preset.hintSuffix.trim() : '';
  const memoryHint = suffix ? `${baseHint} · ${suffix}` : baseHint;
  const inputPlaceholder = resolveInputPlaceholder(agent, preset);

  return {
    agentId: id,
    greeting,
    memoryHint,
    inputPlaceholder,
  };
}
