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

it('別のメニューがあってもナビゲーションの本人を優先する', () => {
  const other = document.querySelector('button')!.cloneNode(true) as HTMLElement;
  other.querySelector('img')!.alt = '@sample_other';
  document.body.prepend(other);
  expect(detectAccount()?.handle).toBe('Sample_Me');
});

it('狭幅でハンドルの文字がない場合はプロフィールリンクとの一致を必須にする', () => {
  const header = document.querySelector('header')!;
  header.setAttribute('data-app-frame-nav', '');
  header.querySelector('[dir="ltr"]')!.remove();
  expect(detectAccount()).toBeNull();
  header.insertAdjacentHTML('afterbegin', '<nav><a href="/sample_me"><svg data-icon="icon-person"></svg></a></nav>');
  expect(detectAccount()?.handle).toBe('Sample_Me');
  header.querySelector('a')!.href = '/sample_other';
  expect(detectAccount()).toBeNull();
});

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
