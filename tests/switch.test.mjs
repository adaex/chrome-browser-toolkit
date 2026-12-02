import assert from 'node:assert/strict';
import test from 'node:test';

import { flush } from './helpers.mjs';

let pageId = 0;

async function openSwitch({ search = '?mode=system', incognito = false, response = { ok: true, applied: true } } = {}) {
  const status = { textContent: '', error: false, classList: { toggle(name, force) { if (name === 'error') status.error = Boolean(force); } } };
  const messages = [];
  const removed = [];
  globalThis.location = { search };
  globalThis.document = {
    querySelector(selector) {
      assert.equal(selector, '#proxy-status');
      return status;
    },
  };
  globalThis.chrome = {
    extension: { inIncognitoContext: incognito },
    runtime: {
      async sendMessage(message) {
        messages.push(structuredClone(message));
        return response;
      },
    },
    tabs: {
      async getCurrent() { return { id: 42 }; },
      async remove(id) { removed.push(id); },
    },
  };
  await import(`../dist/switch.js?page=${++pageId}`);
  await flush();
  return { status, messages, removed };
}

test('无痕上下文打开外部切换页时直接提示并保留页面', async () => {
  const { status, messages, removed } = await openSwitch({ search: '?mode=socks5', incognito: true });
  assert.equal(status.textContent, '请在普通窗口中切换代理');
  assert.equal(status.error, true);
  assert.deepEqual(messages, []);
  assert.deepEqual(removed, []);
});

test('无效参数与旧 direct 参数均不发送消息且保留页面', async () => {
  for (const search of ['?mode=pac', '?mode=direct']) {
    const { status, messages, removed } = await openSwitch({ search });
    assert.match(status.textContent, /无效指令.*\?mode=system/);
    assert.equal(status.error, true);
    assert.deepEqual(messages, []);
    assert.deepEqual(removed, []);
  }
});

test('切换成功后自动关闭当前标签', async () => {
  const system = await openSwitch({ search: '?mode=system' });
  assert.equal(system.status.textContent, '已切换为跟随系统');
  assert.equal(system.status.error, false);
  assert.equal(system.messages.length, 1);
  assert.deepEqual(system.removed, [42]);

  const socks = await openSwitch({ search: '?mode=socks5' });
  assert.equal(socks.status.textContent, '已切换为本机 SOCKS5');
  assert.equal(socks.status.error, false);
  assert.equal(socks.messages.length, 1);
  assert.deepEqual(socks.removed, [42]);
});

for (const [blockedBy, expected] of [
  ['other_extension', /其他扩展控制/],
  ['not_controllable', /策略限制/],
]) {
  test(`被拒绝切换时保留页面并显示具体原因（${blockedBy}）`, async () => {
    const { status, removed } = await openSwitch({
      search: '?mode=system',
      response: { ok: true, applied: false, blockedBy },
    });
    assert.match(status.textContent, expected);
    assert.equal(status.error, true);
    assert.deepEqual(removed, []);
  });
}
