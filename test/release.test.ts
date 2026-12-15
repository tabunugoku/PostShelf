import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { crc32, extensionIdFromKey, idFromDoc, listZip, makeZip } from '../scripts/lib.mjs';
import { bundledNotices } from '../scripts/notices.mjs';
import {
  ALLOWED_NATIVE_HOST, ALLOWED_NETWORK_URLS, LOCALES, OPTIONAL_HOST_PERMISSIONS, OPTIONAL_PERMISSIONS,
  REQUIRED_HOST_PERMISSIONS, REQUIRED_PERMISSIONS, checkCssFontsInZip, checkKeyId, checkLocales,
  checkManifestFilesInZip, checkMcpVersion, checkNativeMessaging, checkNoRemoteCode, checkPermissions,
  checkReleaseNotes, checkVersion, cssFontUrls, manifestFiles,
} from '../scripts/checks.mjs';

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8');
const manifest = JSON.parse(read('static/manifest.json'));
const pkg = JSON.parse(read('package.json'));

describe('v13-C-1: fixed extension ID', () => {
  it('the manifest has a key that is a 2048-bit RSA public key (DER, base64)', () => {
    expect(typeof manifest.key).toBe('string');
    const pub = createPublicKey({ key: Buffer.from(manifest.key, 'base64'), format: 'der', type: 'spki' });
    expect(pub.asymmetricKeyType).toBe('rsa');
    expect(pub.asymmetricKeyDetails?.modulusLength).toBe(2048);
  });
  it('the ID is the first 128 bits of SHA-256(public key DER) mapped to a–p', () => {
    const hex = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32);
    const expected = [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
    expect(extensionIdFromKey(manifest.key)).toBe(expected);
    expect(expected).toMatch(/^[a-p]{32}$/);
    expect(idFromDoc(`拡張機能 ID: \`${expected}\``)).toBe(expected);
    expect(checkKeyId(manifest, `拡張機能 ID: \`${expected}\``)).toEqual([]);
  });
  it('the algorithm matches a freshly generated key (not just this one)', () => {
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const der = publicKey.export({ type: 'spki', format: 'der' });
    const hex = createHash('sha256').update(der).digest('hex').slice(0, 32);
    expect(extensionIdFromKey(der.toString('base64'))).toBe([...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join(''));
  });
  it('adding the key did not change the permissions', () => {
    expect(manifest.permissions).toEqual(REQUIRED_PERMISSIONS);
    expect(manifest.host_permissions).toEqual(REQUIRED_HOST_PERMISSIONS);
    expect(checkPermissions(manifest)).toEqual([]);
  });
  it('a mismatching ID in the doc is reported', () => {
    expect(checkKeyId(manifest, '拡張機能 ID: `' + 'a'.repeat(32) + '`')).toHaveLength(1);
    expect(checkKeyId({ ...manifest, key: undefined }, '')).toHaveLength(1);
  });
});

describe('v13-C-3: release checks', () => {
  it('the manifest version equals package.json (2.0.4)', () => {
    expect(checkVersion(manifest, pkg)).toEqual([]);
    expect(manifest.version).toBe('2.0.4');
    expect(checkVersion({ ...manifest, version: '9.9.9' }, pkg)).toHaveLength(1);
  });
  it('an added permission fails the check', () => {
    expect(checkPermissions({ ...manifest, permissions: [...manifest.permissions, 'tabs'] })).toHaveLength(1);
    expect(checkPermissions({ ...manifest, host_permissions: [...manifest.host_permissions, 'https://pbs.twimg.com/*'] })).toHaveLength(1);
  });
  it('optional permissions are compared too: an added host or optional_permissions fails', () => {
    expect(manifest.optional_host_permissions).toEqual(OPTIONAL_HOST_PERMISSIONS);
    expect(checkPermissions(manifest)).toEqual([]);
    const withHost = { ...manifest, optional_host_permissions: [...manifest.optional_host_permissions, 'https://example.invalid/*'] };
    expect(checkPermissions(withHost)).toHaveLength(1);
    expect(checkPermissions({ ...manifest, optional_host_permissions: undefined })).toHaveLength(1);
    expect(manifest.optional_permissions).toEqual(OPTIONAL_PERMISSIONS);
    expect(checkPermissions({ ...manifest, optional_permissions: ['tabs'] })).toHaveLength(1);
    expect(checkPermissions({ ...manifest, optional_permissions: [] })).toHaveLength(1);
    expect(checkPermissions({ ...manifest, optional_permissions: undefined })).toHaveLength(1);
  });
  it('all 8 locales have the same keys and placeholders (and a broken one is reported)', () => {
    const all = Object.fromEntries(LOCALES.map((l: string) => [l, JSON.parse(read(`static/_locales/${l}/messages.json`))]));
    expect(LOCALES).toHaveLength(8);
    expect(checkLocales(all)).toEqual([]);
    const broken = structuredClone(all);
    delete broken.fr.importBanner;
    broken.ko.importBanner.message = '숫자 없음';
    expect(checkLocales(broken).length).toBeGreaterThanOrEqual(2);
  });
  it('reports a missing key in a language', () => {
    const all = Object.fromEntries(LOCALES.map((l: string) => [l, JSON.parse(read(`static/_locales/${l}/messages.json`))]));
    delete all.ko.folderMore;
    expect(checkLocales(all)).toContain('ko: キー folderMore がありません');
  });
  it('remote code patterns are detected', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'ps-'));
    writeFileSync(join(dir, 'ok.js'), 'const u = "https://x.com/"; fetch(u);');
    expect(checkNoRemoteCode(dir)).toEqual([]);
    writeFileSync(join(dir, 'bad.js'), 'eval("1"); new Function("return 1"); s.src = "https://cdn.example.com/a.js";');
    writeFileSync(join(dir, 'bad.html'), '<script src="https://cdn.example.com/a.js"></script>');
    const errors = checkNoRemoteCode(dir);
    expect(errors.some((e: string) => e.startsWith('bad.js') && e.includes('eval'))).toBe(true);
    expect(errors.some((e: string) => e.startsWith('bad.js') && e.includes('new Function'))).toBe(true);
    expect(errors.some((e: string) => e.startsWith('bad.html'))).toBe(true);
    expect(errors.some((e: string) => e.startsWith('ok.js'))).toBe(false);
  });
  describe('network calls to hosts that are not allowed', () => {
    const check = async (code: string) => {
      const { mkdtempSync, writeFileSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const dir = mkdtempSync(join(tmpdir(), 'ps-net-'));
      writeFileSync(join(dir, 'a.js'), code);
      return checkNoRemoteCode(dir) as string[];
    };
    it.each([
      ["fetch('https://example.invalid/x')", 'fetch'],
      ['fetch("https://example.invalid/x", { method: "POST" })', 'fetch'],
      ['navigator.sendBeacon("https://example.invalid/log", d)', 'sendBeacon'],
      ['new WebSocket("wss://example.invalid/ws")', 'WebSocket'],
      ['const x = new XMLHttpRequest(); x.open("GET", "https://example.invalid/x");', 'XMLHttpRequest'],
    ])('fails: %s', async (code, label) => {
      const errors = await check(code);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(label);
      expect(errors[0]).toContain('example.invalid');
    });
    it.each([
      'fetch(url)',
      'fetch(`https://${host}/x`)',
      "fetch('https://x.com/i')",
      "fetch('https://twitter.com/i')",
      'fetch("https://pbs.twimg.com/media/a.jpg")',
      'x.open("GET", url)',
      'window.open("https://example.invalid/", "_blank")',
      'const link = "https://example.invalid/issues/new";',
    ])('passes: %s', async (code) => {
      expect(await check(code)).toEqual([]);
    });
    // 更新の確認 (v73) は、決めた 1 つの URL だけを許す。同じホストのほかのパスは許さない
    it('allows only the exact update-check URL on api.github.com', async () => {
      expect(await check('fetch("https://api.github.com/repos/tabunugoku/PostShelf/releases/latest")')).toEqual([]);
      for (const url of [
        'https://api.github.com/repos/tabunugoku/PostShelf/releases',
        'https://api.github.com/repos/someone/else/releases/latest',
        'https://api.github.com/user',
      ]) {
        const errors = await check(`fetch("${url}")`);
        expect(errors, url).toHaveLength(1);
        expect(errors[0]).toContain('api.github.com');
      }
    });
    it('defines the update-check URL in src/shared/links.ts only, the same as the allowed URL', async () => {
      const { RELEASES_API_URL } = await import('../src/shared/links');
      expect(ALLOWED_NETWORK_URLS).toEqual([RELEASES_API_URL]);
      const { readdirSync: list, statSync } = await import('node:fs');
      const files = (dir: string): string[] => list(dir).flatMap((name) => {
        const p = `${dir}/${name}`;
        return statSync(p).isDirectory() ? files(p) : [p];
      });
      const found = files('src').filter((f) => read(f).includes('api.github.com'));
      expect(found).toEqual(['src/shared/links.ts']);
    });
  });
  it('manifest files are checked against the zip entries', () => {
    const files = manifestFiles(manifest);
    expect(files).toEqual(expect.arrayContaining(['brand/icon-128.png', 'popup.html', 'background.js', 'content.js', 'sidepanel.html']));
    const names = ['manifest.json', '_locales/en/messages.json', 'brand/icon-16.png', 'brand/icon-32.png', 'brand/icon-48.png', 'brand/icon-128.png', 'popup.html', 'background.js', 'content.js', 'sidepanel.html', 'icons/tabler-icons.min.css', 'icons/fonts/a.woff2'];
    expect(checkManifestFilesInZip(manifest, names)).toEqual([]);
    expect(checkManifestFilesInZip(manifest, names.filter((n) => n !== 'brand/icon-48.png'))).toHaveLength(1);
    expect(checkManifestFilesInZip(manifest, [...names, 'content.js.map', 'node_modules/x/a.js'])).toHaveLength(2);
    expect(checkManifestFilesInZip(manifest, names.map((n) => `postshelf/${n}`))[0]).toContain('manifest.json'); // 直下に無い
  });
  it('finds the fonts that the icon CSS loads, without query strings or duplicates', () => {
    const css = '@font-face{src:url("./fonts/a.core.woff2?h1") format("woff2")}'
      + '@font-face{src:url(\'./fonts/a.text.woff2#x\'),url("./fonts/a.core.woff2?h2"),url(data:font/woff2;base64,AA)}';
    expect(cssFontUrls(css)).toEqual(['fonts/a.core.woff2', 'fonts/a.text.woff2']);
    expect(checkCssFontsInZip(css, ['icons/fonts/a.core.woff2', 'icons/fonts/a.text.woff2'])).toEqual([]);
    expect(checkCssFontsInZip(css, ['icons/fonts/a.core.woff2'])).toHaveLength(1);
    expect(checkCssFontsInZip('.ti{}', [])).toHaveLength(1);
  });
  it('every font the bundled Tabler Icons CSS loads exists in the package (Tabler 3.50 split the font)', () => {
    const dir = 'node_modules/@tabler/icons-webfont/dist';
    const fonts = cssFontUrls(read(`${dir}/tabler-icons.min.css`));
    expect(fonts.length).toBeGreaterThan(0);
    const present = new Set(readdirSync(resolve(process.cwd(), `${dir}/fonts`)).map((name) => `fonts/${name}`));
    expect(fonts.filter((font) => !present.has(font))).toEqual([]);
  });
  it('the zip writer produces a valid archive (names, CRC, content)', async () => {
    const entries = [
      { name: 'manifest.json', data: Buffer.from('{"a":1}') },
      { name: '_locales/ja/messages.json', data: Buffer.from('日本語'.repeat(500)) },
    ];
    const zip = await makeZip(entries);
    expect(listZip(zip)).toEqual(['manifest.json', '_locales/ja/messages.json']);
    // 先頭のローカルヘッダーから読み戻す
    let p = 0;
    for (const e of entries) {
      expect(zip.readUInt32LE(p)).toBe(0x04034b50);
      const crc = zip.readUInt32LE(p + 14), csize = zip.readUInt32LE(p + 18), nlen = zip.readUInt16LE(p + 26);
      const body = inflateRawSync(zip.subarray(p + 30 + nlen, p + 30 + nlen + csize));
      expect(body.equals(e.data)).toBe(true);
      expect(crc).toBe(crc32(e.data));
      p += 30 + nlen + csize;
    }
    expect((await makeZip(entries)).equals(zip)).toBe(true); // 同じ入力から同じ zip
  });
  it('bundled notices use the locked versions in the corresponding rows', () => {
    const notices = bundledNotices();
    const { packages } = JSON.parse(read('package-lock.json'));
    const preact = packages['node_modules/preact'].version;
    const tabler = packages['node_modules/@tabler/icons-webfont'].version;
    expect(notices).toContain(`| Preact | ${preact} | MIT |`);
    expect(notices).toContain(`| Tabler Icons (webfont, outline) | ${tabler} | MIT |`);
    expect(notices).not.toContain('package-lock.json');
  });
  it.each(['preact', '@tabler/icons-webfont'])('bundled notices include the current license of %s', (name) => {
    const normalize = (text: string) => text.trim().replace(/\s+/g, ' ');
    const license = read(`node_modules/${name}/LICENSE`);
    expect(normalize(bundledNotices())).toContain(normalize(license));
  });
  it('every release note puts English first and folds the Japanese original', () => {
    const files = readdirSync(resolve(process.cwd(), 'docs/releases')).filter((f) => f.endsWith('.md'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect([f, checkReleaseNotes(read(`docs/releases/${f}`))]).toEqual([f, []]);
  });
  it('a release note without the English sections or the folded Japanese is reported', () => {
    expect(checkReleaseNotes('## 追加\n## 修正\n')).toHaveLength(3);
    expect(checkReleaseNotes('')).toHaveLength(1);
    const reversed = '<details>\n<summary>日本語 (Japanese)</summary>\n## 追加\n## 修正\n</details>\n## Added\n## Fixed\n';
    expect(checkReleaseNotes(reversed)).toHaveLength(1);
  });
  it('release/ is ignored and the tag workflow runs release:check and attaches the zip', () => {
    expect(read('.gitignore')).toMatch(/^release\/$/m);
    const wf = read('.github/workflows/release.yml');
    expect(wf).toContain("'v*'");
    expect(wf).toContain('npm run release:check');
    expect(wf).toContain('postshelf-');
  });
  it('the tag workflow installs mcp/ dependencies and delegates its checks to release:check once', () => {
    const workflow = read('.github/workflows/release.yml');
    const mcpSteps = workflow.split(/^ +- /m).filter((step) => step.includes('working-directory: mcp'));
    expect(mcpSteps.some((step) => step.includes('run: npm ci'))).toBe(true);
    expect(mcpSteps.join('\n')).not.toMatch(/\bnpm (?:run )?(?:typecheck|test|build)\b/);
    expect(workflow.match(/run: npm run release:check\b/g)).toHaveLength(1);
    const publish = 'npm publish --provenance --access public --ignore-scripts';
    expect(workflow.indexOf(publish)).toBeGreaterThan(workflow.indexOf('run: npm run release:check'));
    const releaseCheck = read('scripts/release-check.mjs');
    expect(releaseCheck).toContain(
      "['npm run typecheck', 'npm test', 'npm run build', 'npm run check:notices']) run(cmd, 'mcp')",
    );
  });
  it('a manual run only publishes an existing release again, with the same host file as the attached one', () => {
    const workflow = read('.github/workflows/release.yml');
    expect(workflow).toContain('workflow_dispatch:');
    // 手で入れたタグ名は、式を直接シェルに埋めず、形を確かめた環境変数だけで使う
    expect(workflow).toMatch(/grep -Eq '\^v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$'/);
    const linesWithInputs = workflow.split('\n').filter((line) => line.includes('inputs.'));
    expect(linesWithInputs.map((line) => line.trim().split(':')[0])).toEqual(['group', 'RELEASE_TAG']);
    expect(workflow).not.toContain('GITHUB_REF_NAME');
    expect(workflow).toContain("[ \"${GITHUB_REF}\" != 'refs/heads/main' ]");
    expect(workflow).toMatch(/concurrency:\n {2}group: release-/);
    const create = workflow.slice(workflow.indexOf('- name: Create the GitHub Release'));
    expect(create).toContain('cmp mcp/dist/postshelf-mcp.mjs');
    // npm のパッケージに入る残りのファイルも、タグのものと同じか確かめる
    expect(create).toContain(
      'git diff --exit-code "refs/tags/${RELEASE_TAG}" HEAD -- mcp/package.json mcp/README.md mcp/LICENSE',
    );
    expect(create.indexOf("= 'workflow_dispatch'")).toBeLessThan(create.indexOf('gh release create'));
    expect(create.indexOf('gh release view')).toBeLessThan(create.indexOf('gh release create'));
  });
  it('CI and the tag workflow also build and test mcp/, check dist/ in CI, cache both lockfiles, and attach the host file', () => {
    for (const wf of ['.github/workflows/ci.yml', '.github/workflows/release.yml']) {
      const text = read(wf);
      expect(text, wf).toContain('working-directory: mcp');
      expect(text, wf).toContain('mcp/package-lock.json');
    }
    expect(read('.github/workflows/ci.yml')).toContain('npm run check:dist');
    // 配布するホストのファイルそのものに第三者の通知があるかは、build のあとの check:notices で確かめる
    expect(read('.github/workflows/ci.yml')).toMatch(/run: npm run build\n[\s\S]*run: npm run check:notices/);
    expect(read('scripts/verify.mjs')).toContain("['mcp', 'npm run build'],\n  ['mcp', 'npm run check:notices'],");
    const rel = read('.github/workflows/release.yml');
    expect(rel).toContain('mcp/dist/postshelf-mcp.mjs');
    expect(rel).toContain('mcp/package.json');
    const mcpPkg = JSON.parse(read('mcp/package.json'));
    expect(mcpPkg.scripts.prepublishOnly).toBe(
      'npm run typecheck && npm test && npm run build && npm run check:notices',
    );
    expect(mcpPkg.name).toBe('postshelf-mcp');
    expect(mcpPkg.version).toBe(pkg.version);
    expect(read('mcp/src/host.ts')).toContain(`const SERVER_VERSION = '${pkg.version}';`);
    expect(mcpPkg.private).toBeUndefined();
    expect(mcpPkg.bin?.['postshelf-mcp']).toBe('dist/postshelf-mcp.mjs');
    expect(mcpPkg.publishConfig?.access).toBe('public');
  });
  it('checks mcp version and SERVER_VERSION alignment with manifest', () => {
    const mcpPkg = JSON.parse(read('mcp/package.json'));
    const hostSource = read('mcp/src/host.ts');
    expect(checkMcpVersion(manifest, mcpPkg, hostSource)).toEqual([]);
    expect(checkMcpVersion(manifest, { ...mcpPkg, version: '9.9.9' }, hostSource)).toHaveLength(1);
    expect(checkMcpVersion(manifest, mcpPkg, 'const SERVER_VERSION = \'9.9.9\';')).toHaveLength(1);
    expect(checkMcpVersion(manifest, { ...mcpPkg, version: '9.9.9' }, 'const SERVER_VERSION = \'9.9.9\';')).toHaveLength(2);
  });
  it('Dependabot checks /mcp and CI cancels stale in-progress runs', () => {
    const dependabot = read('.github/dependabot.yml');
    expect(dependabot).toContain('directory: /mcp');
    const ci = read('.github/workflows/ci.yml');
    expect(ci).toContain('concurrency:');
    expect(ci).toContain('cancel-in-progress: true');
  });
});

describe('native messaging host check (v86)', () => {
  // 一時フォルダに、パスと中身の組から dist または src の形を作る
  const tree = (files: Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), 'ps-native-'));
    for (const [p, text] of Object.entries(files)) {
      mkdirSync(join(root, dirname(p)), { recursive: true });
      writeFileSync(join(root, p), text);
    }
    return root;
  };
  // esbuild の出力に近い background.js。定数 MCP_HOST_NAME を直接 connectNative に渡す (素通しラッパーなし)
  const distBackground = (call: string) => [
    'var MCP_HOST_NAME = "com.tabunugoku.postshelf";',
    'const deps = { connectNative: () => chrome.runtime.connectNative(MCP_HOST_NAME) };',
    call,
  ].join('\n');
  // src の形。mcpprotocol.ts の定数と、mcpbridge.ts の呼び出し
  const srcTree = (bridgeCall: string, extra: Record<string, string> = {}, host = 'com.tabunugoku.postshelf') => tree({
    'shared/mcpprotocol.ts': `export const MCP_HOST_NAME = '${host}';\n`,
    'background/mcpbridge.ts': `const deps = { connectNative: () => chrome.runtime.connectNative(MCP_HOST_NAME) };\n${bridgeCall}\n`,
    ...extra,
  });

  it('the allowed host name equals MCP_HOST_NAME in src', () => {
    expect(ALLOWED_NATIVE_HOST).toBe('com.tabunugoku.postshelf');
    expect(read('src/shared/mcpprotocol.ts')).toContain(`export const MCP_HOST_NAME = '${ALLOWED_NATIVE_HOST}';`);
  });
  it('passes when background.js calls only the allowed host and the real src is the same', () => {
    const dist = tree({ 'background.js': distBackground('deps.connectNative(MCP_HOST_NAME);'), 'content.js': 'const x = 1;' });
    expect(checkNativeMessaging(dist, 'src')).toEqual([]);
  });
  it('reports connectNative in a file other than background.js', () => {
    const dist = tree({
      'background.js': distBackground('deps.connectNative(MCP_HOST_NAME);'),
      'content.js': 'chrome.runtime.connectNative("com.tabunugoku.postshelf");',
    });
    const errors = checkNativeMessaging(dist);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('content.js');
  });
  it('reports connectNative in a page script too', () => {
    const dist = tree({ 'background.js': distBackground('deps.connectNative(MCP_HOST_NAME);'), 'manager.html': '<script>connectNative</script>' });
    expect(checkNativeMessaging(dist)).toHaveLength(1);
  });
  it('reports a literal host name other than the allowed one', () => {
    const dist = tree({ 'background.js': distBackground('deps.connectNative(MCP_HOST_NAME);\nchrome.runtime.connectNative("com.example.evil");') });
    const errors = checkNativeMessaging(dist);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('com.example.evil');
  });
  it('resolves a constant to its value and reports it when it is another host', () => {
    const dist = tree({
      'background.js': 'const HOST = "com.example.evil";\nchrome.runtime.connectNative(HOST);',
    });
    const errors = checkNativeMessaging(dist);
    expect(errors.some((e) => e.includes('com.example.evil'))).toBe(true);
  });
  it('reports an argument it cannot resolve, such as a function call', () => {
    const dist = tree({ 'background.js': distBackground('deps.connectNative(MCP_HOST_NAME);\ndeps.connectNative(getHost());') });
    const errors = checkNativeMessaging(dist);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('決められません');
  });
  it('reports background.js that never calls the allowed host', () => {
    const dist = tree({ 'background.js': 'const x = 1;' });
    expect(checkNativeMessaging(dist)).toEqual(['dist/background.js に connectNative の呼び出しがありません'].map(() => 'background.js: com.tabunugoku.postshelf を呼ぶ connectNative がありません'));
  });
  it('reports a src file other than mcpbridge.ts that calls connectNative', () => {
    const dist = tree({ 'background.js': distBackground('deps.connectNative(MCP_HOST_NAME);') });
    const src = srcTree('deps.connectNative(MCP_HOST_NAME);', {
      'background/other.ts': 'chrome.runtime.connectNative(MCP_HOST_NAME);',
    });
    const errors = checkNativeMessaging(dist, src);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('other.ts');
  });
  it('reports a literal host name in mcpbridge.ts, which must use MCP_HOST_NAME', () => {
    const dist = tree({ 'background.js': distBackground('deps.connectNative(MCP_HOST_NAME);') });
    const src = srcTree('deps.connectNative(\'com.example.evil\');');
    const errors = checkNativeMessaging(dist, src);
    expect(errors.some((e) => e.includes('com.example.evil'))).toBe(true);
  });
  it('reports MCP_HOST_NAME in src when its value is another host', () => {
    const dist = tree({ 'background.js': distBackground('deps.connectNative(MCP_HOST_NAME);') });
    const src = srcTree('deps.connectNative(MCP_HOST_NAME);', {}, 'com.example.other');
    const errors = checkNativeMessaging(dist, src);
    expect(errors.some((e) => e.includes('com.example.other'))).toBe(true);
  });
  it('catches AST bypasses: bracket access, dynamic chrome.runtime index, runtime aliases, Reflect.get, sendNativeMessage, passthrough wrapper, destructuring, alias, and reassigned variable', () => {
    const cases = [
      distBackground('chrome.runtime["connectNative"]("com.example.evil");'),
      distBackground('const k = "connect" + "Native"; chrome.runtime[k]("com.example.evil");'),
      distBackground('const rt = chrome.runtime; const k = "connect" + "Native"; rt[k]("com.example.evil");'),
      distBackground('const { runtime } = chrome; const k = "connect" + "Native"; runtime[k]("com.example.evil");'),
      distBackground('const box = { rt: chrome.runtime }; const k = "connect" + "Native"; box.rt[k]("com.example.evil");'),
      distBackground('function callApi(rt) { return rt; } callApi(chrome.runtime);'),
      distBackground('const r = chrome.runtime || null; void r;'),
      distBackground('const c = globalThis.chrome; void c;'),
      distBackground('const k = "chr" + "ome"; const c = globalThis[k]; void c;'),
      distBackground('const g = globalThis; const k = "chr" + "ome"; const c = g[k]; void c;'),
      distBackground('const g = window; const k = "chr" + "ome"; Reflect.get(g, k);'),
      distBackground('const box = { g: globalThis }; const k = "chr" + "ome"; const c = box.g[k]; void c;'),
      distBackground('const arr = [window]; const k = "chr" + "ome"; const c = arr[0][k]; void c;'),
      distBackground('function take(x) { return x; } const c = take(self); void c;'),
      distBackground('const g = globalThis.self; const k = "chr" + "ome"; const c = g[k]; void c;'),
      distBackground('const g = window.top; const k = "chr" + "ome"; const c = g[k]; void c;'),
      distBackground('const g = self.window.globalThis; const k = "chr" + "ome"; const c = g[k]; void c;'),
      distBackground('const { self: g } = window; const k = "chr" + "ome"; const c = g[k]; void c;'),
      distBackground('const k = "chr" + "ome"; const c = globalThis["self"][k]; void c;'),
      distBackground('function take(x) { return x; } const c = take(window.self); void c;'),
      distBackground('const g = top; const k = "chr" + "ome"; const c = g[k]; void c;'),
      distBackground('const k = "chr" + "ome"; const c = parent[k]; void c;'),
      distBackground('const c = frames.chrome; void c;'),
      distBackground('function take(x) { return x; } const c = take(parent); void c;'),
      distBackground('const obj = { parent() { const k = "chr" + "ome"; return parent[k]; } }; void obj;'),
      distBackground('class C { top() { const g = top; return g; } } void C;'),
      distBackground('const k = "chr" + "ome"; const c = window[k]; void c;'),
      distBackground('const r = window.chrome.runtime; void r;'),
      'var MCP_HOST_NAME = "com.tabunugoku.postshelf";\nconst rt = chrome.runtime;\nrt.connectNative(MCP_HOST_NAME);',
      distBackground('const k = "connect" + "Native"; Reflect.get(chrome.runtime, k)("com.example.evil");'),
      distBackground('chrome.runtime.sendNativeMessage("com.tabunugoku.postshelf", {});'),
      'var MCP_HOST_NAME = "com.tabunugoku.postshelf";\nconst deps = { connectNative: (name) => chrome.runtime.connectNative(name) };\ndeps.connectNative(MCP_HOST_NAME);',
      distBackground('const { connectNative: fn } = chrome.runtime; fn("com.example.evil");'),
      distBackground('const fn = chrome.runtime.connectNative; fn("com.example.evil");'),
      'let HOST = "com.tabunugoku.postshelf"; HOST = "com.example.evil";\nchrome.runtime.connectNative(HOST);',
    ];
    for (const code of cases) {
      const dist = tree({ 'background.js': code });
      expect(checkNativeMessaging(dist).length, code).toBeGreaterThan(0);
    }
  });
});
