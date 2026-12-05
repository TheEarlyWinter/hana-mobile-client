/* tests/diagnostics.test.mjs — C2 诊断快照（web/diagnostics.js）
 *
 * 这个模块的价值全在「限制了记什么」。所以测试重点不是渲染，而是三条约束：
 *   1. 只记类型与形状，不记内容；
 *   2. 路径必须去掉 query（sessionId、本机绝对路径都在里面）；
 *   3. 缓冲有上限，且只活在内存里。
 *
 * 时钟注入固定值，时间格式化因此可断言。
 */

import assert from 'node:assert/strict';
import {
  sanitizePath,
  classifyFailure,
  createDiagnostics,
  formatClock,
  formatDiagnostics,
  foldAdjacentEvents,
} from '../web/diagnostics.js';

let passed = 0;
function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`PASS  ${name}`);
    return;
  }
  console.error(`FAIL  ${name}`);
  if (detail !== undefined) console.error('      ' + detail);
  process.exitCode = 1;
}

/* --------------------------- sanitizePath --------------------------- */

check('查询参数被裁掉', sanitizePath('/api/sessions/messages?sessionId=sess_1&limit=50') === '/api/sessions/messages');
check('fragment 被裁掉', sanitizePath('/api/x#frag') === '/api/x');
check('问号后的本机路径不外泄',
  !sanitizePath('/api/sessions/messages?path=C%3A%5CUsers%5CWIT').includes('Users'));
check('不带查询的原样返回', sanitizePath('/api/sessions') === '/api/sessions');
check('空值给占位符', sanitizePath('') === '(unknown)' && sanitizePath(null) === '(unknown)');
check('非字符串给占位符', sanitizePath(42) === '(unknown)' && sanitizePath({}) === '(unknown)');
check('只有查询串时不返回空', sanitizePath('?a=1') === '(unknown)');

/* -------------------------- classifyFailure ------------------------- */

check('code=timeout 归超时', classifyFailure({ code: 'timeout' }) === 'timeout');
check('有 status 归 HTTP 错误', classifyFailure({ status: 500 }) === 'http');
check('都没有归连不上', classifyFailure({}) === 'network');
check('status=0 不算 HTTP', classifyFailure({ status: 0 }) === 'network');
check('超时优先于 status', classifyFailure({ code: 'timeout', status: 504 }) === 'timeout');

/* ------------------------ 收集与环形缓冲 ------------------------ */

const T0 = new Date(2026, 10, 12, 16, 30, 5).getTime();
let clock = T0;
const diag = createDiagnostics({ maxEvents: 3, maxFailures: 2, now: () => clock });

diag.recordEvent('assistant_delta');
clock += 1000;
diag.recordEvent('assistant_done');
diag.recordEvent('');
diag.recordEvent(null);
diag.recordEvent(123);
clock += 1000;
diag.recordEvent('session_idle');
diag.recordEvent('casual_push');
diag.recordEvent('overflow_one');

const evs = diag.snapshot().events;
check('只收非空字符串事件（3 个空值被丢）', evs.length === 3, JSON.stringify(evs));
check('环形缓冲保留最新 3 条', evs[evs.length - 1].type === 'overflow_one', JSON.stringify(evs.map((e) => e.type)));
check('事件带时间戳', evs[evs.length - 1].at === T0 + 2000);
check('snapshot 返回副本', (() => {
  const a = diag.snapshot().events;
  a.push({ at: 0, type: 'injected' });
  return diag.snapshot().events.length === 3;
})());

diag.recordFailure({ path: '/api/sessions/messages?sessionId=sess_secret', code: 'timeout' });
diag.recordFailure({ path: '/api/settings', status: 503 });
diag.recordFailure({ path: '/api/feed/slate' });
const fails = diag.snapshot().failures;
check('失败环形缓冲上限 2', fails.length === 2, JSON.stringify(fails));
check('失败路径已脱敏', fails.every((f) => !f.path.includes('?')), JSON.stringify(fails.map((f) => f.path)));
check('失败分类正确', fails[0].kind === 'http' && fails[0].status === 503 && fails[1].kind === 'network', JSON.stringify(fails));
check('失败无 status 时为 null', fails[1].status === null);
check('默认方法为 GET', fails[1].method === 'GET');

diag.clear();
check('clear 清空两个缓冲', diag.snapshot().events.length === 0 && diag.snapshot().failures.length === 0);

/* ---------------------------- 时间格式 ---------------------------- */

check('时间格式化为本地 HH:MM:SS', formatClock(T0) === '16:30:05', formatClock(T0));
check('非法时间给占位符', formatClock(NaN) === '--:--:--' && formatClock(0) === '--:--:--');

/* -------------------------- 相邻折叠 -------------------------- */

const folded = foldAdjacentEvents([
  { at: T0, type: 'text_delta' },
  { at: T0 + 10, type: 'text_delta' },
  { at: T0 + 20, type: 'text_delta' },
  { at: T0 + 30, type: 'tool_start' },
  { at: T0 + 40, type: 'text_delta' },
]);
check('相邻同类折叠成一组', folded.length === 3, JSON.stringify(folded.map((f) => `${f.type}x${f.count}`)));
check('折叠保留首次时间与末次时间', folded[0].at === T0 && folded[0].lastAt === T0 + 20);
check('类型变化后同类型开新组', folded[2].type === 'text_delta' && folded[2].count === 1);
check('不修改入参', (() => {
  const src = [{ at: T0, type: 'a' }, { at: T0 + 1, type: 'a' }];
  foldAdjacentEvents(src);
  return src.length === 2 && src[1].at === T0 + 1;
})());
check('空数组与非法入参不抛错', foldAdjacentEvents([]).length === 0 && foldAdjacentEvents(null).length === 0);

/* -------------------------- 文本排版 -------------------------- */

const text = formatDiagnostics({
  at: T0,
  assets: { js: 'app.abc123.js', css: 'app.def456.css' },
  shell: { name: '0.9.10-Debuggable', code: 910 },
  session: 'sess_abc',
  agent: 'hanako',
  ws: true,
  bridge: { acked: true, round: 3 },
  resumes: 2,
  events: [
    { at: T0, type: 'assistant_delta' },
    { at: T0 + 1000, type: 'assistant_done' },
  ],
  failures: [{ at: T0, method: 'GET', path: '/api/sessions/messages', status: null, kind: 'timeout' }],
});

check('包含版本段', text.includes('app.abc123.js') && text.includes('0.9.10-Debuggable') && text.includes('910'));
check('包含连接段', text.includes('sess_abc') && text.includes('hanako') && text.includes('已连接'));
check('桥握手带轮次', text.includes('已握手（第 3 轮）'));
check('事件最新在上', text.indexOf('assistant_done') < text.indexOf('assistant_delta'));
check('相邻同类事件在文本里带次数', (() => {
  const t = formatDiagnostics({
    at: T0,
    events: [{ at: T0, type: 'thinking_delta' }, { at: T0 + 5, type: 'thinking_delta' }, { at: T0 + 9, type: 'session_idle' }],
  });
  return t.includes('thinking_delta ×2') && t.includes('session_idle');
})());
check('失败行带方法与超时标签', text.includes('GET /api/sessions/messages') && text.includes('超时'));
check('带免责说明', text.includes('不含消息正文与凭据'));
check('整份文本不含问号查询', !text.includes('?sessionId='));

const emptyText = formatDiagnostics({ at: T0, ws: null, bridge: {} });
check('缺项写「未知」而不是省略', emptyText.includes('本页资源：js=未知') && emptyText.includes('壳版本：未知'));
check('WS 未知时明确说明', emptyText.includes('WebSocket：未知'));
check('不在壳内时桥标未知', emptyText.includes('原生桥：未知（不在壳内）'));
check('空缓冲显示（无）', emptyText.includes('（无）'));

console.log(`\n${process.exitCode ? '有失败' : 'ALL PASS'}（${passed} 项通过）`);
