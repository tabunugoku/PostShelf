import { expect, vi } from 'vitest';

const originalAttachShadow = Element.prototype.attachShadow;

/** 閉じた Shadow DOM の中身をテストから読むためのスパイ (本番コードは closed のまま) */
export function spyClosedShadow() {
  const roots: ShadowRoot[] = [];
  const spy = vi.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init: ShadowRootInit) {
    expect(init.mode).toBe('closed');
    const root = originalAttachShadow.call(this, init);
    roots.push(root);
    return root;
  });
  return {
    latest: () => roots[roots.length - 1],
    restore: () => spy.mockRestore(),
  };
}
