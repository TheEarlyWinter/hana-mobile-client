/* tests/stream_stats_timing.test.mjs
 *
 * W7 裁决防回归断言：不伪造非本地流的 TTFT 起点
 *
 * 审查裁决：
 * W7（性能统计）裁决不予采纳。远端推送流的真实发起时间对客户端不可知，
 * 客户端不得在收到推送或 startAssistantTurn 时将客户端本地时间伪造成首响测量起点，
 * 避免产生失真或误导性的 TTFT 统计。
 */

import assert from 'node:assert/strict';

function makeDoc() {
  const el = (tag = 'div') => {
    const children = [];
    /** 事件表：这个桩以前只服务「写文案」的场景，不需要事件；
     *  渲染器现在会造「回到最新」按钮并给它绑 click，所以得真的有监听。 */
    const listeners = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      className: '',
      style: {},
      children,
      textContent: '',
      innerHTML: '',
      classList: {
        add(c) { node.className += ' ' + c; },
        remove(c) { node.className = node.className.replace(c, ''); },
        toggle(c, v) {},
        contains(c) { return node.className.split(/\s+/).includes(c); },
      },
      appendChild(c) { children.push(c); c.parentNode = node; return c; },
      removeChild(c) {
        const i = children.indexOf(c);
        if (i >= 0) children.splice(i, 1);
        return c;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (list) listeners.set(type, list.filter((item) => item !== fn));
      },
      dispatch(type) {
        for (const fn of [...(listeners.get(type) || [])]) fn.call(node, { type, target: node });
      },
      getBoundingClientRect() {
        return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
      },
      querySelector(sel) {
        if (sel === '.foot-stats') {
          let found = children.find((c) => c.className.includes('foot-stats'));
          if (!found) {
            found = el('span');
            found.className = 'foot-stats';
            children.push(found);
          }
          return found;
        }
        return null;
      },
      querySelectorAll() { return []; },
      setAttribute() {},
    };
    return node;
  };
  return {
    createElement: el,
    body: el('body'),
  };
}

globalThis.document = makeDoc();
globalThis.performance = globalThis.performance || { now: () => Date.now() };

const { createChatRenderer } = await import('../web/chat-renderer.js');

let bad = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}

await t('chat-renderer: 非本地发起的推送流不得伪造 turnStart 起点', async () => {
  const doc = globalThis.document;
  const state = {
    turn: null,
    turnBody: null,
    turnFootEl: null,
    turnMeta: null,
    thinkAt: 0,
    textEl: null,
    streamingRaw: '',
    turnStart: 0,
    firstTokenMs: 0,
    charCount: 0,
    speed: 0,
  };

  const renderer = createChatRenderer({
    container: doc.createElement('div'),
    state,
    document: doc,
    agentAvatarUrlById: () => '',
    paintAvatar: () => {},
    getElement: () => null,
  });

  assert.equal(state.turnStart, 0, '初始 turnStart 为 0');

  // 当收到非本地发送的服务端推送流事件时，触发 startAssistantTurn
  renderer.startAssistantTurn();

  // W7 裁决：不伪造非本地流的 turnStart
  assert.equal(state.turnStart, 0, '非本地流不得人为设置伪造的客户端本地起点');
});

if (bad > 0) {
  console.log(`\n${bad} TESTS FAILED`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
