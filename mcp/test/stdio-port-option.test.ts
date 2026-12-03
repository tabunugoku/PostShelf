// 版: v86
// cli.ts: stdio の明示ポート (--port N / --port=N / 環境変数 POSTSHELF_MCP_PORT) の読み取りと、不正な値の拒否。
import { describe, expect, it, vi } from 'vitest';
import { main, parseStdioPort, type CliDeps } from '../src/cli.js';

describe('stdio の明示ポート', () => {
  it('--port の次の引数を読む', () => {
    expect(parseStdioPort(['stdio', '--port', '17011'], {})).toBe(17011);
  });

  it('--port=N の形も読む', () => {
    expect(parseStdioPort(['stdio', '--port=17012'], {})).toBe(17012);
  });

  it('引数が無ければ環境変数 POSTSHELF_MCP_PORT を読む', () => {
    expect(parseStdioPort(['stdio'], { POSTSHELF_MCP_PORT: '17013' })).toBe(17013);
  });

  it('引数も環境変数も無ければ undefined (候補の選び方は stdio 側で決める)', () => {
    expect(parseStdioPort(['stdio'], {})).toBeUndefined();
  });

  it('数字でない値は例外にする', () => {
    expect(() => parseStdioPort(['stdio', '--port', 'abc'], {})).toThrow('ポート番号が正しくありません');
  });
});

describe('stdio の明示ポートの厳格な検査', () => {
  it.each([
    ['--port の後ろに値が無い', ['stdio', '--port']],
    ['--port の次が別のフラグ', ['stdio', '--port', '--verbose']],
    ['--port= の値が空', ['stdio', '--port=']],
    ['範囲外 (80)', ['stdio', '--port', '80']],
    ['小数 (17011.0)', ['stdio', '--port', '17011.0']],
    ['数字でない (abc)', ['stdio', '--port', 'abc']],
  ])('%s は例外にする', (_label, args) => {
    expect(() => parseStdioPort(args, {})).toThrow();
  });

  it('環境変数が不正な文字列なら例外にする', () => {
    expect(() => parseStdioPort(['stdio'], { POSTSHELF_MCP_PORT: 'abc' })).toThrow('ポート番号が正しくありません');
  });

  it('不正なポートでは、ホストを起動せずに終了コード 1 を返す', async () => {
    const stdio = vi.fn(async () => undefined);
    const reportError = vi.fn();
    const deps: CliDeps = {
      native: async () => undefined,
      stdio,
      install: async () => undefined,
      uninstall: async () => undefined,
      log: () => undefined,
      reportError,
    };

    const code = await main(['node', 'postshelf-mcp.mjs', 'stdio', '--port'], deps);

    expect(code).toBe(1);
    expect(stdio).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalled();
  });
});

describe('--port の重複', () => {
  it.each([
    ['同じ形の 2 回', ['stdio', '--port', '17014', '--port', '17015']],
    ['空白形と = 形の混在', ['stdio', '--port', '17014', '--port=17015']],
  ])('%s は、どちらの値か決められないので例外にする', (_label, args) => {
    expect(() => parseStdioPort(args, {})).toThrow('--port は 1 回だけ指定してください');
  });
});
