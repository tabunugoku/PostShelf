// 版: v86
// 失敗の診断 (log.txt と stderr) に、受信データ・依存ライブラリの出力・トークン・URL のクエリ・ポストの本文を写さないこと。
// 経路ごとに架空のマーカーを例外のメッセージ・コード・要求の URL に入れ、実際の createLogger で log.txt と stderr の両方を確かめる。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main, type CliDeps } from '../src/cli.js';
import { createLogger } from '../src/config.js';
import { runNativeHost, type HostDeps } from '../src/host.js';
import { startHttpServer, type RunningHttpServer } from '../src/http.js';
import { NativeConnection } from '../src/native.js';
import { runStdioRelay, type PostJson } from '../src/stdio.js';
import { FakeExtension, freePort, rawFrame, rawRequest, waitFor } from './helpers.js';

const PROFILE_ID = '00000000-0000-4000-8000-000000000001';
const TOKEN = 'e'.repeat(64);
/** 例外のメッセージに入れる架空の秘密と本文 */
const SECRET_MESSAGE = 'Authorization: Bearer sample-token-diag-0001 架空の本文: @sample_user のポスト';
/** 例外の code に入れる、許可されていない架空の値 */
const SECRET_CODE = 'sample-token-diag-code-0002';
const PID = `pid ${process.pid}`;

let configDir: string;
let stderr: string[];
let log: (message: string, secret?: string) => void;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-diag-'));
  stderr = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  });
  log = createLogger(configDir);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(configDir, { recursive: true, force: true });
});

/** log.txt の中身 (まだ無ければ空) */
function logText(): string {
  try {
    return readFileSync(join(configDir, 'log.txt'), 'utf8');
  } catch {
    return '';
  }
}

/** log.txt と stderr のどちらにも、マーカーが無いことを確かめる */
function expectNoMarkers(markers: string[]): void {
  const written = stderr.join('');
  for (const marker of markers) {
    expect(logText()).not.toContain(marker);
    expect(written).not.toContain(marker);
  }
}

/** マーカーのメッセージと、許可されていないコードを持つ例外 */
function markedError(): Error {
  return Object.assign(new Error(`失敗: ${SECRET_MESSAGE}`), { code: SECRET_CODE });
}

describe('HTTP の待ち受け', () => {
  let server: RunningHttpServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  async function startServer(createMcpServer: () => McpServer): Promise<number> {
    const port = await freePort();
    server = await startHttpServer({
      port,
      getToken: () => TOKEN,
      tailscale: false,
      tailscaleIps: [],
      instanceId: 'inst-diag-test',
      createMcpServer,
      log: (message) => log(message),
    });
    return port;
  }

  it('拒否した要求のパスとクエリを残さない', async () => {
    const port = await startServer(() => new McpServer({ name: 'test', version: '0' }));
    // 認証はパスより先に確かめるため、未知のパスの拒否には正しいトークンを付ける
    const unknown = await rawRequest({
      port,
      path: '/sample-token-diag-path-0003?q=sample-token-diag-query-0004',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const noAuth = await rawRequest({ port, path: '/mcp?token=sample-token-diag-query-0005' });
    expect(unknown.status).toBe(404);
    expect(noAuth.status).toBe(401);
    expect(logText()).toContain('拒否 (404): 未知のパス');
    expect(logText()).toContain('拒否 (401): Bearer トークンが無い、または一致しない');
    expectNoMarkers(['sample-token-diag-path-0003', 'sample-token-diag-query-0004', 'sample-token-diag-query-0005']);
  });

  it('MCP の処理の例外のメッセージとコードを残さない', async () => {
    const port = await startServer(() => {
      throw markedError();
    });
    const response = await rawRequest({
      port,
      headers: { authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(response.status).toBe(500);
    await waitFor(() => (logText().includes('MCP の処理に失敗') ? true : undefined));
    expectNoMarkers([SECRET_MESSAGE, SECRET_CODE]);
  });
});

describe('Native Messaging のホスト', () => {
  let ext: FakeExtension;
  let done: Promise<void> | undefined;

  beforeEach(() => {
    ext = new FakeExtension();
    done = undefined;
  });

  afterEach(async () => {
    ext.end();
    await done;
  });

  function startHost(overrides: Partial<HostDeps>): void {
    done = runNativeHost({
      configDir,
      input: ext.hostInput,
      output: ext.hostOutput,
      log: (message, secret) => log(message, secret),
      ...overrides,
    });
  }

  async function configure(tailscale = false): Promise<void> {
    const port = await freePort();
    ext.send({ type: 'config', profileId: PROFILE_ID, protocolVersion: 1, port, tailscale });
  }

  it('待ち受けの起動の失敗を、固定の文だけで残す', async () => {
    startHost({
      startHttp: async () => {
        throw markedError();
      },
    });
    await configure();
    await waitFor(() => ext.latestStatus('error'));
    expect(logText()).toContain('待ち受けに失敗\n');
    expectNoMarkers([SECRET_MESSAGE, SECRET_CODE]);
  });

  it('runtime.json の保存の失敗を、固定の文と許可したコードだけで残す', async () => {
    startHost({
      writeRuntime: () => {
        throw Object.assign(new Error(`失敗: ${SECRET_MESSAGE}`), { code: 'EACCES' });
      },
    });
    await configure();
    await waitFor(() => ext.latestStatus('error'));
    expect(logText()).toContain('待ち受けに失敗 (EACCES)');
    expectNoMarkers([SECRET_MESSAGE]);
  });

  it('Tailscale の解決の失敗を、固定の文だけで残す', async () => {
    startHost({
      resolveTailscale: async () => {
        throw markedError();
      },
    });
    await configure(true);
    await waitFor(() => ext.latestStatus('error'));
    expect(logText()).toContain('待ち受けに失敗');
    expectNoMarkers([SECRET_MESSAGE, SECRET_CODE]);
  });

  it('Tailscale の見直しの失敗を、固定の文だけで残す', async () => {
    let calls = 0;
    startHost({
      // 起動時は成功し、見直しで失敗する
      resolveTailscale: async () => {
        calls++;
        if (calls === 1) return { ips: [] };
        throw markedError();
      },
      tailscaleRecheckMs: 20,
    });
    await configure(true);
    await waitFor(() => ext.latestStatus('listening'));
    await waitFor(() => (logText().includes('Tailscale の見直しに失敗') ? true : undefined));
    expectNoMarkers([SECRET_MESSAGE, SECRET_CODE]);
  });

  it('stdin のエラーの、許可していないコードとメッセージを残さない', async () => {
    startHost({});
    ext.hostInput.emit('error', markedError());
    await done;
    expect(logText()).toContain(`拡張との接続が終了: ${PID}、stdin_error、config を受け取る前`);
    expectNoMarkers([SECRET_MESSAGE, SECRET_CODE]);
  });

  it('正常な起動と待ち受けの開始は残す', async () => {
    startHost({});
    await configure();
    await waitFor(() => ext.latestStatus('listening'));
    expect(logText()).toContain(`ホストを起動: ${PID}`);
    expect(logText()).toContain(`待ち受けを開始: ${PID}、http://127.0.0.1:`);
  });
});

describe('Native Messaging の接続', () => {
  it('受信したメッセージの処理の例外のメッセージとコードを残さない', async () => {
    const input = new PassThrough();
    const connection = new NativeConnection({
      input,
      output: { write: () => true },
      onMessage: () => {
        throw markedError();
      },
      onClose: () => undefined,
      log: (message) => log(message),
    });
    connection.start();
    input.write(rawFrame({ type: 'config', note: SECRET_MESSAGE }));
    await waitFor(() => (logText().includes('メッセージの処理に失敗\n') ? true : undefined));
    expectNoMarkers([SECRET_MESSAGE, SECRET_CODE]);
    connection.close();
  });
});

describe('stdio の中継', () => {
  it('中継の失敗の、許可していないコードとメッセージを残さない', async () => {
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ token: TOKEN, createdAt: '' }));
    writeFileSync(
      join(configDir, `runtime-${process.pid}.json`),
      JSON.stringify({ port: 17399, pid: process.pid, startedAt: '2026-12-03T00:00:00.000Z', instanceId: 'inst' }),
    );
    const postJson: PostJson = async () => {
      throw markedError();
    };
    const input = new PassThrough();
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    const finished = runStdioRelay({
      configDir,
      input,
      output,
      log: (message) => log(message),
      postJson,
      isRefused: async () => false,
    });
    input.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
    await finished;
    expect(logText()).toContain('中継に失敗\n');
    expectNoMarkers([SECRET_MESSAGE, SECRET_CODE]);
  });
});

describe('cli', () => {
  function depsWith(overrides: Partial<CliDeps>): CliDeps {
    return {
      native: async () => undefined,
      stdio: async () => undefined,
      install: async () => undefined,
      uninstall: async () => undefined,
      log: (message) => log(message),
      reportError: (message) => {
        process.stderr.write(`${message}\n`);
      },
      ...overrides,
    };
  }

  it('依存ライブラリの console の出力の内容を残さない', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const deps = depsWith({
      native: async () => {
        console.error(SECRET_MESSAGE);
        console.log('%s', SECRET_CODE);
      },
    });
    await main(['node', 'postshelf-mcp.mjs', '--parent-window=0'], deps);
    expect(stdout).not.toHaveBeenCalled();
    expect(logText()).toContain('console.error への出力 (内容は残さない)');
    expectNoMarkers([SECRET_MESSAGE, SECRET_CODE]);
  });

  it('stdio の失敗の例外のメッセージとコードを stderr に出さない', async () => {
    const deps = depsWith({
      stdio: async () => {
        throw markedError();
      },
    });
    const code = await main(['node', 'postshelf-mcp.mjs', 'stdio'], deps);
    expect(code).toBe(1);
    expect(stderr.join('')).toContain('エラー: 処理に失敗しました\n');
    expectNoMarkers([SECRET_MESSAGE, SECRET_CODE]);
  });

  it('--port の不正な値を、案内に写さない', async () => {
    const code = await main(
      ['node', 'postshelf-mcp.mjs', 'stdio', '--port', 'sample-token-diag-port-0006'],
      depsWith({}),
    );
    expect(code).toBe(1);
    expect(stderr.join('')).toContain('ポート番号が正しくありません');
    expectNoMarkers(['sample-token-diag-port-0006']);
  });
});
