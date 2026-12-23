import { expect, it, vi } from 'vitest';
import { installChromeMock } from './chrome-mock';

let ready: () => void;
vi.mock('../src/manager/App', () => ({
  App: (props: { onOverlayReady: () => void }) => {
    ready = props.onOverlayReady;
    return 'manager';
  },
}));
vi.mock('../src/manager/errorBus', () => ({ installErrorHandlers: vi.fn() }));
vi.mock('../src/shared/strings', () => ({ setDocumentLang: vi.fn() }));

it('不正な許可を先に受けても、正しい許可で一度だけ起動する', async () => {
  installChromeMock();
  const send = vi.fn(async ({ key }) => key === 'valid');
  chrome.runtime.sendMessage = send;
  const app = document.createElement('div');
  app.id = 'app';
  document.body.append(app);
  history.replaceState(null, '', '/overlay.html');
  vi.stubGlobal('parent', {});
  const postMessage = vi.fn();
  const grant = async (origin: string, key: string) => {
    window.dispatchEvent(Object.assign(new Event('message'), {
      source: window.parent,
      origin,
      data: { type: 'overlayGrant', key },
      ports: [{ postMessage }],
    }));
    await Promise.resolve();
  };
  try {
    await import('../src/manager/index');
    await grant('https://example.com', 'valid');
    expect(send).not.toHaveBeenCalled();
    await grant('https://x.com', 'wrong');
    expect(postMessage).toHaveBeenCalledWith('denied');
    expect(app.textContent).toBe('');
    await grant('https://x.com', 'valid');
    expect(postMessage).not.toHaveBeenCalledWith('ready');
    ready();
    expect(postMessage).toHaveBeenCalledWith('ready');
    expect(app.textContent).toBe('manager');
    await grant('https://x.com', 'valid');
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
    history.replaceState(null, '', '/');
    app.remove();
  }
});
