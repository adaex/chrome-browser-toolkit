import { initBackupPanel } from './options-backups.js';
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

let settingsChangeVersion = 0;
let settingsInitialized = false;
let portState: 'synced' | 'dirty' | 'saving' | 'failed' = 'synced';
let portVersion = 0;
let showingProxyReadError = false;
const settingsSaveQueue = new Queue();
const inIncognitoContext = chrome.extension?.inIncognitoContext === true;

let settingsReadVersion = 0;
let showingReadError = false;
const settingEdits = { deduplicate: 0, fullscreen: 0 };
let settledSettingsVersion = 0; // 保存队列按编辑顺序完成，包括失败的写入
const failedSettings = new Set<keyof FeatureSettings>();
const featureLabels = { deduplicate: '合并相同网址', fullscreen: '新窗口并入全屏窗口' };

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

async function refreshSettings() {
  const readVersion = ++settingsReadVersion;
  const savedBeforeRead = settledSettingsVersion;
  const readPort = portState === 'synced';
  const portVersionBeforeRead = portVersion;
  const canApplyPortRead = () => readPort && portVersion === portVersionBeforeRead;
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
    if (canApplyPortRead()) {
      proxyPort.value = String(parseProxyPort(stored));
      if (showingProxyReadError) {
        showingProxyReadError = false;
        showStatus(proxyStatus, '');
      }
    }
  } catch (error) {
    if (readVersion !== settingsReadVersion) return;
    const showFeatureError = savedBeforeRead === settingsChangeVersion && !failedSettings.size;
    const showPortError = canApplyPortRead();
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

initBackupPanel(inIncognitoContext);

if (inIncognitoContext) {
  proxyPort.disabled = true;
  proxySave.disabled = true;
  proxyForm.addEventListener('submit', event => event.preventDefault());
  showStatus(proxyStatus, '请在普通窗口中修改代理端口');
  setFeatureInputsDisabled(true);
  showStatus(featureStatus, '请在普通窗口中修改标签设置');
} else {
  setFeatureInputsDisabled(true);
  showStatus(featureStatus, '正在读取设置…');

  for (const [feature, input] of featureInputs) {
    input.addEventListener('change', () => saveSetting(feature, input.checked));
  }
  proxyPort.addEventListener('input', () => {
    portVersion++;
    if (portState !== 'saving') portState = 'dirty';
  });

  proxyForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (portState === 'saving') return;
    const raw = (proxyPort.value ?? '').trim();
    const port = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!isValidProxyPort(port)) {
      showStatus(proxyStatus, '端口必须是 1–65535 之间的整数', true);
      return;
    }

    const submitVersion = ++portVersion;
    portState = 'saving';
    proxySave.disabled = true;
    showingProxyReadError = false;
    showStatus(proxyStatus, '正在保存…');
    try {
      await saveProxyPort(port);
      if (portVersion === submitVersion) {
        portState = 'synced';
        proxyPort.value = String(port);
        showStatus(proxyStatus, '代理端口已保存');
      } else {
        portState = 'dirty';
        showStatus(proxyStatus, `已保存端口 ${port}，输入框内有未保存修改`);
      }
    } catch (error) {
      portState = 'failed';
      showStatus(proxyStatus, '保存失败，请检查代理控制状态后重试', true);
      console.error(error);
    } finally {
      proxySave.disabled = false;
    }
  });

  window.addEventListener('focus', refreshSettings);
  document.addEventListener('visibilitychange', () => {
    // 从其他标签切回时，键盘焦点可能还留在地址栏
    if (document.visibilityState === 'visible' && !document.hasFocus()) void refreshSettings();
  });
  void refreshSettings();
  startProxyStatusIconSync(proxyStatusIcon);
}
