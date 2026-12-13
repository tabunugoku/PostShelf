// 版: v87-ui-perf
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PostText } from '../src/manager/PostText';
import { MediaImg } from '../src/manager/MediaImg';
import { useCompact } from '../src/manager/useCompact';
import * as cacheView from '../src/manager/cacheView';
import { installChromeMock } from './chrome-mock';

const host = () => document.querySelector<HTMLElement>('#host')!;
const snapshot = (text: string) => ({ text, segments: undefined, translated: undefined });

beforeEach(() => {
  installChromeMock();
  document.body.innerHTML = '<div id="host"></div>';
});
afterEach(() => {
  render(null, host());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('PostText は何枚並べても ResizeObserver を 1 つだけ作る', async () => {
  const created = vi.fn();
  const observe = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor() {
        created();
      }
      observe = observe;
      unobserve = vi.fn();
      disconnect = vi.fn();
    },
  );
  await act(() =>
    void render(
      <div>
        {['1', '2', '3', '4'].map((n) => (
          <PostText key={n} s={snapshot('架空の本文 ' + n)} />
        ))}
      </div>,
      host(),
    ),
  );
  expect(created).toHaveBeenCalledTimes(1);
  expect(observe).toHaveBeenCalledTimes(4);
});

it('MediaImg は cacheable=false のとき、キャッシュの状態を見ずに URL をそのまま読む', async () => {
  const view = vi.spyOn(cacheView, 'useCacheView');
  await act(() => void render(<MediaImg tweetId="1" name="1" src="https://example.test/a.jpg" cacheable={false} />, host()));
  expect(view).not.toHaveBeenCalled();
  expect(host().querySelector('img')!.getAttribute('src')).toBe('https://example.test/a.jpg');
});

it('useCompact は matchMedia があれば change で切り替える', async () => {
  let listener: () => void = () => {};
  const add = vi.fn((_type: string, fn: () => void) => {
    listener = fn;
  });
  const remove = vi.fn();
  vi.stubGlobal('matchMedia', () => ({ addEventListener: add, removeEventListener: remove }));
  let width = 1000;
  vi.stubGlobal('innerWidth', width);
  const Probe = () => <span>{useCompact() ? 'compact' : 'wide'}</span>;
  await act(() => void render(<Probe />, host()));
  expect(host().textContent).toBe('wide');
  width = 400;
  vi.stubGlobal('innerWidth', width);
  await act(() => listener());
  expect(host().textContent).toBe('compact');
  await act(() => void render(null, host()));
  expect(remove).toHaveBeenCalledWith('change', listener);
});
