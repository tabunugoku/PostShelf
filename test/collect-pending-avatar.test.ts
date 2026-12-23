// 版: v50-a
import { beforeEach, expect, it } from 'vitest';
import { installChromeMock } from './chrome-mock';
import { collectorWorld, loadFixture, markLoaded } from './collector-helpers';
import { SETTLE_MAX_MS, SETTLE_POLL_MS } from '../src/content/autocollect';
import { extractTweet, fillSource, hasPending } from '../src/content/snapshot';
import { listBookmarks, missingFields, setAccountScope } from '../src/shared/storage';

const avatar = 'https://pbs.twimg.com/profile_images/sample-v50.jpg';
const readPost = (id = 'main-post') => extractTweet(document.getElementById(id)!)!;
const insertAvatar = (id: string) => {
  const img = document.createElement('img');
  img.src = avatar;
  markLoaded(img);
  document.getElementById(id)!.append(img);
};

beforeEach(() => {
  installChromeMock();
  setAccountScope('me');
  loadFixture('v50-no-avatar.html');
});

it('新しい X の読み込み済みアイコンを 8 件とも待ち時間なしで取り込む', async () => {
  loadFixture('tweet-engagement.html');
  const first = document.querySelector('article')!;
  for (let i = 1; i < 8; i++) {
    const post = first.cloneNode(true) as HTMLElement;
    post.querySelector('a[id$="-time"]')!.setAttribute('href', '/sample_author/status/' + i);
    markLoaded(post.querySelector('img')!);
    document.body.append(post);
  }
  const world = collectorWorld();
  await world.read();
  await world.flush();
  expect(world.clock.now).toBe(0);
  const saved = await listBookmarks();
  expect(saved).toHaveLength(8);
  expect(saved.every((b) => b.snapshot.avatar === first.querySelector('img')!.src)).toBe(true);
});

it('新しい X では遅延読み込み中でもアイコンの URL が揃えば待たずに保存する', async () => {
  loadFixture('tweet-engagement.html');
  const img = document.querySelector('img')!;
  Object.defineProperty(img, 'complete', { value: false });
  const post = extractTweet(document.querySelector('article')!)!;
  expect(post.avatarPending).toBe(true);
  expect(fillSource(post).avatar).toBeUndefined();
  const world = collectorWorld();
  await world.read();
  await world.flush();
  expect(world.clock.now).toBe(0);
  expect((await listBookmarks())[0].snapshot.avatar).toBe(img.src);
});

it('新しい X では引用元のアイコンも URL が揃えば待たない', async () => {
  loadFixture('embedded-tweet.html');
  const quote = document.querySelector('[data-slot="embedded-tweet-frame"]')!;
  const img = quote.querySelector('img')!;
  Object.defineProperty(img, 'complete', { value: false });
  loadFixture('tweet-engagement.html');
  document.querySelector('article')!.append(quote);
  const world = collectorWorld();
  await world.read();
  await world.flush();
  expect(world.clock.now).toBe(0);
  expect((await listBookmarks())[0].snapshot.quote?.avatar).toBe(img.src);
});

it('新しい X でもアイコンの URL がまだなければ挿入を待つ', async () => {
  loadFixture('tweet-engagement.html');
  const img = document.querySelector('img')!;
  img.remove();
  const world = collectorWorld(() => document.querySelector('article')!.prepend(img));
  await world.read();
  await world.flush();
  expect(world.clock.now).toBe(SETTLE_POLL_MS);
  expect((await listBookmarks())[0].snapshot.avatar).toBe(img.src);
});

it('新しい X で投稿者と一致しない画像はアイコンに使わない', () => {
  loadFixture('tweet-engagement.html');
  document.querySelector('img')!.alt = '@sample_other';
  expect(extractTweet(document.querySelector('article')!)!.snapshot.avatar).toBeUndefined();
});

it('新しい X で別ユーザーの通常画像があっても投稿者の既定アイコンを拾う', () => {
  loadFixture('tweet-engagement.html');
  const article = document.querySelector('article')!;
  article.querySelector('img')!.alt = '@sample_other';
  const defaultImg = document.createElement('img');
  defaultImg.alt = '@sample_author';
  defaultImg.src = 'https://abs.twimg.com/sticky/default_profile_images/default_profile_normal.png';
  markLoaded(defaultImg);
  article.append(defaultImg);
  const extracted = extractTweet(article)!;
  expect(extracted.snapshot.avatar).toBe(defaultImg.src);
  expect(extracted.avatarPending).toBeUndefined();
});

it('新しい X で動画のサムネイルを待ち続けず、次の画面で補う', async () => {
  loadFixture('tweet-engagement.html');
  Object.defineProperty(document.querySelector('img')!, 'complete', { value: false });
  const video = document.createElement('video');
  document.querySelector('article')!.append(video);
  const world = collectorWorld();
  await world.read();
  expect(world.clock.now).toBe(1200);
  video.poster = 'https://pbs.twimg.com/amplify_video_thumb/1/img/sample.jpg';
  await world.read();
  await world.flush();
  const saved = await listBookmarks();
  expect(saved).toHaveLength(1);
  expect(saved[0].snapshot.videoPoster).toBe(video.poster);
});

it('アイコンの img がまだ無いポストを pending にする', () => {
  expect(readPost().avatarPending).toBe(true);
  expect(hasPending(readPost())).toBe(true);
});

it('読み込み済みのアイコンがあれば待たない', () => {
  insertAvatar('main-avatar');
  expect(readPost().avatarPending).toBeUndefined();
  expect(hasPending(readPost())).toBe(false);
});

it('引用枠にアイコンの img がまだ無ければ pending にする', () => {
  insertAvatar('quote-main-avatar');
  expect(readPost('quote-post').quoteAvatarPending).toBe(true);
  insertAvatar('quote-avatar');
  expect(hasPending(readPost('quote-post'))).toBe(false);
});

it('引用データがまだ空でも findQuote が見つけた枠を待つ', () => {
  document.getElementById('quote-name')!.textContent = '';
  document.getElementById('quote-text')!.textContent = '';
  expect(readPost('quote-post').snapshot.quote).toBeUndefined();
  expect(readPost('quote-post').quoteAvatarPending).toBe(true);
});

it('pending のアイコンを fillSource と missingFields が補完に使わない', () => {
  insertAvatar('main-avatar');
  const img = document.getElementById('main-avatar')!.firstElementChild!;
  Object.defineProperty(img, 'complete', { value: false });
  const extracted = readPost();
  const source = fillSource(extracted);
  expect(source).not.toHaveProperty('avatar');
  expect(missingFields({ ...source, avatar: undefined }, source)).toBeNull();
});

it('1 秒後にアイコンの img が DOM に現れたら待って保存する', async () => {
  document.getElementById('quote-post')!.remove();
  const world = collectorWorld((now) => {
    if (now >= 1000 && !document.getElementById('main-avatar')!.children.length) insertAvatar('main-avatar');
  });
  await world.read();
  await world.flush();
  expect(world.clock.now).toBeGreaterThanOrEqual(1000);
  expect(world.clock.now).toBeLessThan(SETTLE_MAX_MS);
  expect((await listBookmarks())[0].snapshot.avatar).toBe(avatar);
});

it('8 秒でアイコン待ちを打ち切り次のポストも保存する', async () => {
  document.getElementById('quote-frame')!.remove();
  insertAvatar('quote-main-avatar');
  const world = collectorWorld();
  await world.read();
  await world.flush();
  expect(world.clock.now).toBeGreaterThanOrEqual(SETTLE_MAX_MS);
  expect(world.clock.now).toBeLessThan(SETTLE_MAX_MS + SETTLE_POLL_MS);
  const saved = await listBookmarks();
  expect(saved).toHaveLength(2);
  expect(saved.find((post) => post.tweetId === '501')!.snapshot.avatar).toBeUndefined();
  expect(saved.find((post) => post.tweetId === '502')!.snapshot.avatar).toBe(avatar);
  await (world.collector as any).finish();
  expect(world.collector.state!.status).toBe('done');
});

it('pending でないポストには待ちを追加しない', async () => {
  document.getElementById('quote-post')!.remove();
  insertAvatar('main-avatar');
  const world = collectorWorld();
  await world.read();
  await world.flush();
  expect(world.clock.sleeps).toEqual([]);
  expect(await listBookmarks()).toHaveLength(1);
});
