/* tests/scroll_to_bottom.test.mjs — 「回到最新」按钮（web/scroll-to-bottom.js）
 *
 * 这个模块只有一件事：翻远了把按钮淡出来，点一下回到底部。锁的是规则本身：
 *   1. 阈值判定是纯函数：离底部超过 600px 才算「翻远」，内容短于视口按 0 算；
 *   2. 阈值跟 scroll-pin 的 160 不是一回事——按钮要等真的翻远了才出现；
 *   3. 滚动回调里不读几何：一帧内多密的滚动也只算一趟（读一次）；
 *   4. 收起时退出 tab 序列、不念给读屏；
 *   5. 点一下调用 onJump 并立刻收起；
 *   6. 整页替换（reset）先收起、下一帧按新几何重判；
 *   7. 销毁要解绑监听并把按钮从挂载点摘掉，不能留孤儿；
 *   8. 容器还没上屏、会话为空时不抛错也不显示。
 *
 * 另外钉一条装配事实：聊天页把按钮挂在输入岛（#composer）而不是消息容器上，
 * 否则切会话的 transcript.innerHTML = '' 会把它一起带走。
 */

import assert from 'node:assert/strict';
import { createHarness } from './support/app_harness.mjs';

const h = createHarness();
const { createScrollToBottom, shouldShow, distanceFromBottom, DEFAULT_SHOW_DISTANCE } = await import(
  '../web/scroll-to-bottom.js'
);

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

/** 假滚动容器：没有真实布局，几何全部由测试摆；顺手记下监听的 options。 */
function makeBox({ scrollHeight = 3000, clientHeight = 800, scrollTop = 0 } = {}) {
  const listeners = [];
  const box = {
    scrollHeight,
    clientHeight,
    scrollTop,
    listeners,
    addEventListener(type, fn, opts) { listeners.push({ type, fn, opts }); },
    removeEventListener(type, fn) {
      const i = listeners.findIndex((l) => l.type === type && l.fn === fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    /** 模拟用户滚动：先改位置，再把 scroll 事件发一遍。 */
    userScrollTo(top) {
      box.scrollTop = top;
      for (const l of [...listeners]) l.fn({ type: 'scroll' });
    },
  };
  return box;
}

/** 可手动驱动的帧调度器。 */
function makeRaf() {
  const queue = [];
  return {
    raf: (fn) => { queue.push(fn); },
    flush() {
      for (const fn of queue.splice(0, queue.length)) fn();
    },
    get size() { return queue.length; },
  };
}

/** 建一个控制器：假 DOM + 假容器 + 假帧。 */
function makeControl({ box = makeBox(), frame = makeRaf(), onJump = null, threshold } = {}) {
  const host = h.makeNode('div', '');
  const control = createScrollToBottom({
    container: box,
    mount: host,
    onJump,
    threshold,
    doc: h.doc,
    raf: frame.raf,
  });
  return { box, frame, host, control };
}

await t('距离换算：内容短于视口时是 0，不会算成负数', () => {
  assert.equal(distanceFromBottom({ scrollHeight: 1200, scrollTop: 400, clientHeight: 800 }), 0);
  assert.equal(distanceFromBottom({ scrollHeight: 3000, scrollTop: 400, clientHeight: 800 }), 1800);
  assert.equal(distanceFromBottom(null), 0, '没有几何时按「到底」算');
  assert.equal(distanceFromBottom({ scrollHeight: '3000', scrollTop: '1000', clientHeight: '800' }), 1200, '字符串数值也要认');
});

await t('阈值判定：正好等于阈值不算翻远，超过才算', () => {
  assert.equal(DEFAULT_SHOW_DISTANCE, 600);
  const metrics = (gap) => ({ scrollHeight: 2000 + gap, scrollTop: 0, clientHeight: 2000 });
  assert.equal(shouldShow(metrics(0)), false);
  assert.equal(shouldShow(metrics(600)), false, '正好 600 还不显示');
  assert.equal(shouldShow(metrics(601)), true, '超过 600 才显示');
  assert.equal(shouldShow(metrics(5000), 8000), false, '阈值可以由调用方放大');
});

await t('按钮初始不可见：不进 tab 序列、不念给读屏', () => {
  const { control, host } = makeControl();
  assert.equal(control.isVisible(), false);
  assert.equal(host.children.includes(control.element), false, 'attach 之前不该自己往挂载点上塞');
  assert.equal(control.element.classList.contains('scroll-bottom-btn'), true);
  assert.equal(control.element.getAttribute('aria-label'), '回到最新');
  assert.equal(control.element.tabIndex, -1);
  assert.equal(control.element.getAttribute('aria-hidden'), 'true');
});

await t('attach() 把按钮挂到给定挂载点，并用 passive 监听滚动', () => {
  const { control, box, host } = makeControl();
  assert.equal(control.attach(), true);
  assert.equal(host.children.includes(control.element), true, '按钮应当挂在 mount 上');
  assert.equal(box.listeners.length, 1);
  assert.deepEqual(box.listeners[0].opts, { passive: true }, '滚动监听必须 passive：我们从不 preventDefault');
  control.attach();
  assert.equal(box.listeners.length, 1, '重复 attach 不能绑出两份');
  control.destroy();
});

await t('滚远了显示、滚回接近底部收起', () => {
  const { control, box, frame } = makeControl();
  control.attach();
  frame.flush();

  box.userScrollTo(0); // 3000 - 0 - 800 = 2200，翻远了
  frame.flush();
  assert.equal(control.isVisible(), true);
  assert.equal(control.element.classList.contains('is-visible'), true);
  assert.equal(control.element.tabIndex, 0, '显示时可聚焦');
  assert.equal(control.element.getAttribute('aria-hidden'), null);

  box.userScrollTo(2500); // 差 300，不算翻远
  frame.flush();
  assert.equal(control.isVisible(), false);
  assert.equal(control.element.tabIndex, -1, '收起后要退出 tab 序列');
  control.destroy();
});

await t('一帧内滚动很多次也只算一趟（回调里不读几何）', () => {
  const { control, box, frame } = makeControl();
  control.attach();
  frame.flush();
  const before = frame.size;

  for (let i = 0; i < 20; i += 1) box.userScrollTo(i * 3);
  assert.equal(frame.size - before, 1, '20 次 scroll 只排一帧');
  frame.flush();
  assert.equal(control.isVisible(), true);
  control.destroy();
});

await t('点一下：调用 onJump，并立刻收起（不等滚动事件）', () => {
  let jumps = 0;
  const { control, box, frame } = makeControl({ onJump: () => { jumps += 1; } });
  control.attach();
  box.userScrollTo(0);
  frame.flush();
  assert.equal(control.isVisible(), true);

  control.element.click();
  assert.equal(jumps, 1, 'onJump 只该被调一次');
  assert.equal(control.isVisible(), false, '点完立刻收起，别等到底才消失');
  control.destroy();
});

await t('没有 onJump 也能点：只收起，不抛错', () => {
  const { control, box, frame } = makeControl();
  control.attach();
  box.userScrollTo(0);
  frame.flush();
  assert.doesNotThrow(() => control.element.click());
  assert.equal(control.isVisible(), false);
  control.destroy();
});

await t('onJump 抛错也吃掉：不把异常丢给事件系统', () => {
  const { control, box, frame } = makeControl({ onJump: () => { throw new Error('boom'); } });
  control.attach();
  box.userScrollTo(0);
  frame.flush();
  assert.doesNotThrow(() => control.element.click());
  control.destroy();
});

await t('会话为空 / 容器还没上屏：不显示也不抛错', () => {
  const short = makeBox({ scrollHeight: 500, clientHeight: 800 });
  const { control, frame } = makeControl({ box: short });
  control.attach();
  frame.flush();
  assert.equal(control.isVisible(), false, '内容短于视口时不该冒按钮');
  control.destroy();

  const host = h.makeNode('div', '');
  const bare = createScrollToBottom({ container: null, mount: host, doc: h.doc, raf: () => {} });
  assert.equal(bare.attach(), false, '容器不存在时 attach 返回 false');
  assert.equal(bare.sync(), false);
  assert.equal(bare.isVisible(), false);
});

await t('没给挂载点：不往 DOM 里塞按钮，但照样跟几何走', () => {
  const box = makeBox();
  const idle = createScrollToBottom({ container: box, doc: h.doc, raf: (fn) => fn() });
  assert.equal(idle.attach(), true, '挂不上按钮不影响绑滚动');
  assert.equal(idle.element.parentNode, null, '没有挂载点就什么都不挂（挂到别处会是半成品）');
  box.userScrollTo(0);
  assert.equal(idle.isVisible(), true, '状态照常量几何走');
  idle.destroy();
  assert.equal(box.listeners.length, 0);
});

await t('reset()：先收起，下一帧按新内容重判', () => {
  const { control, box, frame } = makeControl();
  control.attach();
  box.userScrollTo(0);
  frame.flush();
  assert.equal(control.isVisible(), true);

  // 整页替换：内容变短（新会话只有一两行），reset 之后应当收敛成隐藏
  box.scrollHeight = 800;
  control.reset();
  assert.equal(control.isVisible(), false, 'reset 当拍就要收起来');
  frame.flush();
  assert.equal(control.isVisible(), false, '新内容不够长，重判之后仍然隐藏');

  // 反过来：按阅读记忆停在历史中间时，reset 之后按钮该回来
  box.scrollHeight = 4000;
  box.scrollTop = 0;
  control.reset();
  frame.flush();
  assert.equal(control.isVisible(), true, '停在中段历史时按钮本来就该在');
  control.destroy();
});

await t('destroy()：解绑滚动监听并把按钮从挂载点摘掉', () => {
  const { control, box, host, frame } = makeControl();
  control.attach();
  box.userScrollTo(0);
  frame.flush();
  assert.equal(control.isVisible(), true);

  control.destroy();
  assert.equal(box.listeners.length, 0, 'scroll 监听必须解绑');
  assert.equal(host.children.includes(control.element), false, '按钮不能留在 DOM 里');
  assert.equal(control.isVisible(), false);

  box.userScrollTo(0);
  frame.flush();
  assert.equal(host.children.includes(control.element), false, '销毁之后不再自动挂回去');
});

await t('装配：聊天页把按钮挂在输入岛（#composer）上，切会话清屏带不走它', async () => {
  const { createChatRenderer } = await import('../web/chat-renderer.js');
  const { createRendererState } = await import('../web/renderer-state.js');

  const renderer = createChatRenderer({
    state: createRendererState(),
    getElement: (id) => h.getEl(id),
  });

  const composer = h.getEl('composer');
  const transcript = h.getEl('transcript');
  const btn = h.find(composer, '.scroll-bottom-btn');
  assert.ok(btn, '按钮应当由渲染器装配到 #composer 里');
  assert.equal(h.find(transcript, '.scroll-bottom-btn'), null, '不能挂在消息容器里（切会话会被清掉）');

  // 翻远 → 显示
  transcript.scrollHeight = 6000;
  transcript.clientHeight = 800;
  transcript.scrollTop = 0;
  transcript.dispatchEvent('scroll');
  await h.settle(2);
  assert.equal(btn.classList.contains('is-visible'), true, '翻远之后应当淡入');

  // 整页替换（切会话）→ 收起
  transcript.scrollHeight = 800;
  renderer.beginHistoryPage();
  await h.settle(2);
  assert.equal(btn.classList.contains('is-visible'), false, '切会话后旧几何失效，按钮要收起来');
  renderer.endHistoryPage();
});

if (bad > 0) {
  console.error(`\nFAILED (${bad} tests failed)`);
  process.exit(1);
} else {
  console.log('\nALL PASS');
}
