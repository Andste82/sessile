import { defineStore } from 'pinia'
import { ref, watch } from 'vue'

// Terminal font size (px). The range is what a slider can offer without either
// end being useless: below 8 the glyphs stop being readable, above 32 a phone
// fits barely 20 columns and the shell wraps everything.
export const minFontSize = 8
export const maxFontSize = 32
export const defaultFontSize = 13

// Kept in localStorage rather than on the server: the readable size depends on
// the screen in front of the user, so the same session opened on a phone and on
// a desktop wants two different answers.
const fontSizeKey = 'sessile.terminalFontSize'

// Copy-on-select: a mouse selection lands on the clipboard as soon as the
// button comes up. On by default, because it is what a terminal does — xterm,
// PuTTY and tmux all copy the selection — and because the chord it replaces,
// Ctrl+Shift+C, is the browser's devtools shortcut and cannot be taken from it.
// The cost is that every drag overwrites whatever was on the clipboard, which
// is why it can be switched off.
export const defaultCopyOnSelect = true
const copyOnSelectKey = 'sessile.copyOnSelect'

/**
 * parseCopyOnSelect reads a stored (or cross-tab) value as a flag. Anything
 * that is not one of the two strings we write — a corrupted entry, a cleared
 * one, a value from a future version — falls back to the default rather than
 * counting as "off", which is what the falsiness of '' or null would give.
 */
export function parseCopyOnSelect(value: unknown): boolean {
  if (value === 'true') return true
  if (value === 'false') return false
  return defaultCopyOnSelect
}

/**
 * clampFontSize maps anything — a slider value, a stored string, a corrupted
 * entry — onto a size the terminal can actually be given. Non-numeric input
 * falls back to the default instead of clamping, so an empty or garbled stored
 * value does not silently become the smallest font we allow.
 */
export function clampFontSize(value: unknown): number {
  // Deliberately not Number(value) alone: it reads null and '' as 0, which
  // would clamp to the smallest font rather than fall back.
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : NaN
  if (!Number.isFinite(n)) return defaultFontSize
  return Math.min(maxFontSize, Math.max(minFontSize, Math.round(n)))
}

// Storage is not guaranteed: a browser with cookies blocked throws on access
// rather than returning null, and losing the preference is not a reason to fail
// to build the store.
function readFontSize(): number {
  try {
    const raw = localStorage.getItem(fontSizeKey)
    return raw === null ? defaultFontSize : clampFontSize(raw)
  } catch {
    return defaultFontSize
  }
}

function readCopyOnSelect(): boolean {
  try {
    return parseCopyOnSelect(localStorage.getItem(copyOnSelectKey))
  } catch {
    return defaultCopyOnSelect
  }
}

// Which session groups (§4.11) are collapsed, per list that shows them.
// Persisted, because a group that springs back open on every reload is not
// really collapsed.
//
// Kept apart for the two lists rather than shared. The two are different
// views, not two windows onto one: the dashboard is where sessions are
// managed and folding a finished group away is tidying, while the sidebar is
// a navigation strip whose whole job is being able to jump anywhere. Tying
// them together means tidying the dashboard silently rearranges the strip
// you navigate with.
const collapsedGroupsKey = 'sessile.collapsedGroups'

// The two lists that render groups. Named rather than boolean so a third one
// (a future mobile list, say) is an added key and not a rewrite.
export type SessionListView = 'dashboard' | 'sidebar'

export type CollapsedGroups = Record<SessionListView, string[]>

function noCollapsedGroups(): CollapsedGroups {
  return { dashboard: [], sidebar: [] }
}

function stringsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((g): g is string => typeof g === 'string')
}

/**
 * parseCollapsedGroups reads a stored (or cross-tab) value as the per-view
 * collapsed sets. Anything that is not the object we write — a corrupted
 * entry, a cleared one, the flat array an earlier build stored — reads as
 * "nothing collapsed", which errs towards showing sessions rather than
 * hiding them.
 */
export function parseCollapsedGroups(value: unknown): CollapsedGroups {
  if (typeof value !== 'string') return noCollapsedGroups()
  try {
    const parsed: unknown = JSON.parse(value)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return noCollapsedGroups()
    }
    const record = parsed as Record<string, unknown>
    return { dashboard: stringsOf(record.dashboard), sidebar: stringsOf(record.sidebar) }
  } catch {
    return noCollapsedGroups()
  }
}

function readCollapsedGroups(): CollapsedGroups {
  try {
    return parseCollapsedGroups(localStorage.getItem(collapsedGroupsKey))
  } catch {
    return noCollapsedGroups()
  }
}

// The files & processes panel belongs to a session, not to the page showing
// one. TerminalPage is a single component instance the router reuses across
// every open tab, so a panel whose open/closed state, selected tab and current
// directory lived in that component would be one panel shared by every session
// — opening it on one tab would open it on all of them, and stepping into a
// directory on one would move the others too.
export interface FilesPanelState {
  open: boolean
  tab: 'files' | 'processes'
  // Where the file explorer last was. undefined means "has not been opened
  // yet", which is what makes it start at the session root exactly once; ''
  // is a real path (the target's own default root) and not the same thing.
  path?: string
}

// Files first, and first by default: browsing a session's files is the reason
// this panel gets opened; the process tree is the occasional look.
export const defaultFilesPanelTab = 'files' as const

function newFilesPanelState(): FilesPanelState {
  return { open: false, tab: defaultFilesPanelTab }
}

// Small store for cross-component UI state that isn't tied to session data.
export const useUiStore = defineStore('ui', () => {
  // Whether the on-screen (software) keyboard is open — drives two things on
  // a phone: BottomNav hides (its fixed 56px is worth reclaiming while
  // typing; closing the keyboard to get it back is an acceptable trade), and
  // the special-key bar (issue #10) shows exactly while this is true. The
  // two used to be independent (a manual toggle plus a separate "force it
  // open when the keyboard appears" rule), which meant closing the keyboard
  // left the bar behind with nothing shown above it, and the toggle button
  // — reachable only while the keyboard was already closed, i.e. never when
  // it would actually be useful — duplicated the one thing opening the
  // keyboard already does for free. Tying the bar directly to this removes
  // both: there is nothing left to desync.
  //
  // There is no direct "keyboard is open" signal on the web, so this infers
  // it from a shrinking viewport: index.html sets
  // interactive-widget=resizes-content, so the layout viewport itself
  // (window.innerHeight) shrinks to fit above the keyboard on most mobile
  // browsers, while visualViewport shrinks instead on ones that don't honor
  // that (older WebViews, some non-Chromium browsers) — both listeners feed
  // the same check so either mode is caught. restingHeight tracks the
  // largest height seen; a later height well below it (comfortably past
  // ordinary address-bar show/hide, which moves tens of px, not hundreds) is
  // read as the keyboard being open. A changed *width* re-baselines both
  // dimensions, which is what keeps a rotation to a shorter landscape height
  // from reading as the keyboard: see updateKeyboardOpen.
  const keyboardOpen = ref(false)
  const keyboardOpenThreshold = 150

  function currentViewportHeight(): number {
    return window.visualViewport?.height ?? window.innerHeight
  }

  function currentViewportWidth(): number {
    return window.visualViewport?.width ?? window.innerWidth
  }

  let restingHeight = typeof window !== 'undefined' ? currentViewportHeight() : 0
  let restingWidth = typeof window !== 'undefined' ? currentViewportWidth() : 0

  function updateKeyboardOpen() {
    const w = currentViewportWidth()
    const h = currentViewportHeight()
    // A width change is a rotation, or a window resized by hand — never a
    // keyboard, which only ever eats height. Re-baselining on it keeps this
    // out of the ordering question entirely: no orientationchange has to have
    // fired, and nothing depends on whether the metrics were updated when it
    // did — which on some engines they are not: reading the height inside
    // that handler gave the pre-rotation one, leaving landscape with the key
    // bar shown and no way back, since restingHeight only ever grew.
    if (w !== restingWidth) {
      restingWidth = w
      restingHeight = h
      keyboardOpen.value = false
      return
    }
    if (h > restingHeight) restingHeight = h
    keyboardOpen.value = restingHeight - h > keyboardOpenThreshold
  }

  function resetKeyboardBaseline() {
    restingWidth = currentViewportWidth()
    restingHeight = currentViewportHeight()
    updateKeyboardOpen()
  }

  // The part of the screen the user can actually see, for the one case the
  // browser cannot size the page to it by itself: iOS Safari keeps the layout
  // viewport at full height while the keyboard is up (interactive-widget is not
  // honored there), so `h-dvh` leaves the terminal's bottom rows and the key bar
  // behind the keyboard. offsetTop is how far iOS has panned the visual viewport
  // within the layout viewport.
  //
  // null everywhere else, and the shell is then sized by CSS. Where the layout
  // viewport does follow the keyboard (Android), a height held here can only go
  // stale: a keyboard that grows a clipboard strip and drops it again does not
  // reliably report the second change, leaving a gap under the key bar.
  const viewportBox = ref<{ top: number; height: number } | null>(null)
  // Below this the two viewports differ by rounding, not by a keyboard.
  const clippedThreshold = 4
  const viewportSettleMs = 300
  let settleTimer: ReturnType<typeof setTimeout> | null = null

  function updateViewportBox() {
    const vv = window.visualViewport
    const clipped =
      !!vv && (vv.offsetTop > 0 || window.innerHeight - vv.height > clippedThreshold)
    viewportBox.value = clipped ? { top: vv.offsetTop, height: vv.height } : null
  }

  // Looks once more after things have come to rest: an event can arrive with the
  // metrics from before the change, or a change can bring no event at all.
  function settleViewport() {
    if (settleTimer !== null) clearTimeout(settleTimer)
    settleTimer = setTimeout(() => {
      settleTimer = null
      updateViewportBox()
      updateKeyboardOpen()
    }, viewportSettleMs)
  }

  function onViewportChange() {
    updateViewportBox()
    settleViewport()
  }

  if (typeof window !== 'undefined') {
    updateViewportBox()
    window.visualViewport?.addEventListener('resize', onViewportChange)
    window.visualViewport?.addEventListener('scroll', onViewportChange)
    window.visualViewport?.addEventListener('resize', updateKeyboardOpen)
    window.addEventListener('resize', updateKeyboardOpen)
    window.addEventListener('resize', onViewportChange)
    window.addEventListener('orientationchange', resetKeyboardBaseline)
    // The moments the keyboard may have changed without saying so. Capture,
    // because the terminal stops some of these on their way up.
    for (const type of ['touchend', 'focusin', 'focusout', 'keyup']) {
      window.addEventListener(type, settleViewport, { capture: true, passive: true })
    }
  }

  const terminalFontSize = ref(readFontSize())

  function setTerminalFontSize(size: unknown) {
    terminalFontSize.value = clampFontSize(size)
  }

  watch(terminalFontSize, (size) => {
    try {
      localStorage.setItem(fontSizeKey, String(size))
    } catch {
      // Unwritable storage: the size still applies for this page's lifetime.
    }
  })

  const copyOnSelect = ref(readCopyOnSelect())

  function setCopyOnSelect(on: boolean) {
    copyOnSelect.value = on
  }

  watch(copyOnSelect, (on) => {
    try {
      localStorage.setItem(copyOnSelectKey, String(on))
    } catch {
      // Unwritable storage: the choice still applies for this page's lifetime.
    }
  })

  // Two tabs on the same session is a normal way to use this app — they mirror
  // each other (§5) — so a size set in one of them and not the other reads as
  // the setting not having taken. `storage` fires in every tab *except* the one
  // that wrote, which is exactly the set that needs telling.
  //
  // Applying it here writes the same string back through the watcher above.
  // That is a no-op: setItem with the value already stored neither changes the
  // entry nor notifies anyone, so this cannot bounce between tabs.
  function onStorage(e: StorageEvent) {
    // key === null is a clear(), which takes every preference with it. A
    // removeItem reports its own key with a null newValue, which both parsers
    // already read as "no usable value" and answer with their default.
    if (e.key === null) {
      terminalFontSize.value = defaultFontSize
      copyOnSelect.value = defaultCopyOnSelect
      collapsedGroups.value = noCollapsedGroups()
      return
    }
    if (e.key === fontSizeKey) terminalFontSize.value = clampFontSize(e.newValue)
    else if (e.key === copyOnSelectKey) copyOnSelect.value = parseCopyOnSelect(e.newValue)
    else if (e.key === collapsedGroupsKey) collapsedGroups.value = parseCollapsedGroups(e.newValue)
  }

  // Never removed: the store lives exactly as long as the page it listens for.
  // Guarded because the store is also built in tests, where there is no window.
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)

  // Names, not ids: a group has no identity beyond its name (§4.11). A group
  // that loses its last session and is later re-created under the same name
  // therefore comes back collapsed, which is the same answer the user gave
  // last time they saw it.
  const collapsedGroups = ref<CollapsedGroups>(readCollapsedGroups())

  function isGroupCollapsed(view: SessionListView, name: string): boolean {
    return collapsedGroups.value[view].includes(name)
  }

  function toggleGroup(view: SessionListView, name: string) {
    const next = isGroupCollapsed(view, name)
      ? collapsedGroups.value[view].filter((g) => g !== name)
      : [...collapsedGroups.value[view], name]
    collapsedGroups.value = { ...collapsedGroups.value, [view]: next }
  }

  watch(collapsedGroups, (groups) => {
    try {
      localStorage.setItem(collapsedGroupsKey, JSON.stringify(groups))
    } catch {
      // Unwritable storage: the choice still applies for this page's lifetime.
    }
  })

  // Deliberately in memory only, unlike the font size and copy-on-select
  // above: a remembered directory is worth keeping while the app is open and
  // not worth restoring into a session that may have been restarted, moved or
  // deleted since the page was last loaded.
  const filesPanels = ref<Record<string, FilesPanelState>>({})

  function ensurePanel(sessionId: string): FilesPanelState {
    const existing = filesPanels.value[sessionId]
    if (existing) return existing
    const fresh = newFilesPanelState()
    filesPanels.value[sessionId] = fresh
    return fresh
  }

  /**
   * panelFor reads a session's panel state. It does not create the entry — it
   * is called from computed getters during render, and a getter that writes to
   * reactive state is a side effect Vue is entitled to complain about. A
   * session with no entry yet reads as the defaults; the setters below are
   * what puts it in the map.
   */
  function panelFor(sessionId: string): FilesPanelState {
    return filesPanels.value[sessionId] ?? newFilesPanelState()
  }

  function setPanelOpen(sessionId: string, open: boolean) {
    ensurePanel(sessionId).open = open
  }

  function setPanelTab(sessionId: string, tab: FilesPanelState['tab']) {
    ensurePanel(sessionId).tab = tab
  }

  function setPanelPath(sessionId: string, path: string) {
    ensurePanel(sessionId).path = path
  }

  /**
   * forgetSessionPanel drops a session's panel state. Called when its tab is
   * closed — reopening that session later is a fresh start, and without this
   * the map would keep an entry for every session ever opened.
   */
  function forgetSessionPanel(sessionId: string) {
    delete filesPanels.value[sessionId]
  }

  return {
    keyboardOpen,
    viewportBox,
    terminalFontSize,
    setTerminalFontSize,
    copyOnSelect,
    setCopyOnSelect,
    collapsedGroups,
    isGroupCollapsed,
    toggleGroup,
    filesPanels,
    panelFor,
    setPanelOpen,
    setPanelTab,
    setPanelPath,
    forgetSessionPanel,
  }
})
