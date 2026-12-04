// 版: v86
// tools.ts: 書き出しは、待ち時間の中でトークンが作り直されたら RPC を送らず、
// HTTP 応答が終わるまでロックを保持すること。待機中に接続が切れた要求は RPC を送らずに飛ばすこと。
// 待ちの行列には上限があり、超えたら即エラーにすること。
import { describe, expect, it } from 'vitest';
import { MAX_EXPORT_QUEUE, readExportText, type RequestContext, type RpcCall } from '../src/tools.js';

/** 呼ばれた回数だけ数える偽の RPC (すぐに空の書き出しを返す) */
function countingRpc() {
  const stats = { calls: 0 };
  const rpc = (async () => {
    stats.calls++;
    return { posts: [] };
  }) as unknown as RpcCall;
  return { rpc, stats };
}

/** 少し待つ (非同期の処理が進む時間を与える) */
function tick(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 文脈の作り方の共通部分。個別の振る舞いだけを上書きして使う */
function contextWith(overrides: Partial<RequestContext>): RequestContext {
  return {
    assertAuthorized: () => undefined,
    releaseOnResponseDone: (release) => release(),
    isClientGone: () => false,
    onClientGone: () => undefined,
    ...overrides,
  };
}

describe('書き出しの資格情報の再確認', () => {
  it('待っている間にトークンが作り直されていれば、その書き出しは RPC を送らない', async () => {
    const { rpc, stats } = countingRpc();
    // 1 件目は HTTP 応答が終わるまでロックを持ち続ける (release を呼ばない)
    let releaseFirst: () => void = () => undefined;
    const first = readExportText(
      rpc,
      contextWith({
        releaseOnResponseDone: (release) => {
          releaseFirst = release;
        },
      }),
    );
    let rotated = false;
    const second = readExportText(
      rpc,
      contextWith({
        assertAuthorized: () => {
          if (rotated) throw new Error('認証が合いません');
        },
      }),
    );
    // 2 件目が待っている間に、トークンが作り直された
    rotated = true;
    await first;
    releaseFirst();
    await expect(second).rejects.toThrow('認証が合いません');
    expect(stats.calls).toBe(1);
  });

  it('HTTP 応答が終わるまで、次の書き出しは始まらない', async () => {
    const { rpc, stats } = countingRpc();
    let releaseFirst: () => void = () => undefined;
    const firstContext = contextWith({
      releaseOnResponseDone: (release) => {
        releaseFirst = release;
      },
    });
    await readExportText(rpc, firstContext);
    const second = readExportText(rpc);
    await tick();
    // 1 件目の応答がまだ終わっていないので、2 件目の RPC は送られていない
    expect(stats.calls).toBe(1);
    releaseFirst();
    await second;
    expect(stats.calls).toBe(2);
  });

  it('RPC が失敗したときは、応答を待たずにロックを解放する', async () => {
    let calls = 0;
    const rpc = (async () => {
      calls++;
      if (calls === 1) throw new Error('拡張のエラー');
      return { posts: [] };
    }) as unknown as RpcCall;
    const failingContext = contextWith({
      // 失敗時は呼ばれないはず (呼ばれたら、後続が止まるので検出できる)
      releaseOnResponseDone: () => {
        throw new Error('失敗時に応答の完了を待ってはいけない');
      },
    });
    await expect(readExportText(rpc, failingContext)).rejects.toThrow('拡張のエラー');
    await expect(readExportText(rpc)).resolves.toBe(JSON.stringify({ posts: [] }));
  });
});

describe('待機中に接続が切れた書き出し', () => {
  it('順番が来たときに接続が切れていれば、RPC を送らずに次の待機者へ進める', async () => {
    const { rpc, stats } = countingRpc();
    let releaseFirst: () => void = () => undefined;
    const holder = readExportText(
      rpc,
      contextWith({
        releaseOnResponseDone: (release) => {
          releaseFirst = release;
        },
      }),
    );
    await holder;
    let gone = false;
    const waiting = readExportText(rpc, contextWith({ isClientGone: () => gone }));
    const next = readExportText(rpc);
    await tick();
    // 待っている間に接続が切れた
    gone = true;
    releaseFirst();
    await expect(waiting).rejects.toThrow('接続が切れた');
    await expect(next).resolves.toBe(JSON.stringify({ posts: [] }));
    // 切れた要求の RPC は送られず、保持していた 1 件目と次の 1 件だけ
    expect(stats.calls).toBe(2);
  });
});

describe('待ちの行列の上限', () => {
  it('待ちが上限に達していれば、待たずにエラーにする', async () => {
    const { rpc } = countingRpc();
    let releaseHolder: () => void = () => undefined;
    await readExportText(
      rpc,
      contextWith({
        releaseOnResponseDone: (release) => {
          releaseHolder = release;
        },
      }),
    );
    // 上限ぶん待たせる
    const waiters = Array.from({ length: MAX_EXPORT_QUEUE }, () => readExportText(rpc));
    await tick();
    await expect(readExportText(rpc)).rejects.toThrow('混み合っています');
    releaseHolder();
    await Promise.all(waiters);
  });
});

describe('待機中に切断された書き出し', () => {
  it('順番を待っている間に接続が切れたら、前の書き出しを待たずに拒否され、RPC は送られない', async () => {
    const stats = { calls: 0 };
    let releaseFirst: () => void = () => undefined;
    const rpc = (async () => {
      stats.calls++;
      // 1 件目の書き出しだけ、解放されるまで終わらない
      if (stats.calls === 1) await new Promise<void>((resolve) => (releaseFirst = resolve));
      return { posts: [] };
    }) as unknown as RpcCall;
    const first = readExportText(rpc, contextWith({}));
    let disconnect: () => void = () => undefined;
    const second = readExportText(
      rpc,
      contextWith({
        onClientGone: (listener) => {
          disconnect = listener;
        },
      }),
    );
    await tick();

    // 前の書き出しはまだ続いているのに、待機の列から即座に外れて拒否される
    disconnect();
    await expect(second).rejects.toThrow('接続が切れた');
    expect(stats.calls).toBe(1);

    releaseFirst();
    await first;
    // 枠が空いたので、次の書き出しは普通に進む
    await expect(readExportText(rpc)).resolves.toBeDefined();
    expect(stats.calls).toBe(2);
  });
});

describe('書き出しの結果を返す直前の確認', () => {
  it('RPC の完了後にトークンが作り直されていれば、書き出しのデータは返さない', async () => {
    let rotated = false;
    const rpc = (async () => {
      // 拡張の応答を受け取る間に、トークンが作り直された状況
      rotated = true;
      return { posts: [{ tweetId: '1' }] };
    }) as unknown as RpcCall;
    const context = contextWith({
      assertAuthorized: () => {
        if (rotated) throw new Error('認証が無効になりました');
      },
    });

    await expect(readExportText(rpc, context)).rejects.toThrow('認証が無効');
  });
});

describe('拡張へ書く直前の送信許可', () => {
  it('書き出しの RPC には、書く直前に確かめる beforeSend を渡し、資格情報が無効なら false を返す', async () => {
    let allowed = true;
    let received: { beforeSend?: () => boolean } | undefined;
    const rpc = (async (_method: string, _params: unknown, options?: { beforeSend?: () => boolean }) => {
      received = options;
      allowed = false;
      return { posts: [] };
    }) as unknown as RpcCall;
    const context = contextWith({
      assertAuthorized: () => {
        if (!allowed) throw new Error('認証が無効になりました');
      },
    });

    // RPC の結果を待たずに済むよう、1 回目は許可された状態で送る
    await expect(readExportText(rpc, context)).rejects.toThrow('認証が無効');
    expect(typeof received?.beforeSend).toBe('function');
    expect(received?.beforeSend?.()).toBe(false);
  });
});
