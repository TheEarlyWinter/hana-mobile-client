/* 回合盯梢的样本顺序（P1-08A）：真 JVM 决策表 + 源码结构断言
 *
 * 手册把 08A 记成「轮询乱序造出过期 idle」，静态读下来机制不是「乱序」两个字能说完的，
 * 但结论成立，而且比手册描述的更具体：
 *
 *   - scheduleTurnWatchTick 是「先排下一拍、再发这一拍请求」，不是「请求回来再排下一拍」；
 *   - TURN_WATCH_MAX_INFLIGHT = 2，连接和读取各有 4s 超时，最坏 8s > 5s 间隔；
 *   - 于是慢的那拍会和下一拍并发。慢拍带的快照来自 8 秒前，晚到之后遇到的
 *     turnWatchSawBusy 已经被快的那拍置位——一个 8 秒前的 idle 被当成「刚跑完」，
 *     直接弹出一条假完成通知并 disarm。
 *
 * 已有的 round 只在 arm / disarm 时变，同一轮内的乱序它挡不住。修法是给每次请求
 * 打一个单调序号，只认比已处理样本更新的一拍。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const JAVA_SRC = fileURLToPath(new URL('../android/src/com/hanamobile/app/MainActivity.java', import.meta.url));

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

const java = fs.readFileSync(JAVA_SRC, 'utf8');

function extractMethod(source, signature) {
  const at = source.indexOf(signature);
  if (at < 0) return null;
  const braceAt = source.indexOf('{', at);
  if (braceAt < 0) return null;
  let depth = 0;
  for (let i = braceAt; i < source.length; i += 1) {
    const c = source[i];
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(at, i + 1);
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 一、真 JVM：采样采纳的决策表                                          */
/* ------------------------------------------------------------------ */

const gate = extractMethod(
  java,
  'static boolean shouldApplyTurnSample(int round, int currentRound, int seq, int appliedSeq, boolean hasSession)',
);

if (!gate) {
  console.log('FAIL  没在 MainActivity.java 里找到 shouldApplyTurnSample');
  process.exitCode = 1;
} else {
  const idleGate = extractMethod(java, 'static int turnIdleAction(boolean sawBusy, boolean explicit)');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hana-sample-order-'));
  const srcFile = path.join(tmp, 'SampleProbe.java');
  fs.writeFileSync(srcFile, [
    'public final class SampleProbe {',
    gate,
    idleGate || '',
    '',
    '  public static void main(String[] args) {',
    '    if ("idle".equals(args[0])) {',
    '      System.out.println(turnIdleAction(Boolean.parseBoolean(args[1]), Boolean.parseBoolean(args[2])));',
    '      return;',
    '    }',
    '    boolean ok = shouldApplyTurnSample(',
    '        Integer.parseInt(args[0]), Integer.parseInt(args[1]),',
    '        Integer.parseInt(args[2]), Integer.parseInt(args[3]),',
    '        Boolean.parseBoolean(args[4]));',
    '    System.out.println(ok ? "true" : "false");',
    '  }',
    '}',
    '',
  ].join('\n'), 'utf8');

  let compiled = true;
  try {
    execFileSync('javac', ['--release', '17', '-encoding', 'UTF-8', '-d', tmp, srcFile], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120000,
    });
  } catch (err) {
    compiled = false;
    const detail = String(err.stderr || err.stdout || err.message || err);
    console.log('FAIL  决策函数编译不过（javac）');
    console.log(detail.split('\n').slice(0, 10).map((l) => '      ' + l).join('\n'));
  }

  if (compiled) {
    const apply = (round, currentRound, seq, appliedSeq, hasSession) =>
      execFileSync('java', [
        '-cp', tmp, 'SampleProbe',
        String(round), String(currentRound), String(seq), String(appliedSeq), String(hasSession),
      ], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] }).trim() === 'true';

    const idleAction = (sawBusy, explicit) => Number(execFileSync('java', [
      '-cp', tmp, 'SampleProbe', 'idle', String(sawBusy), String(explicit),
    ], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] }).trim());

    t('同一轮内、序号比已处理的新：采纳', () => {
      assert.equal(apply(3, 3, 5, 4, true), true);
      assert.equal(apply(3, 3, 1, 0, true), true, '首拍（applied=0）也要采纳');
    });

    t('序号不比已处理的新：丢弃（这就是晚到的旧快照）', () => {
      assert.equal(apply(3, 3, 4, 5, false === false ? true : true), false, 'seq < applied');
      assert.equal(apply(3, 3, 5, 5, true), false, 'seq == applied（同一拍重复投递）');
    });

    t('代次不对：丢弃（arm / disarm 之后迟到的整轮回执）', () => {
      assert.equal(apply(2, 3, 99, 1, true), false);
      assert.equal(apply(4, 3, 99, 1, true), false);
    });

    t('没有会话：丢弃（已 disarm，不能拿它去弹通知）', () => {
      assert.equal(apply(3, 3, 99, 1, false), false);
    });

    t('复现 08A：慢拍（旧 idle）在快拍（busy）之后到达时不会误报完成', () => {
      // 回放顺序：seq=2 的 busy 先回来，seq=1 的 idle 后回来。
      const round = 7;
      let applied = 0;
      let sawBusy = false;
      let notified = false;

      const deliver = (seq, busy) => {
        if (!apply(round, round, seq, applied, true)) return; // 被顺序门挡掉
        applied = seq;
        if (busy === null) return;
        if (busy) {
          sawBusy = true;
          return;
        }
        if (!sawBusy) return;
        notified = true;
      };

      deliver(2, true); // 快的一拍：看见在跑
      assert.equal(sawBusy, true);
      deliver(1, false); // 慢的一拍：8 秒前的 idle，晚到
      assert.equal(notified, false, '旧 idle 不能触发完成通知');
      assert.equal(applied, 2, '水位应停在 2，不被旧样本回退');

      // 真正的完成仍然要能报
      deliver(3, false);
      assert.equal(notified, true, '新样本的 idle 应当报完成');
    });

    t('空样本也推进水位：它证明那个时刻之前的状态已经知道', () => {
      const round = 7;
      let applied = 0;
      applied = apply(round, round, 1, applied, true) ? 1 : applied;
      // seq=1 没问出来（null），水位仍是 1
      assert.equal(apply(round, round, 2, applied, true), true, '下一拍照常采纳');
      assert.equal(apply(round, round, 1, applied, true), false, '更早的一拍仍然被挡');
    });

    /* ------------- 三步串联（R2：busy → 推断空闲 → 明确终态） ------------- */

    t('三步：先 busy，推断空闲不通知也不停，明确终态随后到只通知一次', () => {
      // 模拟壳里那三个字段：sawBusy / 已通知次数 / 是否还在盯
      let sawBusy = false;
      let notifications = 0;
      let watching = true;

      // 第 1 步：一拍 busy。之前的「不忙」样本不该动任何东西。
      assert.equal(idleAction(false, false), 0, '没见过在跑之前，不忙样本一律不动');
      assert.equal(idleAction(false, true), 0, '哪怕是明确终态，没见过忙也不算这一轮完成');
      sawBusy = true;                       // 壳里就是这一句
      assert.equal(watching, true);

      // 第 2 步：分段后静默 60 秒 → 网关回 explicit:false
      const idle = idleAction(sawBusy, false);
      assert.equal(idle, 1, '推断空闲应是「继续盯、不通知」');
      if (idle === 1) { /* 壳：只记一条日志，不通知、不收 */ }
      assert.equal(notifications, 0, '推断空闲不能发通知');
      assert.equal(watching, true, '推断空闲不能停掉轮询——否则手机在后台时真终态到了已经没人看');

      // 第 3 步：真终态随后到 → 通知一次并收掉
      const done = idleAction(sawBusy, true);
      assert.equal(done, 2, '明确终态应是「通知并收掉」');
      if (done === 2) { notifications += 1; watching = false; }
      assert.equal(notifications, 1, '明确终态只通知一次');
      assert.equal(watching, false, '通知之后不再继续轮询');

      // 第 4 步：决策函数本身不防重，防重靠 disarm 之后的 round 守卫
      assert.equal(idleAction(sawBusy, true), 2, '再问一次仍答「通知」，多来一发的防线在 round');
    });

    t('整轮都没收到明确终态：一直不通知（只能等 10 分钟上限自然收掉）', () => {
      const sawBusy = true;
      for (let i = 0; i < 5; i += 1) {
        assert.equal(idleAction(sawBusy, false), 1, '每一拍推断空闲都只是继续盯');
      }
    });
  }
}

/* ------------------------------------------------------------------ */
/* 二、源码结构：序号分配在请求之前，门在状态更新之前                     */
/* ------------------------------------------------------------------ */

const pollBody = extractMethod(java, 'private void pollTurnState(int round, String session, String path, String title)');
const sampleBody = extractMethod(java, 'private void onTurnStateSample(int round, int seq, TurnSample sample, String title)');
const armBody = extractMethod(java, 'private void armTurnWatch(JSONObject msg)');
const disarmBody = extractMethod(java, 'private void disarmTurnWatch(String reason)');

t('字段与重置都在位', () => {
  assert.match(java, /private int turnWatchSampleSeq;/, '缺 turnWatchSampleSeq 字段');
  assert.match(java, /private int turnWatchAppliedSeq;/, '缺 turnWatchAppliedSeq 字段');
  assert.ok(armBody, '没找到 armTurnWatch');
  assert.match(armBody, /turnWatchSampleSeq = 0;/, 'arm 应重置发号器');
  assert.match(armBody, /turnWatchAppliedSeq = 0;/, 'arm 应重置水位');
  assert.ok(disarmBody, '没找到 disarmTurnWatch');
  assert.match(disarmBody, /turnWatchAppliedSeq = 0;/, 'disarm 也应清水位');
});

t('序号在请求发出之前分配（在主线程，先于 execute）', () => {
  assert.ok(pollBody, '没找到 pollTurnState');
  const seqAt = pollBody.indexOf('++turnWatchSampleSeq');
  const execAt = pollBody.indexOf('turnWatchExecutor.execute');
  assert.ok(seqAt >= 0, 'pollTurnState 里应分配序号');
  assert.ok(execAt >= 0, 'pollTurnState 里应提交后台请求');
  assert.ok(seqAt < execAt, '序号必须先于请求提交，否则「序号大」不再等于「快照新」');
  assert.match(pollBody, /final int seq = \+\+turnWatchSampleSeq;/, '应声明为 final 供 lambda 捕获');
});

t('回执把序号一路带到落点', () => {
  assert.ok(pollBody, '没找到 pollTurnState');
  assert.match(pollBody, /onTurnStateSample\(round, seq, sample, title\)/, '投递时应带上 seq');
  assert.ok(sampleBody, '没找到 onTurnStateSample');
  assert.match(
    sampleBody,
    /if \(!shouldApplyTurnSample\(round, turnWatchRound, seq, turnWatchAppliedSeq, turnWatchSession != null\)\) return;/,
    '落点必须先过顺序门',
  );
});

t('水位推进发生在 busy 判空之前', () => {
  assert.ok(sampleBody, '没找到 onTurnStateSample');
  const appliedAt = sampleBody.indexOf('turnWatchAppliedSeq = seq;');
  const nullAt = sampleBody.indexOf('sample.busy == null');
  assert.ok(appliedAt >= 0, '应推进水位');
  assert.ok(nullAt >= 0, '应有「没问出来」分支');
  assert.ok(appliedAt < nullAt, '空样本也要推进水位，否则更旧的样本仍能被采纳');
});

t('「看见过在跑」的闩锁还在（08A 的另一半成因）', () => {
  assert.ok(sampleBody, '没找到 onTurnStateSample');
  assert.match(sampleBody, /if \(sample\.busy\) \{[\s\S]*?turnWatchSawBusy = true;/, '见忙要置闩锁');
  assert.match(sampleBody, /if \(action == 0\) return;/, '没见过忙就不算完成');
});

t('推断空闲不发完成通知（P1-08B）', () => {
  assert.ok(sampleBody, '没找到 onTurnStateSample');
  assert.match(sampleBody, /turnIdleAction\(turnWatchSawBusy, sample\.explicit\)/, '不忙样本要过决策函数');
  const inferredAt = sampleBody.indexOf('if (action == 1)');
  const notifyAt = sampleBody.indexOf('showTurnNotification(');
  assert.ok(inferredAt > 0 && notifyAt > inferredAt, '推断分支要在发通知之前，并且自己 return');
  const inferredPart = sampleBody.slice(inferredAt, notifyAt);
  assert.doesNotMatch(inferredPart, /showTurnNotification\(|announceTurnDone\(/, '推断空闲不能发完成通知');
});

t('推断空闲不收掉盯梢（R2 闭环）', () => {
  assert.ok(sampleBody, '没找到 onTurnStateSample');
  const inferredAt = sampleBody.indexOf('if (action == 1)');
  // 推断分支的边界取到成功分支的第一句，不能切到 showTurnNotification：
  // 中间那句 disarmTurnWatch("turn finished") 本来就是明确终态该做的事。
  const successAt = sampleBody.indexOf('String session = turnWatchSession');
  assert.ok(inferredAt > 0 && successAt > inferredAt, '推断分支应在成功分支之前');
  const inferredPart = sampleBody.slice(inferredAt, successAt);
  assert.doesNotMatch(
    inferredPart,
    /disarmTurnWatch\(/,
    '推断空闲不能 disarm：手机在后台时原生一停，真终态到达就没人看了',
  );
});

/* ------------------ 三步串联的重复块已移到上面的 if (compiled) 里 ------------------ */

if (bad > 0) {
  console.log(`\n${bad} 条失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
