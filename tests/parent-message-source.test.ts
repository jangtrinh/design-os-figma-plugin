import { afterEach, describe, expect, it, vi } from 'vitest';
import { isMessageFromParent } from '../plugin/src/ui/parent-message.ts';

// A window stand-in: only `parent` matters to the filter, and a top-level window is
// its own parent, exactly as in a browser.
interface FakeWindow { parent: FakeWindow }
function fakeWindow(parent?: FakeWindow): FakeWindow {
  const w = {} as FakeWindow;
  w.parent = parent ?? w;
  return w;
}

const figmaTop = fakeWindow();
const figmaWrapper = fakeWindow(figmaTop);
const panel = fakeWindow(figmaWrapper);

function event(source: unknown): MessageEvent {
  return { source } as unknown as MessageEvent;
}

describe('isMessageFromParent', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('accepts the direct parent window', () => {
    vi.stubGlobal('window', panel);
    expect(isMessageFromParent(event(figmaWrapper))).toBe(true);
  });

  it('accepts a Figma host window that is not the direct parent', () => {
    // Figma desktop nests the plugin UI and delivers figma.ui.postMessage from a
    // window other than window.parent; refusing it drops every main-thread reply.
    vi.stubGlobal('window', panel);
    expect(isMessageFromParent(event(figmaTop))).toBe(true);
  });

  it('accepts a message whose source is null', () => {
    vi.stubGlobal('window', panel);
    expect(isMessageFromParent(event(null))).toBe(true);
  });

  it('refuses the panel window itself', () => {
    vi.stubGlobal('window', panel);
    expect(isMessageFromParent(event(panel))).toBe(false);
  });

  it('refuses a child frame of the panel (the sandboxed renderers)', () => {
    vi.stubGlobal('window', panel);
    expect(isMessageFromParent(event(fakeWindow(panel)))).toBe(false);
  });

  it('refuses a grandchild frame nested inside a renderer', () => {
    vi.stubGlobal('window', panel);
    expect(isMessageFromParent(event(fakeWindow(fakeWindow(panel))))).toBe(false);
  });

  it('refuses a source whose parent chain cannot be read', () => {
    vi.stubGlobal('window', panel);
    const hostile = { get parent(): never { throw new Error('blocked'); } };
    expect(isMessageFromParent(event(hostile))).toBe(false);
  });
});
