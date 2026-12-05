import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'hana-runner-contract-'));
const testsDir = path.join(tempRoot, 'tests');
const scriptsDir = path.join(tempRoot, 'scripts');
const runnerPath = path.join(scriptsDir, 'run-all-tests.mjs');
const envRecordPath = path.join(tempRoot, 'env.json');
const markerPath = path.join(tempRoot, 'invalid-ran.marker');
const environmentTest = path.join(testsDir, '10_env-fixture.test.mjs');
const invalidGuardTest = path.join(testsDir, '00_invalid_guard.test.mjs');
const wholeSkipTest = path.join(testsDir, '20_skip-fixture_whole.test.mjs');
const partialSkipTest = path.join(testsDir, '21_skip-fixture_partial.test.mjs');
const budgetSpecialTest = path.join(testsDir, 'history_read_anchor_layout.test.mjs');
const budgetPlainTest = path.join(testsDir, '50_plain_budget.test.mjs');
const timerProbePath = path.join(tempRoot, 'timer-probe.mjs');
const budgetProbeEnvPath = path.join(tempRoot, 'budget-env.json');
const secretSentinels = {
  HANA_HOME: 'FAKE_HANA_HOME_DO_NOT_PRINT',
  HANA_TOKEN: 'FAKE_HANA_TOKEN_DO_NOT_PRINT',
  HANA_OWNER_TOKEN: 'FAKE_HANA_OWNER_TOKEN_DO_NOT_PRINT',
  AWS_SECRET_ACCESS_KEY: 'FAKE_CLOUD_SECRET_DO_NOT_PRINT',
  NODE_OPTIONS: '--trace-warnings',
};
const fixtureEnv = Object.fromEntries(
  Object.entries({
    PATH: process.env.PATH,
    JAVA_HOME: 'FAKE_JAVA_HOME_PATH',
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    COMSPEC: process.env.COMSPEC,
    PATHEXT: process.env.PATHEXT,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    TMPDIR: process.env.TMPDIR,
    ANDROID_HOME: 'FAKE_ANDROID_HOME_PATH',
    CHROME_PATH: 'FAKE_CHROME_PATH_WITH_SPACES/chrome.exe',
    HANA_SKIP_BROWSER_TESTS: '1',
    HANA_GATEWAY_LOG: 'must-not-be-inherited-from-parent',
    ...secretSentinels,
  }).filter(([, value]) => typeof value === 'string'),
);

function runRunner(args) {
  return spawnSync(process.execPath, [runnerPath, ...args], {
    cwd: tempRoot,
    env: fixtureEnv,
    encoding: 'utf8',
    timeout: 10_000,
  });
}

/** 用 --import 预加载计时器探针，只观测 runner 父进程的 setTimeout 调度值；不传给被测子进程。 */
function runRunnerWithTimerProbe(args, { mode = 'record', recordPath = path.join(tempRoot, 'timers.log') } = {}) {
  try {
    unlinkSync(recordPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return spawnSync(
    process.execPath,
    ['--import', pathToFileURL(timerProbePath).href, runnerPath, ...args],
    {
      cwd: tempRoot,
      env: { ...fixtureEnv, RUNNER_TIMER_PROBE: recordPath, RUNNER_TIMER_MODE: mode },
      encoding: 'utf8',
      timeout: 20_000,
    },
  );
}

function readTimerDelays(recordPath) {
  try {
    return readFileSync(recordPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => Number(line));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function outputOf(result) {
  return `${result.stdout || ''}\n${result.stderr || ''}`;
}

function removeKnownFiles() {
  for (const file of [runnerPath, environmentTest, invalidGuardTest, wholeSkipTest, partialSkipTest, budgetSpecialTest, budgetPlainTest, timerProbePath, budgetProbeEnvPath, envRecordPath, markerPath, path.join(tempRoot, 'timers.log'), path.join(tempRoot, 'timers-special.log'), path.join(tempRoot, 'timers-plain.log'), path.join(tempRoot, 'timers-override.log')]) {
    try {
      unlinkSync(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  for (const directory of [testsDir, scriptsDir, tempRoot]) {
    try {
      rmdirSync(directory);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

try {
  mkdirSync(testsDir, { recursive: true });
  mkdirSync(scriptsDir, { recursive: true });
  writeFileSync(
    runnerPath,
    readFileSync(path.join(repoRoot, 'scripts', 'run-all-tests.mjs'), 'utf8'),
  );
  writeFileSync(
    environmentTest,
    [
      "import { writeFileSync } from 'node:fs';",
      `const names = ${JSON.stringify([
        'PATH', 'JAVA_HOME', 'ANDROID_HOME', 'CHROME_PATH', 'HANA_SKIP_BROWSER_TESTS',
        'HANA_GATEWAY_LOG', 'HANA_HOME', 'HANA_TOKEN', 'HANA_OWNER_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'NODE_OPTIONS',
      ])};`,
      'const observed = Object.fromEntries(names.map((name) => [name, process.env[name] ?? null]));',
      `writeFileSync(${JSON.stringify(envRecordPath)}, JSON.stringify(observed));`,
      '',
    ].join('\n'),
  );
  writeFileSync(
    invalidGuardTest,
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(markerPath)}, 'ran');\n`,
  );
  writeFileSync(wholeSkipTest, "console.log('SKIP  fixture: entire file not run');\n");
  writeFileSync(
    partialSkipTest,
    "console.log('PASS  fixture: non-browser assertion ran');\nconsole.log('SKIP  fixture 浏览器场景：未运行');\n",
  );
  writeFileSync(
    budgetSpecialTest,
    "console.log('PASS  budget special ran');\n",
  );
  writeFileSync(
    budgetPlainTest,
    [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(budgetProbeEnvPath)}, String(process.env.RUNNER_TIMER_PROBE ?? 'absent'));`,
      "console.log('PASS  budget plain ran');",
    ].join('\n'),
  );
  writeFileSync(
    timerProbePath,
    [
      "import { appendFileSync } from 'node:fs';",
      "const record = process.env.RUNNER_TIMER_PROBE || '';",
      "const mode = process.env.RUNNER_TIMER_MODE || 'record';",
      'const original = globalThis.setTimeout;',
      'globalThis.setTimeout = function (fn, ms, ...rest) {',
      "  if (record && typeof ms === 'number') {",
      "    try { appendFileSync(record, String(ms) + '\\n'); } catch {}",
      '  }',
      "  const delay = mode === 'shorten' && (ms === 60_000 || ms === 180_000) ? 700 : ms;",
      '  return original.call(this, fn, delay, ...rest);',
      '};',
      '',
    ].join('\n'),
  );

  const environmentRun = runRunner(['--max-rss', '0', '--filter', 'env-fixture']);
  assert.equal(environmentRun.error, undefined, outputOf(environmentRun));
  assert.equal(environmentRun.status, 0, outputOf(environmentRun));
  const observed = JSON.parse(readFileSync(envRecordPath, 'utf8'));
  assert.ok(observed.PATH === fixtureEnv.PATH, 'runner must preserve PATH');
  assert.ok(observed.JAVA_HOME === fixtureEnv.JAVA_HOME, 'runner must preserve JAVA_HOME');
  assert.ok(observed.ANDROID_HOME === fixtureEnv.ANDROID_HOME, 'runner must preserve ANDROID_HOME');
  assert.ok(observed.CHROME_PATH === fixtureEnv.CHROME_PATH, 'runner must preserve CHROME_PATH');
  assert.ok(observed.HANA_SKIP_BROWSER_TESTS === '1', 'runner must preserve the explicit browser-skip switch');
  assert.ok(observed.HANA_GATEWAY_LOG === 'off', 'runner must set its own gateway-log control');
  for (const name of ['HANA_HOME', 'HANA_TOKEN', 'HANA_OWNER_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'NODE_OPTIONS']) {
    assert.ok(observed[name] === null, `child must not inherit ${name}`);
  }
  for (const value of Object.values(secretSentinels)) {
    assert.ok(!outputOf(environmentRun).includes(value), 'runner output must not print environment values');
  }

  const invalidArgs = [
    ['--timeout', 'NaN'],
    ['--timeout', 'Infinity'],
    ['--timeout', '0'],
    ['--timeout', '-1'],
    ['--timeout'],
    ['--mem', 'NaN'],
    ['--mem', '0'],
    ['--mem', '-1'],
    ['--mem', '1.5'],
    ['--mem'],
    ['--max-rss', 'NaN'],
    ['--max-rss', 'Infinity'],
    ['--max-rss', ''],
    ['--max-rss', '-1'],
    ['--max-rss'],
    ['--shard', '0/1'],
    ['--shard', '1/0'],
    ['--shard', '2/1'],
    ['--shard', '9007199254740992/9007199254740992'],
    ['--shard', ''],
    ['--shard'],
  ];
  for (const args of invalidArgs) {
    try {
      unlinkSync(markerPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const result = runRunner([...args, '--filter', 'invalid_guard']);
    assert.equal(result.error, undefined, `invalid args must fail promptly: ${args.join(' ')}`);
    assert.equal(result.status, 2, `invalid args must exit 2: ${args.join(' ')}`);
    assert.ok(!existsSync(markerPath), `invalid args must not start tests: ${args.join(' ')}`);
    for (const value of Object.values(secretSentinels)) {
      assert.ok(!outputOf(result).includes(value), 'runner output must not print environment values');
    }
  }

  const zeroRssRun = runRunner(['--max-rss', '0', '--filter', 'invalid_guard']);
  assert.equal(zeroRssRun.error, undefined, outputOf(zeroRssRun));
  assert.equal(zeroRssRun.status, 0, outputOf(zeroRssRun));
  assert.equal(readFileSync(markerPath, 'utf8'), 'ran', '--max-rss=0 must explicitly disable the RSS limit, not the test');

  /* 单文件预算：特殊文件默认 180s，普通仍 60s，显式 --timeout 永远覆盖（含显式 60）。 */
  const specialRecordPath = path.join(tempRoot, 'timers-special.log');
  const specialRun = runRunnerWithTimerProbe(
    ['--max-rss', '0', '--filter', 'history_read_anchor_layout'],
    { recordPath: specialRecordPath },
  );
  assert.equal(specialRun.error, undefined, outputOf(specialRun));
  assert.equal(specialRun.status, 0, outputOf(specialRun));
  const specialDelays = readTimerDelays(specialRecordPath);
  assert.ok(
    specialDelays.includes(180_000),
    `history_read_anchor_layout 默认应调度 180s，实际调度值 ${JSON.stringify(specialDelays)}`,
  );
  assert.ok(
    !specialDelays.includes(60_000),
    `history_read_anchor_layout 默认不应再调度 60s，实际调度值 ${JSON.stringify(specialDelays)}`,
  );
  assert.match(
    specialRun.stdout,
    /单文件预算.*history_read_anchor_layout\.test\.mjs.*180s/,
    `特殊预算应在开跑时有一行说明：${outputOf(specialRun)}`,
  );

  const plainRecordPath = path.join(tempRoot, 'timers-plain.log');
  const plainRun = runRunnerWithTimerProbe(
    ['--max-rss', '0', '--filter', '50_plain_budget'],
    { recordPath: plainRecordPath },
  );
  assert.equal(plainRun.error, undefined, outputOf(plainRun));
  assert.equal(plainRun.status, 0, outputOf(plainRun));
  const plainDelays = readTimerDelays(plainRecordPath);
  assert.ok(
    plainDelays.includes(60_000),
    `普通文件默认应调度 60s，实际调度值 ${JSON.stringify(plainDelays)}`,
  );
  assert.ok(
    !plainDelays.includes(180_000),
    `普通文件不应调度 180s，实际调度值 ${JSON.stringify(plainDelays)}`,
  );
  assert.equal(
    readFileSync(budgetProbeEnvPath, 'utf8'),
    'absent',
    '计时器探针的环境变量不得传给被测子进程（不扩大 runner 环境白名单）',
  );

  const overrideRecordPath = path.join(tempRoot, 'timers-override.log');
  const overrideSpecialRun = runRunnerWithTimerProbe(
    ['--timeout', '60', '--max-rss', '0', '--filter', 'history_read_anchor_layout'],
    { recordPath: overrideRecordPath },
  );
  assert.equal(overrideSpecialRun.error, undefined, outputOf(overrideSpecialRun));
  assert.equal(overrideSpecialRun.status, 0, outputOf(overrideSpecialRun));
  const overrideDelays = readTimerDelays(overrideRecordPath);
  assert.ok(
    overrideDelays.includes(60_000),
    `显式 --timeout 60 必须覆盖单文件 180s，实际调度值 ${JSON.stringify(overrideDelays)}`,
  );
  assert.ok(
    !overrideDelays.includes(180_000),
    `显式 --timeout 60 下不应调度 180s，实际调度值 ${JSON.stringify(overrideDelays)}`,
  );
  assert.doesNotMatch(
    overrideSpecialRun.stdout,
    /单文件预算/,
    '显式 --timeout 生效时不应再打印按文件名覆盖的预算说明',
  );

  /* TIMEOUT 日志必须用实际生效预算：用探针把 60/180s 计时器缩短到 700ms，不实际等待。 */
  writeFileSync(budgetSpecialTest, 'while (true) {}\n');
  const specialTimeoutStart = Date.now();
  const specialTimeoutRun = runRunnerWithTimerProbe(
    ['--max-rss', '0', '--filter', 'history_read_anchor_layout'],
    { mode: 'shorten' },
  );
  const specialTimeoutElapsed = Date.now() - specialTimeoutStart;
  assert.equal(specialTimeoutRun.error, undefined, outputOf(specialTimeoutRun));
  assert.equal(specialTimeoutRun.status, 1, outputOf(specialTimeoutRun));
  assert.match(specialTimeoutRun.stdout, /TIMEOUT\s+.*history_read_anchor_layout\.test\.mjs\s+\(180s\)/, outputOf(specialTimeoutRun));
  assert.match(specialTimeoutRun.stdout, /超时\s+180/, `失败原因必须写实际预算：${outputOf(specialTimeoutRun)}`);
  assert.ok(specialTimeoutElapsed < 15_000, `缩短计时器的超时验证不应真的等 180s，实际 ${specialTimeoutElapsed}ms`);

  writeFileSync(budgetPlainTest, 'while (true) {}\n');
  const plainTimeoutRun = runRunnerWithTimerProbe(
    ['--max-rss', '0', '--filter', '50_plain_budget'],
    { mode: 'shorten' },
  );
  assert.equal(plainTimeoutRun.error, undefined, outputOf(plainTimeoutRun));
  assert.equal(plainTimeoutRun.status, 1, outputOf(plainTimeoutRun));
  assert.match(plainTimeoutRun.stdout, /TIMEOUT\s+.*50_plain_budget\.test\.mjs\s+\(60s\)/, outputOf(plainTimeoutRun));
  assert.match(plainTimeoutRun.stdout, /超时\s+60/, `普通文件超时原因应写 60s：${outputOf(plainTimeoutRun)}`);

  const skipRun = runRunner(['--max-rss', '0', '--filter', 'skip-fixture']);
  assert.equal(skipRun.error, undefined, outputOf(skipRun));
  assert.equal(skipRun.status, 0, outputOf(skipRun));
  assert.match(skipRun.stdout, /SKIP\s+20_skip-fixture_whole\.test\.mjs.*整文件/, outputOf(skipRun));
  assert.match(skipRun.stdout, /PARTIAL\s+21_skip-fixture_partial\.test\.mjs.*部分跳过/, outputOf(skipRun));
  assert.match(skipRun.stdout, /浏览器场景：未运行/, outputOf(skipRun));
  assert.match(skipRun.stdout, /部分跳过.*未执行|相关覆盖未验证/, outputOf(skipRun));
  assert.doesNotMatch(skipRun.stdout, /全覆盖|全部覆盖/, '跳过浏览器场景不能显示成全覆盖');

  console.log('PASS  环境白名单、数值参数拒绝、max-rss=0 和整文件/部分 SKIP 契约');
  console.log('PASS  单文件预算：特殊文件默认 180s、普通默认 60s、显式 --timeout 覆盖、TIMEOUT 用实际预算');
} finally {
  removeKnownFiles();
}
