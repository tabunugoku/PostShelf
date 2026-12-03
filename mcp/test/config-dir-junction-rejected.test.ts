// 版: v86
// config.ts: 設定ディレクトリ自体が接続点 (Windows の junction) やシンボリックリンクなら、読みも書きも拒否すること。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadOrCreateConfig, readConfig } from '../src/config.js';

const CONFIG_TEXT = JSON.stringify({ token: 'a'.repeat(64), createdAt: '' });

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'postshelf-mcp-link-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** 実体のディレクトリと、それを指す接続点を作る。Windows 以外では type の指定は無視される */
function linkedConfigDir(): { target: string; link: string } {
  const target = join(root, 'real');
  mkdirSync(target);
  writeFileSync(join(target, 'config.json'), CONFIG_TEXT);
  const link = join(root, 'config');
  symlinkSync(target, link, 'junction');
  return { target, link };
}

describe('設定ディレクトリが接続点の場合', () => {
  it('接続点の先にある設定は読まない', () => {
    const { link } = linkedConfigDir();
    expect(readConfig(link)).toBeUndefined();
  });

  it('接続点の先に設定を作らず、例外にする', () => {
    const { link, target } = linkedConfigDir();
    expect(() => loadOrCreateConfig(link)).toThrow();
    expect(readFileSync(join(target, 'config.json'), 'utf8')).toBe(CONFIG_TEXT);
  });
});
