import { describe, expect, it } from 'vitest'
import { createSharedSize, type Size } from './sharedSize'

function terminal(initial: Size) {
  const state = { own: initial as Size | undefined, drawn: null as Size | null, reports: [] as Size[] }
  const size = createSharedSize({
    capacity: () => state.own,
    draw: (s) => (state.drawn = s),
    report: (s) => state.reports.push(s),
  })
  return { state, size }
}

const wide = { cols: 135, rows: 31 }
const phone = { cols: 58, rows: 35 }

describe('createSharedSize', () => {
  it('draws at its own size until the server says otherwise', () => {
    const { state, size } = terminal(wide)
    size.fit()
    expect(state.drawn).toEqual(wide)
    size.received({ cols: 58, rows: 31 })
    expect(state.drawn).toEqual({ cols: 58, rows: 31 })
  })

  it('keeps reporting what it has room for, not what it draws', () => {
    const { state, size } = terminal(wide)
    size.received(phone)
    size.fit()
    expect(state.drawn).toEqual(phone)
    expect(state.reports.at(-1)).toEqual(wide)
  })

  it('forgets the shared size on a new attach', () => {
    const { state, size } = terminal(wide)
    size.received(phone)
    size.attached()
    expect(state.drawn).toEqual(wide)
    expect(state.reports.at(-1)).toEqual(wide)
  })

  it('does nothing while the window cannot be measured', () => {
    const { state, size } = terminal(wide)
    state.own = { cols: NaN, rows: NaN }
    size.fit()
    state.own = undefined
    size.fit()
    expect(state.drawn).toBeNull()
    expect(state.reports).toEqual([])
  })
})
