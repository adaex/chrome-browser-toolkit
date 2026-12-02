import {
  formatBackupMarkdown,
  formatBackupUrls,
  formatBytes,
  isClickableBackupUrl,
  matchesBackupQuery,
  readBackupEntries,
  readBackupIndex,
  readBackups,
  type BackupEntry,
  type BackupIndex,
} from './worker/backup.js';
import { isValidProxyPort, parseProxyPort, PROXY_PORT_KEY, saveProxyPort } from './worker/proxy.js';
import { Queue } from './worker/queue.js';
import {
  FEATURE_SETTINGS_KEYS,
  type FeatureSettings,
  parseFeatureSettings,
  saveFeatureSetting,
} from './worker/settings.js';
import { showStatus, startProxyStatusIconSync } from './ui.js';

const featureInputs = [
  ['deduplicate', document.querySelector<HTMLInputElement>('#deduplicate')!],
  ['fullscreen', document.querySelector<HTMLInputElement>('#fullscreen')!],
] as const;
const featureStatus = document.querySelector<HTMLParagraphElement>('#feature-status')!;
const proxyForm = document.querySelector<HTMLFormElement>('#proxy-form')!;
const proxyPort = document.querySelector<HTMLInputElement>('#proxy-port')!;
const proxySave = document.querySelector<HTMLButtonElement>('#proxy-save')!;
const proxyStatus = document.querySelector<HTMLParagraphElement>('#proxy-status')!;
const proxyStatusIcon = document.querySelector<HTMLImageElement>('#proxy-status-icon')!;
const backupStatus = document.querySelector<HTMLParagraphElement>('#backup-status')!;
const exportStatus = document.querySelector<HTMLParagraphElement>('#export-status')!;
const backupToolbar = document.querySelector<HTMLDivElement>('#backup-toolbar')!;
const backupSearch = document.querySelector<HTMLInputElement>('#backup-search')!;
const backupSearchStatus = document.querySelector<HTMLParagraphElement>('#backup-search-status')!;
const backupList = document.querySelector<HTMLDivElement>('#backup-list')!;
const backupLoadMore = document.querySelector<HTMLButtonElement>('#backup-load-more')!;
const backupDetails = document.querySelector<HTMLDetailsElement>('#backup-details')!;
const backupOutput = document.querySelector<HTMLPreElement>('#backup-output')!;
const refreshButton = document.querySelector<HTMLButtonElement>('#refresh')!;
const exportButton = document.querySelector<HTMLButtonElement>('#export')!;

let settingsChangeVersion = 0;
let settingsInitialized = false;
let portEditVersion = 0;
let savedPortEditVersion = 0;
let portWriteVersion = 0;
let savingProxyPort = false;
let failedPortSave = false;
let showingProxyReadError = false;
const settingsSaveQueue = new Queue();
const inIncognitoContext = chrome.extension?.inIncognitoContext === true;

const EXPORT_REVOKE_DELAY_MS = 10_000;
const ARCHIVE_PAGE_SIZE = 20;
const COPY_FEEDBACK_DELAY_MS = 1500;

let settingsReadVersion = 0;
let showingReadError = false;
const settingEdits = { deduplicate: 0, fullscreen: 0 };
let settledSettingsVersion = 0; // 保存队列按编辑顺序完成，包括失败的写入
const failedSettings = new Set<keyof FeatureSettings>();
const featureLabels = { deduplicate: '合并相同网址', fullscreen: '新窗口并入全屏窗口' };

function formatLocalDate(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(part => String(part).padStart(2, '0'))
    .join('-');
}

function formatLocalDateTime(value: string | number | undefined): string {
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) return '时间未知';
  const date = new Date(ms);
  const time = [date.getHours(), date.getMinutes()].map(part => String(part).padStart(2, '0')).join(':');
  return `${formatLocalDate(date)} ${time}`;
}

function compareUpdatedAtDesc(a: BackupEntry, b: BackupEntry): number {
  const aMs = Date.parse(a.snapshot.updatedAt);
  const bMs = Date.parse(b.snapshot.updatedAt);
  const aValid = Number.isFinite(aMs);
  const bValid = Number.isFinite(bMs);
  if (aValid && bValid && bMs !== aMs) return bMs - aMs;
  if (aValid !== bValid) return aValid ? -1 : 1;
  return a.snapshot.id - b.snapshot.id;
}

function setFeatureInputsDisabled(disabled: boolean) {
  for (const [, input] of featureInputs) input.disabled = disabled;
}

function saveSetting(feature: keyof FeatureSettings, enabled: boolean) {
  const version = ++settingsChangeVersion;
  settingEdits[feature] = version;
  showingReadError = false;
  showStatus(featureStatus, '正在保存…');

  // 连续改动按顺序落盘，避免较早的写请求最后完成、把新开关状态覆盖掉
  settingsSaveQueue.run(async () => {
    try {
      await saveFeatureSetting(feature, enabled);
      failedSettings.delete(feature);
    } catch (error) {
      failedSettings.add(feature);
      console.error(error);
    }
    settledSettingsVersion = version;
    if (version !== settingsChangeVersion) return;
    if (failedSettings.size) {
      const labels = [...failedSettings].map(key => featureLabels[key]).join('、');
      showStatus(featureStatus, `未能保存“${labels}”，请重新设置`, true);
    } else {
      showStatus(featureStatus, '已保存，更改立即生效');
    }
  });
}

let backupLoadVersion = 0;
let backupIndex: BackupIndex | undefined;
let activeEntries: BackupEntry[] = [];
let loadedArchiveEntries: BackupEntry[] = [];
let loadedArchiveCount = 0;
let archiveLoadTail = Promise.resolve();
let loadingMoreArchives = false;
let loadingAllArchivesVersion = 0;
let loadingAllArchives: Promise<void> | undefined;
let searchQuery = '';

const copyResetTimers = new WeakMap<HTMLButtonElement, ReturnType<typeof setTimeout>>();

async function copyText(button: HTMLButtonElement, defaultLabel: string, text: string) {
  const previousTimer = copyResetTimers.get(button);
  if (previousTimer !== undefined) clearTimeout(previousTimer);
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = '已复制';
  } catch (error) {
    console.error(error);
    button.textContent = '复制失败';
  }
  const timer = setTimeout(() => {
    button.textContent = defaultLabel;
    copyResetTimers.delete(button);
  }, COPY_FEEDBACK_DELAY_MS);
  copyResetTimers.set(button, timer);
}

function createBackupGroupCard(entry: BackupEntry): HTMLDetailsElement {
  const { snapshot, kind, deletedAtMs } = entry;
  const details = document.createElement('details');
  details.className = 'backup-group';

  const summary = document.createElement('summary');
  const dot = document.createElement('span');
  dot.className = 'group-dot';
  dot.setAttribute('data-color', snapshot.color);

  const title = document.createElement('span');
  const hasTitle = snapshot.title.trim().length > 0;
  title.className = hasTitle ? 'group-title' : 'group-title untitled';
  title.textContent = hasTitle ? snapshot.title : '未命名标签组';

  const meta = document.createElement('span');
  meta.className = 'group-meta';
  const timeText = kind === 'archived'
    ? `删除于 ${formatLocalDateTime(deletedAtMs ?? snapshot.deletedAt)}`
    : formatLocalDateTime(snapshot.updatedAt);
  meta.textContent = `${snapshot.tabs.length} 个标签 · ${timeText}`;

  summary.append(dot, title, meta);

  const body = document.createElement('div');
  body.className = 'backup-group-body';

  const actions = document.createElement('div');
  actions.className = 'backup-group-actions';

  const copyUrlsButton = document.createElement('button');
  copyUrlsButton.className = 'button small';
  copyUrlsButton.type = 'button';
  copyUrlsButton.textContent = '复制全部网址';
  copyUrlsButton.addEventListener('click', () => {
    void copyText(copyUrlsButton, '复制全部网址', formatBackupUrls(snapshot));
  });

  const copyMarkdownButton = document.createElement('button');
  copyMarkdownButton.className = 'button small';
  copyMarkdownButton.type = 'button';
  copyMarkdownButton.textContent = '复制 Markdown';
  copyMarkdownButton.addEventListener('click', () => {
    void copyText(copyMarkdownButton, '复制 Markdown', formatBackupMarkdown(snapshot));
  });

  actions.append(copyUrlsButton, copyMarkdownButton);

  const list = document.createElement('ol');
  list.className = 'backup-tabs';
  for (const tab of snapshot.tabs) {
    const item = document.createElement('li');
    item.className = 'backup-tab';

    const label = tab.title.trim() || tab.url;
    if (isClickableBackupUrl(tab.url)) {
      const link = document.createElement('a');
      link.className = 'backup-tab-link';
      link.href = tab.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = label;
      item.append(link);
    } else {
      const text = document.createElement('span');
      text.className = 'backup-tab-text';
      text.textContent = label;
      item.append(text);
    }

    const urlText = document.createElement('span');
    urlText.className = 'backup-tab-url';
    urlText.title = tab.url;
    urlText.textContent = tab.url;
    item.append(urlText);
    list.append(item);
  }

  body.append(actions, list);
  details.append(summary, body);
  return details;
}

function createBackupSection(headingText: string, entries: BackupEntry[]): HTMLElement {
  const section = document.createElement('div');
  section.className = 'backup-section';

  const heading = document.createElement('h3');
  heading.className = 'backup-section-title';
  heading.textContent = headingText;
  section.append(heading);

  for (const entry of entries) section.append(createBackupGroupCard(entry));
  return section;
}

function updateLoadMoreButton() {
  if (!backupIndex || searchQuery.length > 0) {
    backupLoadMore.hidden = true;
    return;
  }
  const remaining = backupIndex.archivedKeys.length - loadedArchiveCount;
  if (remaining <= 0) {
    backupLoadMore.hidden = true;
    return;
  }
  backupLoadMore.hidden = false;
  backupLoadMore.disabled = loadingMoreArchives;
  backupLoadMore.textContent = loadingMoreArchives
    ? '正在加载…'
    : `加载更多归档（剩余 ${remaining} 条）`;
}

function renderBackupList() {
  if (!backupIndex) {
    backupList.replaceChildren();
    backupLoadMore.hidden = true;
    return;
  }

  const query = searchQuery;
  const visibleActive = query ? activeEntries.filter(entry => matchesBackupQuery(entry, query)) : activeEntries;
  const visibleArchived = query
    ? loadedArchiveEntries.filter(entry => matchesBackupQuery(entry, query))
    : loadedArchiveEntries;

  const nodes: HTMLElement[] = [];
  if (visibleActive.length) {
    nodes.push(createBackupSection(`当前存活组（${visibleActive.length}）`, visibleActive));
  }
  if (visibleArchived.length) {
    const label = query || loadedArchiveCount >= backupIndex.archivedKeys.length
      ? `历史归档（${visibleArchived.length}）`
      : `最近归档（已显示 ${visibleArchived.length} / ${backupIndex.archivedKeys.length}）`;
    nodes.push(createBackupSection(label, visibleArchived));
  }

  const allArchivesLoaded = loadedArchiveCount >= backupIndex.archivedKeys.length;
  if (!nodes.length && (!query || allArchivesLoaded)) {
    const empty = document.createElement('p');
    empty.className = 'backup-empty';
    empty.textContent = query ? '没有找到匹配的标签组' : '暂无标签组备份';
    nodes.push(empty);
  }

  backupList.replaceChildren(...nodes);

  if (query && allArchivesLoaded) {
    backupSearchStatus.hidden = false;
    showStatus(
      backupSearchStatus,
      `匹配到 ${visibleActive.length} 份存活组、${visibleArchived.length} 条历史归档`,
    );
  } else if (!query) {
    backupSearchStatus.hidden = true;
    showStatus(backupSearchStatus, '');
  }

  updateLoadMoreButton();
}

function enqueueArchiveLoad(version: number, task: () => Promise<void>): Promise<void> {
  const run = archiveLoadTail.then(async () => {
    if (version !== backupLoadVersion) return;
    await task();
  });
  archiveLoadTail = run.catch(() => {});
  return run;
}

async function loadMoreArchives() {
  if (!backupIndex || loadingMoreArchives || searchQuery.length > 0) return;
  const version = backupLoadVersion;
  if (loadedArchiveCount >= backupIndex.archivedKeys.length) return;

  loadingMoreArchives = true;
  backupSearchStatus.hidden = true;
  showStatus(backupSearchStatus, '');
  updateLoadMoreButton();
  try {
    await enqueueArchiveLoad(version, async () => {
      if (!backupIndex) return;
      const batchKeys = backupIndex.archivedKeys
        .slice(loadedArchiveCount, loadedArchiveCount + ARCHIVE_PAGE_SIZE)
        .map(item => item.key);
      if (!batchKeys.length) return;
      const entries = await readBackupEntries(batchKeys, backupIndex.preloaded);
      if (version !== backupLoadVersion) return;
      loadedArchiveEntries.push(...entries);
      loadedArchiveCount += batchKeys.length;
    });
    if (version !== backupLoadVersion) return;
    loadingMoreArchives = false;
    renderBackupList();
  } catch (error) {
    if (version !== backupLoadVersion) return;
    loadingMoreArchives = false;
    updateLoadMoreButton();
    if (!searchQuery) {
      backupSearchStatus.hidden = false;
      showStatus(backupSearchStatus, '加载更多归档失败，请重试', true);
    }
    console.error(error);
  }
}

function ensureAllArchivesLoaded(version: number): Promise<void> {
  if (!backupIndex || loadedArchiveCount >= backupIndex.archivedKeys.length) return Promise.resolve();
  if (loadingAllArchives && loadingAllArchivesVersion === version) return loadingAllArchives;

  loadingAllArchivesVersion = version;
  backupSearchStatus.hidden = false;
  showStatus(backupSearchStatus, '正在搜索全部历史归档…');

  const pending = enqueueArchiveLoad(version, async () => {
    if (!backupIndex) return;
    const remainingKeys = backupIndex.archivedKeys.slice(loadedArchiveCount).map(item => item.key);
    if (!remainingKeys.length) return;
    const entries = await readBackupEntries(remainingKeys, backupIndex.preloaded);
    if (version !== backupLoadVersion) return;
    loadedArchiveEntries.push(...entries);
    loadedArchiveCount += remainingKeys.length;
  }).then(() => {
    if (version !== backupLoadVersion) return;
    renderBackupList();
  }, error => {
    if (version !== backupLoadVersion) return;
    if (searchQuery) {
      backupSearchStatus.hidden = false;
      showStatus(backupSearchStatus, '读取历史归档失败，请刷新重试', true);
    }
    console.error(error);
  }).finally(() => {
    if (loadingAllArchives === pending) loadingAllArchives = undefined;
  });

  loadingAllArchives = pending;
  return pending;
}

function handleBackupSearch() {
  searchQuery = (backupSearch.value ?? '').trim();
  if (!backupIndex) return;
  if (searchQuery && loadedArchiveCount < backupIndex.archivedKeys.length) {
    renderBackupList();
    void ensureAllArchivesLoaded(backupLoadVersion);
    return;
  }
  renderBackupList();
}

async function loadBackups() {
  const version = ++backupLoadVersion;
  refreshButton.disabled = true;
  loadingMoreArchives = false;
  loadingAllArchives = undefined;
  backupLoadMore.hidden = true;
  backupSearchStatus.hidden = true;
  showStatus(backupStatus, '正在读取…');
  try {
    const index = await readBackupIndex(backupDetails.open);
    if (version !== backupLoadVersion) return;

    const wantAllArchives = searchQuery.length > 0;
    const initialArchiveKeys = (wantAllArchives
      ? index.archivedKeys
      : index.archivedKeys.slice(0, ARCHIVE_PAGE_SIZE)
    ).map(item => item.key);
    const loaded = await readBackupEntries([...index.activeKeys, ...initialArchiveKeys], index.preloaded);
    if (version !== backupLoadVersion) return;

    backupIndex = index;
    activeEntries = loaded.filter(entry => entry.kind === 'active').sort(compareUpdatedAtDesc);
    loadedArchiveEntries = loaded.filter(entry => entry.kind === 'archived');
    loadedArchiveCount = initialArchiveKeys.length;

    if (index.rawEntries && backupDetails.open) {
      backupOutput.textContent = JSON.stringify(index.rawEntries, null, 2);
    }
    const legacyNote = index.legacy ? '，另有旧版备份未计入' : '';
    const sizeNote = index.bytesInUse !== undefined ? `（约 ${formatBytes(index.bytesInUse)}）` : '';
    showStatus(
      backupStatus,
      `已找到 ${index.activeKeys.length} 份组快照、${index.archivedKeys.length} 条历史归档${legacyNote}${sizeNote}`,
    );
    renderBackupList();
    if (searchQuery && loadedArchiveCount < index.archivedKeys.length) {
      void ensureAllArchivesLoaded(version);
    }
  } catch (error) {
    if (version !== backupLoadVersion) return;
    backupIndex = undefined;
    activeEntries = [];
    loadedArchiveEntries = [];
    loadedArchiveCount = 0;
    backupList.replaceChildren();
    backupLoadMore.hidden = true;
    backupSearchStatus.hidden = true;
    backupOutput.textContent = '';
    showStatus(backupStatus, '读取备份失败，请重试', true);
    console.error(error);
  } finally {
    if (version === backupLoadVersion) refreshButton.disabled = false;
  }
}

async function exportBackups() {
  exportButton.disabled = true;
  exportStatus.hidden = false;
  showStatus(exportStatus, '正在导出…');
  let url: string | undefined;
  let revokeScheduled = false;
  try {
    const { entries } = await readBackups(true);
    const blob = new Blob([JSON.stringify(entries, null, 2)], { type: 'application/json' });
    url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `tab-group-backup-${formatLocalDate(new Date())}.json`;
    link.click();
    const revokeUrl = url;
    setTimeout(() => URL.revokeObjectURL(revokeUrl), EXPORT_REVOKE_DELAY_MS);
    revokeScheduled = true;
    showStatus(exportStatus, '已导出备份 JSON');
  } catch (error) {
    if (url && !revokeScheduled) URL.revokeObjectURL(url);
    showStatus(exportStatus, '导出备份失败，请重试', true);
    console.error(error);
  } finally {
    exportButton.disabled = false;
  }
}

async function refreshSettings() {
  const readVersion = ++settingsReadVersion;
  const savedBeforeRead = settledSettingsVersion;
  const readPort = !savingProxyPort && portEditVersion === savedPortEditVersion;
  const portEditBeforeRead = portEditVersion;
  const portWriteBeforeRead = portWriteVersion;
  const keys = readPort ? [...FEATURE_SETTINGS_KEYS, PROXY_PORT_KEY] : [...FEATURE_SETTINGS_KEYS];
  try {
    const stored = await chrome.storage.local.get(keys);
    if (readVersion !== settingsReadVersion) return;
    const settings = parseFeatureSettings(stored);
    const initializing = !settingsInitialized;
    settingsInitialized = true;
    setFeatureInputsDisabled(false);
    for (const [feature, input] of featureInputs) {
      const edit = settingEdits[feature];
      if (edit > savedBeforeRead || failedSettings.has(feature)) continue;
      input.checked = settings[feature];
    }
    if (showingReadError || (initializing && settingsChangeVersion === 0)) {
      showingReadError = false;
      showStatus(featureStatus, '更改立即生效');
    }
    if (readPort && !savingProxyPort && portEditVersion === portEditBeforeRead && portWriteVersion === portWriteBeforeRead) {
      proxyPort.value = String(parseProxyPort(stored));
      if (showingProxyReadError) {
        showingProxyReadError = false;
        showStatus(proxyStatus, '');
      }
    }
  } catch (error) {
    if (readVersion !== settingsReadVersion) return;
    const showFeatureError = savedBeforeRead === settingsChangeVersion && !failedSettings.size;
    const showPortError =
      readPort &&
      !savingProxyPort &&
      portEditVersion === portEditBeforeRead &&
      portWriteVersion === portWriteBeforeRead &&
      !failedPortSave;
    if (!showFeatureError && !showPortError) return;
    if (showFeatureError) {
      showingReadError = true;
      showStatus(featureStatus, '读取设置失败，请刷新页面重试', true);
    }
    if (showPortError) {
      showingProxyReadError = true;
      showStatus(proxyStatus, '读取代理端口失败，请刷新页面重试', true);
    }
    console.error(error);
  }
}

if (inIncognitoContext) {
  proxyPort.disabled = true;
  proxySave.disabled = true;
  proxyForm.addEventListener('submit', event => event.preventDefault());
  showStatus(proxyStatus, '请在普通窗口中修改代理端口');
  setFeatureInputsDisabled(true);
  showStatus(featureStatus, '请在普通窗口中修改标签设置');
  refreshButton.disabled = exportButton.disabled = true;
  backupToolbar.hidden = true;
  backupList.hidden = true;
  backupLoadMore.hidden = true;
  backupDetails.hidden = true;
  showStatus(backupStatus, '请在普通窗口中查看或导出备份');
} else {
  setFeatureInputsDisabled(true);
  showStatus(featureStatus, '正在读取设置…');

  for (const [feature, input] of featureInputs) {
    input.addEventListener('change', () => saveSetting(feature, input.checked));
  }
  proxyPort.addEventListener('input', () => {
    portEditVersion++;
    failedPortSave = false;
  });

  proxyForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (savingProxyPort) return;
    const raw = (proxyPort.value ?? '').trim();
    const port = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!isValidProxyPort(port)) {
      showStatus(proxyStatus, '端口必须是 1–65535 之间的整数', true);
      return;
    }

    const editVersion = portEditVersion;
    portWriteVersion++;
    savingProxyPort = true;
    proxySave.disabled = true;
    showingProxyReadError = false;
    showStatus(proxyStatus, '正在保存…');
    try {
      await saveProxyPort(port);
      failedPortSave = false;
      if (editVersion === portEditVersion) {
        savedPortEditVersion = editVersion;
        proxyPort.value = String(port);
        showStatus(proxyStatus, '代理端口已保存');
      } else {
        showStatus(proxyStatus, `已保存端口 ${port}，输入框内有未保存修改`);
      }
    } catch (error) {
      failedPortSave = true;
      showStatus(proxyStatus, '保存失败，请检查代理控制状态后重试', true);
      console.error(error);
    } finally {
      savingProxyPort = false;
      proxySave.disabled = false;
    }
  });

  window.addEventListener('focus', refreshSettings);
  document.addEventListener('visibilitychange', () => {
    // 从其他标签切回时，键盘焦点可能还留在地址栏
    if (document.visibilityState === 'visible' && !document.hasFocus()) void refreshSettings();
  });
  void refreshSettings();

  refreshButton.addEventListener('click', loadBackups);
  backupSearch.addEventListener('input', handleBackupSearch);
  backupLoadMore.addEventListener('click', loadMoreArchives);
  backupDetails.addEventListener('toggle', () => {
    if (backupDetails.open) loadBackups();
    else backupOutput.textContent = '';
  });
  exportButton.addEventListener('click', exportBackups);
  loadBackups();
  startProxyStatusIconSync(proxyStatusIcon);
}
