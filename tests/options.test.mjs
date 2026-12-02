import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import test from 'node:test';

import { loadFeatureSettings } from '../dist/worker/settings.js';
import { createImage, createProxyIndicatorMock, createStorage, flush, waitFor } from './helpers.mjs';

const nativeSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (...args) => {
  const timer = nativeSetTimeout(...args);
  timer.unref?.();
  return timer;
};

let pageId = 0;

function createMockElement(tag, onDownload) {
  const attributes = new Map();
  const children = [];
  return Object.assign(new EventTarget(), {
    tagName: tag.toUpperCase(),
    className: '',
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    hidden: false,
    open: false,
    href: '',
    download: '',
    target: '',
    rel: '',
    title: '',
    type: '',
    children,
    attributes,
    classList: { toggle() {} },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.get(name) ?? null; },
    append(...nodes) { children.push(...nodes); },
    replaceChildren(...nodes) { children.length = 0; children.push(...nodes); },
    click() {
      if (this.disabled) return;
      if (this.tagName === 'A' && this.download && onDownload) {
        onDownload(this);
        return;
      }
      this.dispatchEvent(new Event('click'));
    },
  });
}

function findAll(root, predicate, result = []) {
  if (predicate(root)) result.push(root);
  for (const child of root.children ?? []) findAll(child, predicate, result);
  return result;
}

function makeSnapshot(id, title, overrides = {}) {
  return {
    id,
    title,
    color: 'blue',
    tabs: [{ url: `https://example.com/${id}`, title: `页面 ${id}` }],
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function archiveKeyOf(id, deletedAtMs, suffix = id) {
  return `tabg:a:${id}:${deletedAtMs}:00000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`;
}

async function openOptions(local, incognito = false) {
  const nodes = new Map();
  const downloads = [];
  const downloadLinks = [];
  const copied = [];
  const page = new EventTarget();
  globalThis.window = page;
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      clipboard: {
        async writeText(text) {
          copied.push(text);
        },
      },
    },
    configurable: true,
    writable: true,
  });
  function element(selector) {
    if (!nodes.has(selector)) {
      const node = selector === '#proxy-status-icon'
        ? createImage()
        : createMockElement('div');
      nodes.set(selector, node);
    }
    return nodes.get(selector);
  }
  globalThis.chrome = {
    ...createProxyIndicatorMock(),
    runtime: {
      async sendMessage(message) {
        if (message.operation === 'savePort') await local.set({ proxyPort: message.port });
        return { ok: true };
      },
    },
    storage: { local },
    extension: { inIncognitoContext: incognito },
  };
  globalThis.document = Object.assign(new EventTarget(), {
    querySelector: element,
    createElement(tag) {
      return createMockElement(tag, link => {
        downloads.push(resolveObjectURL(link.href));
        downloadLinks.push({ download: link.download, href: link.href });
      });
    },
  });
  await import(`../dist/options.js?page=${++pageId}`);
  await flush();
  return { element, downloads, downloadLinks, copied, page };
}

function change(input, checked) {
  input.checked = checked;
  input.dispatchEvent(new Event('change'));
}

function toggleDetails(details, open) {
  details.open = open;
  details.dispatchEvent(new Event('toggle'));
}

test('两个设置页各改一个开关不会互相覆盖，另一页只在切回时重新读取', async t => {
  const legacy = { deduplicate: false, fullscreen: true };
  const local = createStorage({ featureSettings: legacy });
  const first = await openOptions(local);
  const second = await openOptions(local);
  assert.equal(first.element('#deduplicate').checked, false);
  assert.equal(second.element('#fullscreen').checked, true);

  const reads = t.mock.method(local, 'get').mock;
  change(first.element('#deduplicate'), true);
  change(second.element('#fullscreen'), false);
  await flush();
  assert.equal(reads.callCount(), 0);
  assert.equal(first.element('#fullscreen').checked, true);
  assert.equal(second.element('#deduplicate').checked, false);

  first.page.dispatchEvent(new Event('focus'));
  await flush();
  assert.equal(reads.callCount(), 1);
  assert.equal(first.element('#fullscreen').checked, false);
  assert.deepEqual(await loadFeatureSettings(), { deduplicate: true, fullscreen: false });
  assert.deepEqual(local.data.featureSettings, legacy);
});

test('读取设置期间点选一个开关，旧读数不盖掉输入，另一个开关仍显示并保留已保存的值', async () => {
  const local = createStorage({ featureSettings: { deduplicate: false, fullscreen: true } });
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const get = local.get;
  local.get = async keys => {
    const stored = await get(keys);
    if ([keys].flat().includes('featureSettings')) await pending;
    return stored;
  };
  const { element } = await openOptions(local);
  change(element('#deduplicate'), true);
  await flush();
  release();
  await flush();

  assert.equal(element('#deduplicate').checked, true);
  assert.equal(element('#fullscreen').checked, true);
  assert.deepEqual(await loadFeatureSettings(), { deduplicate: true, fullscreen: true });
});

test('同一开关连续改动，前一次保存完成后的页面刷新不盖掉待保存的输入', async t => {
  const local = createStorage();
  const { element, page } = await openOptions(local);
  const input = element('#deduplicate');
  const save = local.set;
  let finishSecond;
  t.mock.method(local, 'set', async values => {
    if (values['featureSettings.deduplicate']) await new Promise(resolve => { finishSecond = resolve; });
    return save(values);
  });
  change(input, false);
  change(input, true);
  await flush();
  assert.equal(local.data['featureSettings.deduplicate'], false);
  page.dispatchEvent(new Event('focus'));
  await flush();
  assert.equal(input.checked, true);
  finishSecond();
  await flush();
  assert.equal(local.data['featureSettings.deduplicate'], true);
});

test('保存途中切回设置页，迟到的旧读数不盖掉刚保存的开关', async t => {
  const local = createStorage();
  const { element, page } = await openOptions(local);
  const input = element('#deduplicate');
  let finishWrite, finishRead;
  const set = local.set;
  t.mock.method(local, 'set', async values => {
    await new Promise(resolve => { finishWrite = resolve; });
    await set(values);
  });
  t.mock.method(local, 'get', () => new Promise(resolve => { finishRead = resolve; }));
  change(input, false);
  await flush();
  page.dispatchEvent(new Event('focus'));
  finishWrite();
  await flush();
  finishRead({});
  await flush();
  assert.equal(input.checked, false);
  assert.equal(local.data['featureSettings.deduplicate'], false);
});

test('标签页重新可见但焦点仍在地址栏时也加载最新开关', async () => {
  const local = createStorage();
  const { element } = await openOptions(local);
  local.data['featureSettings.fullscreen'] = false;
  Object.assign(document, { visibilityState: 'visible', hasFocus: () => false });
  document.dispatchEvent(new Event('visibilitychange'));
  await flush();
  assert.equal(element('#fullscreen').checked, false);
});

test('设置读取重试成功后清除上次的错误提示', async t => {
  const local = createStorage();
  const { element, page } = await openOptions(local);
  t.mock.method(console, 'error', () => {});
  t.mock.method(local, 'get').mock.mockImplementationOnce(async () => { throw new Error('模拟读取失败'); });
  page.dispatchEvent(new Event('focus'));
  await flush();
  assert.match(element('#feature-status').textContent, /读取设置失败/);
  page.dispatchEvent(new Event('focus'));
  await flush();
  assert.doesNotMatch(element('#feature-status').textContent, /失败/);
});

test('没有独立布尔值时沿用旧值，仅显式 false 关闭，读取不迁移数据', async () => {
  const local = createStorage();
  globalThis.chrome = { storage: { local } };
  assert.deepEqual(await loadFeatureSettings(), { deduplicate: true, fullscreen: true });
  local.data.featureSettings = { deduplicate: false, fullscreen: 0 };
  local.data['featureSettings.deduplicate'] = 'invalid';
  assert.deepEqual(await loadFeatureSettings(), { deduplicate: false, fullscreen: true });
  assert.deepEqual(local.writes, []);
});

test('展开原始 JSON 预览独立读取，不重建卡片列表也不折回已展开组，收起后迟到结果不回写', async t => {
  const archiveKey = archiveKeyOf(1, 100);
  const local = createStorage({ [archiveKey]: makeSnapshot(1, '归档') });
  const { element } = await openOptions(local);

  const [card] = findAll(element('#backup-list'), node => node.className === 'backup-group');
  toggleDetails(card, true);
  assert.equal(card.open, true);

  const enumerate = t.mock.method(local, 'getKeys').mock;
  let finishPreview;
  t.mock.method(local, 'get', () => new Promise(resolve => { finishPreview = resolve; }));

  const details = element('#backup-details');
  toggleDetails(details, true);
  assert.equal(enumerate.callCount(), 0);
  assert.match(element('#backup-output').textContent, /正在读取/);

  // 卡片实例与展开状态完全不受预览读取影响
  const [sameCard] = findAll(element('#backup-list'), node => node.className === 'backup-group');
  assert.equal(sameCard, card);
  assert.equal(sameCard.open, true);

  // 读取未完成时用户收起预览，随后返回的旧结果不能回写
  toggleDetails(details, false);
  assert.equal(element('#backup-output').textContent, '');
  finishPreview({ ...local.data });
  await flush();
  assert.equal(element('#backup-output').textContent, '');

  // 重新展开并成功读取，列表仍不重建
  t.mock.restoreAll();
  toggleDetails(details, true);
  await flush();
  assert.deepEqual(JSON.parse(element('#backup-output').textContent), local.data);
  assert.equal(findAll(element('#backup-list'), node => node.className === 'backup-group')[0], card);
});

test('预览已展开时连点刷新只执行一次，读取失败后可以重试', async t => {
  const archiveKey = archiveKeyOf(1, 100);
  const local = createStorage({ [archiveKey]: makeSnapshot(1, '归档') });
  const { element } = await openOptions(local);
  toggleDetails(element('#backup-details'), true);
  await flush();

  let rejectKeys, rejectRaw;
  const enumerate = t.mock.method(local, 'getKeys').mock;
  enumerate.mockImplementationOnce(() => new Promise((_, reject) => { rejectKeys = reject; }));
  const reads = t.mock.method(local, 'get').mock;
  reads.mockImplementationOnce(() => new Promise((_, reject) => { rejectRaw = reject; }));
  t.mock.method(console, 'error', () => {});

  const refresh = element('#refresh');
  for (let i = 0; i < 4; i++) refresh.click();
  assert.equal(enumerate.callCount(), 1);
  assert.equal(reads.callCount(), 1);
  assert.equal(refresh.disabled, true);

  rejectKeys(new Error('模拟索引读取失败'));
  rejectRaw(new Error('模拟原始读取失败'));
  await flush();
  assert.match(element('#backup-status').textContent, /读取备份失败/);
  assert.match(element('#backup-output').textContent, /读取原始 JSON 失败/);
  assert.equal(refresh.disabled, false);

  refresh.click();
  await flush();
  assert.equal(enumerate.callCount(), 2);
  assert.equal(refresh.disabled, false);
  assert.deepEqual(JSON.parse(element('#backup-output').textContent), local.data);
});

test('无痕设置页不会读写普通窗口的端口、开关或备份，并隐藏备份视图控件', async t => {
  const local = createStorage({ 'tabg:g:1': makeSnapshot(1, '普通窗口'), proxyPort: 1080 });
  const enumerate = t.mock.method(local, 'getKeys').mock;
  const reads = t.mock.method(local, 'get').mock;
  const { element, downloads } = await openOptions(local, true);
  element('#refresh').dispatchEvent(new Event('click'));
  element('#export').dispatchEvent(new Event('click'));
  toggleDetails(element('#backup-details'), true);
  change(element('#deduplicate'), false);
  const submit = new Event('submit', { cancelable: true });
  element('#proxy-form').dispatchEvent(submit);
  await flush();
  assert.equal(submit.defaultPrevented, true);
  assert.equal(enumerate.callCount(), 0);
  assert.equal(reads.callCount(), 0);
  assert.deepEqual(local.writes, []);
  assert.equal(element('#proxy-port').value, '');
  assert.equal(element('#proxy-port').disabled, true);
  assert.equal(element('#deduplicate').disabled, true);
  assert.equal(element('#fullscreen').disabled, true);
  assert.equal(element('#backup-toolbar').hidden, true);
  assert.equal(element('#backup-list').hidden, true);
  assert.equal(element('#backup-load-more').hidden, true);
  assert.equal(element('#backup-details').hidden, true);
  assert.deepEqual(downloads, []);
  assert.equal(element('#backup-output').textContent, '');
});

test('一个开关写入失败，另一个保存成功后仍提示需要重试的开关', async t => {
  const local = createStorage({}, { failSet: values => 'featureSettings.deduplicate' in values });
  t.mock.method(console, 'error', () => {});
  const { element } = await openOptions(local);
  change(element('#deduplicate'), false);
  change(element('#fullscreen'), false);
  await flush();
  assert.match(element('#feature-status').textContent, /未能保存.*合并相同网址/);
  assert.deepEqual(await loadFeatureSettings(), { deduplicate: true, fullscreen: false });
});

test('预览未刷新时，导出的 JSON 仍是点击时的最新备份', async () => {
  const key = 'tabg:g:1';
  const local = createStorage({ [key]: makeSnapshot(1, '原组名') });
  const { element, downloads } = await openOptions(local);
  toggleDetails(element('#backup-details'), true);
  await flush();
  await local.set({ [key]: makeSnapshot(1, '新组名') });
  element('#export').click();
  await flush();
  assert.equal(JSON.parse(element('#backup-output').textContent)[key].title, '原组名');
  assert.equal(JSON.parse(await downloads[0].text())[key].title, '新组名');
});

test('并发刷新晚于导出失败返回时，保留导出错误提示', async t => {
  const local = createStorage();
  const { element } = await openOptions(local);
  let finish;
  t.mock.method(local, 'getKeys', () => new Promise(resolve => { finish = resolve; }));
  t.mock.method(local, 'get', async () => { throw new Error('模拟读取失败'); });
  t.mock.method(console, 'error', () => {});
  element('#refresh').click();
  element('#export').click();
  await flush();
  finish([]);
  await flush();
  assert.match(element('#export-status').textContent, /导出备份失败/);
  assert.match(element('#backup-status').textContent, /已找到/);
});

for (const hasGetKeys of [true, false]) {
  test(`默认只拉取展示所需备份且不序列化原始 JSON，展开与导出按需读取全量（getKeys=${hasGetKeys}）`, async t => {
    const archive1 = archiveKeyOf(1, 100, 1);
    const archive2 = archiveKeyOf(2, 200, 2);
    const backups = {
      'tabg:g:1': makeSnapshot(1, '存活组'),
      [archive1]: makeSnapshot(1, '归档', { deletedAt: '1970-01-01T00:00:00.100Z' }),
      tabGroupBackup: { groups: {} },
    };
    const local = createStorage({ ...backups, 'tabg:meta': {}, proxyPort: 8080 });
    if (!hasGetKeys) delete local.getKeys;
    const enumerate = hasGetKeys ? t.mock.method(local, 'getKeys').mock : undefined;
    const get = t.mock.method(local, 'get').mock;
    const stringify = t.mock.method(JSON, 'stringify').mock;
    const { element, downloads } = await openOptions(local);
    const output = element('#backup-output');
    const status = element('#backup-status');
    assert.match(status.textContent, /1 份组快照、1 条历史归档.*旧版.*约/);
    assert.equal(output.textContent, '');
    assert.equal(stringify.callCount(), 0);
    const backupReads = get.calls.map(call => call.arguments[0]).filter(keys =>
      keys == null || [keys].flat().some(key => Object.hasOwn(backups, key)));
    assert.deepEqual(backupReads, hasGetKeys ? [['tabg:g:1', archive1]] : [null]);
    if (hasGetKeys) assert.equal(enumerate.callCount(), 1);

    backups[archive2] = local.data[archive2] = makeSnapshot(2, '新归档', { deletedAt: '1970-01-01T00:00:00.200Z' });
    get.resetCalls();
    element('#refresh').click();
    await flush();
    assert.match(status.textContent, /2 条历史归档/);
    assert.deepEqual(
      get.calls.map(call => call.arguments[0]),
      hasGetKeys ? [['tabg:g:1', archive2, archive1]] : [null],
    );
    assert.equal(stringify.callCount(), 0);

    const details = element('#backup-details');
    toggleDetails(details, true);
    await flush();
    assert.deepEqual(JSON.parse(output.textContent), backups);
    assert.equal(get.calls.at(-1).arguments[0], null);

    backups['tabg:g:1'] = local.data['tabg:g:1'] = makeSnapshot(1, '更新组名');
    element('#refresh').click();
    await flush();
    assert.deepEqual(JSON.parse(output.textContent), backups);
    toggleDetails(details, false);
    assert.equal(output.textContent, '');

    delete backups['tabg:g:1'];
    delete local.data['tabg:g:1'];
    element('#export').click();
    await flush();
    assert.deepEqual(JSON.parse(await downloads[0].text()), backups);
    assert.equal(local.data.proxyPort, 8080);
    assert.equal(output.textContent, '');
  });
}

test('备份列表按删除时间倒序分页读取，点击加载更多拉取下一页，失败可重试', async t => {
  const initial = {
    'tabg:g:1': makeSnapshot(1, '存活旧', { updatedAt: '2026-01-01T00:00:00.000Z' }),
    'tabg:g:2': makeSnapshot(2, '存活新', { updatedAt: '2026-01-02T00:00:00.000Z' }),
  };
  for (let i = 1; i <= 25; i++) {
    initial[archiveKeyOf(i, i * 1000, i)] = makeSnapshot(i, `归档-${i}`, {
      deletedAt: new Date(i * 1000).toISOString(),
    });
  }
  const local = createStorage(initial);
  const get = t.mock.method(local, 'get').mock;
  const { element } = await openOptions(local);

  const backupReads = get.calls
    .map(call => call.arguments[0])
    .filter(keys => Array.isArray(keys) && keys.some(key => key.startsWith('tabg:')));
  assert.equal(backupReads.length, 1);
  // 2 份存活组 + 首屏 20 条最近归档，不读取第 21~25 条旧归档
  assert.equal(backupReads[0].length, 22);
  assert.equal(backupReads[0].includes(archiveKeyOf(25, 25_000, 25)), true);
  assert.equal(backupReads[0].includes(archiveKeyOf(5, 5_000, 5)), false);

  const titles = () => findAll(element('#backup-list'), node => node.className.includes('group-title')).map(n => n.textContent);
  const initialTitles = titles();
  assert.deepEqual(initialTitles.slice(0, 4), ['存活新', '存活旧', '归档-25', '归档-24']);
  assert.equal(initialTitles.at(-1), '归档-6');

  // 翻页前展开首张归档卡片，验证增量追加不会重建已有卡片也不折回展开态
  const firstArchiveCard = findAll(element('#backup-list'), node => node.className === 'backup-group')[2];
  toggleDetails(firstArchiveCard, true);

  const loadMore = element('#backup-load-more');
  assert.equal(loadMore.hidden, false);
  assert.match(loadMore.textContent, /剩余 5 条/);

  // 加载更多失败时保留错误提示并允许重试
  t.mock.method(console, 'error', () => {});
  get.mockImplementationOnce(async () => { throw new Error('模拟翻页失败'); });
  loadMore.click();
  await flush();
  assert.match(element('#backup-search-status').textContent, /加载更多归档失败/);
  assert.equal(loadMore.disabled, false);

  loadMore.click();
  await flush();
  assert.equal(loadMore.hidden, true);
  assert.equal(element('#backup-search-status').hidden, true);
  assert.equal(titles().length, 27);
  assert.equal(titles().at(-1), '归档-1');
  const cardsAfterLoad = findAll(element('#backup-list'), node => node.className === 'backup-group');
  assert.equal(cardsAfterLoad[2], firstArchiveCard);
  assert.equal(firstArchiveCard.open, true);
});

test('折叠卡片按需懒挂载，展开后渲染安全链接并支持复制，搜索防抖且按需拉取剩余归档', async t => {
  const initial = {
    'tabg:g:1': makeSnapshot(1, '常用工具', {
      tabs: [
        { url: 'https://example.com/docs', title: '开发文档' },
        { url: 'javascript:alert(1)', title: '危险协议' },
        { url: 'chrome://settings/', title: '浏览器设置' },
      ],
    }),
  };
  for (let i = 1; i <= 22; i++) {
    initial[archiveKeyOf(i, i * 1000, i)] = makeSnapshot(i, i === 1 ? '历史项目 Alpha' : `归档-${i}`, {
      tabs: [{ url: `https://site.test/${i}`, title: i === 1 ? '目标页面 Beta' : `页面 ${i}` }],
      deletedAt: new Date(i * 1000).toISOString(),
    });
  }
  const local = createStorage(initial);
  const { element, copied } = await openOptions(local);

  // 未展开前不挂载卡片主体与链接 DOM
  assert.equal(findAll(element('#backup-list'), node => node.className === 'backup-group-body').length, 0);
  assert.equal(findAll(element('#backup-list'), node => node.tagName === 'A').length, 0);

  // 展开「常用工具」卡片后才挂载主体，重复开关不重复挂载
  const [firstCard] = findAll(element('#backup-list'), node => node.className === 'backup-group');
  toggleDetails(firstCard, true);
  assert.equal(findAll(firstCard, node => node.className === 'backup-group-body').length, 1);
  toggleDetails(firstCard, false);
  toggleDetails(firstCard, true);
  assert.equal(findAll(firstCard, node => node.className === 'backup-group-body').length, 1);

  // 校验安全链接：只有 https 渲染为 <a>，javascript: 和 chrome:// 渲染为普通文本
  const links = findAll(firstCard, node => node.tagName === 'A');
  assert.equal(links.some(link => link.href === 'https://example.com/docs'), true);
  assert.equal(links.some(link => link.href.startsWith('javascript:') || link.href.startsWith('chrome:')), false);
  const nonLinkTexts = findAll(firstCard, node => node.className === 'backup-tab-text').map(n => n.textContent);
  assert.deepEqual(nonLinkTexts, ['危险协议', '浏览器设置']);

  // 测试复制全部网址和复制 Markdown
  const buttons = findAll(firstCard, node => node.tagName === 'BUTTON');
  buttons[0].click();
  buttons[1].click();
  await flush();
  assert.equal(copied[0], 'https://example.com/docs\njavascript:alert(1)\nchrome://settings/');
  assert.match(copied[1], /^## 常用工具\n- \[开发文档\]\(https:\/\/example\.com\/docs\)/);
  assert.equal(buttons[0].textContent, '已复制');

  // 搜索防抖：连续输入期间不立刻拉取存储，停顿后拉取剩余旧归档并命中第 22 条
  const reads = t.mock.method(local, 'get').mock;
  const search = element('#backup-search');
  search.value = 'alpha';
  search.dispatchEvent(new Event('input'));
  assert.equal(reads.callCount(), 0);
  search.value = 'alpha beta';
  search.dispatchEvent(new Event('input'));
  assert.equal(reads.callCount(), 0);

  await waitFor(() => element('#backup-search-status').textContent.includes('0 份存活组、1 条历史归档'));
  assert.equal(reads.callCount(), 1);
  const matchedTitles = findAll(element('#backup-list'), node => node.className.includes('group-title')).map(n => n.textContent);
  assert.deepEqual(matchedTitles, ['历史项目 Alpha']);
  assert.equal(element('#backup-load-more').hidden, true);

  // 无匹配提示
  search.value = '完全不存在的关键字';
  search.dispatchEvent(new Event('input'));
  await waitFor(() => findAll(element('#backup-list'), node => node.className === 'backup-empty').length > 0);
  assert.match(findAll(element('#backup-list'), node => node.className === 'backup-empty')[0].textContent, /没有找到/);

  // 清空搜索立即恢复列表，不等待防抖
  search.value = '';
  search.dispatchEvent(new Event('input'));
  assert.equal(element('#backup-search-status').hidden, true);
  assert.equal(findAll(element('#backup-list'), node => node.className.includes('group-title')).length, 23);
});

test('搜索命中大量归档时分批渲染，点击显示更多增量追加且保留已展开卡片', async () => {
  const initial = {};
  for (let i = 1; i <= 25; i++) {
    initial[archiveKeyOf(i, i * 1000, i)] = makeSnapshot(i, `共享项目-${i}`, {
      deletedAt: new Date(i * 1000).toISOString(),
    });
  }
  const local = createStorage(initial);
  const { element } = await openOptions(local);

  const search = element('#backup-search');
  search.value = '共享项目';
  search.dispatchEvent(new Event('input'));
  await waitFor(() => element('#backup-search-status').textContent.includes('25 条历史归档'));

  const cards = () => findAll(element('#backup-list'), node => node.className === 'backup-group');
  assert.equal(cards().length, 20);
  const loadMore = element('#backup-load-more');
  assert.equal(loadMore.hidden, false);
  assert.match(loadMore.textContent, /剩余 5 条/);

  const firstCard = cards()[0];
  toggleDetails(firstCard, true);

  loadMore.click();
  assert.equal(cards().length, 25);
  assert.equal(loadMore.hidden, true);
  assert.equal(cards()[0], firstCard);
  assert.equal(firstCard.open, true);
});

test('开关首次读取完成前禁用，读取失败保持禁用，切回重试成功后启用', async t => {
  const local = createStorage({ 'featureSettings.deduplicate': false });
  t.mock.method(console, 'error', () => {});
  const originalGet = local.get;
  let failOnce = true;
  local.get = async keys => {
    if (failOnce && [keys].flat().includes('featureSettings')) {
      failOnce = false;
      throw new Error('模拟首次读取失败');
    }
    return originalGet(keys);
  };
  const { element, page } = await openOptions(local);
  assert.equal(element('#deduplicate').disabled, true);
  assert.equal(element('#fullscreen').disabled, true);
  assert.match(element('#feature-status').textContent, /读取设置失败/);

  page.dispatchEvent(new Event('focus'));
  await flush();
  assert.equal(element('#deduplicate').disabled, false);
  assert.equal(element('#fullscreen').disabled, false);
  assert.equal(element('#deduplicate').checked, false);
  assert.equal(element('#fullscreen').checked, true);
  assert.equal(element('#feature-status').textContent, '更改立即生效');
});

test('代理端口校验纯整数、保存后规范化，切回其他设置页自动同步且不覆盖未保存输入', async () => {
  const local = createStorage({ proxyPort: 7890 });
  const first = await openOptions(local);
  const second = await openOptions(local);
  assert.equal(first.element('#proxy-port').value, '7890');
  assert.equal(second.element('#proxy-port').value, '7890');

  // 拒绝科学计数法等非纯整数输入
  first.element('#proxy-port').value = '1e3';
  first.element('#proxy-port').dispatchEvent(new Event('input'));
  first.element('#proxy-form').dispatchEvent(new Event('submit'));
  await flush();
  assert.match(first.element('#proxy-status').textContent, /1–65535/);
  assert.equal(local.data.proxyPort, 7890);

  // 保存合法输入后规范化并允许另一页切回时同步
  first.element('#proxy-port').value = '001080';
  first.element('#proxy-port').dispatchEvent(new Event('input'));
  first.element('#proxy-form').dispatchEvent(new Event('submit'));
  await flush();
  assert.equal(first.element('#proxy-port').value, '1080');
  assert.equal(local.data.proxyPort, 1080);

  second.page.dispatchEvent(new Event('focus'));
  await flush();
  assert.equal(second.element('#proxy-port').value, '1080');

  // 未保存编辑时切回不覆盖输入
  second.element('#proxy-port').value = '2080';
  second.element('#proxy-port').dispatchEvent(new Event('input'));
  local.data.proxyPort = 3080;
  second.page.dispatchEvent(new Event('focus'));
  await flush();
  assert.equal(second.element('#proxy-port').value, '2080');
});

test('导出 JSON 使用本地日期命名并延迟撤销 Blob URL，点击异常时立即撤销', async t => {
  const scheduled = [];
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    scheduled.push({ callback, delay });
    return 0;
  });
  const NativeDate = globalThis.Date;
  class FakeDate extends NativeDate {
    constructor(...args) {
      if (args.length === 0) super('2026-01-01T23:30:00.000Z');
      else super(...args);
    }
    getFullYear() { return 2026; }
    getMonth() { return 0; }
    getDate() { return 2; }
  }
  globalThis.Date = FakeDate;
  t.after(() => { globalThis.Date = NativeDate; });

  const local = createStorage({ 'tabg:g:1': makeSnapshot(1, '测试组') });
  const { element, downloadLinks } = await openOptions(local);

  element('#export').click();
  await flush();
  assert.equal(downloadLinks.length, 1);
  assert.equal(downloadLinks[0].download, 'tab-group-backup-2026-01-02.json');
  assert.equal(scheduled.length, 1);
  assert.ok(scheduled[0].delay >= 1000, `撤销延迟过短：${scheduled[0].delay}`);
  assert.ok(resolveObjectURL(downloadLinks[0].href));

  scheduled[0].callback();
  assert.equal(resolveObjectURL(downloadLinks[0].href), undefined);

  t.mock.method(console, 'error', () => {});
  let leakedUrl;
  document.createElement = () => ({
    click() {
      leakedUrl = this.href;
      throw new Error('模拟下载触发失败');
    },
  });
  element('#export').click();
  await flush();
  assert.ok(leakedUrl);
  assert.equal(resolveObjectURL(leakedUrl), undefined);
  assert.match(element('#export-status').textContent, /导出备份失败/);
});

test('代理端口保存期间的慢读数不覆盖新值，保存途中再编辑给出准确提示，读取失败不盖掉保存失败', async t => {
  const local = createStorage({ proxyPort: 7890 });
  const { element, page } = await openOptions(local);
  const portInput = element('#proxy-port');
  const form = element('#proxy-form');
  const status = element('#proxy-status');

  // 慢返回旧读数在保存成功后到达，不覆盖新端口
  let finishRead;
  const originalGet = local.get;
  local.get = () => new Promise(resolve => { finishRead = resolve; });
  page.dispatchEvent(new Event('focus'));
  portInput.value = '1080';
  portInput.dispatchEvent(new Event('input'));
  form.dispatchEvent(new Event('submit'));
  await flush();
  assert.equal(portInput.value, '1080');
  assert.equal(status.textContent, '代理端口已保存');

  finishRead({ proxyPort: 7890 });
  await flush();
  assert.equal(portInput.value, '1080');
  assert.equal(status.textContent, '代理端口已保存');

  // 保存途中继续编辑输入框，保留新输入并提示仍有未保存修改
  local.get = originalGet;
  let finishSave;
  chrome.runtime.sendMessage = async message => {
    await new Promise(resolve => { finishSave = resolve; });
    if (message.operation === 'savePort') await local.set({ proxyPort: message.port });
    return { ok: true };
  };
  portInput.value = '2080';
  portInput.dispatchEvent(new Event('input'));
  form.dispatchEvent(new Event('submit'));
  portInput.value = '3080';
  portInput.dispatchEvent(new Event('input'));
  finishSave();
  await flush();
  assert.equal(portInput.value, '3080');
  assert.match(status.textContent, /2080.*未保存/);

  // 未改动输入直接重试保存失败后，切回时的读取失败不覆盖保存失败提示
  t.mock.method(console, 'error', () => {});
  chrome.runtime.sendMessage = async message => {
    if (message.operation === 'savePort') await local.set({ proxyPort: message.port });
    return { ok: true };
  };
  form.dispatchEvent(new Event('submit'));
  await flush();
  assert.equal(status.textContent, '代理端口已保存');

  chrome.runtime.sendMessage = async () => ({ ok: false });
  form.dispatchEvent(new Event('submit'));
  await flush();
  assert.match(status.textContent, /保存失败/);

  local.get = async () => { throw new Error('模拟切回读取失败'); };
  page.dispatchEvent(new Event('focus'));
  await flush();
  assert.match(status.textContent, /保存失败/);

  // 保存失败后即使切回读取成功，也不覆盖当前端口或清空保存失败提示
  local.data.proxyPort = 9090;
  local.get = originalGet;
  page.dispatchEvent(new Event('focus'));
  await flush();
  assert.equal(portInput.value, '3080');
  assert.match(status.textContent, /保存失败/);
});

test('刷新备份列表期间输入搜索不会读旧索引或污染新列表', async t => {
  const initial = {};
  for (let i = 1; i <= 22; i++) {
    initial[archiveKeyOf(i, i * 1000, i)] = makeSnapshot(i, i === 1 ? '旧命中的归档' : `旧归档-${i}`, {
      deletedAt: new Date(i * 1000).toISOString(),
    });
  }
  const local = createStorage(initial);
  const { element } = await openOptions(local);

  // 刷新开始前先替换存储数据，并挂起新索引首屏读取，模拟刷新途中触发搜索
  const nextData = {};
  for (let i = 1; i <= 22; i++) {
    nextData[archiveKeyOf(i, (100 + i) * 1000, 100 + i)] = makeSnapshot(
      i,
      i === 1 ? '新命中的归档' : `新归档-${i}`,
      { deletedAt: new Date((100 + i) * 1000).toISOString() },
    );
  }
  const nextStorage = createStorage(nextData);
  let finishNextEntries;
  const originalGet = nextStorage.get;
  let paused = true;
  local.getKeys = () => nextStorage.getKeys();
  local.getBytesInUse = keys => nextStorage.getBytesInUse(keys);
  local.get = keys => {
    if (paused && Array.isArray(keys)) {
      paused = false;
      return new Promise(resolve => {
        finishNextEntries = () => resolve(originalGet(keys));
      });
    }
    return originalGet(keys);
  };

  element('#refresh').click();
  await waitFor(() => typeof finishNextEntries === 'function');

  // 刷新未完成时输入搜索并等待防抖触发，不应按旧索引发起读取
  const search = element('#backup-search');
  search.value = '命中的归档';
  search.dispatchEvent(new Event('input'));
  await new Promise(resolve => setTimeout(resolve, 160));

  finishNextEntries();
  await waitFor(() => element('#backup-search-status').textContent.includes('1 条历史归档'));
  const titles = findAll(element('#backup-list'), node => node.className.includes('group-title')).map(n => n.textContent);
  assert.deepEqual(titles, ['新命中的归档']);
  assert.equal(element('#backup-load-more').hidden, true);
  t.mock.restoreAll();
});

test('超范围归档时间戳显示时间未知，首屏全部畸形且仍有下一页时不误显空状态，连点复制不提前复位', async t => {
  const outOfRangeKey = archiveKeyOf(1, 9_000_000_000_000_000, 999);
  const initial = { [outOfRangeKey]: makeSnapshot(1, '极限时间归档') };
  const { element } = await openOptions(createStorage(initial));
  const [meta] = findAll(element('#backup-list'), node => node.className === 'group-meta');
  assert.match(meta.textContent, /删除于 时间未知/);
  assert.equal(meta.textContent.includes('NaN'), false);

  // 首屏 20 条均为畸形快照、第 2 页仍有 2 条（先测试第 2 页也是畸形时最终显示空状态）
  const brokenData = {};
  for (let i = 1; i <= 22; i++) {
    brokenData[archiveKeyOf(i, i * 1000, i)] = { broken: true };
  }
  const brokenPage = await openOptions(createStorage(brokenData));
  assert.equal(findAll(brokenPage.element('#backup-list'), node => node.className === 'backup-empty').length, 0);
  assert.equal(brokenPage.element('#backup-load-more').hidden, false);
  brokenPage.element('#backup-load-more').click();
  await flush();
  assert.equal(brokenPage.element('#backup-load-more').hidden, true);
  assert.equal(findAll(brokenPage.element('#backup-list'), node => node.className === 'backup-empty').length, 1);

  // 连点复制按钮：首次写入完成后不安排过时定时器盖掉第二次点击的状态
  const timers = [];
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    const entry = { callback, delay, cleared: false };
    timers.push(entry);
    return entry;
  });
  t.mock.method(globalThis, 'clearTimeout', entry => {
    if (entry && typeof entry === 'object') entry.cleared = true;
  });

  const copyPage = await openOptions(createStorage({ 'tabg:g:1': makeSnapshot(1, '复制测试') }));
  const [card] = findAll(copyPage.element('#backup-list'), node => node.className === 'backup-group');
  toggleDetails(card, true);
  const [copyButton] = findAll(card, node => node.tagName === 'BUTTON');

  const resolvers = [];
  navigator.clipboard.writeText = () => new Promise(resolve => resolvers.push(resolve));
  copyButton.click();
  copyButton.click();
  resolvers[0]();
  await flush();
  // 首次点击已过时，既不改文案也不调度定时器
  assert.equal(timers.length, 0);
  resolvers[1]();
  await flush();
  assert.equal(copyButton.textContent, '已复制');
  assert.equal(timers.length, 1);
  timers[0].callback();
  assert.equal(copyButton.textContent, '复制全部网址');
});
