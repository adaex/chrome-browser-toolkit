import assert from 'node:assert/strict';
import test from 'node:test';

import { createImage, flush, localSocks, proxyResult } from './helpers.mjs';

let pageId = 0;

function element(extra = {}) {
  return Object.assign(new EventTarget(), {
    textContent: '', checked: false, disabled: false, hidden: false, classList: { toggle() {} },
  }, extra);
}

async function openPopup(incognito = false, get) {
  const system = element({ value: 'system', disabled: true });
  const socks5 = element({ value: 'socks5', disabled: true });
  const status = element();
  const image = createImage();
  const settingsLink = element();
  const footer = element();
  const scopeNote = element();
  const nodes = {
    '#proxy-status': status,
    '#socks-endpoint': element(),
    '#proxy-status-icon': image,
    '.settings-link': settingsLink,
    '.popup-footer': footer,
    '.scope-note': scopeNote,
  };
  globalThis.document = {
    querySelectorAll() { return [system, socks5]; },
    querySelector(selector) { return nodes[selector]; },
  };

  let value = { mode: 'system' };
  let getImpl = get ?? (async () => ({ value: structuredClone(value), levelOfControl: 'controllable_by_this_extension' }));
  let listener;
  let reads = 0;
  let listeners = 0;
  const messages = [];
  globalThis.chrome = {
    extension: { inIncognitoContext: incognito },
    storage: { local: { async get() { return {}; } } },
    runtime: {
      async sendMessage(message) {
        messages.push(structuredClone(message));
        return { ok: true };
      },
    },
    proxy: {
      settings: {
        onChange: { addListener(callback) { listener = callback; listeners++; } },
        get() {
          reads++;
          return getImpl();
        },
      },
    },
  };

  await import(`../dist/popup.js?page=${++pageId}`);
  await flush();
  return {
    system, socks5, status, image, settingsLink, footer, scopeNote, messages,
    reads: () => reads,
    listeners: () => listeners,
    setGet(implementation) { getImpl = implementation; },
    emit(nextValue) { value = nextValue; listener(proxyResult(nextValue)); },
  };
}

test('弹窗初始化只读一次，代理事件统一刷新图标、单选项和状态文字', async () => {
  const page = await openPopup();
  assert.equal(page.reads(), 1);
  assert.equal(page.system.checked, true);
  assert.equal(page.image.src, 'icon/icon.svg');
  assert.equal(page.image.hidden, false);
  assert.equal(page.image.alt, '当前代理：跟随系统');
  assert.equal(page.settingsLink.hidden, false);
  assert.equal(page.footer.hidden, false);

  page.emit(localSocks());
  await flush();
  assert.equal(page.reads(), 2);
  assert.equal(page.system.checked, false);
  assert.equal(page.socks5.checked, true);
  assert.equal(page.status.textContent, '当前：本机 SOCKS5');
  assert.equal(page.image.src, 'icon/socks5.svg');
  assert.equal(page.image.alt, '当前代理：本机 SOCKS5');

  // currentStatus 已更新，点击跟随系统不会被误判为同模式而忽略
  page.system.checked = true;
  page.system.dispatchEvent(new Event('click'));
  await flush();
  assert.deepEqual(page.messages.map(message => [message.operation, message.mode]), [['setMode', 'system']]);
});

test('慢返回的旧弹窗刷新不会覆盖事件带来的新状态', async () => {
  const page = await openPopup();
  let resolveStale;
  page.setGet(() => new Promise(resolve => { resolveStale = () => resolve(proxyResult({ mode: 'direct' })); }));
  page.emit({ mode: 'direct' });
  page.setGet(async () => proxyResult(localSocks()));
  page.emit(localSocks());
  await flush();
  assert.equal(page.socks5.checked, true);
  assert.equal(page.image.src, 'icon/socks5.svg');

  resolveStale();
  await flush();
  assert.equal(page.socks5.checked, true);
  assert.equal(page.status.textContent, '当前：本机 SOCKS5');
  assert.equal(page.image.src, 'icon/socks5.svg');
});

test('初始化事件刷新完成前不会被旧请求提前启用控件', async () => {
  const pending = [];
  const page = await openPopup(false, () => new Promise(resolve => pending.push(resolve)));
  assert.equal(pending.length, 1);
  assert.equal(page.system.disabled, true);

  page.emit(localSocks());
  assert.equal(pending.length, 2);
  pending[0](proxyResult({ mode: 'system' }));
  await flush();
  assert.equal(page.system.disabled, true);
  assert.equal(page.socks5.disabled, true);

  pending[1](proxyResult(localSocks()));
  await flush();
  assert.equal(page.system.disabled, false);
  assert.equal(page.socks5.disabled, false);
  assert.equal(page.socks5.checked, true);
  assert.equal(page.status.textContent, '当前：本机 SOCKS5');
});

test('直连状态显示可替换提示，不误选跟随系统或 SOCKS5', async () => {
  const page = await openPopup(false, async () => proxyResult({ mode: 'direct' }));
  assert.equal(page.system.checked, false);
  assert.equal(page.socks5.checked, false);
  assert.equal(page.status.textContent, '当前是直连模式，选择一项即可替换');
  assert.equal(page.image.src, 'icon/other.svg');
  assert.equal(page.image.alt, '当前代理：直连');
});

test('弹窗刷新失败时隐藏旧图标', async t => {
  t.mock.method(console, 'error', () => {});
  const page = await openPopup();
  page.setGet(async () => { throw new Error('模拟读取失败'); });
  page.emit(localSocks());
  await flush();

  assert.equal(page.image.hidden, true);
  assert.equal(page.image.alt, '');
  assert.equal(page.status.textContent, '读取代理状态失败，请重新打开弹窗');
});

test('无痕弹窗不读取或监听代理，隐藏默认图标及设置与备份链接', async () => {
  const page = await openPopup(true);
  assert.equal(page.reads(), 0);
  assert.equal(page.listeners(), 0);
  assert.equal(page.image.hidden, true);
  assert.equal(page.image.alt, '');
  assert.equal(page.settingsLink.hidden, true);
  assert.equal(page.footer.hidden, true);
  assert.equal(page.scopeNote.hidden, true);
  assert.equal(page.status.textContent, '请在普通窗口中切换代理');
});

test('代理受策略限制时禁用切换并提示原因', async () => {
  const page = await openPopup(false, async () => ({
    value: { mode: 'system' },
    levelOfControl: 'not_controllable',
  }));
  assert.equal(page.system.disabled, true);
  assert.equal(page.socks5.disabled, true);
  assert.match(page.status.textContent, /受浏览器或系统策略限制/);
});

test('点击切换时控制权变为受限，刷新后保留具体受限提示而非通用重试文案', async t => {
  t.mock.method(console, 'error', () => {});
  const page = await openPopup();
  chrome.runtime.sendMessage = async () => ({ ok: false });
  page.setGet(async () => ({
    value: { mode: 'system' },
    levelOfControl: 'controlled_by_other_extensions',
  }));

  page.socks5.checked = true;
  page.socks5.dispatchEvent(new Event('click'));
  await flush();

  assert.equal(page.system.disabled, true);
  assert.equal(page.socks5.disabled, true);
  assert.match(page.status.textContent, /其他扩展控制/);
});

test('键盘方向键触发单选项 change 事件时也会切换代理', async () => {
  const page = await openPopup();
  page.socks5.checked = true;
  page.socks5.dispatchEvent(new Event('change'));
  await flush();

  assert.deepEqual(page.messages.map(message => [message.operation, message.mode]), [['setMode', 'socks5']]);
});
