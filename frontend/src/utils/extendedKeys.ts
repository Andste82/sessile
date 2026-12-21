// Extended keyboard reporting for keys xterm.js cannot tell apart (issue #136).
//
// xterm.js encodes Enter as `\r` whatever Shift is doing, so Shift+Enter
// reaches the shell as plain Enter. There is no universal byte string for it —
// the two de-facto answers are the kitty keyboard protocol (`CSI 13 ; 2 u`)
// and xterm's modifyOtherKeys level 2 (`CSI 27 ; 2 ; 13 ~`) — and sending
// either to a program that never asked for it prints garbage. So this is
// opt-in per program, exactly as in a real terminal: nothing changes until the
// program sends the sequence that turns the mode on, and Shift+Enter stays
// `\r` for everything else.
//
// Only Shift+Enter is encoded. Shift+Backspace stays what xterm.js makes of it.

/** The keyboard mode a program has asked for. */
export interface KeyboardProtocol {
  /** The kitty keyboard protocol's flag stack; the top entry is in force. */
  kitty: number[]
  /** xterm's modifyOtherKeys level (0 off, 1, 2). */
  modifyOther: number
}

/** A real terminal bounds the stack; a program that never pops loses its oldest push. */
export const KITTY_STACK_MAX = 16

/** Kitty flag bit 1: "disambiguate escape codes", which is what carries Shift+Enter. */
const KITTY_DISAMBIGUATE = 1

export function newKeyboardProtocol(): KeyboardProtocol {
  return { kitty: [], modifyOther: 0 }
}

/** resetKeyboardProtocol puts the mode back to a fresh terminal's, in place. */
export function resetKeyboardProtocol(p: KeyboardProtocol): void {
  p.kitty.length = 0
  p.modifyOther = 0
}

/** kittyFlags is the flag set in force: the top of the stack, 0 when empty. */
export function kittyFlags(p: KeyboardProtocol): number {
  return p.kitty.length ? p.kitty[p.kitty.length - 1] : 0
}

/** `CSI > flags u` */
export function kittyPush(p: KeyboardProtocol, flags: number): void {
  if (p.kitty.length >= KITTY_STACK_MAX) p.kitty.shift()
  p.kitty.push(flags & 0xff)
}

/** `CSI < n u` */
export function kittyPop(p: KeyboardProtocol, n: number): void {
  p.kitty.splice(Math.max(0, p.kitty.length - Math.max(n, 0)))
}

/** `CSI = flags ; mode u` — mode 1 replaces, 2 sets bits, 3 clears bits. */
export function kittySet(p: KeyboardProtocol, flags: number, mode: number): void {
  if (!p.kitty.length) p.kitty.push(0)
  const i = p.kitty.length - 1
  if (mode === 1) p.kitty[i] = flags & 0xff
  else if (mode === 2) p.kitty[i] |= flags & 0xff
  else if (mode === 3) p.kitty[i] &= ~flags & 0xff
}

/** The parts of a KeyboardEvent that decide the encoding. */
export interface EnterChord {
  type: string
  key: string
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  altKey: boolean
}

/**
 * encodeShiftEnter returns what to send for a Shift+Enter keydown, or null
 * when the key is none of our business — a different key, no Shift, or a
 * program that has not asked for extended reporting — and xterm.js's own
 * encoding should stand.
 *
 * Matching is on `key`, not `code`, so the numpad Enter is the same key.
 */
export function encodeShiftEnter(e: EnterChord, p: KeyboardProtocol): string | null {
  if (e.type !== 'keydown' || e.key !== 'Enter' || !e.shiftKey) return null
  // The modifier field is 1 + a bitmask: shift 1, alt 2, ctrl 4, super 8.
  const mod = 1 + 1 + (e.altKey ? 2 : 0) + (e.ctrlKey ? 4 : 0) + (e.metaKey ? 8 : 0)
  if (kittyFlags(p) & KITTY_DISAMBIGUATE) return `\x1b[13;${mod}u`
  if (p.modifyOther >= 2) return `\x1b[27;${mod};13~`
  return null
}
