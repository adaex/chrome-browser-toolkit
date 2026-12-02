import assert from 'node:assert/strict';
import test from 'node:test';

import { queue } from '../dist/worker/queue.js';
import { createEventRegistry, createProxyIndicatorMock, createStorage, flush, group, onlyArchive, resetWorkerState, snapshot } from './helpers.mjs';

const drain = () => new Promise(resolve => queue.run(async () => resolve()));

test('启动标签查询失败时中止对账并保留旧快照', async () => {
  resetWorkerState();
  const { tabEvents, groupEvents } = createEventRegistry();
  const local = createStorage({ 'tabg:g:1': snapshot });
  let groupQueries = 0;
  globalThis.chrome = {
    ...createProxyIndicatorMock(),
    tabs: {
      async query() { throw new Error('模拟启动查询失败'); },
      ...tabEvents,
    },
    tabGroups: {
      ...groupEvents,
      async query() {
        groupQueries++;
        return [];
      },
    },
    storage: { local },
  };
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  try {
    await import('../dist/worker/index.js');
    await flush();
  } finally {
    console.error = originalError;
  }

  assert.equal(errors.length, 1);
  assert.equal(groupQueries, 0);
  assert.deepEqual(local.data['tabg:g:1'], snapshot);
});

test('启动标签查询失败后，后续归属 miss 会重建缓存并恢复备份', async t => {
  resetWorkerState();
  const { listeners, tabEvents, groupEvents } = createEventRegistry();
  const local = createStorage({
    'tabg:meta': { lastInitAt: Date.now() },
    'tabg:g:1': snapshot,
  });
  let tabs = [
    { id: 10, groupId: 1, index: 0, url: 'https://example.com/a', title: 'A' },
    { id: 11, groupId: 1, index: 1, url: 'https://example.com/b', title: 'B' },
  ];
  let tabQueries = 0;
  let failStartup = true;
  globalThis.chrome = {
    ...createProxyIndicatorMock(),
    tabs: {
      async query(filter = {}) {
        tabQueries++;
        if (failStartup) throw new Error('模拟瞬态启动查询失败');
        return filter.groupId === undefined ? [...tabs] : tabs.filter(tab => tab.groupId === filter.groupId);
      },
      ...tabEvents,
    },
    tabGroups: {
      ...groupEvents,
      async query() { return [group]; },
      async get() { return group; },
    },
    storage: { local },
  };
  t.mock.method(console, 'error', () => {});

  await import('../dist/worker/index.js?recover');
  await drain();
  assert.equal(tabQueries, 1);
  assert.deepEqual(local.data['tabg:g:1'], snapshot);

  // API 恢复后，已有标签关闭触发 miss，重建缓存并对账更新剩余标签
  failStartup = false;
  tabs = [tabs[0]];
  listeners.removed(11, { isWindowClosing: false });
  await drain();

  assert.equal(tabQueries, 2);
  assert.deepEqual(local.data['tabg:g:1'].tabs, [{ url: 'https://example.com/a', title: 'A' }]);

  // 缓存已重建，后续拖动同组标签可直接触发单组备份，无需再全量对账
  tabs = [{ ...tabs[0], title: 'A2' }];
  listeners.moved(10, { windowId: 1, fromIndex: 0, toIndex: 0 });
  await drain();
  assert.equal(local.data['tabg:g:1'].tabs[0].title, 'A2');
});

test('恢复对账排队等待期间删除并复用组 ID 时，旧快照先归档且新组正常落盘', async t => {
  resetWorkerState();
  const { listeners, tabEvents, groupEvents } = createEventRegistry();
  const oldSnapshot = { ...snapshot, id: 3, title: '旧组三' };
  const local = createStorage({
    'tabg:meta': { lastInitAt: Date.now() },
    'tabg:g:3': oldSnapshot,
  });
  const session = createStorage({ 'tabg:browser-session': true });
  const reusedGroup = { ...group, id: 3, title: '新组三', color: 'green' };
  let liveGroups = [reusedGroup];
  let tabs = [{ id: 30, groupId: 3, index: 0, url: 'https://example.com/new', title: '新标签' }];
  let failStartup = true;
  globalThis.chrome = {
    ...createProxyIndicatorMock(),
    tabs: {
      async query(filter = {}) {
        if (failStartup) throw new Error('模拟瞬态启动查询失败');
        return filter.groupId === undefined ? [...tabs] : tabs.filter(tab => tab.groupId === filter.groupId);
      },
      ...tabEvents,
    },
    tabGroups: {
      ...groupEvents,
      async query() { return [...liveGroups]; },
      async get(id) { return liveGroups.find(item => item.id === id); },
    },
    storage: { local, session },
  };
  t.mock.method(console, 'error', () => {});

  await import('../dist/worker/index.js?recover-reuse');
  await drain();

  // 先在队列中放入阻塞任务，让恢复对账先排队等待
  let releaseBlocker;
  const blocker = new Promise(resolve => { releaseBlocker = resolve; });
  queue.run(() => blocker);

  failStartup = false;
  listeners.removed(99, { isWindowClosing: false });
  // 恢复对账尚未开始执行，组 3 被删除并立即复用为新组
  listeners.groupRemoved({ id: 3 });
  listeners.groupUpdated(reusedGroup);
  listeners.updated(30, { groupId: 3 }, tabs[0]);

  releaseBlocker();
  await drain();

  assert.equal(onlyArchive(local, 3).title, '旧组三');
  assert.equal(local.data['tabg:g:3'].title, '新组三');
  assert.deepEqual(local.data['tabg:g:3'].tabs, [{ url: 'https://example.com/new', title: '新标签' }]);
});
