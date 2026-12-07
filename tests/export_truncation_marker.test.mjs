/* 少导出时必须标「部分导出」（P1-08①）
 *
 * fetchFullSession 的循环里有两条出口会「少数内容却当成完整导出」：
 *
 *   1. 上游 hasMore=true，但这一页没给出能继续往前的游标（earliest 为 null 或 <= 0）；
 *   2. 游标没往前走（重复页），再拉还是同一页。
 *
 * 两者以前都是裸 break，返回的 truncated 还是 false —— 用户看到的是「已导出全部」，
 * 实际少了前面那些。这里把三条出口都钉住，另外加一条「上游说没有了」的对照，
 * 防止把正常结束也标成部分导出。
 */

import assert from 'node:assert/strict';
import { fetchFullSession, formatSessionMarkdown } from '../web/session-export.js';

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

const session = { sessionId: 'sess_export_guard' };

/** 按调用顺序吐页面；每页给 messages / hasMore / blocks / sessionFiles。 */
function apiOf(pages) {
  let i = 0;
  return async () => {
    const page = pages[Math.min(i, pages.length - 1)];
    i += 1;
    return {
      messages: page.messages || [],
      hasMore: page.hasMore === true,
      blocks: page.blocks || [],
      sessionFiles: page.sessionFiles || [],
    };
  };
}

await t('上游说还有更早的、但没给游标：标 part（missing-cursor）', async () => {
  const result = await fetchFullSession({
    // 消息没有数字 id，就拼不出下一页的 before 游标
    api: apiOf([{ messages: [{ role: 'user', content: '只有这一页' }], hasMore: true }]),
    session,
  });
  assert.equal(result.truncated, true, '还有更早的内容没取到，不能报完整');
  assert.equal(result.truncatedReason, 'missing-cursor');
  assert.equal(result.pageCount, 1);
});

await t('游标没往前走（重复页）：标 part（stalled-cursor）', async () => {
  // earliest 取的是消息 id 里最小的那个（游标就是它），所以每条消息都得带数字 id。
  const page = {
    messages: [{ id: '5', role: 'user', content: 'a' }, { id: '6', role: 'assistant', content: 'b' }, { id: '7', role: 'user', content: 'c' }],
    hasMore: true,
  };
  const result = await fetchFullSession({ api: apiOf([page, page]), session });
  assert.equal(result.truncated, true, '游标卡住说明没取完');
  assert.equal(result.truncatedReason, 'stalled-cursor');
});

await t('页数上限：标 part（max-pages）', async () => {
  const result = await fetchFullSession({
    api: apiOf([
      { messages: [{ id: '5', role: 'user', content: 'x' }, { id: '6', role: 'assistant', content: 'y' }], hasMore: true },
      { messages: [{ id: '1', role: 'user', content: 'z' }], hasMore: false },
    ]),
    session,
    maxPages: 1,
  });
  assert.equal(result.truncated, true);
  assert.equal(result.truncatedReason, 'max-pages');
});

await t('上游说没有了：不标 part（对照，别把正常结束也标上）', async () => {
  const result = await fetchFullSession({
    api: apiOf([{ messages: [{ role: 'user', content: '完整一页' }], hasMore: false }]),
    session,
  });
  assert.equal(result.truncated, false, 'hasMore=false 就是真的取完了');
  assert.equal(result.truncatedReason, null);
  assert.equal(result.pageCount, 1);
});

await t('翻到底：多页正常结束，不标 part', async () => {
  const result = await fetchFullSession({
    api: apiOf([
      { messages: [{ id: '3', role: 'user', content: 'm3' }, { id: '4', role: 'assistant', content: 'm4' }], hasMore: true },
      { messages: [{ id: '1', role: 'user', content: 'm1' }, { id: '2', role: 'assistant', content: 'm2' }], hasMore: false },
    ]),
    session,
  });
  assert.equal(result.truncated, false);
  assert.equal(result.pageCount, 2);
  assert.ok(result.rawMessages.length >= 4, `两页内容都要在，实际 ${result.rawMessages.length}`);
});

await t('导出文案按原因分开写：缺游标不能写成「页数上限」', async () => {
  const base = { title: '会话', agentName: 'Hana', rawMessages: [{ id: '1', role: 'user', content: 'hi' }] };

  const maxPages = formatSessionMarkdown({ ...base, truncated: true, truncatedReason: 'max-pages', pageCount: 3 });
  assert.match(maxPages, /部分导出/);
  assert.match(maxPages, /页数上限/);

  const missing = formatSessionMarkdown({ ...base, truncated: true, truncatedReason: 'missing-cursor', pageCount: 1 });
  assert.match(missing, /部分导出/);
  assert.match(missing, /游标/, '缺游标的文案应提到游标');
  assert.ok(!/页数上限/.test(missing), '缺游标不是页数用完，不能重复同一句');

  const complete = formatSessionMarkdown({ ...base, truncated: false });
  assert.ok(!/部分导出/.test(complete), '完整导出不该出现截断字样');
});

if (bad > 0) {
  console.log(`\n${bad} 条失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
