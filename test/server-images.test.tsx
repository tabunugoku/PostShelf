import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import { Images } from '../server/chrome/Images';
import type { Page } from '../server/chrome/session';

const readImage = vi.hoisted(() => vi.fn());
vi.mock('../server/chrome/imageCache', () => ({
  imageScope: async () => 'scope',
  serverStore: async () => null,
  readImage,
}));
vi.mock('../server/chrome/session', () => ({
  current: async () => ({ account: 'a', serverId: 's', epoch: 'e' }),
  registrationBinding: () => 'binding',
  connection: () => ({ check: async () => {} }),
}));
vi.mock('../src/shared/settings', () => ({ getSettings: async () => ({ imageCache: { enabled: false } }) }));

afterEach(() => {
  act(() => render(null, document.body));
  vi.unstubAllGlobals();
});

it('画面に入ってから読み、表示を外すと中断して画像 URL を解放する', async () => {
  const release = vi.fn();
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:sample', revokeObjectURL: release });
  vi.stubGlobal('navigator', { locks: { request: (_: string, options: unknown, fn: () => unknown) => fn() } });
  let enter!: () => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      enter = () => callback([{ isIntersecting: true }]);
    }
    observe() {}
    disconnect() {}
  });
  readImage.mockResolvedValue(new Blob(['GIF89a']));
  const page = { account: 'a', serverId: 's', epoch: 'e', binding: 'binding' } as Page & { binding: string };
  act(() => render(<Images page={page} offline={false} />, document.body));
  expect(readImage).not.toHaveBeenCalled();
  enter();
  await vi.waitFor(() => expect(document.querySelector('img')?.getAttribute('src')).toBe('blob:sample'));
  const signal = readImage.mock.calls[0][6] as AbortSignal;
  act(() => render(null, document.body));
  expect(signal.aborted).toBe(true);
  expect(release).toHaveBeenCalledWith('blob:sample');
});
