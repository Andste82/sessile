import { describe, it, expect } from 'vitest'
import {
  cellAt,
  edgeScrollSpeed,
  selectionSpan,
  EDGE_MAX_LINES_PER_S,
  EDGE_ZONE_PX,
  type Rect,
} from './touchSelect'

const rect: Rect = { left: 10, top: 20, width: 800, height: 480 } // 80 x 24 cells of 10 x 20

describe('cellAt', () => {
  it('finds the cell under the finger', () => {
    expect(cellAt(10, 20, rect, 80, 24)).toEqual({ col: 0, row: 0 })
    expect(cellAt(25, 65, rect, 80, 24)).toEqual({ col: 1, row: 2 })
    expect(cellAt(809, 499, rect, 80, 24)).toEqual({ col: 79, row: 23 })
  })

  it('clamps a finger dragged outside the grid', () => {
    expect(cellAt(-50, -50, rect, 80, 24)).toEqual({ col: 0, row: 0 })
    expect(cellAt(5000, 5000, rect, 80, 24)).toEqual({ col: 79, row: 23 })
  })

  it('survives a zero-sized grid', () => {
    expect(cellAt(5, 5, { left: 0, top: 0, width: 0, height: 0 }, 80, 24)).toEqual({ col: 0, row: 0 })
  })
})

describe('selectionSpan', () => {
  it('selects a single cell when anchor and head meet', () => {
    expect(selectionSpan({ col: 4, row: 7 }, { col: 4, row: 7 }, 80)).toEqual({ col: 4, row: 7, length: 1 })
  })

  it('includes both ends on one row', () => {
    expect(selectionSpan({ col: 2, row: 0 }, { col: 6, row: 0 }, 80)).toEqual({ col: 2, row: 0, length: 5 })
  })

  it('runs across rows', () => {
    expect(selectionSpan({ col: 70, row: 3 }, { col: 5, row: 5 }, 80)).toEqual({
      col: 70,
      row: 3,
      length: 2 * 80 + (5 - 70) + 1,
    })
  })

  it('accepts a head before the anchor', () => {
    expect(selectionSpan({ col: 6, row: 0 }, { col: 2, row: 0 }, 80)).toEqual({ col: 2, row: 0, length: 5 })
    expect(selectionSpan({ col: 5, row: 5 }, { col: 70, row: 3 }, 80)).toEqual(
      selectionSpan({ col: 70, row: 3 }, { col: 5, row: 5 }, 80),
    )
  })

  it('works on buffer rows far below the viewport', () => {
    expect(selectionSpan({ col: 0, row: 4000 }, { col: 9, row: 4000 }, 80).row).toBe(4000)
  })
})

describe('edgeScrollSpeed', () => {
  it('does not scroll away from the edges', () => {
    expect(edgeScrollSpeed(250, rect)).toBe(0)
  })

  it('scrolls up near the top and down near the bottom', () => {
    expect(edgeScrollSpeed(rect.top + 10, rect)).toBeLessThan(0)
    expect(edgeScrollSpeed(rect.top + rect.height - 10, rect)).toBeGreaterThan(0)
  })

  it('grows toward the edge and stops at the maximum', () => {
    const slow = edgeScrollSpeed(rect.top + EDGE_ZONE_PX - 5, rect)
    const fast = edgeScrollSpeed(rect.top + 5, rect)
    expect(Math.abs(fast)).toBeGreaterThan(Math.abs(slow))
    expect(edgeScrollSpeed(-1000, rect)).toBe(-EDGE_MAX_LINES_PER_S)
    expect(edgeScrollSpeed(9000, rect)).toBe(EDGE_MAX_LINES_PER_S)
  })

  it('shrinks the band on a tiny terminal so it cannot cover the middle', () => {
    const tiny: Rect = { left: 0, top: 0, width: 100, height: 40 }
    expect(edgeScrollSpeed(20, tiny)).toBe(0)
  })
})
