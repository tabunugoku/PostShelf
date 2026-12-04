// 版: v67-c
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installChromeMock } from './chrome-mock';
import { resetAccount, setCurrentAccount } from '../src/content/account';
import { injectButtons } from '../src/content/buttons';
import { installGlobalHandlers, openPopover } from '../src/content/popover';
import * as storage from '../src/shared/storage';

const html = readFileSync('test/fixtures/tweet.html', 'utf8');
const tick = (ms = 20) => new Promise<void>((r) => setTimeout(r, ms));
const article = () => document.querySelector('article')!;
const anchor = () => document.querySelector<HTMLElement>('[data-postshelf-btn]')!;
const errorText = () => chrome.i18n.getMessage('errorStorage');

beforeEach(() => {
  installChromeMock();
  resetAccount();
  setCurrentAccount({ id: 'me', handle: 'me', lastSeenAt: 0 });
  document.body.innerHTML = html;
  injectButtons();
});
afterEach(() => {
  vi.restoreAllMocks();
});

it('フォルダ一覧を読めないとき、errorStorage の role="alert" を出す', async () => {
  vi.spyOn(storage, 'listFolders').mockRejectedValue(new Error('read failed'));
  const pop = await openPopover(article(), anchor());
  expect(pop?.getAttribute('role')).toBe('alert');
  expect(document.querySelector('.postshelf-popover[role="alert"]')?.textContent).toBe(errorText());
});

it('失敗の表示は、外側のクリックと Esc で閉じる', async () => {
  vi.spyOn(storage, 'listFolders').mockRejectedValue(new Error('read failed'));
  installGlobalHandlers();
  await openPopover(article(), anchor());
  document.body.click();
  expect(document.querySelector('.postshelf-popover')).toBeNull();
  await openPopover(article(), anchor());
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(document.querySelector('.postshelf-popover')).toBeNull();
});

it('フォルダの作成が普通の Error で失敗しても、フォームに errorStorage を出し、未処理の reject にしない', async () => {
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  const pop = (await openPopover(article(), anchor()))!;
  vi.spyOn(chrome.storage.local, 'set').mockRejectedValue(new Error('write failed'));
  [...pop.querySelectorAll('button')].find((b) => b.textContent === 'フォルダを追加')!.click();
  const form = pop.querySelector<HTMLFormElement>('form')!;
  form.querySelector('input')!.value = 'Sample X';
  form.dispatchEvent(new Event('submit', { cancelable: true }));
  await tick();
  process.off('unhandledRejection', unhandled);
  expect(form.textContent).toContain(errorText());
  expect(unhandled).not.toHaveBeenCalled();
});

it('保存待ち中の連続クリックはキューで順に確定し、先行応答で後続チェックを巻き戻さない (T7-r3 Medium 3)', async () => {
  storage.setAccountScope('me');
  const f1 = await storage.createFolder({ name: '棚A' });
  const f2 = await storage.createFolder({ name: '棚B' });
  const pop = (await openPopover(article(), anchor()))!;
  const orig = storage.patchBookmarkFolders;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => (releaseFirst = r));
  let calls = 0;
  vi.spyOn(storage, 'patchBookmarkFolders').mockImplementation(async (...args) => {
    calls++;
    if (calls === 1) await firstGate;
    return orig(...args);
  });
  const boxes = [...pop.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  const cbA = boxes.find((b) => b.closest('label')?.textContent?.includes('棚A'))!;
  const cbB = boxes.find((b) => b.closest('label')?.textContent?.includes('棚B'))!;
  cbA.click();
  cbB.click();
  // 先行の保存が終わった時点でも、未確定の 2 回目クリック (棚B) は表示上巻き戻らない
  releaseFirst();
  await tick(40);
  expect(cbA.checked).toBe(true);
  expect(cbB.checked).toBe(true);
  const saved = await storage.getBookmark('1234567890');
  expect(saved?.folderIds).toContain(f1.id);
  expect(saved?.folderIds).toContain(f2.id);
});

it('先行保存中に次の操作を積んでから削除しても、削除がキュー終端で実行されポストが復活しない (T7-r4 Medium 1)', async () => {
  storage.setAccountScope('me');
  const f1 = await storage.createFolder({ name: '棚A' });
  const f2 = await storage.createFolder({ name: '棚B' });
  await storage.setBookmarkFolders('1234567890', [f1.id], {
    text: '架空', author: 'Sample', handle: '@sample', media: [], url: 'https://x.com/sample/status/1234567890',
  });
  const pop = (await openPopover(article(), anchor()))!;
  const orig = storage.patchBookmarkFolders;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => (releaseFirst = r));
  let patchCalls = 0;
  vi.spyOn(storage, 'patchBookmarkFolders').mockImplementation(async (...args) => {
    patchCalls++;
    if (patchCalls === 1) await firstGate;
    return orig(...args);
  });
  const boxes = [...pop.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  const cbB = boxes.find((b) => b.closest('label')?.textContent?.includes('棚B'))!;
  const unsaveBtn = pop.querySelector<HTMLButtonElement>(`button[aria-label="${chrome.i18n.getMessage('removeFromPostShelf')}"]`)!;
  // 1 回目の保存が進行中に、2 回目の操作を積み、直後に削除を押す
  cbB.click();
  cbB.click();
  unsaveBtn.click();
  // 削除待機中のさらなるクリックも無視される
  cbB.click();
  releaseFirst();
  await tick(40);
  expect(patchCalls).toBe(1);
  expect(await storage.getBookmark('1234567890')).toBeUndefined();
});

it('先行保存が失敗しても後ろに積まれた削除を消さずに実行する (T7-r5 Medium 1)', async () => {
  storage.setAccountScope('me');
  const f1 = await storage.createFolder({ name: '棚A' });
  const f2 = await storage.createFolder({ name: '棚B' });
  await storage.setBookmarkFolders('1234567890', [f1.id], {
    text: '架空', author: 'Sample', handle: '@sample', media: [], url: 'https://x.com/sample/status/1234567890',
  });
  const pop = (await openPopover(article(), anchor()))!;
  let rejectFirst!: (err: Error) => void;
  const firstGate = new Promise<never>((_r, rej) => (rejectFirst = rej));
  vi.spyOn(storage, 'patchBookmarkFolders').mockImplementationOnce(() => firstGate);
  const boxes = [...pop.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  const cbB = boxes.find((b) => b.closest('label')?.textContent?.includes('棚B'))!;
  const unsaveBtn = pop.querySelector<HTMLButtonElement>(`button[aria-label="${chrome.i18n.getMessage('removeFromPostShelf')}"]`)!;
  cbB.click();
  unsaveBtn.click();
  rejectFirst(new Error('first save failed'));
  await tick(40);
  expect(await storage.getBookmark('1234567890')).toBeUndefined();
});

it('ポップオーバー A の保留保存があっても、閉じて開き直した B からの削除で保留保存を無効化し復活させない (T7-r5 Medium 2)', async () => {
  storage.setAccountScope('me');
  const f1 = await storage.createFolder({ name: '棚A' });
  const f2 = await storage.createFolder({ name: '棚B' });
  await storage.setBookmarkFolders('1234567890', [f1.id], {
    text: '架空', author: 'Sample', handle: '@sample', media: [], url: 'https://x.com/sample/status/1234567890',
  });
  const popA = (await openPopover(article(), anchor()))!;
  const orig = storage.patchBookmarkFolders;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => (releaseFirst = r));
  let patchCalls = 0;
  vi.spyOn(storage, 'patchBookmarkFolders').mockImplementation(async (...args) => {
    patchCalls++;
    if (patchCalls === 1) await firstGate;
    return orig(...args);
  });
  const boxesA = [...popA.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  const cbBA = boxesA.find((b) => b.closest('label')?.textContent?.includes('棚B'))!;
  // A で 1 件目を実行中、2 件目を保留にする
  cbBA.click();
  cbBA.click();
  // A を閉じて同じポストのポップオーバー B を開き、削除を押す
  const popB = (await openPopover(article(), anchor()))!;
  const unsaveB = popB.querySelector<HTMLButtonElement>(`button[aria-label="${chrome.i18n.getMessage('removeFromPostShelf')}"]`)!;
  unsaveB.click();
  releaseFirst();
  await tick(40);
  expect(patchCalls).toBe(1);
  expect(await storage.getBookmark('1234567890')).toBeUndefined();
});

it('開いたあとに子フォルダの親が A から B へ移ったあと子をチェックしても、旧親 A を明示追加せず最新の親 B だけを補う (T7-r5 Medium 3)', async () => {
  storage.setAccountScope('me');
  const parentA = await storage.createFolder({ name: '親A' });
  const parentB = await storage.createFolder({ name: '親B' });
  const childC = await storage.createFolder({ name: '子C', parentId: parentA.id });
  const pop = (await openPopover(article(), anchor()))!;
  // ポップオーバーが開いている間に、子C の親を A → B へ移す
  await storage.updateFolder(childC.id, { parentId: parentB.id });
  const boxes = [...pop.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  const cbC = boxes.find((b) => b.closest('label')?.textContent?.includes('子C'))!;
  cbC.click();
  await tick(40);
  const saved = await storage.getBookmark('1234567890');
  expect(saved?.folderIds).toContain(childC.id);
  expect(saved?.folderIds).toContain(parentB.id);
  expect(saved?.folderIds).not.toContain(parentA.id);
});

it('別タブで削除されたあとに古いポップオーバーから変更してもポストが復活しない (T7-r6 Medium 3)', async () => {
  storage.setAccountScope('me');
  const f1 = await storage.createFolder({ name: '棚1' });
  const f2 = await storage.createFolder({ name: '棚2' });
  await storage.setBookmarkFolders('1234567890', [f1.id], {
    text: '架空', author: 'Sample', handle: '@sample', media: [], url: 'https://x.com/sample/status/1234567890',
  });
  const pop = (await openPopover(article(), anchor()))!;
  // 別タブで削除される
  await storage.removeBookmark('1234567890');
  const boxes = [...pop.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  const cb2 = boxes.find((b) => b.closest('label')?.textContent?.includes('棚2'))!;
  cb2.click();
  await tick(40);
  expect(await storage.getBookmark('1234567890')).toBeUndefined();
});

it('子フォルダを親 A から親 B へ移したあと古いポップオーバーで未分類を選ぶと、最新の親 B も残らない (T7-r6 Medium 6)', async () => {
  storage.setAccountScope('me');
  const parentA = await storage.createFolder({ name: '親A' });
  const parentB = await storage.createFolder({ name: '親B' });
  const childC = await storage.createFolder({ name: '子C', parentId: parentA.id });
  await storage.setBookmarkFolders('1234567890', [childC.id], {
    text: '架空', author: 'Sample', handle: '@sample', media: [], url: 'https://x.com/sample/status/1234567890',
  });
  const pop = (await openPopover(article(), anchor()))!;
  // ポップオーバーを開いたあとに子C の親を A → B へ移す
  await storage.updateFolder(childC.id, { parentId: parentB.id });
  const boxes = [...pop.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  // 先頭行は常に「未分類」
  boxes[0].click();
  await tick(40);
  const saved = await storage.getBookmark('1234567890');
  expect(saved?.folderIds).toEqual(['inbox']);
});

it('未保存から開いて初回保存したあと別タブで削除されても、同じ開いたままのポップオーバーの次クリックで復活させない (T7-r7 Medium 2)', async () => {
  storage.setAccountScope('me');
  const f1 = await storage.createFolder({ name: '棚1' });
  const f2 = await storage.createFolder({ name: '棚2' });
  const pop = (await openPopover(article(), anchor()))!;
  const boxes = [...pop.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  const cb1 = boxes.find((b) => b.closest('label')?.textContent?.includes('棚1'))!;
  const cb2 = boxes.find((b) => b.closest('label')?.textContent?.includes('棚2'))!;
  // 1 回目のクリックで初回保存され、キューが空になる
  cb1.click();
  await tick(40);
  expect((await storage.getBookmark('1234567890'))?.folderIds).toEqual([f1.id]);
  // 別タブで削除される
  await storage.removeBookmark('1234567890');
  // 同じポップオーバーで 2 回目のクリックをしても、初回保存の savedAt を覚えているため復活しない
  cb2.click();
  await tick(40);
  expect(await storage.getBookmark('1234567890')).toBeUndefined();
});

it('ポップオーバー A が他タブ削除を検出しても、B が積んでいた保留編集の世代指定は消えずポストが復活しない (T7-r7 Medium 3)', async () => {
  storage.setAccountScope('me');
  const f1 = await storage.createFolder({ name: '棚1' });
  const f2 = await storage.createFolder({ name: '棚2' });
  const f3 = await storage.createFolder({ name: '棚3' });
  await storage.setBookmarkFolders('1234567890', [f1.id], {
    text: '架空', author: 'Sample', handle: '@sample', media: [], url: 'https://x.com/sample/status/1234567890',
  });
  const popA = (await openPopover(article(), anchor()))!;
  const orig = storage.patchBookmarkFolders;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => (releaseFirst = r));
  let calls = 0;
  vi.spyOn(storage, 'patchBookmarkFolders').mockImplementation(async (...args) => {
    calls++;
    if (calls === 1) await firstGate;
    return orig(...args);
  });
  const cb2A = [...popA.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((b) => b.closest('label')?.textContent?.includes('棚2'))!;
  // A の保存をゲートで止め、保存済みの状態で B を開いて保留編集を積んだあと、別タブで削除する
  cb2A.click();
  const popB = (await openPopover(article(), anchor()))!;
  const cb3B = [...popB.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((b) => b.closest('label')?.textContent?.includes('棚3'))!;
  cb3B.click();
  await storage.removeBookmark('1234567890');
  releaseFirst();
  await tick(40);
  expect(calls).toBe(2);
  expect(await storage.getBookmark('1234567890')).toBeUndefined();
});

it('別タブで削除・再保存された新しい世代のポストを、古いポップオーバーの解除ボタンで消さず X 側のブックマークも外さない (T7-r7/r8 Medium 1,4)', async () => {
  storage.setAccountScope('me');
  const f1 = await storage.createFolder({ name: '棚1' });
  const f2 = await storage.createFolder({ name: '棚2' });
  await chrome.storage.local.set({ settings: { syncNative: true } });
  const first = await storage.setBookmarkFolders('1234567890', [f1.id], {
    text: '架空', author: 'Sample', handle: '@sample', media: [], url: 'https://x.com/sample/status/1234567890',
  });
  const art = article();
  // X 側のブックマーク済みボタンを模し、syncNative による解除クリックが発火しないことを確かめる
  const nativeRemove = document.createElement('button');
  nativeRemove.setAttribute('data-testid', 'removeBookmark');
  const nativeRemoveClicks = vi.fn();
  nativeRemove.addEventListener('click', nativeRemoveClicks);
  art.append(nativeRemove);
  const pop = (await openPopover(art, anchor()))!;
  // 別タブで削除し、棚2 で再保存する (同じ savedAt でも別世代になる)
  await storage.removeBookmark('1234567890');
  const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(first.savedAt);
  try {
    await storage.setBookmarkFolders('1234567890', [f2.id], {
      text: '架空', author: 'Sample', handle: '@sample', media: [], url: 'https://x.com/sample/status/1234567890',
    });
    const unsaveBtn = pop.querySelector<HTMLButtonElement>(`button[aria-label="${chrome.i18n.getMessage('removeFromPostShelf')}"]`)!;
    unsaveBtn.click();
    await tick(40);
    // 新世代は残っており、X 側ブックマーク解除も呼ばれず、ポップオーバー表示が新世代 (棚2) に同期される
    expect((await storage.getBookmark('1234567890'))?.folderIds).toEqual([f2.id]);
    expect(nativeRemoveClicks).not.toHaveBeenCalled();
    expect(pop.isConnected).toBe(true);
    const cb2 = [...pop.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((b) => b.closest('label')?.textContent?.includes('棚2'))!;
    expect(cb2.checked).toBe(true);
    expect(unsaveBtn.style.display).toBe('flex');
  } finally {
    nowSpy.mockRestore();
  }
});

it('別タブで再保存された新世代とフォルダ編集が競合したとき、未保存表示にせず現在の保存状態で画面を更新する (T7-r8 Low 2)', async () => {
  storage.setAccountScope('me');
  const f1 = await storage.createFolder({ name: '棚1' });
  const f2 = await storage.createFolder({ name: '棚2' });
  const f3 = await storage.createFolder({ name: '棚3' });
  await storage.setBookmarkFolders('1234567890', [f1.id], {
    text: '架空', author: 'Sample', handle: '@sample', media: [], url: 'https://x.com/sample/status/1234567890',
  });
  const pop = (await openPopover(article(), anchor()))!;
  // 別タブで削除→棚2 で再保存
  await storage.removeBookmark('1234567890');
  await storage.setBookmarkFolders('1234567890', [f2.id], {
    text: '架空', author: 'Sample', handle: '@sample', media: [], url: 'https://x.com/sample/status/1234567890',
  });
  const boxes = [...pop.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  const cb2 = boxes.find((b) => b.closest('label')?.textContent?.includes('棚2'))!;
  const cb3 = boxes.find((b) => b.closest('label')?.textContent?.includes('棚3'))!;
  const unsaveBtn = pop.querySelector<HTMLButtonElement>(`button[aria-label="${chrome.i18n.getMessage('removeFromPostShelf')}"]`)!;
  cb3.click();
  await tick(40);
  // 保存先は新世代のまま変わらず、画面表示は未保存ではなく棚2 チェック済み・解除ボタン表示になる
  expect((await storage.getBookmark('1234567890'))?.folderIds).toEqual([f2.id]);
  expect(cb2.checked).toBe(true);
  expect(cb3.checked).toBe(false);
  expect(unsaveBtn.style.display).toBe('flex');
});

it('開く直前に別タブで保存された場合も getBookmarkState の結果を捨てず保存済みとして開く (T7-r9 Medium 3)', async () => {
  storage.setAccountScope('me');
  const f1 = await storage.createFolder({ name: '棚1' });
  await storage.setBookmarkFolders('1234567890', [f1.id], {
    text: '架空', author: 'Sample', handle: '@sample', media: [], url: 'https://x.com/sample/status/1234567890',
  });
  // getBookmark は保存前の undefined を返し、getBookmarkState は保存後の実状態を返す競合を再現
  vi.spyOn(storage, 'getBookmark').mockResolvedValueOnce(undefined);
  const pop = (await openPopover(article(), anchor()))!;
  const cb1 = [...pop.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((b) => b.closest('label')?.textContent?.includes('棚1'))!;
  const unsaveBtn = pop.querySelector<HTMLButtonElement>(`button[aria-label="${chrome.i18n.getMessage('removeFromPostShelf')}"]`)!;
  expect(cb1.checked).toBe(true);
  expect(unsaveBtn.style.display).toBe('flex');
});

it('削除完了から X 側クリックまでの間に別タブで再保存されたら X 側のブックマークを外さない (T7-r9 Medium 4)', async () => {
  storage.setAccountScope('me');
  const f1 = await storage.createFolder({ name: '棚1' });
  await chrome.storage.local.set({ settings: { syncNative: true } });
  await storage.setBookmarkFolders('1234567890', [f1.id], {
    text: '架空', author: 'Sample', handle: '@sample', media: [], url: 'https://x.com/sample/status/1234567890',
  });
  const art = article();
  const nativeRemove = document.createElement('button');
  nativeRemove.setAttribute('data-testid', 'removeBookmark');
  const nativeRemoveClicks = vi.fn();
  nativeRemove.addEventListener('click', nativeRemoveClicks);
  art.append(nativeRemove);
  const pop = (await openPopover(art, anchor()))!;
  // removeBookmarkChecked 完了後に別タブが即座に再保存する競合を再現
  const origRemove = storage.removeBookmarkChecked;
  vi.spyOn(storage, 'removeBookmarkChecked').mockImplementationOnce(async (...args) => {
    const res = await origRemove(...args);
    await storage.setBookmarkFolders('1234567890', [f1.id], {
      text: '架空', author: 'Sample', handle: '@sample', media: [], url: 'https://x.com/sample/status/1234567890',
    });
    return res;
  });
  const unsaveBtn = pop.querySelector<HTMLButtonElement>(`button[aria-label="${chrome.i18n.getMessage('removeFromPostShelf')}"]`)!;
  unsaveBtn.click();
  await tick(40);
  expect(await storage.getBookmark('1234567890')).toBeDefined();
  expect(nativeRemoveClicks).not.toHaveBeenCalled();
});
