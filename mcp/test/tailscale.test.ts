// 版: v86
// tailscale.ts: Tailscale・ループバック・LAN の判定、インターフェースからの検出、MagicDNS の名前の取得。
import { describe, expect, it, vi } from 'vitest';
import {
  canonicalIp,
  detectTailscaleIps,
  isAllowedClientAddress,
  isLoopbackAddress,
  isTailscaleAddress,
  readTailscaleStatus,
  resolveTailscaleInfo,
} from '../src/tailscale.js';

describe('Tailscale の IPv4 範囲 (100.64.0.0/10)', () => {
  it.each(['100.64.0.1', '100.100.1.1', '100.127.255.254'])('%s は Tailscale', (ip) => {
    expect(isTailscaleAddress(ip)).toBe(true);
  });

  it.each(['100.63.255.255', '100.128.0.1', '100.0.0.1'])('%s は範囲外', (ip) => {
    expect(isTailscaleAddress(ip)).toBe(false);
  });
});

describe('Tailscale の IPv6 範囲 (fd7a:115c:a1e4::/48)', () => {
  it('範囲内の IPv6 は Tailscale', () => {
    expect(isTailscaleAddress('fd7a:115c:a1e4::1')).toBe(true);
    expect(isTailscaleAddress('fd7a:115c:a1e4:ffff::1')).toBe(true);
  });

  it('隣の /48 は範囲外', () => {
    expect(isTailscaleAddress('fd7a:115c:a1e5::1')).toBe(false);
  });

  it('IPv4 射影形の Tailscale アドレスは Tailscale として扱う', () => {
    expect(isTailscaleAddress('::ffff:100.100.1.1')).toBe(true);
  });
});

describe('ループバック', () => {
  it.each(['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1'])('%s はループバック', (ip) => {
    expect(isLoopbackAddress(ip)).toBe(true);
  });

  it.each(['0.0.0.0', '::', '192.168.1.10'])('%s はループバックではない', (ip) => {
    expect(isLoopbackAddress(ip)).toBe(false);
  });
});

describe('接続元の許可判定', () => {
  it('LAN (192.168.x) は拒否する', () => {
    expect(isAllowedClientAddress('192.168.1.20')).toBe(false);
    expect(isAllowedClientAddress('::ffff:192.168.1.20')).toBe(false);
  });

  it('ループバックと Tailscale は許可する', () => {
    expect(isAllowedClientAddress('127.0.0.1')).toBe(true);
    expect(isAllowedClientAddress('100.80.1.2')).toBe(true);
  });

  it('アドレスが無いときは拒否する', () => {
    expect(isAllowedClientAddress(undefined)).toBe(false);
  });
});

describe('インターフェースからの検出', () => {
  it('Tailscale の IP だけを集め、重複は除く', () => {
    const found = detectTailscaleIps({
      eth0: [{ address: '192.168.1.10', family: 'IPv4' }] as never,
      Tailscale: [
        { address: '100.90.10.20', family: 'IPv4' },
        { address: 'fd7a:115c:a1e4::5', family: 'IPv6' },
      ] as never,
      dup: [{ address: '100.90.10.20', family: 'IPv4' }] as never,
    });
    expect(found).toEqual(['100.90.10.20', 'fd7a:115c:a1e4::5']);
  });
});

describe('tailscale status の読み取り', () => {
  it('Self.DNSName の末尾のドットを外し、TailscaleIPs を返す', async () => {
    const runner = vi.fn(async () =>
      JSON.stringify({ Self: { DNSName: 'my-pc.example-tailnet.ts.net.', TailscaleIPs: ['100.90.10.20'] } }),
    );
    await expect(readTailscaleStatus(runner, 2000)).resolves.toEqual({
      dnsName: 'my-pc.example-tailnet.ts.net',
      ips: ['100.90.10.20'],
    });
    expect(runner).toHaveBeenCalledWith('tailscale', ['status', '--json'], 2000);
  });

  it('見つからない (ENOENT) なら次の候補も試し、全部無ければ undefined', async () => {
    const runner = vi.fn(async () => {
      throw Object.assign(new Error('not found'), { code: 'ENOENT' });
    });
    await expect(readTailscaleStatus(runner, 2000)).resolves.toBeUndefined();
    // 候補は 3 つ (PATH の tailscale、Windows の既定の場所、macOS の GUI 版の CLI)
    expect(runner).toHaveBeenCalledTimes(3);
  });

  it('時間切れや終了コードの失敗は、次の候補を試さず IP を空にする', async () => {
    const runner = vi.fn(async () => {
      throw Object.assign(new Error('timed out'), { code: 1, killed: true });
    });
    await expect(readTailscaleStatus(runner, 2000)).resolves.toEqual({ dnsName: undefined, ips: [] });
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('実行はできたが JSON が壊れていたら、IP は無いものとして扱う', async () => {
    await expect(readTailscaleStatus(async () => '{ broken', 2000)).resolves.toEqual({
      dnsName: undefined,
      ips: [],
    });
  });

  it('TailscaleIPs に不正な値が入っていたら捨てる', async () => {
    const runner = async () => JSON.stringify({ Self: { TailscaleIPs: ['100.90.10.20', 42, 'not-an-ip'] } });
    await expect(readTailscaleStatus(runner, 2000)).resolves.toEqual({ dnsName: undefined, ips: ['100.90.10.20'] });
  });

  it('TailscaleIPs に Tailscale の範囲外の IP が入っていたら捨てる', async () => {
    const runner = async () => JSON.stringify({ Self: { TailscaleIPs: ['100.90.10.20', '8.8.8.8'] } });
    await expect(readTailscaleStatus(runner, 2000)).resolves.toEqual({ dnsName: undefined, ips: ['100.90.10.20'] });
  });
});

describe('Self.TailscaleIPs との照合', () => {
  const interfaces = {
    Tailscale: [
      { address: '100.90.10.20', family: 'IPv4' },
      { address: '100.100.1.1', family: 'IPv4' },
      { address: 'fd7a:115c:a1e4:0::5', family: 'IPv6' },
    ],
  } as never;

  it('CLI の報告した IP だけを返す (同じ CGNAT 範囲でも別の IP は除く)', async () => {
    const info = await resolveTailscaleInfo(
      async () => JSON.stringify({ Self: { DNSName: 'pc.example.ts.net.', TailscaleIPs: ['100.90.10.20'] } }),
      interfaces,
      2000,
    );
    expect(info).toEqual({ ips: ['100.90.10.20'], dnsName: 'pc.example.ts.net' });
  });

  it('IPv6 は表記が違っても一致する (大文字・ゼロの省略)', async () => {
    expect(canonicalIp('FD7A:115C:A1E4::5')).toBe(canonicalIp('fd7a:115c:a1e4:0:0:0:0:5%eth0'));
    const info = await resolveTailscaleInfo(
      async () => JSON.stringify({ Self: { TailscaleIPs: ['FD7A:115C:A1E4::5'] } }),
      interfaces,
      2000,
    );
    expect(info.ips).toEqual(['fd7a:115c:a1e4:0::5']);
  });

  it('status が読めて Self.TailscaleIPs が空なら、CGNAT 範囲の IP も bind 対象にしない', async () => {
    const info = await resolveTailscaleInfo(
      async () => JSON.stringify({ Self: { DNSName: 'pc.example.ts.net.', TailscaleIPs: [] } }),
      interfaces,
      2000,
    );
    expect(info.ips).toEqual([]);
  });

  it('CLI が見つからないときは、Tailscale らしい名前のインターフェースだけ範囲で判定する', async () => {
    // Tailscale 以外の名前のインターフェースに、CGNAT 範囲の IP があっても拾わない
    const mixed = {
      Tailscale: [
        { address: '100.90.10.20', family: 'IPv4' },
        { address: '100.100.1.1', family: 'IPv4' },
        { address: 'fd7a:115c:a1e4:0::5', family: 'IPv6' },
      ],
      Ethernet: [{ address: '100.90.99.1', family: 'IPv4' }],
    } as never;
    const info = await resolveTailscaleInfo(
      async () => {
        throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      },
      mixed,
      2000,
    );
    expect(info.ips).toEqual(['100.90.10.20', '100.100.1.1', 'fd7a:115c:a1e4:0::5']);
    expect(info.dnsName).toBeUndefined();
  });

  it('CLI が失敗したときは範囲による判定にフォールバックしない', async () => {
    const info = await resolveTailscaleInfo(
      async () => {
        throw Object.assign(new Error('exited with 1'), { code: 1 });
      },
      interfaces,
      2000,
    );
    expect(info.ips).toEqual([]);
  });
});
