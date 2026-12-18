// 版: v86
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, getSettings, updateRecentFolders, updateSettings } from '../src/shared/settings';
import { installChromeMock } from './chrome-mock';

let data: Record<string, any>;
beforeEach(() => {
  data = installChromeMock();
});

describe('MCP 設定の正 (mcpSettings)', () => {
  it('アーカイブは正本で明示した true だけを許可する', async () => {
    data.settings = { mcpAllowArchive: true };
    expect((await getSettings()).mcpAllowArchive).toBe(false);
    data.mcpSettings = { mcpAllowWrite: true, mcpAllowArchive: 'true' };
    expect((await getSettings()).mcpAllowArchive).toBe(false);
    await updateSettings({ mcpAllowArchive: true });
    data.settings = {};
    expect((await getSettings()).mcpAllowArchive).toBe(true);
  });

  it('古い settings が書かれても、mcpSettings の MCP 項目は巻き戻らない (最近使ったフォルダの更新の競合)', async () => {
    await updateSettings({ mcpBridge: true, mcpAllowWrite: true, mcpPort: 17400 });
    // 別の文脈が、MCP 項目が古い (false) まま settings を丸ごと書いた
    data.settings = { ...DEFAULT_SETTINGS, mcpBridge: false, mcpAllowWrite: false, mcpPort: 17322 };
    await updateRecentFolders(['sample_f1']);
    const s = await getSettings();
    expect(s.mcpBridge).toBe(true);
    expect(s.mcpAllowWrite).toBe(true);
    expect(s.mcpPort).toBe(17400);
    expect(s.recentFolderIds).toEqual(['sample_f1']);
  });

  it('MCP に無関係な更新は mcpSettings を書かない', async () => {
    await updateSettings({ mcpBridge: true });
    const before = structuredClone(data.mcpSettings);
    await updateSettings({ sidebarWidth: 300 });
    await updateRecentFolders(['sample_f2']);
    expect(data.mcpSettings).toEqual(before);
  });

  it('mcpSettings が無いときは、settings の MCP 項目を使う (旧版の保存との互換)', async () => {
    data.settings = { ...DEFAULT_SETTINGS, mcpBridge: true, mcpPort: 17500 };
    const s = await getSettings();
    expect(s.mcpBridge).toBe(true);
    expect(s.mcpPort).toBe(17500);
  });
});
