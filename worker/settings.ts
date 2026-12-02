export interface FeatureSettings {
  deduplicate: boolean;
  fullscreen: boolean;
}

const FEATURE_KEYS = {
  deduplicate: 'featureSettings.deduplicate',
  fullscreen: 'featureSettings.fullscreen',
};
export const FEATURE_SETTINGS_KEYS = ['featureSettings', ...Object.values(FEATURE_KEYS)] as const;

// 每个开关单独保存；没改过的沿用旧对象里的值，只有显式 false 才关闭
export function parseFeatureSettings(stored: Record<string, unknown>): FeatureSettings {
  const legacy = stored.featureSettings as Partial<FeatureSettings> | null | undefined;
  function read(feature: keyof FeatureSettings) {
    const value = stored[FEATURE_KEYS[feature]];
    return typeof value === 'boolean' ? value : legacy?.[feature] !== false;
  }
  return { deduplicate: read('deduplicate'), fullscreen: read('fullscreen') };
}

export async function loadFeatureSettings(): Promise<FeatureSettings> {
  return parseFeatureSettings(await chrome.storage.local.get([...FEATURE_SETTINGS_KEYS]));
}

export function saveFeatureSetting(feature: keyof FeatureSettings, enabled: boolean): Promise<void> {
  return chrome.storage.local.set({ [FEATURE_KEYS[feature]]: enabled });
}
