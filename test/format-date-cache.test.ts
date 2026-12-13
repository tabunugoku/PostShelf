// 版: v87-ui-perf
import { afterEach, expect, it, vi } from 'vitest';
import { formatDate } from '../src/shared/strings';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const stubLocale = (locale: string) => {
  vi.stubGlobal('chrome', { i18n: { getUILanguage: () => locale } });
};

it('同じロケールでは Intl.DateTimeFormat を 1 回だけ作る', () => {
  stubLocale('fr-CA');
  const Original = Intl.DateTimeFormat;
  let created = 0;
  vi.stubGlobal('Intl', {
    ...Intl,
    DateTimeFormat: class extends Original {
      constructor(...args: ConstructorParameters<typeof Original>) {
        super(...args);
        created++;
      }
    },
  });
  for (let i = 0; i < 50; i++) formatDate('2026-10-15T00:00:00Z');
  expect(created).toBe(1);
});

it('ロケールが変わると、そのロケールの書式で表示する', () => {
  stubLocale('en-US');
  const en = formatDate('2026-10-15T12:00:00Z');
  stubLocale('ja');
  const ja = formatDate('2026-10-15T12:00:00Z');
  expect(en).toBe(new Intl.DateTimeFormat('en-US').format(new Date('2026-10-15T12:00:00Z')));
  expect(ja).toBe(new Intl.DateTimeFormat('ja').format(new Date('2026-10-15T12:00:00Z')));
});

it('不正な日時でも落ちず、空文字を返す', () => {
  stubLocale('ja');
  expect(formatDate('not-a-date')).toBe('');
  expect(formatDate('')).toBe('');
});
