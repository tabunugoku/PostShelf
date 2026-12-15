import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { installChromeMock } from './chrome-mock';
import { handleMessage } from '../src/content/messages';

const fullHtml = readFileSync(resolve(process.cwd(), 'test/fixtures/tweet-full.html'), 'utf8');

describe('readFullText readiness notification and guards', () => {
  beforeEach(() => {
    installChromeMock('ja');
    document.body.innerHTML = '';
    history.replaceState(null, '', '/sample_user/status/777');
  });

  it('resolves immediately via MutationObserver when the article appears during waitMs', async () => {
    let reply: { ok: boolean; reason?: string; text?: string } | undefined;
    const asyncPending = handleMessage({ type: 'readFullText', tweetId: '777', waitMs: 3000 }, (r) => {
      reply = r as typeof reply;
    });
    expect(asyncPending).toBe(true);
    expect(reply).toBeUndefined();

    document.body.innerHTML = fullHtml;
    await new Promise((r) => setTimeout(r, 20));
    expect(reply?.ok).toBe(true);
    expect(reply?.text).toContain('たたまれていた続き');
  });

  it('prioritizes limit when xError coexists with a full-text article', () => {
    document.body.innerHTML = `${fullHtml}<div data-testid="error-detail"></div>`;
    let reply: { ok: boolean; reason?: string } | undefined;
    handleMessage({ type: 'readFullText', tweetId: '777' }, (r) => {
      reply = r as typeof reply;
    });
    expect(reply).toEqual({ ok: false, reason: 'limit' });
  });

  it('waits instead of reading a stray article when on a different status page (including /i/web/status/)', () => {
    for (const path of ['/sample_user/status/999', '/i/web/status/999']) {
      history.replaceState(null, '', path);
      document.body.innerHTML = `${fullHtml}<div data-testid="error-detail"></div>`;
      let reply: { ok: boolean; reason?: string } | undefined;
      handleMessage({ type: 'readFullText', tweetId: '777' }, (r) => {
        reply = r as typeof reply;
      });
      expect(reply, path).toEqual({ ok: false, reason: 'wait' });
    }
  });
});
