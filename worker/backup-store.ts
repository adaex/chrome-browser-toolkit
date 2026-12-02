export interface TabSnapshot {
  url: string;
  title: string;
}

export interface GroupSnapshot {
  id: number;
  title: string;
  color: string;
  tabs: TabSnapshot[];
  updatedAt: string;
  deletedAt?: string;
}

export interface BackupArchiveRef {
  key: string;
  deletedAtMs: number;
}

export interface BackupEntry {
  key: string;
  kind: 'active' | 'archived';
  snapshot: GroupSnapshot;
  deletedAtMs?: number;
}

export interface BackupIndex {
  activeKeys: string[];
  archivedKeys: BackupArchiveRef[];
  legacy: number;
  bytesInUse?: number;
}

// v2 存储布局：拆 key，单次备份只写一个小组快照，不再全量重写
//   tabg:meta                     -> { lastInitAt }
//   tabg:g:<groupId>              -> 存活组的快照，每组一个 key；键集合本身就是存活组真相
//   tabg:a:<groupId>:<删除毫秒时间戳>:<随机ID> -> 已删除组的归档，只增不删，恢复靠人工读 JSON
//   tabg:p:<groupId>              -> 归档尚未完成的标记，成功后才删除
export const META_KEY = 'tabg:meta';
export const ACTIVE_PREFIX = 'tabg:g:';
export const ARCHIVE_PREFIX = 'tabg:a:';
export const PENDING_ARCHIVE_PREFIX = 'tabg:p:';
export const LEGACY_KEY = 'tabGroupBackup'; // v1 的单 key，首次 init 时一次性迁移

export const activeKey = (groupId: number) => `${ACTIVE_PREFIX}${groupId}`;
export const archiveKey = (groupId: number, deletedAtMs: number) =>
  `${ARCHIVE_PREFIX}${groupId}:${deletedAtMs}:${crypto.randomUUID()}`;
export const pendingArchiveKey = (groupId: number) => `${PENDING_ARCHIVE_PREFIX}${groupId}`;

function prefixedIdOf(key: string, prefix: string): number | undefined {
  if (!key.startsWith(prefix)) return;
  const id = Number(key.slice(prefix.length));
  if (Number.isSafeInteger(id) && id >= 0 && key === `${prefix}${id}`) return id;
}

export function activeIdOf(key: string): number | undefined {
  return prefixedIdOf(key, ACTIVE_PREFIX);
}

export function parseArchiveKey(key: string): { id: number; deletedAtMs: number } | undefined {
  const match = /^tabg:a:(0|[1-9]\d*):(-?(?:0|[1-9]\d*)):[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.exec(key);
  if (!match) return;
  const id = Number(match[1]);
  const deletedAtMs = Number(match[2]);
  if (Number.isSafeInteger(id) && Number.isSafeInteger(deletedAtMs)) return { id, deletedAtMs };
}

export function pendingArchiveIdOf(key: string): number | undefined {
  return prefixedIdOf(key, PENDING_ARCHIVE_PREFIX);
}

function isRawBackupKey(key: string): boolean {
  return key === LEGACY_KEY || key.startsWith(ACTIVE_PREFIX) || key.startsWith(ARCHIVE_PREFIX);
}

// 读出的数据不信任形状，归一失败就当不存在，避免一份畸形数据让所有备份永久抛错
export function sanitizeSnapshot(value: unknown, expectedId?: number): GroupSnapshot | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (
    typeof v.id !== 'number' ||
    !Number.isSafeInteger(v.id) ||
    v.id < 0 ||
    (expectedId !== undefined && v.id !== expectedId) ||
    typeof v.title !== 'string' ||
    typeof v.color !== 'string' ||
    typeof v.updatedAt !== 'string' ||
    !Array.isArray(v.tabs)
  ) {
    return null;
  }

  const tabs: TabSnapshot[] = [];
  for (const item of v.tabs) {
    if (!item || typeof item !== 'object') continue;
    const t = item as Record<string, unknown>;
    if (typeof t.url === 'string' && typeof t.title === 'string') {
      tabs.push({ url: t.url, title: t.title });
    }
  }

  const snapshot: GroupSnapshot = {
    id: v.id,
    title: v.title,
    color: v.color,
    tabs,
    updatedAt: v.updatedAt,
  };
  if (typeof v.deletedAt === 'string') snapshot.deletedAt = v.deletedAt;
  return snapshot;
}

// 读取全部原始备份键值供「查看原始 JSON」和「导出最新备份」使用；
// 保留格式异常的 tabg:g:* / tabg:a:* 键供人工排查，剔除设置与内部状态键
export async function readRawBackups(): Promise<Record<string, unknown>> {
  const stored: Record<string, unknown> = await chrome.storage.local.get(null);
  for (const key of Object.keys(stored)) {
    if (!isRawBackupKey(key)) delete stored[key];
  }
  return stored;
}

const preloadedByIndex = new WeakMap<BackupIndex, Map<string, unknown>>();

export async function readBackupIndex(): Promise<BackupIndex> {
  const storage = chrome.storage.local;
  const stored: Record<string, unknown> | undefined =
    typeof storage.getKeys === 'function' ? undefined : await storage.get(null);
  const keys = stored ? Object.keys(stored) : await storage.getKeys();

  const activeKeys: string[] = [];
  const archivedKeys: BackupArchiveRef[] = [];
  const backupKeys: string[] = [];
  const preloaded = stored ? new Map<string, unknown>() : undefined;
  let legacy = 0;

  for (const key of keys) {
    if (!isRawBackupKey(key)) continue;
    backupKeys.push(key);
    if (activeIdOf(key) !== undefined) {
      activeKeys.push(key);
      if (preloaded) preloaded.set(key, stored![key]);
    } else if (key === LEGACY_KEY) {
      legacy++;
    } else {
      const archive = parseArchiveKey(key);
      if (archive) {
        archivedKeys.push({ key, deletedAtMs: archive.deletedAtMs });
        if (preloaded) preloaded.set(key, stored![key]);
      }
    }
  }

  archivedKeys.sort((a, b) => (b.deletedAtMs - a.deletedAtMs) || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));

  let bytesInUse: number | undefined;
  if (typeof storage.getBytesInUse === 'function') {
    try {
      bytesInUse = backupKeys.length ? await storage.getBytesInUse(backupKeys) : 0;
    } catch {
      bytesInUse = undefined;
    }
  }

  const index: BackupIndex = {
    activeKeys,
    archivedKeys,
    legacy,
    bytesInUse,
  };
  if (preloaded?.size) preloadedByIndex.set(index, preloaded);
  return index;
}

export async function readBackupEntries(keys: string[], index?: BackupIndex): Promise<BackupEntry[]> {
  if (!keys.length) return [];
  const cached = index ? preloadedByIndex.get(index) : undefined;
  let record: Record<string, unknown>;
  if (cached) {
    const missing: string[] = [];
    record = {};
    for (const key of keys) {
      if (cached.has(key)) {
        record[key] = cached.get(key);
        cached.delete(key);
      } else {
        missing.push(key);
      }
    }
    if (!cached.size) preloadedByIndex.delete(index!);
    if (missing.length) Object.assign(record, await chrome.storage.local.get(missing));
  } else {
    record = await chrome.storage.local.get(keys);
  }
  const entries: BackupEntry[] = [];
  for (const key of keys) {
    const activeId = activeIdOf(key);
    if (activeId !== undefined) {
      const snapshot = sanitizeSnapshot(record[key], activeId);
      if (snapshot) entries.push({ key, kind: 'active', snapshot });
      continue;
    }
    const archive = parseArchiveKey(key);
    if (archive) {
      const snapshot = sanitizeSnapshot(record[key], archive.id);
      if (snapshot) entries.push({ key, kind: 'archived', snapshot, deletedAtMs: archive.deletedAtMs });
    }
  }
  return entries;
}

const searchTextCache = new WeakMap<BackupEntry, string>();

function searchTextOf(entry: BackupEntry): string {
  let text = searchTextCache.get(entry);
  if (text === undefined) {
    text = [
      entry.snapshot.title,
      ...entry.snapshot.tabs.flatMap(tab => [tab.title, tab.url]),
    ].join('\n').toLowerCase();
    searchTextCache.set(entry, text);
  }
  return text;
}

export function parseBackupQuery(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

export function matchesBackupQuery(entry: BackupEntry, query: string | readonly string[]): boolean {
  const tokens = typeof query === 'string' ? parseBackupQuery(query) : query;
  if (!tokens.length) return true;
  const haystack = searchTextOf(entry);
  return tokens.every(token => haystack.includes(token));
}

export function isClickableBackupUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

export function formatBackupUrls(snapshot: GroupSnapshot): string {
  return snapshot.tabs.map(tab => tab.url).join('\n');
}

export function formatBackupMarkdown(snapshot: GroupSnapshot): string {
  const title = snapshot.title.trim().replace(/\s+/g, ' ') || '未命名标签组';
  const lines = snapshot.tabs.map(tab => {
    const label = (tab.title.trim() || tab.url)
      .replace(/\s+/g, ' ')
      .replace(/[\\[\]]/g, '\\$&');
    const href = tab.url.replace(/\s/g, encodeURIComponent).replace(/\(/g, '%28').replace(/\)/g, '%29');
    return `- [${label}](${href})`;
  });
  return [`## ${title}`, ...lines].join('\n');
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
