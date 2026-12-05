/* web/conn-dot-state.js
 *
 * 将 WebSocket 连接层状态与当前界面上下文映射为顶部连接指示点（#connDot）的语义档位。
 * 目的：
 *   - 首页（view-list，无活动会话且未触发故障/重连）显示平静待机态 `.dot.idle`；
 *   - 实时通道就绪显示 `.dot.on`；
 *   - 真正断线、重连中、报错、不可用或身处会话等待连接时显示 `.dot.off`。
 */

/** @typedef {'on' | 'idle' | 'off'} ConnDotState */

const ERROR_OR_DOWN_STATUSES = new Set(['error', 'unavailable', 'reconnecting']);

const CONN_DOT_LABELS = Object.freeze({
  on: '实时连接正常',
  idle: '待机中（进入对话时连接）',
  off: '连接已断开',
  reconnecting: '连接已断开，正在重连',
  error: '连接异常',
});

/**
 * 解析连接指示点状态。
 *
 * @param {object} [params]
 * @param {boolean} [params.inChat] 当前是否处于需要长连接的会话或闲聊上下文
 * @param {boolean} [params.ready] WebSocket 当前是否已就绪
 * @param {string} [params.status] websocket-client 状态或错误态
 * @returns {ConnDotState}
 */
export function resolveConnDotState({ inChat = false, ready = false, status = 'idle' } = {}) {
  const normalized = typeof status === 'string' ? status : 'idle';
  if (ERROR_OR_DOWN_STATUSES.has(normalized)) return 'off';
  if (ready) return 'on';
  if (inChat) return 'off';
  return 'idle';
}

/**
 * 生成指示点的状态、className 与无障碍说明文案。
 *
 * @param {{ inChat?: boolean, ready?: boolean, status?: string }} [params]
 * @returns {{ state: ConnDotState, className: string, label: string }}
 */
export function describeConnDot({ inChat = false, ready = false, status = 'idle' } = {}) {
  const state = resolveConnDotState({ inChat, ready, status });
  /** @type {string} */
  let label = CONN_DOT_LABELS[state];
  if (state === 'off') {
    if (status === 'reconnecting') label = CONN_DOT_LABELS.reconnecting;
    else if (status === 'error' || status === 'unavailable') label = CONN_DOT_LABELS.error;
  }
  return {
    state,
    className: `dot ${state}`,
    label,
  };
}
