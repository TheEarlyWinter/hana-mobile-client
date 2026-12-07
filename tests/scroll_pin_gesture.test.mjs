/* 手势意图接管滚动（P1-05）
 *
 * 复现的是一条纯时序问题：流式内容每 ~75ms 贴一次底，pinNow 每次都把 lastTop 重置到
 * 新底部。用户每步只上滑 2px 时，这个位移同时落在方向判定的「严格小于 DRIFT」之外和
 * 程序回声容差的「<= DRIFT」之内，整段手势攒不出位移——一帧都逃不掉，每批字一到就被
 * 拽回底部。
 *
 * 修法不是把 DRIFT 调大（那会把真的抖动也当成滚动），而是承认「手势本身」就是意图：
 * touchmove / wheel 的粒度比 scroll 高，方向明确时立刻暂停跟随，不等下一次 scroll。
 *
 * 另一半是粘性：上滑 10px 之后位置仍在 160px 阈值内，纯几何的 nearBottom() 会立刻把
 * 意图改回 true。脱钩之后只有「用户自己向下滚到底」或显式 pin() 才能恢复。
 */

import assert from 'node:assert/strict';
import { createScrollPin } from '../web/scroll-pin.js';

let bad = 0;
function t(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    bad += 1;
    console.log(`FAIL  ${name}\n      ${err.message}`);
  }
}

/** 假滚动容器：几何由测试摆，事件可以手动派发。 */
function makeBox({ scrollHeight = 3000, clientHeight = 600, scrollTop = 0 } = {}) {
  const listeners = [];
  const box = {
    scrollHeight,
    clientHeight,
    scrollTop,
    addEventListener(type, fn) {
      listeners.push({ type, fn });
    },
    removeEventListener(type, fn) {
      const i = listeners.findIndex((l) => l.type === type && l.fn === fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    emit(type, evt = {}) {
      for (const l of [...listeners]) if (l.type === type) l.fn(evt);
    },
    /** 模拟浏览器跟随手指：先改位置再抛 scroll。 */
    userScrollTo(top) {
      box.scrollTop = top;
      box.emit('scroll', { type: 'scroll' });
    },
    touchStart(y) {
      box.emit('touchstart', { touches: [{ clientY: y }] });
    },
    touchMove(y) {
      box.emit('touchmove', { touches: [{ clientY: y }] });
    },
    touchEnd() {
      box.emit('touchend', { touches: [] });
    },
    wheel(deltaY) {
      box.emit('wheel', { deltaY });
    },
    growTo(height) {
      box.scrollHeight = height;
    },
  };
  return box;
}

t('连续 2px 慢滑：手势累计到阈值就脱钩，随后流式内容不再把人拽回底部', () => {
  const box = makeBox({ scrollHeight: 3000, clientHeight: 600, scrollTop: 2400 });
  const pin = createScrollPin({ element: box, threshold: 160 });
  pin.attach();

  box.touchStart(500);
  for (let i = 1; i <= 5; i += 1) {
    // 每步只挪 2px：旧代码里这个位移既不够触发方向判定，又正好落进回声容差
    box.scrollTop = 2400 - i * 2;
    box.touchMove(500 + i * 2);
    box.emit('scroll', { type: 'scroll' });
  }

  assert.equal(pin.isPinned(), false, '慢速上滑必须脱钩');
  const before = box.scrollTop;
  pin.follow();
  assert.equal(box.scrollTop, before, '脱钩之后新内容不能把人拽回底部');
});

t('轻滑（累计不到阈值）不脱钩：手抖和亚像素舍入不该被当成「要看历史」', () => {
  const box = makeBox({ scrollHeight: 3000, clientHeight: 600, scrollTop: 2400 });
  const pin = createScrollPin({ element: box, threshold: 160 });
  pin.attach();

  box.touchStart(500);
  box.touchMove(501);
  box.touchMove(503);
  assert.equal(pin.isPinned(), true, '累计 3px 还不该脱钩');
});

t('来回抹动清零：向上 4px 再向下 4px 反复，不累计成脱钩', () => {
  const box = makeBox({ scrollHeight: 3000, clientHeight: 600, scrollTop: 2400 });
  const pin = createScrollPin({ element: box, threshold: 160 });
  pin.attach();

  box.touchStart(500);
  for (let i = 0; i < 5; i += 1) {
    box.touchMove(504); // 向下 4px（反向）
    box.touchMove(500); // 回到起点
  }
  assert.equal(pin.isPinned(), true, '反复抹动不是「要看历史」');
});

t('粘性：脱钩之后内容变高，不能因为位置又落回阈值内就恢复跟随', () => {
  const box = makeBox({ scrollHeight: 3000, clientHeight: 600, scrollTop: 2400 });
  const pin = createScrollPin({ element: box, threshold: 160 });
  pin.attach();

  box.touchStart(500);
  for (let i = 1; i <= 5; i += 1) box.touchMove(500 + i * 2);
  assert.equal(pin.isPinned(), false);

  // 位置只上移了 10px，仍在 160px 阈值内；这时来一批新内容把列表撑高
  box.growTo(3100);
  box.emit('scroll', { type: 'scroll' });
  assert.equal(pin.isPinned(), false, '内容撑高不该把已经脱钩的用户挂回去');
});

t('手指按在内容上时就不该继续拽：不等 6px 阈值', () => {
  // 真机现象：思考过程中慢慢下拉，屏幕被来回拉扯。
  // 根因不在脱钩判定本身，而在它之前那段窗口：慢慢拖 6px 要上百毫秒，
  // 中间流式内容每 ~75ms 到一批，pinNow 每次都把人拽回底部。
  // 手指已经按在内容上了，这本身就是「我要接管滚动」的信号。
  const box = makeBox({ scrollHeight: 3000, clientHeight: 600, scrollTop: 2400 });
  const pin = createScrollPin({ element: box, threshold: 160 });
  pin.attach();

  box.touchStart(500);
  box.touchMove(502); // 只挪 2px：没到脱钩阈值，但手指确实在接管
  const before = box.scrollTop;

  box.growTo(3100);
  pin.follow();

  assert.equal(box.scrollTop, before, '手指按着的时候不该把内容拽回底部');
});

t('程序化滚底的迟到回声不能撤销刚成立的手势脱钩', () => {
  // 真机现象：思考过程中一路慢慢下拉，屏幕被反复拽回去。
  // 时序是 pinNow() 先同步写 scrollTop、浏览器隔一拍才抛 scroll；
  // 用户在这中间把手势攒够阈值脱了钩，迟到的回声却被当成「自己滚回底部」，
  // 脱钩立刻被撤销，下一批字一到又拽回去——手感和来回拉扯一样。
  const box = makeBox({ scrollHeight: 3000, clientHeight: 600, scrollTop: 2400 });
  const pin = createScrollPin({ element: box, threshold: 160 });
  pin.attach();

  // 流式内容长高，follow 同步把位置写到新底部（这一帧还没抛 scroll）
  box.growTo(3100);
  pin.follow();

  // 用户在回声到达之前就把手势攒够了
  box.touchStart(500);
  box.touchMove(506);
  assert.equal(pin.isPinned(), false, '累计 6px 应该脱钩');

  // 迟到的程序化滚底回声
  box.emit('scroll', { type: 'scroll' });

  assert.equal(pin.isPinned(), false, '回声不该把用户的脱钩撤销');
});

t('用户自己向下滚回底部，恢复跟随', () => {
  const box = makeBox({ scrollHeight: 3000, clientHeight: 600, scrollTop: 2400 });
  const pin = createScrollPin({ element: box, threshold: 160 });
  pin.attach();

  box.touchStart(500);
  for (let i = 1; i <= 5; i += 1) box.touchMove(500 + i * 2);
  assert.equal(pin.isPinned(), false);

  box.userScrollTo(2350); // 继续往上，不恢复
  assert.equal(pin.isPinned(), false);

  box.userScrollTo(3000); // 一路滚到底
  assert.equal(pin.isPinned(), true, '自己回到底部就该重新跟随');

  box.touchEnd();
  pin.follow();
  assert.equal(box.scrollTop, 3000);
});

t('显式回底（点回底按钮 / 自己发消息）清掉脱钩标记', () => {
  const box = makeBox({ scrollHeight: 3000, clientHeight: 600, scrollTop: 2400 });
  const pin = createScrollPin({ element: box, threshold: 160 });
  pin.attach();

  box.touchStart(500);
  for (let i = 1; i <= 5; i += 1) box.touchMove(500 + i * 2);
  assert.equal(pin.isPinned(), false);

  pin.pin();
  assert.equal(pin.isPinned(), true);

  // 之后的正常滚动不该立刻又脱钩（标记已清）
  box.userScrollTo(3000);
  assert.equal(pin.isPinned(), true);
});

t('滚轮向上也算手势意图', () => {
  const box = makeBox({ scrollHeight: 3000, clientHeight: 600, scrollTop: 2400 });
  const pin = createScrollPin({ element: box, threshold: 160 });
  pin.attach();

  box.wheel(-120);
  assert.equal(pin.isPinned(), false, '向上滚轮应脱钩');
});

t('键盘收起（布局收缩）不是手势：位置被夹回也不脱钩', () => {
  const box = makeBox({ scrollHeight: 3000, clientHeight: 300, scrollTop: 2700 });
  const pin = createScrollPin({ element: box, threshold: 160 });
  pin.attach();

  // 键盘收起：可视区域变大，最大可滚位置变小，浏览器把位置夹回新的底
  box.clientHeight = 600;
  box.scrollTop = 2400;
  box.emit('scroll', { type: 'scroll' });

  assert.equal(pin.isPinned(), true, '布局收缩不能被当成「用户要看历史」');
});

t('reset 清掉手势状态：切会话之后旧手势不延续', () => {
  const box = makeBox({ scrollHeight: 3000, clientHeight: 600, scrollTop: 2400 });
  const pin = createScrollPin({ element: box, threshold: 160 });
  pin.attach();

  box.touchStart(500);
  for (let i = 1; i <= 5; i += 1) box.touchMove(500 + i * 2);
  assert.equal(pin.isPinned(), false);

  pin.reset();
  assert.equal(pin.isPinned(), true, 'reset 后应回到「贴着底」');

  box.scrollTop = 3000;
  box.emit('scroll', { type: 'scroll' });
  assert.equal(pin.isPinned(), true);
});

t('多指触摸不参与方向判定（双指缩放不该让聊天脱钩）', () => {
  const box = makeBox({ scrollHeight: 3000, clientHeight: 600, scrollTop: 2400 });
  const pin = createScrollPin({ element: box, threshold: 160 });
  pin.attach();

  box.emit('touchstart', { touches: [{ clientY: 500 }, { clientY: 600 }] });
  box.emit('touchmove', { touches: [{ clientY: 520 }, { clientY: 640 }] });
  assert.equal(pin.isPinned(), true);
});

if (bad > 0) {
  console.log(`\n${bad} 条失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
