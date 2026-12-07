/* 会话 → 连接 回收索引（P0-02 的纯逻辑部分）
 *
 * 网关的 WS 隧道握手后是纯字节中继，会话作废时没人通知它。这个索引就是那个通知面：
 * 撤销一个会话，精确收掉它名下的连接，别人的一条不动。
 *
 * 只测清理不变量，不构造任何跨站/凭据传送的场景。
 */

import assert from 'node:assert/strict';
import { createSessionConnectionRegistry } from '../gateway/session-connections.mjs';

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

t('撤销只收对应会话：另一条会话的连接一条不动', () => {
  const reg = createSessionConnectionRegistry();
  const closed = [];
  reg.add('key-a', () => closed.push('a1'));
  reg.add('key-a', () => closed.push('a2'));
  reg.add('key-b', () => closed.push('b1'));

  assert.equal(reg.countFor('key-a'), 2);
  assert.equal(reg.countFor('key-b'), 1);
  assert.equal(reg.size(), 3);

  assert.equal(reg.revoke('key-a'), 2);
  assert.deepEqual(closed, ['a1', 'a2']);
  assert.equal(reg.countFor('key-a'), 0);
  assert.equal(reg.countFor('key-b'), 1, 'B 会话的连接不能被 A 的撤销带走');
  assert.equal(reg.size(), 1);
});

t('重复撤销返回 0，不会把同一条连接关两次', () => {
  const reg = createSessionConnectionRegistry();
  let count = 0;
  reg.add('k', () => {
    count += 1;
  });
  assert.equal(reg.revoke('k'), 1);
  assert.equal(reg.revoke('k'), 0);
  assert.equal(reg.revoke('k'), 0);
  assert.equal(count, 1);
});

t('自然断开（注销）之后，撤销不会再碰它', () => {
  const reg = createSessionConnectionRegistry();
  const closed = [];
  const release = reg.add('k', () => closed.push('closed'));
  release();
  assert.equal(reg.countFor('k'), 0);
  assert.equal(reg.revoke('k'), 0);
  assert.deepEqual(closed, [], '已经自然结束的连接不该被撤销再关一次');
});

t('注销函数可重复调用，删到空时把会话键一起摘掉', () => {
  const reg = createSessionConnectionRegistry();
  let count = 0;
  const a = reg.add('k', () => {
    count += 1;
  });
  const b = reg.add('k', () => {
    count += 1;
  });
  a();
  a();
  b();
  b();
  assert.equal(reg.countFor('k'), 0);
  assert.equal(reg.revoke('k'), 0);
  assert.equal(count, 0);
});

t('同一条 close 重复登记只留一份，撤销不会双重关闭', () => {
  const reg = createSessionConnectionRegistry();
  let count = 0;
  const close = () => {
    count += 1;
  };
  reg.add('k', close);
  reg.add('k', close);
  assert.equal(reg.countFor('k'), 1);
  assert.equal(reg.revoke('k'), 1);
  assert.equal(count, 1);
});

t('单条 close 抛异常不影响同一会话里的其它连接', () => {
  const reg = createSessionConnectionRegistry();
  const closed = [];
  reg.add('k', () => {
    throw new Error('boom');
  });
  reg.add('k', () => closed.push('second'));
  reg.add('k', () => closed.push('third'));
  assert.equal(reg.revoke('k'), 3);
  assert.deepEqual(closed, ['second', 'third']);
  assert.equal(reg.countFor('k'), 0, '异常之后索引也要清干净');
});

t('close 回调里回头撤销/登记不会卡死或漏关', () => {
  const reg = createSessionConnectionRegistry();
  const order = [];
  reg.add('k', () => {
    order.push('first');
    // 收尾路径可能顺手再调一次撤销或登记一条新连接
    reg.revoke('k');
    reg.add('k', () => order.push('late'));
  });
  reg.add('k', () => order.push('second'));
  assert.equal(reg.revoke('k'), 2);
  assert.deepEqual(order, ['first', 'second']);
  // 回调里新登记的那条属于下一轮，不能被这次撤销顺手带走
  assert.equal(reg.countFor('k'), 1);
});

t('空会话标识、非函数 close 一律忽略（不静默登记出一个孤儿）', () => {
  const reg = createSessionConnectionRegistry();
  const release = reg.add('', () => {});
  release();
  reg.add('k', null);
  reg.add(null, () => {});
  assert.equal(reg.size(), 0);
  assert.equal(reg.revoke(''), 0);
  assert.equal(reg.revoke(null), 0);
  assert.equal(reg.revoke('k'), 0);
});

if (bad > 0) {
  console.log(`\n${bad} 条失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
