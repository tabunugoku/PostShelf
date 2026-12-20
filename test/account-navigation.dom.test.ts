import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { detectAccount, getCurrentAccount, refreshAccount, resetAccount } from '../src/content/account';
import { installChromeMock } from './chrome-mock';

beforeEach(() => {
  installChromeMock();
  document.body.innerHTML = readFileSync(resolve('test/fixtures/account-navigation.html'), 'utf8');
});

afterEach(resetAccount);

it('新しいメニューでアバターとコメントを挟んだハンドルを照合する', () => {
  expect(detectAccount()).toMatchObject({ handle: 'Sample_Me', displayName: '見本 @sample_other' });
});

it('切替中にアバターとハンドルが食い違えば判定しない', () => {
  refreshAccount();
  expect(getCurrentAccount()?.id).toBe('sample_me');
  document.querySelector('img')!.alt = '@sample_other';
  refreshAccount();
  expect(getCurrentAccount()).toBeNull();
  document.querySelector('[dir="ltr"]')!.textContent = '@sample_other';
  refreshAccount();
  expect(getCurrentAccount()?.id).toBe('sample_other');
});

it('ポスト内に同じ形のメニューがあっても本人の根拠にしない', () => {
  document.querySelector('article')!.append(document.querySelector('button')!);
  expect(detectAccount()).toBeNull();
});
