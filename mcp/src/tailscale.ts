import { execFile } from 'node:child_process';
import { isIP } from 'node:net';
import { networkInterfaces as osNetworkInterfaces } from 'node:os';

type InterfaceMap = ReturnType<typeof osNetworkInterfaces>;

/** `tailscale status --json` を実行する関数 (テストで差し替える) */
export type TailscaleRunner = (command: string, args: string[], timeoutMs: number) => Promise<string>;

/** Tailscale の IPv4 範囲 100.64.0.0/10: 第 1 オクテットは 100、第 2 オクテットは 64〜127 */
const TAILSCALE_IPV4_FIRST = 100;
const TAILSCALE_IPV4_SECOND_MIN = 64;
const TAILSCALE_IPV4_SECOND_MAX = 127;

/** Tailscale の IPv6 範囲 fd7a:115c:a1e4::/48 の先頭 3 グループ */
const TAILSCALE_IPV6_PREFIX = [0xfd7a, 0x115c, 0xa1e4];

/** ホストが `tailscale` を探すときの候補 (Windows は PATH に無いことがあるので既定の場所も見る) */
const TAILSCALE_COMMANDS = [
  'tailscale',
  'C:\\Program Files\\Tailscale\\tailscale.exe',
  // macOS の GUI 版 (App Store・公式パッケージ) に同梱された CLI
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
];

/** `tailscale status --json` を待つ上限 (ms)。長く待つと Chrome の接続開始が遅れる */
export const TAILSCALE_STATUS_TIMEOUT_MS = 2000;

/** Tailscale の状態 (bind の候補 IP と MagicDNS の名前) */
export interface TailscaleInfo {
  ips: string[];
  dnsName?: string;
}

/** IPv6 文字列を 8 グループの数値配列にする。形が合わなければ undefined (スコープ ID `%eth0` は外して読む) */
function parseIPv6Groups(address: string): number[] | undefined {
  const [body] = address.split('%');
  const halves = body.split('::');
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups: string[];
  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return undefined;
    groups = [...head, ...Array<string>(fill).fill('0'), ...tail];
  } else {
    groups = head;
  }
  if (groups.length !== 8 || !groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return undefined;
  return groups.map((group) => Number.parseInt(group, 16));
}

/** IPv4-mapped IPv6 (`::ffff:1.2.3.4`) なら IPv4 部分を返す。それ以外は入力をそのまま返す */
export function unmapIPv4(address: string): string {
  const match = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  return match ? match[1] : address;
}

/**
 * 比較用の正規化したアドレス。スコープ ID を外し、IPv4-mapped を IPv4 にし、
 * IPv6 は 4 桁・小文字の形にそろえる (同じアドレスの表記ゆれで一致を外さないため)。
 */
export function canonicalIp(address: string): string {
  const ip = unmapIPv4(address.trim().split('%')[0].toLowerCase());
  if (isIP(ip) === 6) {
    const groups = parseIPv6Groups(ip);
    if (groups) return groups.map((group) => group.toString(16)).join(':');
  }
  return ip;
}

/** ループバック (127.0.0.0/8、::1、IPv4-mapped の 127.x) かどうか */
export function isLoopbackAddress(address: string): boolean {
  const ip = unmapIPv4(address.trim());
  if (isIP(ip) === 4) return ip.startsWith('127.');
  if (isIP(ip) === 6) {
    const groups = parseIPv6Groups(ip);
    return groups !== undefined && groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1;
  }
  return false;
}

/** Tailscale の範囲 (IPv4 100.64.0.0/10、IPv6 fd7a:115c:a1e4::/48) かどうか */
export function isTailscaleAddress(address: string): boolean {
  const ip = unmapIPv4(address.trim());
  if (isIP(ip) === 4) {
    const octets = ip.split('.').map((part) => Number.parseInt(part, 10));
    return (
      octets[0] === TAILSCALE_IPV4_FIRST &&
      octets[1] >= TAILSCALE_IPV4_SECOND_MIN &&
      octets[1] <= TAILSCALE_IPV4_SECOND_MAX
    );
  }
  if (isIP(ip) === 6) {
    const groups = parseIPv6Groups(ip);
    return groups !== undefined && TAILSCALE_IPV6_PREFIX.every((prefix, i) => groups[i] === prefix);
  }
  return false;
}

/** 接続元として許すアドレスか (ループバックか Tailscale の範囲)。LAN (192.168.x など) は拒否する */
export function isAllowedClientAddress(address: string | undefined): boolean {
  if (!address) return false;
  return isLoopbackAddress(address) || isTailscaleAddress(address);
}

/**
 * 端末のインターフェースから Tailscale の IP を集める (重複は除く)。
 * allowedIps (`tailscale status` の Self.TailscaleIPs) があれば、それに一致するものだけを返す。
 * 無いときは範囲 (100.64.0.0/10 など) で判定する。
 */
export function detectTailscaleIps(
  interfaces: InterfaceMap = osNetworkInterfaces(),
  allowedIps?: string[],
  nameFilter?: RegExp,
): string[] {
  const allowed = allowedIps ? new Set(allowedIps.map(canonicalIp)) : undefined;
  const found = new Set<string>();
  for (const [name, entries] of Object.entries(interfaces)) {
    if (nameFilter && !nameFilter.test(name)) continue;
    for (const entry of entries ?? []) {
      const matches = allowed ? allowed.has(canonicalIp(entry.address)) : isTailscaleAddress(entry.address);
      if (matches) found.add(entry.address);
    }
  }
  return [...found];
}

/** Tailscale の仮想インターフェース名 (Windows の "Tailscale"、Linux/macOS の "tailscale0" など) */
const TAILSCALE_INTERFACE_NAME = /tailscale/i;

/**
 * コマンドに渡す環境変数。macOS では、候補のどのコマンドにも TAILSCALE_BE_CLI=1 を付ける
 * (GUI 版の CLI は、これが無いと GUI 側として起動してしまうため)。ほかの OS は既定の環境のまま (undefined)。
 */
export function tailscaleCommandEnv(): NodeJS.ProcessEnv | undefined {
  if (process.platform !== 'darwin') return undefined;
  return { ...process.env, TAILSCALE_BE_CLI: '1' };
}

/** 既定のコマンド実行。標準出力を文字列で返し、失敗・時間切れは reject する */
export const runTailscaleCommand: TailscaleRunner = (command, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    const options = {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      env: tailscaleCommandEnv(),
    };
    execFile(command, args, options, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });

/** 実行ファイルが見つからなかったときのエラーコード (この時だけ次の候補と範囲によるフォールバックへ進む) */
const COMMAND_NOT_FOUND = 'ENOENT';

/**
 * `tailscale status --json` から MagicDNS の名前と自分の Tailscale IP を読む。
 * 全ての候補が見つからなかった (ENOENT) ときだけ undefined を返す。
 * 実行はできたが失敗・時間切れ、または JSON が読めないときは、信頼できる結果として IP を空にする。
 * IP は Tailscale の範囲に入るものだけを残す (CLI の出力も信用しきらない)。
 */
export async function readTailscaleStatus(
  runner: TailscaleRunner = runTailscaleCommand,
  timeoutMs: number = TAILSCALE_STATUS_TIMEOUT_MS,
): Promise<{ dnsName?: string; ips: string[] } | undefined> {
  for (const command of TAILSCALE_COMMANDS) {
    let stdout: string;
    try {
      stdout = await runner(command, ['status', '--json'], timeoutMs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === COMMAND_NOT_FOUND) continue;
      // 起動はできたが失敗・時間切れ。範囲によるフォールバックはせず、IP は無いものとして扱う
      return { dnsName: undefined, ips: [] };
    }
    try {
      const parsed = JSON.parse(stdout) as { Self?: { DNSName?: unknown; TailscaleIPs?: unknown } };
      const rawName = typeof parsed.Self?.DNSName === 'string' ? parsed.Self.DNSName.replace(/\.$/, '') : '';
      const rawIps = Array.isArray(parsed.Self?.TailscaleIPs) ? parsed.Self.TailscaleIPs : [];
      const ips = rawIps.filter(
        (ip): ip is string => typeof ip === 'string' && isIP(unmapIPv4(ip.trim())) !== 0 && isTailscaleAddress(ip),
      );
      return { dnsName: rawName || undefined, ips };
    } catch {
      // 実行はできたが読めない。報告を信用せず、IP は無いものとして扱う
      return { dnsName: undefined, ips: [] };
    }
  }
  return undefined;
}

/**
 * Tailscale の状態を組み立てる。`tailscale status` が実行できたときは、その Self.TailscaleIPs だけを信頼する
 * (空なら未接続として bind 先は無し。CGNAT 範囲の別用途 IP へ誤って bind しないため)。
 * コマンドが見つからなかったときだけ、Tailscale らしい名前のインターフェースに限って範囲で判定する。
 */
export async function resolveTailscaleInfo(
  runner: TailscaleRunner = runTailscaleCommand,
  interfaces: InterfaceMap = osNetworkInterfaces(),
  timeoutMs: number = TAILSCALE_STATUS_TIMEOUT_MS,
): Promise<TailscaleInfo> {
  const status = await readTailscaleStatus(runner, timeoutMs);
  if (!status) return { ips: detectTailscaleIps(interfaces, undefined, TAILSCALE_INTERFACE_NAME) };
  return { ips: detectTailscaleIps(interfaces, status.ips), dnsName: status.dnsName };
}
