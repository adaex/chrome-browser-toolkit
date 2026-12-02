import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_PROXY_PORT,
  applyExternalProxyMode,
  applyProxyWrite,
  loadProxyPort,
  PROXY_MESSAGE,
  readProxyStatus,
  requestExternalProxyMode,
  saveProxyPort,
  setProxyMode,
  syncProxyIndicator,
} from '../dist/worker/proxy.js';
import { createStorage, flush, localSocks, proxyResult } from './helpers.mjs';

function installChrome({
  value = { mode: 'system' },
  levelOfControl = 'controllable_by_this_extension',
  afterClear = { value: { mode: 'system' }, levelOfControl: 'controllable_by_this_extension' },
  initial = {},
  failSet,
} = {}) {
  const local = createStorage(initial, { failSet });
  const sets = [];
  const clears = [];
  const messages = [];
  let readCount = 0;
  const icons = [];
  const titles = [];
  globalThis.chrome = {
    runtime: {
      async sendMessage(message) {
        messages.push(structuredClone(message));
        return {
          ok: true,
          ...(message.operation === 'applyExternal' ? { applied: true } : {}),
        };
      },
    },
    storage: { local },
    proxy: {
      settings: {
        async get() {
          readCount++;
          return { value: structuredClone(value), levelOfControl };
        },
        async set(details) {
          sets.push(structuredClone(details));
          value = structuredClone(details.value);
          levelOfControl = 'controlled_by_this_extension';
        },
        async clear(details) {
          clears.push(structuredClone(details));
          value = structuredClone(afterClear.value);
          levelOfControl = afterClear.levelOfControl;
        },
      },
    },
    action: {
      async setIcon(details) { icons.push(details); },
      async setTitle(details) { titles.push(details); },
    },
  };
  return { local, sets, clears, messages, readCount: () => readCount, icons, titles };
}

test('默认使用本机 SOCKS5 7890，切回跟随系统时释放代理控制权，受限时拒绝写入', async () => {
  const { sets, clears } = installChrome();

  await applyProxyWrite({ operation: 'setMode', mode: 'socks5' });
  await applyProxyWrite({ operation: 'setMode', mode: 'system' });

  assert.deepEqual(sets, [
    { value: localSocks(DEFAULT_PROXY_PORT), scope: 'regular' },
  ]);
  assert.deepEqual(clears, [
    { scope: 'regular' },
  ]);
  await assert.rejects(applyProxyWrite({ operation: 'setMode', mode: 'direct' }), /Invalid proxy mode/);

  for (const levelOfControl of ['controlled_by_other_extensions', 'not_controllable']) {
    const blocked = installChrome({ value: { mode: 'system' }, levelOfControl });
    await assert.rejects(applyProxyWrite({ operation: 'setMode', mode: 'socks5' }));
    assert.equal(blocked.sets.length, 0);

    const blockedClear = installChrome({ value: localSocks(7890), levelOfControl });
    await assert.rejects(applyProxyWrite({ operation: 'setMode', mode: 'system' }));
    assert.equal(blockedClear.clears.length, 0);
  }
});

test('弹窗、设置页和外部页的公开写入入口发送统一后台消息', async () => {
  const { messages, sets, clears } = installChrome();

  await setProxyMode('socks5');
  await saveProxyPort(1080);
  assert.deepEqual(await requestExternalProxyMode('system'), { applied: true });

  assert.deepEqual(messages, [
    { type: PROXY_MESSAGE, operation: 'setMode', mode: 'socks5' },
    { type: PROXY_MESSAGE, operation: 'savePort', port: 1080 },
    { type: PROXY_MESSAGE, operation: 'applyExternal', mode: 'system' },
  ]);
  assert.equal(sets.length, 0);
  assert.equal(clears.length, 0);

  chrome.runtime.sendMessage = async () => ({ ok: true, applied: false, blockedBy: 'not_controllable' });
  assert.deepEqual(await requestExternalProxyMode('system'), { applied: false, blockedBy: 'not_controllable' });

  chrome.runtime.sendMessage = async () => ({ ok: true, applied: false });
  await assert.rejects(requestExternalProxyMode('system'), /Proxy write failed/);

  chrome.runtime.sendMessage = async () => ({ ok: false });
  await assert.rejects(setProxyMode('system'), /Proxy write failed/);
});

test('外部切换跳过相同模式，可控端口不一致时应用新端口，不可控或释放后被其他扩展接管时拒绝', async t => {
  const system = installChrome();
  assert.deepEqual(await applyExternalProxyMode('system'), { applied: true });
  assert.equal(system.sets.length, 0);
  assert.equal(system.clears.length, 0);

  const blocked = installChrome({
    value: localSocks(7890),
    levelOfControl: 'controlled_by_other_extensions',
  });
  assert.deepEqual(await applyExternalProxyMode('system'), { applied: false, blockedBy: 'other_extension' });
  assert.equal(blocked.sets.length, 0);
  assert.equal(blocked.clears.length, 0);
  assert.equal(blocked.local.writes.length, 0);

  const locked = installChrome({
    value: { mode: 'system' },
    levelOfControl: 'not_controllable',
  });
  assert.deepEqual(await applyExternalProxyMode('socks5'), { applied: false, blockedBy: 'not_controllable' });
  assert.equal(locked.sets.length, 0);

  // 释放控制权后若被低优先级扩展接管，外部切换如实返回受限
  const fallbackBlocked = installChrome({
    value: localSocks(7890),
    levelOfControl: 'controlled_by_this_extension',
    afterClear: { value: { mode: 'pac_script' }, levelOfControl: 'controlled_by_other_extensions' },
  });
  assert.deepEqual(await applyExternalProxyMode('system'), { applied: false, blockedBy: 'other_extension' });
  assert.deepEqual(fallbackBlocked.clears, [{ scope: 'regular' }]);

  const samePort = installChrome({
    value: localSocks(1080),
    levelOfControl: 'controllable_by_this_extension',
    initial: { proxyPort: 1080 },
  });
  assert.deepEqual(await applyExternalProxyMode('socks5'), { applied: true });
  assert.equal(samePort.sets.length, 0);

  const differentPort = installChrome({
    value: localSocks(9999),
    levelOfControl: 'controllable_by_this_extension',
    initial: { proxyPort: 1080 },
  });
  const portReads = t.mock.method(differentPort.local, 'get').mock;
  assert.deepEqual(await applyExternalProxyMode('socks5'), { applied: true });
  assert.equal(portReads.callCount(), 1);
  assert.deepEqual(differentPort.sets, [
    { value: localSocks(1080), scope: 'regular' },
  ]);

  const changed = installChrome({ initial: { proxyPort: 1080 } });
  assert.deepEqual(await applyExternalProxyMode('socks5'), { applied: true });
  assert.deepEqual(changed.sets, [
    { value: localSocks(1080), scope: 'regular' },
  ]);

  // 旧版直连切回跟随系统时应释放控制权
  const fromDirect = installChrome({
    value: { mode: 'direct' },
    levelOfControl: 'controlled_by_this_extension',
  });
  assert.deepEqual(await applyExternalProxyMode('system'), { applied: true });
  assert.deepEqual(fromDirect.clears, [{ scope: 'regular' }]);

  // 清除本扩展配置后底层仍停留在非系统模式（如命令行 --no-proxy-server）时，不能误报切换成功
  const cliDirect = installChrome({
    value: { mode: 'direct' },
    levelOfControl: 'controllable_by_this_extension',
    afterClear: { value: { mode: 'direct' }, levelOfControl: 'controllable_by_this_extension' },
  });
  await assert.rejects(applyExternalProxyMode('system'), /did not revert to system/);
  await assert.rejects(applyProxyWrite({ operation: 'setMode', mode: 'system' }), /did not revert to system/);
  assert.equal(cliDirect.clears.length, 2);
});

test('代理状态读取 Chrome 实际配置、受策略限制与缺省端口', async () => {
  installChrome({
    value: localSocks(1080),
    levelOfControl: 'controlled_by_other_extensions',
    initial: { proxyPort: 7890 },
  });

  assert.deepEqual(await readProxyStatus(), {
    mode: 'socks5',
    port: 1080,
    blockedBy: 'other_extension',
  });

  const { titles } = installChrome({
    value: { mode: 'system' },
    levelOfControl: 'not_controllable',
  });
  assert.deepEqual(await readProxyStatus(), {
    mode: 'system',
    port: DEFAULT_PROXY_PORT,
    blockedBy: 'not_controllable',
  });
  await syncProxyIndicator();
  assert.match(titles[0].title, /受策略限制/);

  installChrome({
    value: { mode: 'fixed_servers', rules: { singleProxy: { scheme: 'socks5', host: '127.0.0.1' } } },
    levelOfControl: 'controllable_by_this_extension',
    initial: { proxyPort: 7890 },
  });
  assert.deepEqual(await readProxyStatus(), {
    mode: 'socks5',
    port: 1080,
    portToApply: 7890,
  });

  installChrome({
    value: { mode: 'fixed_servers', rules: { singleProxy: { scheme: 'socks5', host: '127.0.0.1', port: 0 } } },
    levelOfControl: 'controllable_by_this_extension',
    initial: { proxyPort: 7890 },
  });
  assert.equal((await readProxyStatus()).mode, 'other');
});

test('跟随系统、本机代理、直连和其他模式使用对应状态图标', async () => {
  const { icons, titles } = installChrome();

  await syncProxyIndicator();
  await applyProxyWrite({ operation: 'setMode', mode: 'socks5' });
  await syncProxyIndicator();
  const { icons: directIcons, titles: directTitles } = installChrome({ value: { mode: 'direct' } });
  await syncProxyIndicator();
  const { icons: otherIcons, titles: otherTitles } = installChrome({ value: { mode: 'auto_detect' } });
  await syncProxyIndicator();

  for (const { path } of [...icons, ...directIcons, ...otherIcons]) {
    for (const iconPath of Object.values(path)) {
      assert.ok(iconPath.startsWith('/'), `Service Worker 图标必须使用根路径：${iconPath}`);
    }
  }
  assert.equal(icons[0].path[16], '/icon/icon_16.png');
  assert.match(titles[0].title, /跟随系统/);
  assert.equal(icons[1].path[16], '/icon/socks5_16.png');
  assert.match(titles[1].title, /127\.0\.0\.1:7890/);
  assert.equal(directIcons[0].path[16], '/icon/other_16.png');
  assert.match(directTitles[0].title, /直连/);
  assert.equal(otherIcons[0].path[16], '/icon/other_16.png');
  assert.match(otherTitles[0].title, /其他代理模式/);
});

test('端口保存后立即用于本机代理，跟随系统时不修改代理设置', async () => {
  const { local, sets } = installChrome();

  await applyProxyWrite({ operation: 'savePort', port: 1080 });
  assert.equal(sets.length, 0);
  await applyProxyWrite({ operation: 'setMode', mode: 'socks5' });
  await applyProxyWrite({ operation: 'savePort', port: 2080 });

  assert.equal(sets[0].value.rules.singleProxy.port, 1080);
  assert.equal(sets[1].value.rules.singleProxy.port, 2080);
  assert.equal(local.data.proxyPort, 2080);
  assert.equal(await loadProxyPort(), 2080);
});

for (const levelOfControl of ['controllable_by_this_extension', 'not_controllable', 'controlled_by_other_extensions']) {
  test(`代理不归本扩展控制时只保存端口，不改变代理（${levelOfControl}）`, async () => {
    const { local, sets } = installChrome({ value: localSocks(7890), levelOfControl });

    await applyProxyWrite({ operation: 'savePort', port: 9000 });

    assert.equal(sets.length, 0);
    assert.equal(local.data.proxyPort, 9000);
    const status = await readProxyStatus();
    assert.equal(status.port, 7890);
    assert.equal(status.portToApply, levelOfControl === 'controllable_by_this_extension' ? 9000 : undefined);
  });
}

test('实时代理端口已更新但存储失败时回滚到原端口', async () => {
  const { local, sets } = installChrome({
    value: localSocks(7890),
    levelOfControl: 'controlled_by_this_extension',
    initial: { proxyPort: 7890 },
    failSet: values => 'proxyPort' in values,
  });

  await assert.rejects(
    applyProxyWrite({ operation: 'savePort', port: 2080 }),
    /模拟存储写入失败/,
  );

  assert.deepEqual(sets, [
    { value: localSocks(2080), scope: 'regular' },
    { value: localSocks(7890), scope: 'regular' },
  ]);
  assert.equal(local.data.proxyPort, 7890);
});

test('无痕上下文不读写代理设置或保存端口', async () => {
  const { local, sets, clears, readCount } = installChrome();
  chrome.extension = { inIncognitoContext: true };

  await assert.rejects(setProxyMode('system'));
  await assert.rejects(setProxyMode('socks5'));
  await assert.rejects(applyExternalProxyMode('system'));
  await assert.rejects(saveProxyPort(9000));

  assert.equal(readCount(), 0);
  assert.equal(sets.length, 0);
  assert.equal(clears.length, 0);
  assert.equal(local.writes.length, 0);
});

test('非法端口在读写代理或存储前被拒绝', async () => {
  const { local, sets } = installChrome();

  for (const port of [0, -1, 1.5, 65536, Number.NaN]) {
    await assert.rejects(saveProxyPort(port));
  }

  assert.equal(sets.length, 0);
  assert.equal(local.writes.length, 0);
});

test('工具栏同步不读取弹窗使用的预配置端口', async () => {
  const { local } = installChrome();
  const originalGet = local.get;
  let portReads = 0;
  local.get = (...args) => {
    portReads++;
    return originalGet(...args);
  };

  await syncProxyIndicator();
  assert.equal(portReads, 0);
  await readProxyStatus();
  assert.equal(portReads, 1);
});

test('慢返回的旧代理状态不会覆盖最新工具栏图标', async () => {
  const { icons } = installChrome();
  let resolveFirst;
  let reads = 0;
  chrome.proxy.settings.get = () => {
    reads++;
    if (reads === 1) {
      return new Promise(resolve => {
        resolveFirst = () => resolve({
          value: { mode: 'system' },
          levelOfControl: 'controllable_by_this_extension',
        });
      });
    }
    return Promise.resolve({
      value: localSocks(DEFAULT_PROXY_PORT),
      levelOfControl: 'controlled_by_this_extension',
    });
  };

  const staleSync = syncProxyIndicator();
  await syncProxyIndicator();
  resolveFirst();
  await staleSync;

  assert.equal(reads, 2);
  assert.equal(icons.length, 1);
  assert.equal(icons[0].path[16], '/icon/socks5_16.png');
});

test('较慢的旧工具栏写入不会最后覆盖新图标和标题', async () => {
  installChrome();
  let releaseFirst;
  let signalFirst;
  let signalSecondRead;
  const firstStarted = new Promise(resolve => { signalFirst = resolve; });
  const secondRead = new Promise(resolve => { signalSecondRead = resolve; });
  let first = true;
  let currentIcon;
  let currentTitle;
  chrome.action.setIcon = async details => {
    if (first) {
      first = false;
      signalFirst();
      await new Promise(resolve => { releaseFirst = resolve; });
    }
    currentIcon = details.path[16];
  };
  chrome.action.setTitle = async details => { currentTitle = details.title; };

  const stale = syncProxyIndicator();
  await firstStarted;
  chrome.proxy.settings.get = async () => {
    signalSecondRead();
    return proxyResult(localSocks(DEFAULT_PROXY_PORT));
  };
  const latest = syncProxyIndicator();
  await secondRead;
  await flush();
  releaseFirst();
  await Promise.all([stale, latest]);

  assert.equal(currentIcon, '/icon/socks5_16.png');
  assert.match(currentTitle, /本机 SOCKS5/);
});

test('旧工具栏写入部分失败时仍等待另一项结束再写最新状态', async () => {
  installChrome();
  let releaseOldTitle;
  let signalOldTitle;
  const oldTitleStarted = new Promise(resolve => { signalOldTitle = resolve; });
  let firstIcon = true;
  let firstTitle = true;
  let currentTitle;
  chrome.action.setIcon = async () => {
    if (firstIcon) {
      firstIcon = false;
      throw new Error('模拟旧图标写入失败');
    }
  };
  chrome.action.setTitle = async details => {
    if (firstTitle) {
      firstTitle = false;
      signalOldTitle();
      await new Promise(resolve => { releaseOldTitle = resolve; });
    }
    currentTitle = details.title;
  };

  const stale = syncProxyIndicator();
  await oldTitleStarted;
  chrome.proxy.settings.get = async () => proxyResult(localSocks(DEFAULT_PROXY_PORT));
  const latest = syncProxyIndicator();
  await flush();
  releaseOldTitle();
  await assert.rejects(stale);
  await latest;

  assert.match(currentTitle, /本机 SOCKS5/);
});
