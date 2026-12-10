import { describe, expect, it } from 'vitest';
import { checkStagedLocales } from '../scripts/locales-guard.mjs';

describe('scripts/locales-guard', () => {
  it('allows commits that do not touch static/_locales/', () => {
    expect(checkStagedLocales(['src/shared/storage.ts', 'CLAUDE.md'], {})).toBeNull();
  });

  it('rejects staged static/_locales/ files when ALLOW_LOCALES_EDIT is not set', () => {
    const error = checkStagedLocales(['src/manager/App.tsx', 'static/_locales/ja/messages.json'], {});
    expect(error).not.toBeNull();
    expect(error).toContain('static/_locales/ja/messages.json');

    const winError = checkStagedLocales(['static\\_locales\\en\\messages.json'], {});
    expect(winError).not.toBeNull();
    expect(winError).toContain('static\\_locales\\en\\messages.json');
  });

  it('allows staged static/_locales/ files when ALLOW_LOCALES_EDIT is 1', () => {
    expect(checkStagedLocales(['static/_locales/ja/messages.json'], { ALLOW_LOCALES_EDIT: '1' })).toBeNull();
  });
});
