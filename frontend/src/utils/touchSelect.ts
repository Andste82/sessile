// Selecting text with a finger (issue #133). xterm's own selection listens to
// the mouse only, and a one-finger drag scrolls, so a phone could not select at
// all. A finger that rests for HOLD_MS starts a selection instead, and dragging
// extends it through `term.select()`.
//
// The browser's own long-press selection is not available here: the terminal is
// drawn on a canvas (WebGL) or as virtualised rows with `user-select: none`,
// and `touch-action: none` keeps the browser out of the gesture. All that is
// left to build is the arithmetic below.

/** How long a finger must rest before it selects rather than scrolls. */
export const HOLD_MS = 500
/** Travel that turns a pending hold into an ordinary scroll drag. */
export const HOLD_SLOP_PX = 10
/** Depth of the band at the top and bottom edge that scrolls while selecting. */
export const EDGE_ZONE_PX = 48
/** Scroll speed at the very edge, and beyond it. */
export const EDGE_MAX_LINES_PER_S = 30

export interface Rect {
  left: number
  top: number
  width: number
  height: number
}

/** A cell by column and row. A row is a viewport row or a buffer row, as the caller says. */
export interface Cell {
  col: number
  row: number
}

/**
 * cellAt maps a pointer position to the cell under it, clamped to the grid: a
 * finger dragged past an edge selects up to that edge, not beyond it.
 */
export function cellAt(x: number, y: number, rect: Rect, cols: number, rows: number): Cell {
  if (rect.width <= 0 || rect.height <= 0 || cols <= 0 || rows <= 0) return { col: 0, row: 0 }
  const col = Math.floor(((x - rect.left) / rect.width) * cols)
  const row = Math.floor(((y - rect.top) / rect.height) * rows)
  return {
    col: Math.min(Math.max(col, 0), cols - 1),
    row: Math.min(Math.max(row, 0), rows - 1),
  }
}

/**
 * selectionSpan turns an anchor and a head into the arguments of
 * `term.select(col, row, length)`. Both cells are included, and the head may lie
 * before the anchor. Rows are buffer rows, so the span stays right while the
 * viewport scrolls underneath it.
 */
export function selectionSpan(
  anchor: Cell,
  head: Cell,
  cols: number,
): { col: number; row: number; length: number } {
  const before = anchor.row < head.row || (anchor.row === head.row && anchor.col <= head.col)
  const [s, e] = before ? [anchor, head] : [head, anchor]
  return { col: s.col, row: s.row, length: (e.row - s.row) * cols + (e.col - s.col) + 1 }
}

/**
 * edgeScrollSpeed is how fast, in lines per second, the view scrolls for a
 * finger at `y`: negative up, positive down, 0 away from the edges. It grows
 * with how far into the edge band the finger is and stops growing at the edge,
 * so that a finger held just inside the band crawls and one dragged off the
 * screen runs, which is what makes the speed controllable.
 */
export function edgeScrollSpeed(y: number, rect: Rect): number {
  const zone = Math.min(EDGE_ZONE_PX, rect.height / 4)
  if (zone <= 0) return 0
  const top = rect.top + zone
  const bottom = rect.top + rect.height - zone
  if (y < top) return -Math.min(1, (top - y) / zone) * EDGE_MAX_LINES_PER_S
  if (y > bottom) return Math.min(1, (y - bottom) / zone) * EDGE_MAX_LINES_PER_S
  return 0
}
