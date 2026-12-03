// Frames deeper than this are treated as ours: a renderer that nests further gains nothing.
const MAX_FRAME_DEPTH = 16;

/**
 * Only the Figma host may drive panel or relay control messages — never this panel's own
 * window, and never a frame nested inside it (the sandboxed HTML and gradient renderers,
 * or anything they spawn), which could otherwise forge a `pluginMessage`.
 *
 * The host is NOT required to be `window.parent`: Figma desktop nests the plugin UI and
 * delivers `figma.ui.postMessage` from another window in that chain, so an identity check
 * against `window.parent` silently dropped every main-thread reply (no FILE_INFO, every
 * command stuck until timeout). A null source is accepted for the same reason: the host's
 * delivery path is Figma's, not ours, and a null source is not one of our frames.
 */
export function isMessageFromParent(event: MessageEvent): boolean {
  const source = event.source as Window | null;
  if (source === null) return true;
  if (source === window.parent) return true;
  try {
    let w: Window = source;
    for (let depth = 0; depth < MAX_FRAME_DEPTH; depth += 1) {
      if (w === window) return false; // the panel itself, or a frame nested inside it
      if (w.parent === w) return true; // reached a top-level window without passing us
      w = w.parent;
    }
  } catch {
    return false; // a parent chain we cannot read is not proven to be the host
  }
  return false;
}
