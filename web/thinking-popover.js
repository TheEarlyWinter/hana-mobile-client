/* web/thinking-popover.js — 首页/对话思考级别悬浮胶囊 Popover
 *
 * 管什么：
 *  - createThinkingPopover(...) 基于 anchored-popover 创建 #thinkingPopover，
 *    在首页 #btnHomeThinking 或对话页 #btnThinking 上方浮出一枚轻量紧凑胶囊；
 *  - 点选新档位保存成功后（或点当前已激活档位）自动收起并聚焦回对应输入框。
 */

import { createAnchoredPopover } from './anchored-popover.js';
import { formatThinkingLevel } from './settings-controller.js';

/**
 * 创建思考级别悬浮胶囊 Popover。
 *
 * @param {object} [options]
 * @param {Document} [options.document]
 * @param {(id: string) => (HTMLElement|Element|null|undefined)} [options.getElement]
 * @param {() => void} [options.onLoadContext]
 * @param {(level: string) => Promise<boolean>} [options.onSelectThinkingLevel]
 * @param {() => void} [options.onRetryThinking]
 */
export function createThinkingPopover({
  document: doc,
  getElement = (id) => doc?.getElementById?.(id),
  onLoadContext = () => {},
  onSelectThinkingLevel = async () => false,
  onRetryThinking = () => {},
} = {}) {
  if (!doc) throw new TypeError('createThinkingPopover requires { document }');

  let lastState = { thinkingStatus: 'idle', thinkingLevels: [], thinkingLevel: null };
  let popover = null;

  function clearChildren(node) {
    for (const child of [...(node?.children || [])]) node.removeChild?.(child);
  }

  function render(state) {
    lastState = state && typeof state === 'object' ? state : lastState;
    const panel = popover?.getPanel();
    if (!panel) return;
    const { surface, el, close, updatePosition } = popover;
    clearChildren(surface);

    const levels = Array.isArray(lastState.thinkingLevels) ? lastState.thinkingLevels : [];
    const derivedStatus = levels.length === 0
      ? 'unsupported'
      : (lastState.thinkingLevel && !levels.includes(lastState.thinkingLevel) ? 'inconsistent' : 'ready');
    const status = lastState.thinkingStatus || derivedStatus;

    if (status === 'loading') {
      surface.appendChild(el('span', 'thinking-popover-tip', '读取档位…'));
      updatePosition();
      return;
    }

    if (status === 'error' || status === 'inconsistent') {
      surface.appendChild(el('span', 'thinking-popover-tip', status === 'inconsistent' ? '档位数据不一致' : '档位读取失败'));
      const retryBtn = el('button', 'thinking-popover-retry', '重试');
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', () => onRetryThinking());
      surface.appendChild(retryBtn);
      updatePosition();
      return;
    }

    if (status === 'ready' && levels.length > 0) {
      const saving = lastState.savingThinkingLevel === true;
      const activeEpoch = panel.epoch;
      for (const lvl of levels) {
        const active = lvl === lastState.thinkingLevel;
        const btn = el(
          'button',
          `thinking-popover-btn settings-level-btn${active ? ' active' : ''}`,
          formatThinkingLevel(lvl),
        );
        btn.type = 'button';
        btn.setAttribute('data-level', lvl);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        if (saving) btn.disabled = true;
        btn.addEventListener('click', async () => {
          const live = popover.getPanel();
          if (!live || live.epoch !== activeEpoch) return;
          if (lastState.savingThinkingLevel) return;
          if (active) {
            close({ focusInput: true });
            return;
          }
          const ok = await onSelectThinkingLevel(lvl);
          const after = popover.getPanel();
          if (ok && after && after.epoch === activeEpoch) {
            close({ focusInput: true });
          }
        });
        surface.appendChild(btn);
      }
      updatePosition();
      return;
    }

    surface.appendChild(el('span', 'thinking-popover-tip', '不支持调节思考级别'));
    updatePosition();
  }

  popover = createAnchoredPopover({
    document: doc,
    getElement,
    rootId: 'thinkingPopover',
    rootClass: 'thinking-popover',
    backdropClass: 'thinking-popover-backdrop',
    surfaceClass: 'thinking-popover-pill',
    ariaLabel: '思考级别',
    fallbackTriggerByTarget: { home: 'btnHomeThinking', chat: 'btnThinking' },
    onOpen: () => {
      render(lastState);
      onLoadContext();
    },
  });

  return {
    open: popover.open,
    toggle: popover.toggle,
    render,
    close: popover.close,
    back: popover.back,
    isOpen: popover.isOpen,
  };
}
