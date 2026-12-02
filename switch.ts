import { proxyBlockedMessage, proxyModeLabel, requestExternalProxyMode } from './worker/proxy.js';
import { showStatus } from './ui.js';

const statusText = document.querySelector<HTMLParagraphElement>('#proxy-status')!;

async function closeCurrentTab() {
  const tab = await chrome.tabs.getCurrent();
  if (tab?.id != null) await chrome.tabs.remove(tab.id);
}

async function run() {
  if (chrome.extension?.inIncognitoContext === true) {
    showStatus(statusText, '请在普通窗口中切换代理', true);
    return;
  }

  const mode = new URLSearchParams(location.search).get('mode');
  if (mode !== 'system' && mode !== 'socks5') {
    showStatus(statusText, '无效指令：请使用 ?mode=system 或 ?mode=socks5', true);
    return;
  }

  const label = proxyModeLabel(mode);
  showStatus(statusText, `正在切换为${label}…`);
  try {
    const result = await requestExternalProxyMode(mode);
    if (!result.applied) {
      showStatus(statusText, proxyBlockedMessage(result.blockedBy), true);
      return;
    }
  } catch (error) {
    console.error(error);
    showStatus(statusText, '切换失败，请检查代理控制状态后重试', true);
    return;
  }

  showStatus(statusText, `已切换为${label}`);
  try {
    await closeCurrentTab();
  } catch (error) {
    console.error(error);
  }
}

void run();
