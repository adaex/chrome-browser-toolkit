import assert from 'node:assert/strict';

import { resetBackupStateForTests } from '../dist/worker/backup.js';
import { resetGroupCacheForTests } from '../dist/worker/groupCache.js';
import { resetProxyIndicatorForTests } from '../dist/worker/proxy.js';

const nativeStringify = JSON.stringify;

export function resetWorkerState() {
  resetGroupCacheForTests();
  resetBackupStateForTests();
  resetProxyIndicatorForTests();
}

export const localSocks = (port = 7890) => ({
  mode: 'fixed_servers',
  rules: {
    singleProxy: { scheme: 'socks5', host: '127.0.0.1', port },
  },
});

export function proxyResult(value) {
  return { value: structuredClone(value), levelOfControl: 'controlled_by_this_extension' };
}

export function createImage() {
  let source = 'icon/icon.svg';
  let assignments = 0;
  return {
    hidden: true,
    alt: '',
    get src() { return source; },
    set src(value) {
      source = value;
      assignments++;
    },
    getAttribute(name) {
      return name === 'src' ? source : null;
    },
    get assignments() { return assignments; },
  };
}

export function onlyArchive(local, groupId) {
  const keys = Object.keys(local.data).filter(key => key.startsWith(`tabg:a:${groupId}:`));
  assert.equal(keys.length, 1, `标签组 ${groupId} 应只有一份归档`);
  return local.data[keys[0]];
}

export function createStorage(initial = {}, { failSet = () => false } = {}) {
  const data = structuredClone(initial);
  const writes = [];
  const removals = [];
  return {
    data,
    writes,
    removals,
    async getKeys() {
      return Object.keys(data);
    },
    async getBytesInUse(keys) {
      const list = keys == null ? Object.keys(data) : typeof keys === 'string' ? [keys] : keys;
      let total = 0;
      for (const key of list) {
        if (key in data) total += Buffer.byteLength(key) + Buffer.byteLength(nativeStringify(data[key]));
      }
      return total;
    },
    async get(keys) {
      const list = keys == null ? Object.keys(data) : typeof keys === 'string' ? [keys] : keys;
      return structuredClone(
        Object.fromEntries(list.filter(key => key in data).map(key => [key, data[key]])),
      );
    },
    async set(values) {
      writes.push(Object.keys(values));
      if (failSet(values)) throw new Error('模拟存储写入失败');
      Object.assign(data, structuredClone(values));
    },
    async remove(keys) {
      const list = typeof keys === 'string' ? [keys] : keys;
      removals.push(list);
      for (const key of list) delete data[key];
    },
  };
}

export function createEventRegistry() {
  const listeners = {};
  const event = name => ({ addListener(listener) { listeners[name] = listener; } });
  return {
    listeners,
    event,
    tabEvents: {
      onCreated: event('created'),
      onUpdated: event('updated'),
      onRemoved: event('removed'),
      onMoved: event('moved'),
      onDetached: event('detached'),
    },
    groupEvents: { onUpdated: event('groupUpdated'), onRemoved: event('groupRemoved') },
  };
}

export function createProxyIndicatorMock() {
  return {
    runtime: {
      onMessage: { addListener() {} },
    },
    action: {
      async setIcon() {},
      async setTitle() {},
    },
    proxy: {
      settings: {
        onChange: { addListener() {} },
        async get() {
          return { value: { mode: 'system' }, levelOfControl: 'controllable_by_this_extension' };
        },
        async clear() {},
      },
    },
  };
}

export function flush() {
  return new Promise(resolve => setImmediate(resolve));
}

export async function waitFor(predicate, message = '等待条件超时') {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await flush();
  }
}

export const group = {
  id: 1,
  title: '工作',
  color: 'blue',
  collapsed: false,
  windowId: 1,
};

export const snapshot = {
  id: 1,
  title: '工作',
  color: 'blue',
  tabs: [{ url: 'https://example.com/', title: 'Example' }],
  updatedAt: '2026-01-01T00:00:00.000Z',
};
