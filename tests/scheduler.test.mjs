import assert from 'node:assert/strict';
import test from 'node:test';

import { createEventRegistry, createProxyIndicatorMock, createStorage, flush, group, waitFor } from './helpers.mjs';

test('备份按组合并、纯折叠不重写，功能开关无需重启即可生效', async () => {
  const { listeners, tabEvents, groupEvents } = createEventRegistry();
  let tab = {
    id: 1,
    groupId: group.id,
    windowId: 1,
    index: 0,
    status: 'complete',
    title: '旧标题',
    url: 'https://example.com/',
  };
  let allTabQueries = 0;
  const local = createStorage({ 'tabg:meta': { lastInitAt: Date.now() } });
  globalThis.chrome = {
    ...createProxyIndicatorMock(),
    tabs: {
      async query(filter) {
        if (!filter.groupId) allTabQueries++;
        return [tab];
      },
      ...tabEvents,
    },
    tabGroups: { ...groupEvents, async get() { return group; } },
    storage: { local },
  };

  await import('../dist/worker/index.js');
  await flush();
  allTabQueries = 0;

  tab = { ...tab, title: '标题一' };
  listeners.updated(tab.id, { title: tab.title }, tab);
  tab = { ...tab, title: '标题二' };
  listeners.updated(tab.id, { title: tab.title }, tab);
  await waitFor(() => local.writes.length === 1, '首次合并备份未完成');
  await flush();
  assert.equal(local.writes.length, 1);
  assert.equal(local.data['tabg:g:1'].tabs[0].title, '标题二');

  const renamedGroup = { ...group, title: '新组名' };
  listeners.groupUpdated(renamedGroup);
  await waitFor(() => local.writes.length === 2, '组名变化备份未完成');
  assert.equal(local.writes.length, 2);
  listeners.groupUpdated({ ...renamedGroup, collapsed: true });
  await flush();
  assert.equal(local.writes.length, 2);

  tab = { ...tab, title: '' };
  listeners.updated(tab.id, { title: '' }, tab);
  await waitFor(() => local.writes.length === 3, '标题变化备份未完成');
  assert.equal(local.data['tabg:g:1'].tabs[0].title, '');
  assert.equal(local.writes.length, 3);

  local.data.featureSettings = { deduplicate: false, fullscreen: true };
  tab = { ...tab, url: 'https://example.com/next' };
  listeners.updated(tab.id, { url: tab.url }, tab);
  await waitFor(() => local.writes.length === 4, 'SPA 仅改网址备份未完成');
  assert.equal(allTabQueries, 0);
  assert.equal(local.data['tabg:g:1'].tabs[0].url, 'https://example.com/next');
});
