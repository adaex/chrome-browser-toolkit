export const LOCAL_PROXY_HOST = '127.0.0.1';
export const DEFAULT_PROXY_PORT = 7890;
const DEFAULT_SOCKS5_PORT = 1080;

export const PROXY_PORT_KEY = 'proxyPort';

export type ProxyMode = 'system' | 'socks5';
export type ProxyModeState = ProxyMode | 'direct' | 'other';
export type ProxyBlockReason = 'other_extension' | 'not_controllable';
export const PROXY_MESSAGE = 'proxyWrite';

type ProxyWrite =
  | { operation: 'setMode'; mode: ProxyMode }
  | { operation: 'savePort'; port: number }
  | { operation: 'applyExternal'; mode: ProxyMode };

export type ExternalProxyResult =
  | { applied: true }
  | { applied: false; blockedBy: ProxyBlockReason };

interface ProxyWriteResponse {
  ok: boolean;
  applied?: boolean;
  blockedBy?: ProxyBlockReason;
}

export interface ProxyStatus {
  mode: ProxyModeState;
  port: number;
  portToApply?: number;
  blockedBy?: ProxyBlockReason;
}

// 根路径开头不能省：Service Worker 内相对路径会加载失败，工具栏一直保留初始图标
const GRAY_ACTION_ICONS = {
  16: '/icon/other_16.png',
  32: '/icon/other_32.png',
  48: '/icon/other_48.png',
} as const;

const ACTION_ICONS = {
  system: {
    16: '/icon/icon_16.png',
    32: '/icon/icon_32.png',
    48: '/icon/icon_48.png',
  },
  socks5: {
    16: '/icon/socks5_16.png',
    32: '/icon/socks5_32.png',
    48: '/icon/socks5_48.png',
  },
  direct: GRAY_ACTION_ICONS,
  other: GRAY_ACTION_ICONS,
} as const;

const PAGE_ICONS: Record<ProxyModeState, string> = {
  system: 'icon/icon.svg',
  socks5: 'icon/socks5.svg',
  direct: 'icon/other.svg',
  other: 'icon/other.svg',
};

export function pageIconForProxyMode(mode: ProxyModeState): string {
  return PAGE_ICONS[mode];
}

export function isValidProxyPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function assertRegularProxyContext() {
  if (chrome.extension?.inIncognitoContext === true) {
    throw new Error('Proxy changes require a regular context');
  }
}

export function proxyModeOf(value: chrome.proxy.ProxyConfig): ProxyModeState {
  if (value.mode === 'direct') return 'direct';
  if (value.mode === 'system') return 'system';
  const proxy = value.rules?.singleProxy;
  if (
    value.mode === 'fixed_servers' &&
    proxy?.scheme === 'socks5' &&
    proxy.host === LOCAL_PROXY_HOST &&
    (proxy.port === undefined || isValidProxyPort(proxy.port))
  ) {
    return 'socks5';
  }
  return 'other';
}

export function proxyModeLabel(mode: ProxyModeState): string {
  if (mode === 'system') return '跟随系统';
  if (mode === 'socks5') return '本机 SOCKS5';
  if (mode === 'direct') return '直连';
  return '其他代理模式';
}

const BLOCKED_MESSAGES: Record<ProxyBlockReason, string> = {
  other_extension: '代理由其他扩展控制，请先停用它',
  not_controllable: '代理受浏览器或系统策略限制，无法修改',
};

const BLOCKED_TITLE_SUFFIX: Record<ProxyBlockReason, string> = {
  other_extension: ' · 由其他扩展控制',
  not_controllable: ' · 受策略限制，无法修改',
};

export function proxyBlockedMessage(reason: ProxyBlockReason): string {
  return BLOCKED_MESSAGES[reason];
}

export function parseProxyPort(stored: Record<string, unknown>): number {
  const port = stored[PROXY_PORT_KEY];
  return typeof port === 'number' && isValidProxyPort(port) ? port : DEFAULT_PROXY_PORT;
}

export async function loadProxyPort(): Promise<number> {
  return parseProxyPort(await chrome.storage.local.get(PROXY_PORT_KEY));
}

async function writeProxyMode(mode: ProxyMode, port: number): Promise<ProxyBlockReason | undefined> {
  if (mode === 'system') {
    await chrome.proxy.settings.clear({ scope: 'regular' });
    const after = await readProxyStatus(false);
    if (after.blockedBy) return after.blockedBy;
    if (after.mode !== 'system') throw new Error('Proxy did not revert to system');
    return;
  }
  const value: chrome.proxy.ProxyConfig = {
    mode: 'fixed_servers',
    rules: {
      singleProxy: { scheme: 'socks5', host: LOCAL_PROXY_HOST, port },
    },
  };
  await chrome.proxy.settings.set({ value, scope: 'regular' });
}

function isProxyMode(mode: unknown): mode is ProxyMode {
  return mode === 'system' || mode === 'socks5';
}

function isProxyBlockReason(reason: unknown): reason is ProxyBlockReason {
  return reason === 'other_extension' || reason === 'not_controllable';
}

async function applyProxyMode(mode: ProxyMode): Promise<void> {
  assertRegularProxyContext();
  const status = await readProxyStatus(mode === 'socks5');
  if (status.blockedBy) throw new Error(`Proxy is ${status.blockedBy}`);
  await writeProxyMode(mode, status.portToApply ?? status.port);
}

async function sendProxyWrite(write: ProxyWrite): Promise<ProxyWriteResponse> {
  const response = await chrome.runtime.sendMessage({ type: PROXY_MESSAGE, ...write });
  if (!response?.ok) throw new Error('Proxy write failed');
  return response;
}

export async function setProxyMode(mode: ProxyMode): Promise<void> {
  assertRegularProxyContext();
  await sendProxyWrite({ operation: 'setMode', mode });
}

export async function saveProxyPort(port: number): Promise<void> {
  assertRegularProxyContext();
  if (!isValidProxyPort(port)) throw new Error('Invalid proxy port');
  await sendProxyWrite({ operation: 'savePort', port });
}

export async function requestExternalProxyMode(mode: ProxyMode): Promise<ExternalProxyResult> {
  assertRegularProxyContext();
  const response = await sendProxyWrite({ operation: 'applyExternal', mode });
  if (response.applied === true) return { applied: true };
  if (response.applied === false && isProxyBlockReason(response.blockedBy)) {
    return { applied: false, blockedBy: response.blockedBy };
  }
  throw new Error('Proxy write failed');
}

export async function applyExternalProxyMode(mode: ProxyMode): Promise<ExternalProxyResult> {
  assertRegularProxyContext();
  const status = await readProxyStatus(mode === 'socks5');
  if (status.blockedBy) return { applied: false, blockedBy: status.blockedBy };
  if (status.mode !== mode || status.portToApply !== undefined) {
    const blockedBy = await writeProxyMode(mode, status.portToApply ?? status.port);
    if (blockedBy) return { applied: false, blockedBy };
  }
  return { applied: true };
}

async function persistProxyPort(port: number): Promise<void> {
  assertRegularProxyContext();
  if (!isValidProxyPort(port)) throw new Error('Invalid proxy port');

  const current = await chrome.proxy.settings.get({});
  const updateActiveProxy = current.levelOfControl === 'controlled_by_this_extension' && proxyModeOf(current.value) === 'socks5';
  if (updateActiveProxy) await writeProxyMode('socks5', port);
  try {
    await chrome.storage.local.set({ [PROXY_PORT_KEY]: port });
  } catch (error) {
    if (updateActiveProxy) await chrome.proxy.settings.set({ value: current.value, scope: 'regular' });
    throw error;
  }
}

export async function applyProxyWrite(write: ProxyWrite): Promise<ProxyWriteResponse> {
  switch (write.operation) {
    case 'setMode':
      if (!isProxyMode(write.mode)) throw new Error('Invalid proxy mode');
      await applyProxyMode(write.mode);
      return { ok: true };
    case 'savePort':
      await persistProxyPort(write.port);
      return { ok: true };
    case 'applyExternal':
      if (!isProxyMode(write.mode)) throw new Error('Invalid proxy mode');
      return { ok: true, ...(await applyExternalProxyMode(write.mode)) };
    default:
      throw new Error('Invalid proxy write');
  }
}

export async function readProxyStatus(includeConfiguredPort = true): Promise<ProxyStatus> {
  const [current, configuredPort] = await Promise.all([
    chrome.proxy.settings.get({}),
    includeConfiguredPort ? loadProxyPort() : Promise.resolve(DEFAULT_PROXY_PORT),
  ]);
  const mode = proxyModeOf(current.value);
  const rawPort = current.value.rules?.singleProxy?.port;
  const activePort = mode === 'socks5'
    ? (rawPort === undefined ? DEFAULT_SOCKS5_PORT : rawPort)
    : undefined;
  const blockedBy: ProxyBlockReason | undefined =
    current.levelOfControl === 'controlled_by_other_extensions'
      ? 'other_extension'
      : current.levelOfControl === 'not_controllable'
        ? 'not_controllable'
        : undefined;
  const controllable = current.levelOfControl === 'controllable_by_this_extension' ||
    current.levelOfControl === 'controlled_by_this_extension';
  const canApplyPort = includeConfiguredPort && mode === 'socks5' && activePort !== configuredPort && controllable;
  return {
    mode,
    ...(canApplyPort ? { portToApply: configuredPort } : {}),
    ...(blockedBy ? { blockedBy } : {}),
    port: activePort ?? configuredPort,
  };
}

let indicatorSyncVersion = 0;
let indicatorWriteTail = Promise.resolve();

export function resetProxyIndicatorForTests() {
  indicatorSyncVersion = 0;
  indicatorWriteTail = Promise.resolve();
}

export async function syncProxyIndicator(): Promise<void> {
  const syncVersion = ++indicatorSyncVersion;
  const status = await readProxyStatus(false);
  // 多次设置变化只让最后一次状态读取更新图标，避免慢请求回写旧状态
  if (syncVersion !== indicatorSyncVersion) return;
  const label = proxyModeLabel(status.mode);
  const mode = status.mode === 'socks5' ? `${label} · ${LOCAL_PROXY_HOST}:${status.port}` : label;
  const controller = status.blockedBy ? BLOCKED_TITLE_SUFFIX[status.blockedBy] : '';

  // 写入也按顺序执行；即使其中一项失败，也要等另一项结束后再写最新状态
  const write = indicatorWriteTail.then(async () => {
    if (syncVersion !== indicatorSyncVersion) return;
    const results = await Promise.allSettled([
      chrome.action.setIcon({ path: ACTION_ICONS[status.mode] }),
      chrome.action.setTitle({ title: `Browser Toolkit\n当前：${mode}${controller}` }),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
  });
  indicatorWriteTail = write.catch(() => {});
  await write;
}
