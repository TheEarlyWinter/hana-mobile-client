/* tests/feed_summary.test.mjs
 *
 * 验证 features/feed.js 暴露的首页轻量摘要出口：
 * - 复用已有 slate 刷新状态，不额外发起请求，也不取完整卡片或上报已读；
 * - 口径只暴露 unreadTaskCount（未读待办数）和最多 2 条标题文本；
 * - reset / dispose / unsubscribe 生命周期正确。
 */

import assert from 'node:assert/strict';
import { createFeedFeature } from '../web/features/feed.js';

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

function makeFakeDocument() {
  return {
    visibilityState: 'visible',
    getElementById: () => null,
    createElement: (tag) => ({
      tagName: String(tag).toUpperCase(),
      children: [],
      style: {},
      attributes: new Map(),
      appendChild(child) { this.children.push(child); return child; },
      setAttribute(k, v) { this.attributes.set(k, String(v)); },
      addEventListener() {},
      remove() {},
    }),
  };
}

function makeFeedItem(idSuffix, title, { unread = true } = {}) {
  return {
    itemId: `fi_0123456789ABCDEFGHJKMNPQ${idSuffix}`,
    revision: 1,
    lane: 'content',
    laneKind: 'content',
    template: 'folio-card',
    title,
    ask: '',
    topics: ['工程'],
    source: { sourceId: 's1', displayName: '日报源' },
    createdAt: '2026-11-15T00:00:00.000Z',
    unread,
    favorite: false,
  };
}

await t('getSummary 与 subscribeSummary 复用刷新结果，不额外拉卡片或记已读', async () => {
  const calls = [];
  const api = async (pathname) => {
    calls.push(String(pathname));
    if (String(pathname).startsWith('/api/feed/slate?')) {
      return {
        slateId: 'slate-1',
        unreadTaskCount: 5,
        cursor: null,
        nextPatrolAt: null,
        items: [
          makeFeedItem('01', '第一条重点标题'),
          makeFeedItem('02', '第二条重点标题', { unread: false }),
          makeFeedItem('03', '第三条不应超过两条上限'),
        ],
      };
    }
    throw new Error(`不应请求额外接口: ${pathname}`);
  };

  const feed = createFeedFeature({
    api,
    document: makeFakeDocument(),
    window: {},
    getIdentity: () => ({ user: 'u1' }),
    getNavigationEpoch: () => 0,
    getSession: () => null,
    openSession: async () => {},
    sendPrepared: async () => ({ frameWritten: false, committed: false }),
  });

  assert.deepEqual(feed.getSummary(), {
    unreadTaskCount: 0,
    loading: false,
    hasError: false,
    items: [],
  });

  const seen = [];
  const unsubscribe = feed.subscribeSummary((summary) => seen.push(summary));
  await feed.refresh();

  assert.equal(calls.length, 1, '只允许复用原本那 1 次 slate 刷新请求');
  assert.ok(calls[0].startsWith('/api/feed/slate?'));

  const latest = feed.getSummary();
  assert.equal(latest.unreadTaskCount, 5);
  assert.equal(latest.items.length, 2);
  assert.deepEqual(latest.items.map((x) => x.title), ['第一条重点标题', '第二条重点标题']);
  assert.ok(seen.length >= 1 && seen[seen.length - 1].unreadTaskCount === 5);

  unsubscribe();
  feed.reset();
  assert.equal(feed.getSummary().unreadTaskCount, 0);
  assert.equal(feed.getSummary().items.length, 0);
  feed.dispose();
});

process.exit(bad ? 1 : 0);
