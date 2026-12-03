// 版: v86
// http.ts: releaseOnResponseEnd は、応答の完了か元の接続の close のどちらか先に来たときに、release を 1 回だけ呼ぶこと。
// 正常に完了したときは、接続に残した close の listener を外すこと (Keep-Alive で listener を溜めないため)。
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { releaseOnResponseEnd } from '../src/http.js';

/** 応答と接続の偽物。finish・close は EventEmitter の発火で模す */
function fakeExchange() {
  const socket = Object.assign(new EventEmitter(), { destroyed: false });
  const res = Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false });
  return { req: { socket } as never, res: res as never, socket, resEmitter: res };
}

describe('応答の終わりと元の接続の close', () => {
  it('応答が終わらないまま元の接続が切れたら、release を 1 回だけ呼ぶ', () => {
    const { req, res, socket } = fakeExchange();
    const release = vi.fn();
    releaseOnResponseEnd(req, res, release);

    socket.emit('close');
    socket.emit('close');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('応答が正常に終わったら release を 1 回だけ呼び、接続の close の listener を残さない', () => {
    const { req, res, socket, resEmitter } = fakeExchange();
    const release = vi.fn();
    releaseOnResponseEnd(req, res, release);
    expect(socket.listenerCount('close')).toBe(1);

    resEmitter.emit('finish');
    resEmitter.emit('close');
    socket.emit('close');

    expect(release).toHaveBeenCalledTimes(1);
    expect(socket.listenerCount('close')).toBe(0);
  });

  it('既に接続が切れていれば、登録した時点で release を呼ぶ', () => {
    const { req, res, socket } = fakeExchange();
    socket.destroyed = true;
    const release = vi.fn();
    releaseOnResponseEnd(req, res, release);
    expect(release).toHaveBeenCalledTimes(1);
  });
});
