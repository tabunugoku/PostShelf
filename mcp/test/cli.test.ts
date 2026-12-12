// 版: v86
// cli.ts: 引数の振り分け (Native Messaging と各サブコマンド) と、エラー時の終了コード。
import { describe, expect, it, vi } from 'vitest';
import { MCP_EXTENSION_ID } from '../../src/shared/mcpprotocol.js';
import { main, parseMode, redirectConsole, type CliDeps } from '../src/cli.js';

/** 各処理を記録するだけの依存 */
function fakeDeps() {
  const deps: CliDeps = {
    native: vi.fn(async () => undefined),
    stdio: vi.fn(async () => undefined),
    install: vi.fn(async () => undefined),
    uninstall: vi.fn(async () => undefined),
    log: vi.fn(),
    reportError: vi.fn(),
  };
  return deps as CliDeps & { [K in keyof CliDeps]: ReturnType<typeof vi.fn> };
}

describe('console の振り分け', () => {
  it('Native Messaging の間、console.log は stdout に出ずにログへ流れる', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const deps = fakeDeps();
    deps.native = vi.fn(async () => {
      console.log('ライブラリの出力');
    });
    await main(['node', 'postshelf-mcp.mjs', '--parent-window=0'], deps);
    expect(stdout).not.toHaveBeenCalled();
    expect(deps.log).toHaveBeenCalledWith('ライブラリの出力');
    stdout.mockRestore();
  });

  it('終わったあとは console を元に戻す', () => {
    const before = console.log;
    const restore = redirectConsole(() => undefined);
    expect(console.log).not.toBe(before);
    restore();
    expect(console.log).toBe(before);
  });
});

describe('起動の形の判定', () => {
  it('Chrome が渡す chrome-extension:// の origin は Native Messaging', () => {
    expect(parseMode([`chrome-extension://${MCP_EXTENSION_ID}/`])).toBe('native');
  });

  it('--parent-window=0 だけでも Native Messaging', () => {
    expect(parseMode(['--parent-window=0'])).toBe('native');
  });

  it('引数なしも Native Messaging', () => {
    expect(parseMode([])).toBe('native');
  });

  it('サブコマンドは名前で決まる', () => {
    expect(parseMode(['install'])).toBe('install');
    expect(parseMode(['uninstall'])).toBe('uninstall');
    expect(parseMode(['stdio'])).toBe('stdio');
  });
});

describe('main', () => {
  it('chrome-extension:// と --parent-window=0 の引数では Native Messaging を 1 回だけ起動する', async () => {
    const deps = fakeDeps();
    const code = await main(
      ['node', 'postshelf-mcp.mjs', `chrome-extension://${MCP_EXTENSION_ID}/`, '--parent-window=0'],
      deps,
    );
    expect(code).toBe(0);
    expect(deps.native).toHaveBeenCalledTimes(1);
    expect(deps.stdio).not.toHaveBeenCalled();
    expect(deps.install).not.toHaveBeenCalled();
  });

  it('stdio の引数では stdio だけを動かす', async () => {
    const deps = fakeDeps();
    await main(['node', 'postshelf-mcp.mjs', 'stdio'], deps);
    expect(deps.stdio).toHaveBeenCalledTimes(1);
    expect(deps.native).not.toHaveBeenCalled();
  });

  it('install は install だけを動かす', async () => {
    const deps = fakeDeps();
    await main(['node', 'postshelf-mcp.mjs', 'install'], deps);
    expect(deps.install).toHaveBeenCalledTimes(1);
    expect(deps.native).not.toHaveBeenCalled();
  });

  it('処理が失敗したら終了コード 1 にして、エラーを報告する', async () => {
    const deps = fakeDeps();
    deps.install = vi.fn(async () => {
      throw new Error('配置に失敗');
    });
    const code = await main(['node', 'postshelf-mcp.mjs', 'install'], deps);
    expect(code).toBe(1);
    expect(deps.reportError).toHaveBeenCalledWith(expect.stringContaining('配置に失敗'));
  });

  it('Native Messaging のホストが失敗したら、stderr に加えてログにも残す', async () => {
    const deps = fakeDeps();
    deps.native = vi.fn(async () => {
      throw new Error('起動に失敗');
    });
    const code = await main(['node', 'postshelf-mcp.mjs', '--parent-window=0'], deps);
    expect(code).toBe(1);
    expect(deps.log).toHaveBeenCalledWith('ホストがエラーで終了: 起動に失敗');
  });

  it('install の失敗はログに残さない (Chrome から起動されたホストではないため)', async () => {
    const deps = fakeDeps();
    deps.install = vi.fn(async () => {
      throw new Error('配置に失敗');
    });
    await main(['node', 'postshelf-mcp.mjs', 'install'], deps);
    expect(deps.log).not.toHaveBeenCalled();
  });
});
