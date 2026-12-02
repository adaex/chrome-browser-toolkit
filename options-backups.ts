import {
  formatBackupMarkdown,
  formatBackupUrls,
  formatBytes,
  isClickableBackupUrl,
  matchesBackupQuery,
  parseBackupQuery,
  readBackupEntries,
  readBackupIndex,
  readRawBackups,
  type BackupEntry,
  type BackupIndex,
} from './worker/backup-store.js';
import { showStatus } from './ui.js';

const EXPORT_REVOKE_DELAY_MS = 10_000;
const ARCHIVE_PAGE_SIZE = 20;
const COPY_FEEDBACK_DELAY_MS = 1500;
const SEARCH_DEBOUNCE_MS = 120;

function formatLocalDate(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(part => String(part).padStart(2, '0'))
    .join('-');
}

function formatLocalDateTime(value: string | number | undefined): string {
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) return '时间未知';
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return '时间未知';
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

function archiveSectionHeading(
  shownCount: number,
  totalCount: number,
  isSearch: boolean,
  allArchivesLoaded: boolean,
): string {
  if (isSearch) {
    return shownCount < totalCount
      ? `历史归档（已显示 ${shownCount} / ${totalCount}）`
      : `历史归档（${totalCount}）`;
  }
  return allArchivesLoaded
    ? `历史归档（${shownCount}）`
    : `最近归档（已显示 ${shownCount} / ${totalCount}）`;
}

interface LoadedBackups {
  index: BackupIndex;
  activeEntries: BackupEntry[];
  loadedArchiveEntries: BackupEntry[];
  loadedArchiveCount: number;
  loadingMoreArchives: boolean;
  loadingAllArchives?: Promise<void>;
}

function createCopyButton(defaultLabel: string, getText: () => string): HTMLButtonElement {
  const button = document.createElement('button');
  button.className = 'button small';
  button.type = 'button';
  button.textContent = defaultLabel;
  let copyVersion = 0;
  let resetTimer: ReturnType<typeof setTimeout> | undefined;

  button.addEventListener('click', () => {
    void (async () => {
      const version = ++copyVersion;
      if (resetTimer !== undefined) {
        clearTimeout(resetTimer);
        resetTimer = undefined;
      }
      let label = '已复制';
      try {
        await navigator.clipboard.writeText(getText());
      } catch (error) {
        console.error(error);
        label = '复制失败';
      }
      if (copyVersion !== version) return;
      button.textContent = label;
      resetTimer = setTimeout(() => {
        if (copyVersion !== version) return;
        button.textContent = defaultLabel;
        resetTimer = undefined;
      }, COPY_FEEDBACK_DELAY_MS);
    })();
  });
  return button;
}

export function initBackupPanel(inIncognitoContext: boolean) {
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

  if (inIncognitoContext) {
    refreshButton.disabled = exportButton.disabled = true;
    backupToolbar.hidden = true;
    backupList.hidden = true;
    backupLoadMore.hidden = true;
    backupDetails.hidden = true;
    showStatus(backupStatus, '请在普通窗口中查看或导出备份');
    return;
  }

  let backupLoadVersion = 0;
  let rawLoadVersion = 0;
  let loaded: LoadedBackups | undefined;
  let archiveLoadTail = Promise.resolve();
  let searchQuery = '';
  let searchDebounceTimer: ReturnType<typeof setTimeout> | undefined;
  let searchVisibleLimit = ARCHIVE_PAGE_SIZE;
  let matchedArchiveEntries: BackupEntry[] = [];
  let archiveSectionEl: HTMLElement | undefined;
  let archiveHeadingEl: HTMLHeadingElement | undefined;
  const openGroupKeys = new Set<string>();

  function createBackupGroupBody(entry: BackupEntry): HTMLDivElement {
    const { snapshot } = entry;
    const body = document.createElement('div');
    body.className = 'backup-group-body';

    const actions = document.createElement('div');
    actions.className = 'backup-group-actions';
    actions.append(
      createCopyButton('复制全部网址', () => formatBackupUrls(snapshot)),
      createCopyButton('复制 Markdown', () => formatBackupMarkdown(snapshot)),
    );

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
    return body;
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
    details.append(summary);

    // 折叠态只渲染标题行，首次展开再挂载操作按钮与标签列表，避免大量归档撑大 DOM
    let bodyMounted = false;
    const ensureBodyMounted = () => {
      if (bodyMounted) return;
      bodyMounted = true;
      details.append(createBackupGroupBody(entry));
    };

    if (openGroupKeys.has(entry.key)) {
      details.open = true;
      ensureBodyMounted();
    }

    details.addEventListener('toggle', () => {
      if (details.open) {
        openGroupKeys.add(entry.key);
        ensureBodyMounted();
      } else {
        openGroupKeys.delete(entry.key);
      }
    });

    return details;
  }

  function createBackupSection(headingText: string, entries: BackupEntry[]): {
    section: HTMLDivElement;
    heading: HTMLHeadingElement;
  } {
    const section = document.createElement('div');
    section.className = 'backup-section';

    const heading = document.createElement('h3');
    heading.className = 'backup-section-title';
    heading.textContent = headingText;
    section.append(heading);

    for (const entry of entries) section.append(createBackupGroupCard(entry));
    return { section, heading };
  }

  function updateLoadMoreButton() {
    if (!loaded) {
      backupLoadMore.hidden = true;
      return;
    }
    if (searchQuery.length > 0) {
      const remaining = matchedArchiveEntries.length - searchVisibleLimit;
      if (remaining <= 0) {
        backupLoadMore.hidden = true;
        return;
      }
      backupLoadMore.hidden = false;
      backupLoadMore.disabled = false;
      backupLoadMore.textContent = `显示更多匹配结果（剩余 ${remaining} 条）`;
      return;
    }
    const remaining = loaded.index.archivedKeys.length - loaded.loadedArchiveCount;
    if (remaining <= 0) {
      backupLoadMore.hidden = true;
      return;
    }
    backupLoadMore.hidden = false;
    backupLoadMore.disabled = loaded.loadingMoreArchives;
    backupLoadMore.textContent = loaded.loadingMoreArchives
      ? '正在加载…'
      : `加载更多归档（剩余 ${remaining} 条）`;
  }

  function renderBackupList() {
    archiveSectionEl = undefined;
    archiveHeadingEl = undefined;

    if (!loaded) {
      matchedArchiveEntries = [];
      backupList.replaceChildren();
      backupLoadMore.hidden = true;
      return;
    }

    const query = searchQuery;
    const tokens = query ? parseBackupQuery(query) : [];
    const visibleActive = tokens.length
      ? loaded.activeEntries.filter(entry => matchesBackupQuery(entry, tokens))
      : loaded.activeEntries;
    matchedArchiveEntries = tokens.length
      ? loaded.loadedArchiveEntries.filter(entry => matchesBackupQuery(entry, tokens))
      : [];

    const shownArchived = tokens.length
      ? matchedArchiveEntries.slice(0, searchVisibleLimit)
      : loaded.loadedArchiveEntries;

    const nodes: HTMLElement[] = [];
    if (visibleActive.length) {
      nodes.push(createBackupSection(`当前存活组（${visibleActive.length}）`, visibleActive).section);
    }
    const allArchivesLoaded = loaded.loadedArchiveCount >= loaded.index.archivedKeys.length;
    if (shownArchived.length) {
      const total = tokens.length ? matchedArchiveEntries.length : loaded.index.archivedKeys.length;
      const { section, heading } = createBackupSection(
        archiveSectionHeading(shownArchived.length, total, tokens.length > 0, allArchivesLoaded),
        shownArchived,
      );
      archiveSectionEl = section;
      archiveHeadingEl = heading;
      nodes.push(section);
    }

    if (!nodes.length && allArchivesLoaded) {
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
        `匹配到 ${visibleActive.length} 份存活组、${matchedArchiveEntries.length} 条历史归档`,
      );
    } else if (!query) {
      backupSearchStatus.hidden = true;
      showStatus(backupSearchStatus, '');
    }

    updateLoadMoreButton();
  }

  function appendArchiveCards(entries: BackupEntry[], totalCount: number, isSearch: boolean) {
    if (!loaded) return;
    const allArchivesLoaded = loaded.loadedArchiveCount >= loaded.index.archivedKeys.length;
    if (!archiveSectionEl || !archiveHeadingEl) {
      if (entries.length || allArchivesLoaded) renderBackupList();
      else updateLoadMoreButton();
      return;
    }
    for (const entry of entries) archiveSectionEl.append(createBackupGroupCard(entry));
    const shownCount = isSearch
      ? Math.min(matchedArchiveEntries.length, searchVisibleLimit)
      : loaded.loadedArchiveEntries.length;
    archiveHeadingEl.textContent = archiveSectionHeading(shownCount, totalCount, isSearch, allArchivesLoaded);
    updateLoadMoreButton();
  }

  function loadArchiveSlice(session: LoadedBackups, limit?: number): Promise<BackupEntry[]> {
    const run = archiveLoadTail.then(async (): Promise<BackupEntry[]> => {
      if (loaded !== session) return [];
      const end = limit === undefined ? undefined : session.loadedArchiveCount + limit;
      const keys = session.index.archivedKeys.slice(session.loadedArchiveCount, end).map(item => item.key);
      if (!keys.length) return [];
      const entries = await readBackupEntries(keys, session.index);
      if (loaded !== session) return [];
      session.loadedArchiveEntries.push(...entries);
      session.loadedArchiveCount += keys.length;
      return entries;
    });
    archiveLoadTail = run.then(() => {}, () => {});
    return run;
  }

  async function loadMoreArchives() {
    const session = loaded;
    if (!session) return;
    if (searchQuery.length > 0) {
      const prevLimit = searchVisibleLimit;
      searchVisibleLimit += ARCHIVE_PAGE_SIZE;
      appendArchiveCards(
        matchedArchiveEntries.slice(prevLimit, searchVisibleLimit),
        matchedArchiveEntries.length,
        true,
      );
      return;
    }
    if (session.loadingMoreArchives || session.loadedArchiveCount >= session.index.archivedKeys.length) return;

    session.loadingMoreArchives = true;
    backupSearchStatus.hidden = true;
    showStatus(backupSearchStatus, '');
    updateLoadMoreButton();
    try {
      const appended = await loadArchiveSlice(session, ARCHIVE_PAGE_SIZE);
      if (loaded !== session) return;
      session.loadingMoreArchives = false;
      if (searchQuery) renderBackupList();
      else appendArchiveCards(appended, session.index.archivedKeys.length, false);
    } catch (error) {
      if (loaded !== session) return;
      session.loadingMoreArchives = false;
      updateLoadMoreButton();
      if (!searchQuery) {
        backupSearchStatus.hidden = false;
        showStatus(backupSearchStatus, '加载更多归档失败，请重试', true);
      }
      console.error(error);
    }
  }

  function ensureAllArchivesLoaded(session: LoadedBackups): Promise<void> {
    if (session.loadedArchiveCount >= session.index.archivedKeys.length) return Promise.resolve();
    if (session.loadingAllArchives) return session.loadingAllArchives;

    backupSearchStatus.hidden = false;
    showStatus(backupSearchStatus, '正在搜索全部历史归档…');

    const pending = loadArchiveSlice(session).then(() => {
      if (loaded !== session) return;
      renderBackupList();
    }, error => {
      if (loaded !== session) return;
      if (searchQuery) {
        backupSearchStatus.hidden = false;
        showStatus(backupSearchStatus, '读取历史归档失败，请刷新重试', true);
      }
      console.error(error);
    }).finally(() => {
      if (session.loadingAllArchives === pending) session.loadingAllArchives = undefined;
    });

    session.loadingAllArchives = pending;
    return pending;
  }

  function applyBackupSearch() {
    searchQuery = (backupSearch.value ?? '').trim();
    searchVisibleLimit = ARCHIVE_PAGE_SIZE;
    const session = loaded;
    if (!session) return;
    if (searchQuery && session.loadedArchiveCount < session.index.archivedKeys.length) {
      renderBackupList();
      void ensureAllArchivesLoaded(session);
      return;
    }
    renderBackupList();
  }

  function handleBackupSearchInput() {
    if (searchDebounceTimer !== undefined) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = undefined;
    }
    const next = (backupSearch.value ?? '').trim();
    if (next === searchQuery) return;
    if (!next) {
      applyBackupSearch();
      return;
    }
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = undefined;
      applyBackupSearch();
    }, SEARCH_DEBOUNCE_MS);
  }

  async function loadRawPreview() {
    const version = ++rawLoadVersion;
    backupOutput.textContent = '正在读取…';
    try {
      const entries = await readRawBackups();
      if (version !== rawLoadVersion || !backupDetails.open) return;
      backupOutput.textContent = JSON.stringify(entries, null, 2);
    } catch (error) {
      if (version !== rawLoadVersion || !backupDetails.open) return;
      backupOutput.textContent = '读取原始 JSON 失败，请重试';
      console.error(error);
    }
  }

  async function loadBackupList(version: number) {
    loaded = undefined;
    backupLoadMore.hidden = true;
    backupSearchStatus.hidden = true;
    showStatus(backupStatus, '正在读取…');
    try {
      const index = await readBackupIndex();
      if (version !== backupLoadVersion) return;

      const wantAllArchives = searchQuery.length > 0;
      const initialArchiveKeys = (wantAllArchives
        ? index.archivedKeys
        : index.archivedKeys.slice(0, ARCHIVE_PAGE_SIZE)
      ).map(item => item.key);
      const entries = await readBackupEntries([...index.activeKeys, ...initialArchiveKeys], index);
      if (version !== backupLoadVersion) return;

      const session: LoadedBackups = {
        index,
        activeEntries: entries.filter(entry => entry.kind === 'active').sort(compareUpdatedAtDesc),
        loadedArchiveEntries: entries.filter(entry => entry.kind === 'archived'),
        loadedArchiveCount: initialArchiveKeys.length,
        loadingMoreArchives: false,
      };
      loaded = session;

      if (openGroupKeys.size) {
        const knownKeys = new Set(index.activeKeys);
        for (const item of index.archivedKeys) knownKeys.add(item.key);
        for (const key of openGroupKeys) {
          if (!knownKeys.has(key)) openGroupKeys.delete(key);
        }
      }

      const legacyNote = index.legacy ? '，另有旧版备份未计入' : '';
      const sizeNote = index.bytesInUse !== undefined ? `（约 ${formatBytes(index.bytesInUse)}）` : '';
      showStatus(
        backupStatus,
        `已找到 ${index.activeKeys.length} 份组快照、${index.archivedKeys.length} 条历史归档${legacyNote}${sizeNote}`,
      );
      searchVisibleLimit = ARCHIVE_PAGE_SIZE;
      renderBackupList();
      if (searchQuery && session.loadedArchiveCount < index.archivedKeys.length) {
        void ensureAllArchivesLoaded(session);
      }
    } catch (error) {
      if (version !== backupLoadVersion) return;
      loaded = undefined;
      renderBackupList();
      backupSearchStatus.hidden = true;
      showStatus(backupStatus, '读取备份失败，请重试', true);
      console.error(error);
    }
  }

  async function refreshBackups() {
    if (searchDebounceTimer !== undefined) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = undefined;
      searchQuery = (backupSearch.value ?? '').trim();
    }
    const version = ++backupLoadVersion;
    refreshButton.disabled = true;
    try {
      await Promise.all([
        loadBackupList(version),
        backupDetails.open ? loadRawPreview() : Promise.resolve(),
      ]);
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
      const entries = await readRawBackups();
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

  refreshButton.addEventListener('click', refreshBackups);
  backupSearch.addEventListener('input', handleBackupSearchInput);
  backupLoadMore.addEventListener('click', loadMoreArchives);
  backupDetails.addEventListener('toggle', () => {
    if (backupDetails.open) {
      void loadRawPreview();
    } else {
      rawLoadVersion++;
      backupOutput.textContent = '';
    }
  });
  exportButton.addEventListener('click', exportBackups);
  void refreshBackups();
}
