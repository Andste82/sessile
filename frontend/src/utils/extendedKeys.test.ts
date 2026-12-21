import { describe, it, expect } from 'vitest'
import {
  encodeShiftEnter,
  kittyFlags,
  kittyPop,
  kittyPush,
  kittySet,
  newKeyboardProtocol,
  resetKeyboardProtocol,
  KITTY_STACK_MAX,
  type EnterChord,
} from './extendedKeys'

const key = (o: Partial<EnterChord> = {}): EnterChord => ({
  type: 'keydown',
  key: 'Enter',
  ctrlKey: false,
  metaKey: false,
  shiftKey: true,
  altKey: false,
  ...o,
})

describe('encodeShiftEnter', () => {
  it('leaves Shift+Enter to xterm.js until a program asks for more', () => {
    expect(encodeShiftEnter(key(), newKeyboardProtocol())).toBeNull()
  })

  it('sends CSI u once the kitty "disambiguate" flag is on', () => {
    const p = newKeyboardProtocol()
    kittyPush(p, 1)
    expect(encodeShiftEnter(key(), p)).toBe('\x1b[13;2u')
  })

  it('ignores kitty flag sets that do not include disambiguate', () => {
    const p = newKeyboardProtocol()
    kittyPush(p, 2)
    expect(encodeShiftEnter(key(), p)).toBeNull()
  })

  it('sends modifyOtherKeys form at level 2 only', () => {
    const p = newKeyboardProtocol()
    p.modifyOther = 1
    expect(encodeShiftEnter(key(), p)).toBeNull()
    p.modifyOther = 2
    expect(encodeShiftEnter(key(), p)).toBe('\x1b[27;2;13~')
  })

  it('folds the other modifiers into the modifier field', () => {
    const p = newKeyboardProtocol()
    kittyPush(p, 1)
    expect(encodeShiftEnter(key({ ctrlKey: true }), p)).toBe('\x1b[13;6u')
    expect(encodeShiftEnter(key({ altKey: true }), p)).toBe('\x1b[13;4u')
  })

  it('does not touch plain Enter, other keys, or keyup', () => {
    const p = newKeyboardProtocol()
    kittyPush(p, 1)
    expect(encodeShiftEnter(key({ shiftKey: false }), p)).toBeNull()
    expect(encodeShiftEnter(key({ key: 'Backspace' }), p)).toBeNull()
    expect(encodeShiftEnter(key({ type: 'keyup' }), p)).toBeNull()
  })
})

describe('kitty flag stack', () => {
  it('pops what was pushed', () => {
    const p = newKeyboardProtocol()
    kittyPush(p, 1)
    kittyPush(p, 5)
    expect(kittyFlags(p)).toBe(5)
    kittyPop(p, 1)
    expect(kittyFlags(p)).toBe(1)
    kittyPop(p, 9)
    expect(kittyFlags(p)).toBe(0)
  })

  it('sets, ors and clears bits on the top entry', () => {
    const p = newKeyboardProtocol()
    kittySet(p, 1, 1)
    kittySet(p, 4, 2)
    expect(kittyFlags(p)).toBe(5)
    kittySet(p, 1, 3)
    expect(kittyFlags(p)).toBe(4)
  })

  it('drops the oldest entry when full', () => {
    const p = newKeyboardProtocol()
    for (let i = 1; i <= KITTY_STACK_MAX + 1; i++) kittyPush(p, i)
    expect(p.kitty).toHaveLength(KITTY_STACK_MAX)
    expect(p.kitty[0]).toBe(2)
  })

  it('resets to a fresh terminal', () => {
    const p = newKeyboardProtocol()
    kittyPush(p, 1)
    p.modifyOther = 2
    resetKeyboardProtocol(p)
    expect(p).toEqual(newKeyboardProtocol())
  })
})
