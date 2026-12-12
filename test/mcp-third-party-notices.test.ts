// 版: 2.0.1
// mcp/notices.mjs: MCP ホストのバンドルに入れる第三者の通知を、一時ディレクトリの架空のパッケージで確かめる。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bundledPackageDirs, licenseOf, thirdPartyNotices } from '../mcp/notices.mjs';

let root: string;

/** 架空のパッケージを置く。licenseFile が null ならライセンスファイルを置かない */
function addPackage(
  dir: string,
  name: string,
  version: string,
  license: string,
  licenseFile: string | null,
  text = '',
) {
  mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, dir, 'package.json'), JSON.stringify({ name, version, license }));
  if (licenseFile) writeFileSync(join(root, dir, licenseFile), text);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'postshelf-mcp-notices-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('MCP host third-party notices', () => {
  it('collects each bundled package once, innermost node_modules first, sorted by path', () => {
    const dirs = bundledPackageDirs([
      'src/cli.ts',
      '../src/shared/mcpprotocol.ts',
      'node_modules/zod/v4/core/core.js',
      'node_modules/zod/v4/classic/schemas.js',
      'node_modules/@sample/sdk/dist/esm/server/mcp.js',
      'node_modules/@sample/sdk/node_modules/ajv/dist/ajv.js',
      'node_modules\\fast-uri\\index.js',
    ]);
    expect(dirs).toEqual([
      'node_modules/@sample/sdk',
      'node_modules/@sample/sdk/node_modules/ajv',
      'node_modules/fast-uri',
      'node_modules/zod',
    ]);
  });

  it('stops on an input outside node_modules that is not our own source', () => {
    expect(() => bundledPackageDirs(['src/cli.ts', 'vendor/sample-lib/index.js'])).toThrow(/vendor\/sample-lib/);
    expect(() => bundledPackageDirs(['../../sample-linked/index.js'])).toThrow(/sample-linked/);
    // 拡張と共有するのは src/shared だけ。拡張のほかのコードがホストに入ったら止める
    expect(() => bundledPackageDirs(['../src/background/index.ts'])).toThrow(/src\/background/);
  });

  it('reads the SPDX string, the old { type } object and the old licenses array', () => {
    expect(licenseOf({ name: 'a', version: '1.0.0', license: 'MIT' })).toBe('MIT');
    expect(licenseOf({ name: 'a', version: '1.0.0', license: { type: 'ISC', url: 'https://example.com' } })).toBe(
      'ISC',
    );
    expect(licenseOf({ name: 'a', version: '1.0.0', licenses: [{ type: 'MIT' }, { type: 'Apache-2.0' }] })).toBe(
      'MIT OR Apache-2.0',
    );
  });

  it('stops when the license in package.json cannot be read', () => {
    for (const pkg of [
      { name: 'sample-pkg', version: '1.0.0' },
      { name: 'sample-pkg', version: '1.0.0', license: '' },
      { name: 'sample-pkg', version: '1.0.0', license: { url: 'https://example.com' } },
      { name: 'sample-pkg', version: '1.0.0', licenses: [] },
      { name: 'sample-pkg', version: '1.0.0', licenses: [{ type: 'MIT' }, {}] },
    ]) {
      expect(() => licenseOf(pkg), JSON.stringify(pkg)).toThrow(/sample-pkg@1\.0\.0/);
    }
  });

  it('lists every package with its license and reproduces each license text in one block comment', () => {
    addPackage('node_modules/zod', 'zod', '4.6.7', 'MIT', 'LICENSE', 'MIT License\n\nCopyright (c) Sample Author');
    addPackage('node_modules/fast-uri', 'fast-uri', '3.1.9', 'BSD-3-Clause', 'LICENSE.md', 'BSD 3-Clause, Sample');
    const notices = thirdPartyNotices(['node_modules/zod/index.js', 'node_modules/fast-uri/index.js'], root);
    expect(notices.startsWith('/*!\n')).toBe(true);
    expect(notices.endsWith('*/\n')).toBe(true);
    expect(notices.match(/\*\//g)).toHaveLength(1);
    expect(notices).toContain('- fast-uri 3.1.9 (BSD-3-Clause)');
    expect(notices).toContain('- zod 4.6.7 (MIT)');
    expect(notices).toContain('---- zod 4.6.7 (MIT) ----\n\nMIT License\n\nCopyright (c) Sample Author');
    expect(notices).toContain('BSD 3-Clause, Sample');
  });

  it('lists the same name and version once even when it is nested in two places', () => {
    addPackage('node_modules/ajv', 'ajv', '8.20.0', 'MIT', 'LICENSE', 'MIT, ajv');
    addPackage('node_modules/@sample/sdk/node_modules/ajv', 'ajv', '8.20.0', 'MIT', 'LICENSE', 'MIT, ajv');
    const notices = thirdPartyNotices(
      ['node_modules/ajv/a.js', 'node_modules/@sample/sdk/node_modules/ajv/a.js'],
      root,
    );
    expect(notices.match(/---- ajv 8\.20\.0/g)).toHaveLength(1);
  });

  it('fails the build when a bundled package has no license file', () => {
    addPackage('node_modules/sample-pkg', 'sample-pkg', '1.0.0', 'MIT', null);
    expect(() => thirdPartyNotices(['node_modules/sample-pkg/index.js'], root)).toThrow(/sample-pkg@1\.0\.0/);
  });

  it('fails the build when a license text would close the comment early', () => {
    addPackage('node_modules/sample-pkg', 'sample-pkg', '1.0.0', 'MIT', 'LICENSE', 'text */ more');
    expect(() => thirdPartyNotices(['node_modules/sample-pkg/index.js'], root)).toThrow(/\*\//);
  });
});
