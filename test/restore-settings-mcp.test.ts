// 版: v86
import { beforeEach, expect, it } from 'vitest';
import { restoreSettings } from '../src/shared/settings';
import { installChromeMock } from './chrome-mock';

beforeEach(() => {
  installChromeMock();
});

it('restoreSettings は mcp が無くても mcpSettings を必ず書く (古い MCP の値を採用させない)', async () => {
  const g = globalThis as any;
  // 古い MCP の正本が残っている
  await g.chrome.storage.local.set({ mcpSettings: { mcpBridge: false, mcpAllowWrite: false, mcpTailscale: false, mcpPort: 17322 } });
  await restoreSettings({ settings: { mcpBridge: true, mcpPort: 17400 }, hints: undefined, mcp: undefined });
  const stored = (await g.chrome.storage.local.get('mcpSettings')).mcpSettings;
  expect(stored).toBeDefined();
  expect(stored.mcpPort).toBe(17400);
  expect(stored.mcpBridge).toBe(true);
});
