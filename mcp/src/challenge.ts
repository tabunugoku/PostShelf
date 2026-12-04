import { createHmac } from 'node:crypto';

/**
 * 証明チャレンジの要求ヘッダー。認証なしの `GET /mcp` にだけ付け、ホストはトークンで作った証明を返す。
 * 拡張の stdio 中継は、Bearer を送る前にこれで相手がトークンを知るホストか確かめる (別のローカルのサーバーへトークンを渡さないため)。
 */
export const CHALLENGE_HEADER = 'x-postshelf-challenge';

/** 証明を運ぶ応答ヘッダー (HMAC-SHA256 の 16 進)。トークンそのものは送らない */
export const PROOF_HEADER = 'x-postshelf-proof';

/** チャレンジの形式: 英数字 16〜128 文字。これ以外は通常の未認証の要求として扱う */
const CHALLENGE_PATTERN = /^[A-Za-z0-9]{16,128}$/;

/** チャレンジとして使える値か */
export function isValidChallenge(value: unknown): value is string {
  return typeof value === 'string' && CHALLENGE_PATTERN.test(value);
}

/**
 * 証明 = HMAC-SHA256(token, `${challenge}:${port}:${instanceId}`)。
 * ポートと接続ごとの instanceId を入れるので、別ポートや、同じポートで後から起動した別のホストの応答の使い回しを防ぐ。
 * 同じ式をホストと中継で計算し、一致を定数時間で比べる。
 */
export function challengeProof(token: string, challenge: string, port: number, instanceId: string): string {
  return createHmac('sha256', token).update(`${challenge}:${port}:${instanceId}`).digest('hex');
}
