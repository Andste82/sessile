// sharedSize keeps the two sizes of a mirrored terminal apart (§5): what this
// window has room for, which is reported to the server, and what the PTY is
// actually sized to — the smallest window attached — which is what it has to be
// drawn with.
//
// Reporting the drawn size instead would be a ratchet: once shrunk to a phone,
// every window would report the phone's size and never grow again.
export interface Size {
  cols: number
  rows: number
}

export interface SharedSizeHost {
  /** What fits into this window, or undefined while that cannot be measured. */
  capacity(): Size | undefined
  draw(size: Size): void
  report(size: Size): void
}

export function createSharedSize(host: SharedSizeHost) {
  let shared: Size | null = null

  function measure(): Size | undefined {
    const c = host.capacity()
    return c && c.cols > 0 && c.rows > 0 ? c : undefined
  }

  /** The window changed, or the server needs to hear its size (again). */
  function fit() {
    const own = measure()
    if (!own) return
    host.draw(shared ?? own)
    host.report(own)
  }

  return {
    fit,
    /** The server says what size the PTY has. */
    received(size: Size) {
      shared = size
      host.draw(size)
    },
    /** A new attach: what was shared before no longer holds. */
    attached() {
      shared = null
      fit()
    },
  }
}
