import { ref, shallowRef, watch } from "vue";
import { Terminal } from "@xterm/xterm";
import { createSharedSize } from "@/utils/sharedSize";
import { ClipboardAddon, type IClipboardProvider } from "@xterm/addon-clipboard";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { applyUnicodeVersion } from "@/utils/unicode";
import { scrollTargetFor, type MouseTracking } from "@/utils/gesture";
import { useUiStore } from "@/stores/ui";
import { loadSymbolFont, symbolFontFamilies } from "@/utils/fonts";
import { planReconnect, type ConnStatus } from "@/utils/reconnect";
import { encodeResize, parseControl, sessionWsURL } from "@/api/wsProtocol";
import {
  HOLD_MS,
  HOLD_SLOP_PX,
  cellAt,
  edgeScrollSpeed,
  selectionSpan,
  type Cell,
} from "@/utils/touchSelect";
import {
  encodeShiftEnter,
  kittyFlags,
  kittyPop,
  kittyPush,
  kittySet,
  newKeyboardProtocol,
  resetKeyboardProtocol,
} from "@/utils/extendedKeys";
import { isCompositionArtifact, isImeKey, shouldFlushIme } from "@/utils/ime";
import {
  isApplePlatform,
  isCopyShortcut,
  isPasteInput,
  isPasteShortcut,
  pastedText,
} from "@/utils/clipboard";
import {
  anyMod,
  applyModifiers,
  encodeSpecial,
  noMods,
  type Mods,
  type ModName,
  type SpecialKey,
} from "@/utils/keys";

// Re-exported so the components that render a connection state keep importing
// it from the composable that owns one.
export type { ConnStatus };

// Monospace stack first — xterm measures the cell from it, and every font here
// has the digits it measures with, so the emoji fallbacks appended at the end
// cannot change the cell size. Naming them matters anyway: without an emoji
// font in the stack a browser is free to fall back to a proportional face
// whose glyph overhangs the two cells we now reserve (issue #27).
// The symbol faces sit between the two groups: after the monospace ones, so
// they can never be asked for a character those already have, and before the
// emoji ones, so ☠ ⚛ ☢ ⌘ ■ get the monochrome glyph that fits their single cell
// instead of a two-cell emoji (issue #46). They ship with the app — see
// utils/fonts.ts for why leaving that to the machine did not work.
// The size the stack is rendered at is the user's, and lives in the ui store.
const fontFamily = [
  "ui-monospace",
  "SFMono-Regular",
  '"SF Mono"',
  "Menlo",
  "Consolas",
  "monospace",
  ...symbolFontFamilies,
  '"Apple Color Emoji"',
  '"Segoe UI Emoji"',
  '"Noto Color Emoji"',
].join(", ");

// Dark theme matching the app palette (slate).
const theme = {
  background: "#0f172a",
  foreground: "#e2e8f0",
  cursor: "#34d399",
  selectionBackground: "#334155",
};

/**
 * useTerminal owns an xterm.js Terminal and its WebSocket connection for a
 * single session. It streams binary PTY bytes verbatim (no client-side
 * emulation), sends keystrokes as binary and resize as JSON control frames,
 * and resets the terminal on (re)attach so the ring-buffer replay renders
 * cleanly (§5, §7), and reconnects automatically with exponential backoff.
 */
export function useTerminal() {
  const status = ref<ConnStatus>("connecting");
  const term = shallowRef<Terminal | null>(null);
  const ui = useUiStore();

  let fit: FitAddon | null = null;
  let ws: WebSocket | null = null;
  let observer: ResizeObserver | null = null;
  let hostEl: HTMLElement | null = null;
  const encoder = new TextEncoder();
  let disposed = false;

  // Touch scrolling (§ mobile): we drive the backlog ourselves from a one-finger
  // drag and preventDefault() every move, which is what keeps browser gestures
  // (pull-to-refresh, back-swipe, overscroll bounce) from firing mid-scroll, and
  // what buys the flick momentum below. That requires non-passive listeners; the
  // matching `touch-action: none` lives in style.css. xterm scrolls on touch
  // too, and the two must not both run — see the listeners in open().
  // IME state (§ mobile, issue #22): xterm has three ways of turning keyboard
  // composition into terminal input and all three are wrong for predictive
  // keyboards. `_inputEvent` forwards any `insertText` without asking whether a
  // composition is in flight; `CompositionHelper.keydown` answers every Android
  // composing keystroke (keyCode 229) by diffing the helper textarea on a timer
  // and sending the difference; `_finalizeComposition` sends a slice of that
  // same textarea at every compositionend. Gboard swapping a half-typed word
  // for a tapped suggestion ends one composition and starts another, so the
  // last two fire mid-word and leak "hel" on the way to "hello" — and neither
  // reads the event, so gating `input` alone (as we first tried) cannot stop
  // them.
  //
  // So we own the sequence instead: withhold every composition event and every
  // composition `input` from xterm, let the browser keep editing the textarea,
  // and deliver its value once — when the keyboard has gone quiet, or when a
  // real key says the word is finished. The textarea is the browser's own
  // account of what the user meant, deletions and re-writes included.
  let imeActive = false; // a sequence is in flight, settle window included
  let imeComposing = false; // between compositionstart and compositionend
  let imeDelivered = false; // already flushed by a real key; ignore the tail
  let imeSettleTimer: ReturnType<typeof setTimeout> | null = null;
  // True only while resetXtermComposition is dispatching its own compositionend,
  // so the handler below can recognise that event by identity. It used to
  // recognise it by isTrusted, which is not the same question — see there.
  let imeResetting = false;
  // What is parked in the helper textarea between words: the tail of what has
  // already been delivered. A keyboard decides whether a glided word needs a
  // leading space by asking what precedes the cursor, so leaving that there is
  // what makes it produce the space itself — measured on a device, where the
  // second glided word arrives as " wir" rather than "wir" (issue #82).
  let imeContext = "";
  // Enough for a keyboard to see the preceding word; there is no use for more.
  const imeContextMax = 64;
  // What a terminal expects for "rub out the character before the cursor" —
  // DEL, the same byte xterm sends for the Backspace key.
  const eraseChar = "\x7f";
  let imeRestoreTimer: ReturnType<typeof setTimeout> | null = null;
  // Quiet period that ends a sequence. Gboard's end-then-restart churn lands
  // within a task or two; anything longer is a new word, not a correction.
  const imeSettleMs = 40;

  // Clipboard state (issue #21) — see handleKeyEvent and onPaste.
  const applePlatform = isApplePlatform(navigator);
  // How long to wait for a chord's native paste before reading the clipboard
  // ourselves: long enough for the event to be dispatched, short enough that
  // the keystroke still feels like it did something.
  const pasteFallbackMs = 150;
  let pasteFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let pasteCount = 0;
  let beforeInputHandledPaste = false;

  // Copy-on-select: true between a left-button press inside the terminal and
  // the release that ends it. The flag is what tells our selection apart from
  // one made elsewhere in the app — the release is listened for on the
  // document, so a drag that runs off the edge of the terminal still copies,
  // and without it a selection dragged in the sidebar would end by putting the
  // terminal's leftover selection on the clipboard.
  let selecting = false;

  let touching = false;
  let pointerId: number | null = null; // the finger the gesture follows
  let touchLastY = 0;
  let touchLastX = 0;
  let touchAccum = 0; // sub-line remainder in px, so drags track the finger 1:1
  let velocity = 0; // px/ms, smoothed — drives the flick momentum
  let lastMoveAt = 0;
  let momentumFrame: number | null = null;

  // Touch selection (issue #133). A finger that rests for HOLD_MS selects
  // instead of scrolling; the anchor is a buffer row, so edge scrolling can
  // carry the view away from it and the selection still grows from there.
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let holdX = 0;
  let holdY = 0;
  let touchSelecting = false;
  let selAnchor: Cell = { col: 0, row: 0 };
  let edgeFrame: number | null = null;

  // Momentum tuning: decay per 60fps frame, and the speed below which a flick
  // is considered finished.
  const momentumDecay = 0.94;
  const momentumMinVelocity = 0.02;
  // A finger that rested before lifting is a drag, not a flick.
  const flickMaxIdleMs = 100;

  // Armed modifiers for the on-screen key bar (issue #10). Sticky until the
  // next key is sent, then cleared — so "tap Ctrl, then C" yields Ctrl-C.
  const mods = ref<Mods>({ ...noMods });

  function toggleMod(name: ModName) {
    mods.value = { ...mods.value, [name]: !mods.value[name] };
  }

  function clearMods() {
    if (anyMod(mods.value)) mods.value = { ...noMods };
  }

  function send(data: string) {
    // Empty writes are never meaningful, and xterm's composition helper emits
    // them once we have taken its textarea away (see resetXtermComposition).
    if (!data) return;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(encoder.encode(data));
  }

  // focus puts the caret in xterm's helper textarea, so keystrokes go to the
  // PTY without the user having to click the terminal first (issue #25).
  function focus() {
    term.value?.focus();
  }

  // pressSpecial sends a named special key with the currently armed modifiers
  // applied, then clears them.
  function pressSpecial(key: SpecialKey) {
    send(encodeSpecial(key, mods.value));
    clearMods();
    term.value?.focus();
  }

  // Reconnect state (§7): exponential backoff 1s → 2s → 4s → … → max 15s.
  let sessionId = "";
  let reconnectAttempts = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  // The keyboard mode the program in the session asked for (issue #136). It is
  // what lets Shift+Enter differ from Enter, and only for programs that opted
  // in; see utils/extendedKeys.ts.
  const keyboard = newKeyboardProtocol();

  // registerKeyboardProtocol makes the terminal track — and answer — the
  // sequences a program uses to ask for extended keys. xterm.js ignores all of
  // them, so without this Shift+Enter could never be told apart. Every handler
  // returns true: the sequence is ours and there is nothing for xterm.js to do
  // with it. The backend replays the state on attach (modes.go), so a reload
  // does not drop a program back to plain Enter.
  function registerKeyboardProtocol(t: Terminal) {
    const num = (v: number | number[] | undefined, def: number) =>
      typeof v === "number" && v >= 0 ? v : def;
    const csi = (prefix: string, final: string, fn: (p: (number | number[])[]) => void) =>
      t.parser.registerCsiHandler({ prefix, final }, (p) => (fn(p), true));
    csi(">", "u", (p) => kittyPush(keyboard, num(p[0], 0)));
    csi("<", "u", (p) => kittyPop(keyboard, num(p[0], 1)));
    csi("=", "u", (p) => kittySet(keyboard, num(p[0], 0), num(p[1], 1)));
    // The query is how a program finds out whether to push at all: it sends
    // this next to a DA1 request and reads our answer. Unanswered, it would
    // assume no support and never ask.
    csi("?", "u", () => send(`\x1b[?${kittyFlags(keyboard)}u`));
    // modifyOtherKeys: CSI > 4 ; level m. Resource 4 only; others are ignored.
    // No level resets it.
    csi(">", "m", (p) => {
      if (num(p[0], -1) === 4) keyboard.modifyOther = Math.min(num(p[1], 0), 2);
    });
  }

  // OSC 52 (tmux/vim yanks on the remote end) -> the browser clipboard.
  //
  // Write-only on purpose: a read query (`ESC ] 52 ; c ; ?`) would let any
  // process in the session pull whatever the user last copied, so readText
  // answers with an empty string. Sessions are mirrored into every open tab;
  // only the tab the user is looking at writes, or each mirror would race to
  // overwrite the clipboard. A refused write (insecure context, no user
  // gesture) is dropped — the terminal must not break over a clipboard.
  const clipboardProvider: IClipboardProvider = {
    readText: () => "",
    async writeText(_selection, text) {
      if (!document.hasFocus()) return;
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        // Clipboard access denied; nothing sensible to do.
      }
    },
  };

  // loadWebgl swaps the DOM renderer for the GPU one, which is what VS Code's
  // terminal runs on. It has to happen after open(): the addon needs the
  // element the terminal was opened into.
  //
  // Every failure path ends in the DOM renderer, which is xterm's default and
  // stays correct — it is the slow one, not the wrong one. loadAddon throws
  // where there is no WebGL2 context to be had (old devices, a blocklisted
  // driver, a browser with acceleration switched off), and a context can also
  // be taken away later: mobile browsers reclaim GPU memory from backgrounded
  // tabs, and a phone left on the terminal overnight comes back to a dead
  // context. onContextLoss is the only warning of that, and an addon disposed
  // there hands rendering back rather than leaving a terminal that has stopped
  // painting.
  function loadWebgl(t: Terminal) {
    try {
      const addon = new WebglAddon();
      // Disposing here hands rendering back to the DOM renderer, which picks
      // the buffer up as it stands.
      addon.onContextLoss(() => addon.dispose());
      t.loadAddon(addon);
    } catch {
      // No WebGL2 context to be had. The DOM renderer is already in place.
    }
  }

  // Awaits the symbol font before building the terminal. xterm measures each
  // character once and caches the width it works letter-spacing out from, so a
  // symbol drawn before the font lands keeps the fallback's width until
  // something clears that cache. The wait is bounded and, after the first
  // visit, served from cache — see utils/fonts.ts.
  async function open(el: HTMLElement) {
    await loadSymbolFont(ui.terminalFontSize);
    if (disposed) return; // unmounted while the font was in flight

    const t = new Terminal({
      scrollback: 5000,
      cursorBlink: true,
      fontFamily,
      // Read after the await, so a size changed while the font was in flight is
      // the one the terminal opens at — the watcher below has nothing to apply
      // it to until then.
      fontSize: ui.terminalFontSize,
      theme,
      // Required for `unicode.activeVersion` below — xterm gates the whole
      // unicode handle behind this flag.
      allowProposedApi: true,
    });
    fit = new FitAddon();
    t.loadAddon(fit);
    t.loadAddon(new WebLinksAddon());
    t.loadAddon(new ClipboardAddon(undefined, clipboardProvider));
    // Wide-character widths (issue #27) — see utils/unicode.ts for why the
    // built-in table is not the one we want.
    applyUnicodeVersion(t);
    t.open(el);
    loadWebgl(t);
    fit.fit();

    t.onData((d) => {
      send(applyModifiers(d, mods.value));
      clearMods();
    });

    t.attachCustomKeyEventHandler(handleKeyEvent);

    observer = new ResizeObserver(() => doFit());
    observer.observe(el);

    hostEl = el;
    // Capture, and stopped there (issue #64): xterm binds touch scrolling of its
    // own to the .xterm element below us, and its cancel() does not stop
    // propagation, so both scrollers ran on every move. They settle on different
    // clocks — ours moves ydisp synchronously, xterm's moves the viewport's
    // scrollTop and applies a rounded line delta from the scroll event the
    // browser dispatches later, while xterm's rAF sync writes scrollTop back
    // from ydisp in between. Whichever landed first decided whether a swipe
    // scrolled once, twice, or (when the late delta cancelled ours) not at all.
    // Taking the gesture in the capture phase leaves exactly one scroller.
    //
    // Every touchstart and touchmove is withheld, not only the ones we act on:
    // xterm tracks the finger from one event to the next, so letting a single
    // move through after swallowing its predecessors would hand it a stale
    // position and a jump the size of the whole drag. Only touchmove is
    // cancelled, so a tap still reaches xterm as the click that focuses the
    // terminal and drives selection.
    //
    // Non-passive: onTouchMove must be able to cancel the browser's own gesture.
    const ownGesture = { passive: false, capture: true };
    el.addEventListener("touchstart", onTouchStart, ownGesture);
    el.addEventListener("touchmove", onTouchMove, ownGesture);

    // The gesture itself — see onPointerDown for why it cannot be the touch
    // events above.
    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("pointermove", onPointerMove);
    el.addEventListener("pointerup", onPointerUp);
    el.addEventListener("pointercancel", onPointerCancel);
    el.addEventListener("contextmenu", onContextMenu, true);

    // The other half of "one scroller at a time" (issue #64). Blocking xterm's
    // touch handling is not enough on its own: xterm also writes
    // .xterm-viewport's scrollTop from ydisp on an animation frame, and reads
    // it back on the scroll event the browser dispatches afterwards, turning it
    // into a line delta of its own. It may skip exactly one such event, so the
    // round trip only balances while writes and events alternate. A busy frame
    // or a write landing mid-gesture breaks that, and the delta then computed
    // from a scrollTop we have since scrolled past drags the buffer back where
    // it came from — the leftover "one line per swipe, then fine again".
    // While the finger or its momentum owns the terminal we are the only thing
    // that may move the buffer, so the event never reaches xterm. Capture
    // reaches it despite scroll not bubbling: the capture phase walks the
    // ancestors of the target either way.
    el.addEventListener("scroll", onViewportScroll, true);

    // Capture phase on the host: xterm binds its own composition and input
    // handlers directly to the helper textarea, and a capture listener on an
    // ancestor runs before any listener on the target, which is the only way to
    // withhold an event from it.
    el.addEventListener("compositionstart", onCompositionStart, true);
    el.addEventListener("compositionend", onCompositionEnd, true);
    el.addEventListener("input", gateCompositionInput, true);

    // Clipboard, same capture-phase reasoning: xterm binds `paste` to both the
    // textarea and its own container, and we must take the event before it.
    el.addEventListener("paste", onPaste, true);
    el.addEventListener("beforeinput", onBeforeInput, true);
    el.addEventListener("input", onPasteInput, true);

    // Copy-on-select. Never cancelled: xterm owns the mouse selection itself,
    // and all we do is read the result of it. Capture phase, though, because a
    // selection inside a program that asked for mouse tracking — vim, htop —
    // is made by holding the force-selection modifier, and xterm answers that
    // one by stopping the mousedown from propagating. In the bubble phase we
    // would never see it, and exactly those drags would fail to copy.
    el.addEventListener("mousedown", onSelectionMouseDown, true);
    document.addEventListener("mouseup", onSelectionMouseUp);

    registerKeyboardProtocol(t);
    term.value = t;
  }

  // A size picked in Settings applies to the terminal that is already open —
  // nobody wants to reopen a session to see whether the size they chose is the
  // readable one. xterm re-measures the cell
  // when the option changes, so the fit afterwards is what turns the new cell
  // into a column count the PTY is told about.
  watch(
    () => ui.terminalFontSize,
    (size) => {
      if (!term.value) return;
      term.value.options.fontSize = size;
      doFit();
    },
  );

  // handleKeyEvent runs before xterm's own key handling; returning false means
  // "not mine, and do not cancel it". That is the whole fix for Ctrl+V: xterm
  // would otherwise send ^V and preventDefault the keydown, and a cancelled
  // keydown never becomes a paste. Left uncancelled, the browser pastes into
  // the helper textarea exactly as it does for the context menu, and onPaste
  // picks it up.
  function handleKeyEvent(e: KeyboardEvent): boolean {
    // An IME keystroke is the keyboard talking to itself. Swallow it without
    // cancelling — the browser still needs it to drive the composition, but
    // xterm must not see it, or CompositionHelper.keydown starts diffing the
    // textarea behind our back.
    if (isImeKey(e)) {
      // Opening the sequence here also covers keyboards that report 229 but
      // never open a composition: the quiet period delivers their textarea,
      // which is the job xterm's diffing was doing badly.
      if (e.type === "keydown") {
        beginImeSequence();
        if (!imeComposing) armImeSettle();
      }
      return false;
    }
    if (shouldFlushIme(e, imeActive)) flushIme();
    // Shift+Enter, for programs that asked for it to be distinguishable. Not
    // handed to xterm.js, which would also send \r; cancelled so the keydown
    // does not go on to type into its helper textarea.
    const enter = encodeShiftEnter(e, keyboard);
    if (enter !== null) {
      e.preventDefault();
      send(enter);
      return false;
    }
    if (isCopyShortcut(e, applePlatform)) {
      // Swallowed whether or not anything was copied: Ctrl+Shift+C must never
      // reach the shell as ^C. preventDefault only when we did copy, so an
      // empty selection leaves the clipboard alone instead of clearing it.
      if (e.type === "keydown" && copySelection()) e.preventDefault();
      return false;
    }
    if (!isPasteShortcut(e, applePlatform)) return true;
    if (e.type === "keydown") armClipboardFallback();
    return false;
  }

  // copySelection puts the terminal's selection on the clipboard, reporting
  // whether there was anything to copy. Plain Ctrl+C never lands here — it
  // stays SIGINT — so copying is the selection itself (when copy-on-select is
  // on), Ctrl+Shift+C, Ctrl+Insert, or right-click.
  function copySelection(): boolean {
    const text = term.value?.getSelection() ?? "";
    if (!text) return false;
    // The async API needs a secure context, which a self-hosted deployment
    // reached over plain http on a LAN is not. Decide synchronously: an async
    // fallback would land outside the user gesture, where the legacy path is
    // itself refused.
    const clip = window.isSecureContext ? navigator.clipboard : null;
    if (clip?.writeText) {
      clip.writeText(text).catch(() => {
        // Permission denied: the selection stays selected, right-click works.
      });
    } else {
      legacyCopy(text);
    }
    return true;
  }

  // onSelectionMouseDown opens a selection drag. Left button only: the right
  // button opens the context menu (a copy path of its own, and one that must
  // not be pre-empted by a copy of the selection it is being opened on), and
  // the middle button is X11's paste.
  function onSelectionMouseDown(e: MouseEvent) {
    selecting = e.button === 0;
  }

  // onSelectionMouseUp copies what the drag selected, if the preference is on.
  //
  // Reading the selection here is safe despite xterm having a document-level
  // mouseup listener of its own, registered on mousedown and therefore after
  // ours: the selection model is written during mousemove, and for the clicks
  // that select without dragging — double-click for a word, triple for a line,
  // shift-click to extend — during mousedown. By the time any mouseup runs,
  // what getSelection() returns is final.
  //
  // Nothing is copied when the selection is empty, so the click that dismisses
  // a selection leaves the clipboard alone rather than clearing it.
  function onSelectionMouseUp() {
    if (!selecting) return;
    selecting = false;
    if (ui.copyOnSelect) copySelection();
  }

  // legacyCopy is the pre-Clipboard-API path, and the same trick xterm uses
  // for right-click copy: stage the text in the helper textarea, which already
  // holds focus, so the copy command has something to act on and the terminal
  // never visibly loses focus.
  function legacyCopy(text: string) {
    const ta = term.value?.textarea;
    if (!ta) return;
    ta.value = text;
    ta.select();
    try {
      document.execCommand("copy");
    } catch {
      // Nothing else to fall back to.
    }
    // Leave it as xterm expects to find it: empty, cursor collapsed.
    ta.value = "";
    ta.setSelectionRange(0, 0);
  }

  // armClipboardFallback covers browsers that do not turn the chord into a
  // paste event for a focused-but-hidden textarea. If nothing was delivered
  // shortly after the keystroke, read the clipboard through the async API
  // instead — still inside the user gesture, so the permission holds.
  function armClipboardFallback() {
    if (pasteFallbackTimer) clearTimeout(pasteFallbackTimer);
    const seen = pasteCount;
    pasteFallbackTimer = setTimeout(() => {
      pasteFallbackTimer = null;
      if (pasteCount !== seen) return; // the native paste arrived
      navigator.clipboard
        ?.readText()
        .then(deliverPaste)
        .catch(() => {
          // No clipboard permission (or no clipboard): nothing more to try.
        });
    }, pasteFallbackMs);
  }

  // onPaste takes over from xterm's own paste handler. Cancelling the event
  // keeps the text out of the helper textarea, which both spares us xterm's
  // trailing `input` event and stops the pasted text lingering there where the
  // next composition would read it back.
  function onPaste(e: ClipboardEvent) {
    e.preventDefault();
    e.stopPropagation();
    deliverPaste(e.clipboardData?.getData("text/plain") ?? "");
  }

  // onBeforeInput handles the mobile path: a paste offered by the keyboard's
  // clipboard menu can arrive as a plain editing command with no clipboard
  // event, and xterm forwards only `insertText`, so the text would be dropped.
  function onBeforeInput(e: InputEvent) {
    if (!isPasteInput(e.inputType)) return;
    const text = pastedText(e);
    // Some browsers withhold the text until the edit is applied; recover it
    // from the textarea in onPasteInput instead.
    beforeInputHandledPaste = text !== "" && e.cancelable;
    if (!beforeInputHandledPaste) return;
    e.preventDefault();
    e.stopPropagation();
    deliverPaste(text);
  }

  // onPasteInput is that recovery: the edit has landed, so the pasted text is
  // sitting in the helper textarea — which xterm otherwise keeps empty.
  function onPasteInput(e: Event) {
    if (!isPasteInput((e as InputEvent).inputType ?? "")) return;
    const handled = beforeInputHandledPaste;
    beforeInputHandledPaste = false;
    if (handled) return;
    e.stopPropagation();
    const ta = e.target as HTMLTextAreaElement | null;
    const text = pastedText(e as InputEvent) || ta?.value || "";
    if (ta) ta.value = "";
    deliverPaste(text);
  }

  // deliverPaste feeds clipboard text to the terminal through xterm's own
  // paste path, which normalises newlines to CR and applies bracketed-paste
  // framing when the foreground app asked for it.
  function deliverPaste(text: string) {
    if (!text) return;
    pasteCount++;
    // Leave the textarea empty, as xterm's own paste path does: it is the
    // buffer CompositionHelper reads a committed word out of, and Firefox's
    // right-click handler parks the current selection there.
    const ta = term.value?.textarea;
    if (ta) ta.value = "";
    term.value?.paste(text);
  }

  // beginImeSequence opens a sequence, or starts a fresh one when the last
  // word has already been delivered — a composition that begins after a flush
  // is the next word, not a correction of the last.
  function beginImeSequence() {
    if (imeActive && !imeDelivered) return;
    imeActive = true;
    imeDelivered = false;
    // Start from a known buffer so the value read at the end is this word and
    // nothing else. Normally that is empty — every sequence ends by clearing
    // it — but xterm's blur and right-click paths write there too, and with the
    // context experiment on it is the tail of what was already delivered.
    const ta = term.value?.textarea;
    if (ta && ta.value !== imeContext) {
      ta.value = imeContext;
      ta.setSelectionRange(imeContext.length, imeContext.length);
    }
  }

  function onCompositionStart() {
    if (imeResetting) return; // ours, from resetXtermComposition
    beginImeSequence();
    imeComposing = true;
    clearImeSettle(); // an open composition ends on its own; nothing to wait for
  }

  // onCompositionEnd is withheld from xterm: its _finalizeComposition would
  // send a slice of the textarea, and on a predictive keyboard this event
  // often marks an intermediate state ("hel" before the tapped "hello"), not
  // the finished word. What ends the word is quiet, so we wait for it.
  // The guard is our own dispatch flag, not e.isTrusted. The question here is
  // "did we send this", and isTrusted answers a different one: Chrome ends a
  // composition with an untrusted compositionend of its own in the path a
  // keyboard commits a glided word through. Treating that as ours left
  // imeComposing stuck on, so no settle was ever armed and the sequence never
  // finished — the word escaped through xterm's own path, and everything the
  // keyboard committed after it, the trailing space included, stayed in the
  // helper textarea for good (issue #82).
  function onCompositionEnd(e: Event) {
    if (imeResetting) return;
    e.stopPropagation();
    imeComposing = false;
    armImeSettle();
  }

  // gateCompositionInput withholds composition input from xterm without
  // preventDefault: the textarea must still apply every edit, because its value
  // is what we deliver once the sequence settles. While a composition is open
  // there is nothing to wait for — the keyboard tells us when it ends — but
  // once it has ended, further edits are the keyboard revising its own commit,
  // and each one restarts the quiet period.
  function gateCompositionInput(e: Event) {
    const inputType = (e as InputEvent).inputType ?? "";
    const gated = isCompositionArtifact(imeActive, inputType);
    if (!gated) return;
    e.stopPropagation();
    imeActive = true;
    if (!imeComposing) armImeSettle();
  }

  function clearImeSettle() {
    if (imeSettleTimer) {
      clearTimeout(imeSettleTimer);
      imeSettleTimer = null;
    }
  }

  function armImeSettle() {
    clearImeSettle();
    imeSettleTimer = setTimeout(settleIme, imeSettleMs);
  }

  // takeImeText empties the helper textarea and returns what was in it.
  // An edit the keyboard made to the buffer: how much of what we already sent it
  // took back, and what it put there instead.
  interface ImeEdit {
    erase: number;
    insert: string;
  }

  // commonPrefix is how much of two strings matches from the start — the part a
  // correction left alone.
  function commonPrefix(a: string, b: string): number {
    const max = Math.min(a.length, b.length);
    let i = 0;
    while (i < max && a[i] === b[i]) i++;
    return i;
  }

  function takeImeText(): ImeEdit {
    const ta = term.value?.textarea;
    if (!ta) return { erase: 0, insert: "" };
    const text = ta.value;
    // Only what the keyboard added since the context was parked is new; the
    // context itself has already been sent once.
    // Not "what was appended": tapping a suggestion replaces the word that was
    // already sent — "Hallo wie" becomes "Hallo wir" — and treating that as an
    // append sent the whole buffer again, then compounded on the next tap.
    // What actually happened is an edit: the tail after the common prefix was
    // taken back, and something else was written in its place.
    const keep = commonPrefix(imeContext, text);
    const edit: ImeEdit = {
      erase: imeContext.length - keep,
      insert: text.slice(keep),
    };
    imeContext = text.slice(-imeContextMax);
    // Always leave it empty, whatever the context is. xterm reads this buffer
    // from a timer of its own the moment resetXtermComposition fires, and an
    // empty read is what makes it send nothing — see restoreImeContext for the
    // other half.
    ta.value = "";
    ta.setSelectionRange(0, 0);
    return edit;
  }

  // restoreImeContext puts the delivered tail back in front of the cursor, so
  // the keyboard can see what precedes the next word and prepend a space to it
  // itself — the whole of issue #82. Measured on a device: with "Hallo" parked
  // there, the next glided word arrives as " wir" rather than "wir".
  //
  // On a timer, and queued after resetXtermComposition, because xterm reads the
  // same buffer from a timer it queues there. Ours therefore runs second and
  // xterm still sees the empty buffer it needs to stay quiet. Restoring
  // synchronously instead put the context in front of that read, and xterm
  // delivered it as terminal input: three glided words reached the pty as
  // "hellohello wolfhello wolf rennthello wolf rennt".
  function restoreImeContext() {
    clearImeRestore();
    imeRestoreTimer = setTimeout(() => {
      imeRestoreTimer = null;
      if (!imeContext || imeActive) return; // a new word owns the buffer already
      const ta = term.value?.textarea;
      if (!ta || ta.value !== "") return; // something else is using it
      ta.value = imeContext;
      ta.setSelectionRange(imeContext.length, imeContext.length);
    }, 0);
  }

  function clearImeRestore() {
    if (imeRestoreTimer) {
      clearTimeout(imeRestoreTimer);
      imeRestoreTimer = null;
    }
  }

  // flushIme delivers the staged word because a real key arrived. The sequence
  // stays open: the browser still has the composition's own commit events to
  // emit, and those must be swallowed rather than delivered a second time.
  //
  // Emptying the textarea here is also what makes the key safe to hand on to
  // xterm: its helper finalizes any composition it still believes is open by
  // sending a slice of that textarea, which is now empty — and send() drops
  // empty writes. So Enter delivers the word, then the carriage return.
  function flushIme() {
    clearImeRestore();
    clearImeSettle();
    imeDelivered = true;
    armImeSettle();
    deliverIme(takeImeText());
    // A real key ends the thought as well as the word — Enter runs the command,
    // an arrow moves away from it. Whatever the keyboard writes next is not a
    // continuation, so it gets no context to prepend a space to.
    //
    // Cleared after the edit is taken, not before: the edit is measured against
    // the context, and clearing first would have made the whole buffer look
    // new and sent the already-delivered part a second time.
    imeContext = "";
  }

  // settleIme ends a sequence that has gone quiet, delivering the word unless
  // a real key already flushed it.
  function settleIme() {
    imeSettleTimer = null;
    if (!imeActive) return;
    const text = takeImeText();
    const delivered = imeDelivered;
    imeActive = false;
    imeComposing = false;
    imeDelivered = false;
    resetXtermComposition();
    if (!delivered) deliverIme(text);
    restoreImeContext();
  }

  // deliverIme applies the keyboard's edit: take back what it withdrew, then
  // send what it wrote, the way typed text is sent — so the key bar's armed
  // modifiers still apply to a one-character commit.
  function deliverIme(edit: ImeEdit) {
    if (!edit.erase && !edit.insert) return;
    // The erase goes out raw: it is not something the user typed, so the armed
    // modifiers have no business being applied to it.
    if (edit.erase > 0) send(eraseChar.repeat(edit.erase));
    if (edit.insert) send(applyModifiers(edit.insert, mods.value));
    clearMods();
  }

  // resetXtermComposition hands xterm a finished composition over the textarea
  // we just emptied. It clears isComposing, releases the key path its helper
  // holds open, and hides the composition overlay — while its own finalize
  // reads an empty string and so cannot deliver the word again.
  function resetXtermComposition() {
    imeResetting = true;
    try {
      term.value?.textarea?.dispatchEvent(
        new CompositionEvent("compositionend", { data: "" }),
      );
    } finally {
      // dispatchEvent is synchronous, so the flag covers exactly this event and
      // nothing else — which is the whole reason it can replace isTrusted.
      imeResetting = false;
    }
  }

  // onViewportScroll withholds a viewport scroll event from xterm for as long
  // as the gesture owns the terminal — see the listener registration in open().
  // Outside a gesture the event is xterm's own business: it is what turns a
  // dragged scrollbar into a buffer scroll on a desktop.
  function onViewportScroll(e: Event) {
    if (touching || momentumFrame !== null) e.stopPropagation();
  }

  // rowHeight measures the rendered row pitch. .xterm-screen is sized to
  // exactly rows × rowHeight, unlike the host element, which keeps the few
  // leftover pixels FitAddon could not fill — using the host would make the
  // backlog lag behind the finger.
  function rowHeight(): number {
    const t = term.value;
    if (!t) return 0;
    const screen = t.element?.querySelector<HTMLElement>(".xterm-screen");
    const height = screen?.clientHeight || hostEl?.clientHeight || 0;
    const rows = t.rows || 24;
    return height > 0 ? height / rows : 0;
  }

  // scrollPixels scrolls by a pixel delta (positive = content moves up, i.e.
  // toward newer output), carrying the sub-line remainder across calls. Returns
  // false when the backlog is already at the requested end, so momentum stops
  // instead of spinning against the top or bottom of the scrollback.
  function scrollPixels(dy: number): boolean {
    const t = term.value;
    const pitch = rowHeight();
    if (!t || pitch <= 0) return false;
    touchAccum += dy;
    const lines = Math.trunc(touchAccum / pitch);
    if (lines === 0) return true;
    touchAccum -= lines * pitch;
    const before = t.buffer.active.viewportY;
    t.scrollLines(lines);
    if (t.buffer.active.viewportY !== before) return true;
    // At an edge: drop the remainder so reversing direction responds instantly.
    touchAccum = 0;
    return false;
  }

  // scrollBy sends a drag wherever the terminal's current state says it belongs
  // — the same fork a desktop makes on a mouse wheel, which is the behaviour to
  // match: a shell scrolls its backlog, and a program drawing its own screen
  // gets told to scroll instead. Without the second half, a TUI on a phone
  // simply does not react to being scrolled, because the alternate screen has
  // no scrollback for us to move.
  //
  // Returns false when the scroll went nowhere, which is what stops momentum
  // spinning against the end of a backlog.
  function scrollBy(dy: number): boolean {
    const t = term.value;
    if (!t) return false;
    const target = scrollTargetFor(
      t.buffer.active.type,
      t.modes.mouseTrackingMode as MouseTracking,
    );
    if (target === "backlog") return scrollPixels(dy);
    sendWheel(dy);
    // A program is free to ignore the scroll, and there is no way to ask
    // whether it did, so a flick coasts its full decay rather than stopping on
    // a signal we cannot read.
    return true;
  }

  // sendWheel hands the drag to xterm as a wheel event, which is the road the
  // desktop already takes. xterm turns it into a mouse report for a program
  // that asked for mouse tracking, or into cursor keys for one on the alternate
  // screen — respecting application-cursor mode, the active mouse protocol, and
  // its own sub-line accumulator. Encoding it here instead would mean a second
  // copy of all three, free to drift from the one the wheel uses.
  //
  // Pixel delta and the finger's position: xterm reads the coordinates to fill
  // in the row and column a mouse report carries.
  function sendWheel(dy: number) {
    term.value?.element?.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: dy,
        deltaMode: 0, // pixels; xterm keeps the sub-line remainder itself
        clientX: touchLastX,
        clientY: touchLastY,
        bubbles: true,
        cancelable: true,
      }),
    );
  }

  function stopMomentum() {
    if (momentumFrame !== null) {
      cancelAnimationFrame(momentumFrame);
      momentumFrame = null;
    }
    velocity = 0;
  }

  // startMomentum continues a flick with exponential decay, so the full history
  // is reachable in a few gestures rather than dozens of short drags.
  function startMomentum() {
    if (Math.abs(velocity) < momentumMinVelocity) return;
    let last = performance.now();
    const step = (now: number) => {
      momentumFrame = null;
      // Clamp dt so a backgrounded tab does not resume with a huge jump.
      const dt = Math.min(now - last, 32);
      last = now;
      if (!scrollBy(velocity * dt)) {
        velocity = 0;
        return;
      }
      velocity *= Math.pow(momentumDecay, dt / 16.67);
      if (Math.abs(velocity) < momentumMinVelocity) {
        velocity = 0;
        return;
      }
      momentumFrame = requestAnimationFrame(step);
    };
    momentumFrame = requestAnimationFrame(step);
  }

  // The gesture runs on pointer events rather than touch events, because of the
  // way xterm renders (issue #64). A touch event is delivered to whatever was
  // under the finger when it landed, for the whole gesture — and xterm's DOM
  // renderer rebuilds a row's children every time it draws it:
  //
  //   rowElement.replaceChildren(...rowFactory.createRow(...))
  //
  // Scrolling draws rows. So a finger that came down on a character is holding
  // a <span> that the first scrolled line deletes, and every event after that
  // is delivered to it while it hangs detached from the document, where neither
  // our listener nor xterm's can see it. The view follows the finger for a few
  // pixels and then stops dead. A finger that came down on empty space — the
  // row itself, or past the end of the text — holds an element that survives,
  // and that swipe tracks the finger the whole way. Which of the two you get is
  // decided by where the finger landed, which is why one session gave both.
  //
  // setPointerCapture takes that decision away from the DOM: every later event
  // for this pointer is delivered to the host element, whatever becomes of what
  // was underneath it.
  // screenRect is the box the cells are laid out in. The host element would
  // include the padding around them, and the cell maths needs exactly the grid.
  function screenRect(): DOMRect | null {
    return (
      term.value?.element?.querySelector(".xterm-screen")?.getBoundingClientRect() ?? null
    );
  }

  // touchCell is the buffer cell under the finger's latest position.
  function touchCell(): Cell | null {
    const t = term.value;
    const r = screenRect();
    if (!t || !r) return null;
    const c = cellAt(touchLastX, touchLastY, r, t.cols, t.rows);
    return { col: c.col, row: c.row + t.buffer.active.viewportY };
  }

  function updateTouchSelection() {
    const t = term.value;
    const head = touchCell();
    if (!t || !head) return;
    const span = selectionSpan(selAnchor, head, t.cols);
    t.select(span.col, span.row, span.length);
  }

  function clearHold() {
    if (holdTimer !== null) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
  }

  // beginTouchSelect runs when the finger has rested long enough. The browser
  // may be about to show its own long-press menu at the same moment (see
  // onContextMenu), so everything the scroll gesture holds is let go of first.
  function beginTouchSelect() {
    holdTimer = null;
    const anchor = touching ? touchCell() : null;
    if (!anchor) return;
    stopMomentum();
    touchSelecting = true;
    selAnchor = anchor;
    updateTouchSelection();
    edgeScroll(performance.now(), 0);
  }

  // edgeScroll is the loop that runs for as long as a selection is held: a
  // finger in the band at the top or bottom scrolls the backlog and the head of
  // the selection follows the finger across what scrolls past. Scrollback only:
  // a program that owns the screen (alternate buffer) has nothing to scroll.
  function edgeScroll(now: number, carry: number) {
    edgeFrame = null;
    if (!touchSelecting) return;
    const t = term.value;
    const r = screenRect();
    let rest = carry;
    if (t && r) {
      const dt = Math.min(now - (lastEdgeAt || now), 50);
      const speed = edgeScrollSpeed(touchLastY, r);
      if (speed !== 0) {
        rest += (speed * dt) / 1000;
        const whole = Math.trunc(rest);
        rest -= whole;
        if (whole !== 0) t.scrollLines(whole);
        updateTouchSelection();
      } else {
        rest = 0;
      }
    }
    lastEdgeAt = now;
    edgeFrame = requestAnimationFrame((n) => edgeScroll(n, rest));
  }
  let lastEdgeAt = 0;

  function endTouchSelect(copy: boolean) {
    clearHold();
    if (edgeFrame !== null) {
      cancelAnimationFrame(edgeFrame);
      edgeFrame = null;
    }
    lastEdgeAt = 0;
    if (!touchSelecting) return;
    touchSelecting = false;
    // The release is the user gesture iOS wants for a clipboard write.
    if (copy && ui.copyOnSelect) copySelection();
  }

  // A long press raises `contextmenu` on touch devices, which would put the
  // browser's menu on top of the selection being made.
  function onContextMenu(e: Event) {
    if (touching || touchSelecting) e.preventDefault();
  }

  function onPointerDown(e: PointerEvent) {
    if (e.pointerType === "mouse") return; // desktop selection stays xterm's
    stopMomentum();
    // A second finger is not a new gesture: a palm or the base of a thumb
    // landing mid-swipe must not take it over, or end it.
    if (pointerId !== null) return;
    pointerId = e.pointerId;
    try {
      hostEl?.setPointerCapture(e.pointerId);
    } catch {
      // Refused: the gesture still works for as long as what is under the
      // finger lives, which is all it ever did before.
    }
    touchLastY = e.clientY;
    touchLastX = e.clientX;
    touchAccum = 0;
    velocity = 0;
    lastMoveAt = e.timeStamp;
    touching = true;
    holdX = e.clientX;
    holdY = e.clientY;
    clearHold();
    holdTimer = setTimeout(beginTouchSelect, HOLD_MS);
  }

  function onPointerMove(e: PointerEvent) {
    if (e.pointerType === "mouse" || e.pointerId !== pointerId) return;
    if (!touching) return;
    if (touchSelecting) {
      touchLastX = e.clientX;
      touchLastY = e.clientY;
      updateTouchSelection();
      return;
    }
    if (
      holdTimer !== null &&
      Math.hypot(e.clientX - holdX, e.clientY - holdY) > HOLD_SLOP_PX
    ) {
      clearHold();
    }
    const dy = touchLastY - e.clientY;
    touchLastY = e.clientY;
    touchLastX = e.clientX;
    const dt = e.timeStamp - lastMoveAt;
    lastMoveAt = e.timeStamp;
    // Weighted toward the latest sample so the flick matches the finger's
    // speed at release, but smoothed enough to ignore jittery events.
    if (dt > 0) velocity = 0.7 * (dy / dt) + 0.3 * velocity;
    scrollBy(dy);
  }

  function onPointerUp(e: PointerEvent) {
    if (e.pointerType === "mouse") return;
    if (e.pointerId !== pointerId) return;
    pointerId = null;
    if (!touching) return;
    touching = false;
    if (touchSelecting) {
      endTouchSelect(true);
      return;
    }
    clearHold();
    if (e.timeStamp - lastMoveAt > flickMaxIdleMs) velocity = 0;
    startMomentum();
  }

  function onPointerCancel(e: PointerEvent) {
    if (e.pointerType === "mouse") return;
    if (e.pointerId !== pointerId) return;
    pointerId = null;
    touching = false;
    endTouchSelect(false);
    stopMomentum();
  }

  // The touch listeners drive nothing now. They are what keeps xterm's own
  // touch scrolling out of the gesture (see open()) and what stops the browser
  // turning leftover travel into a pull-to-refresh at the ends of the backlog.
  // They see only the events whose target is still in the document — but the
  // ones that die detached are invisible to xterm as well, so nothing gets
  // through unblocked.
  function onTouchStart(e: TouchEvent) {
    e.stopPropagation();
  }

  function onTouchMove(e: TouchEvent) {
    e.stopPropagation();
    if (e.cancelable) e.preventDefault();
  }

  // Two sizes: this window's and the session's — see utils/sharedSize.ts.
  const size = createSharedSize({
    capacity: () => fit?.proposeDimensions(),
    draw: ({ cols, rows }) => {
      const t = term.value;
      if (t && (t.cols !== cols || t.rows !== rows)) t.resize(cols, rows);
    },
    report: ({ cols, rows }) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(encodeResize(cols, rows));
    },
  });

  function doFit() {
    if (!term.value) return;
    try {
      size.fit();
    } catch {
      // The renderer is not measurable yet; the next resize tries again.
    }
  }

  function connect(id: string) {
    sessionId = id;
    openSocket();
  }

  function openSocket() {
    if (disposed) return;
    // A reconnect does not announce itself: "connecting" would replace the
    // overlay the user is already reading.
    if (status.value !== "disconnected") status.value = "connecting";
    ws = new WebSocket(sessionWsURL(sessionId));
    ws.binaryType = "arraybuffer";

    ws.onopen = () => {
      status.value = "connected";
      reconnectAttempts = 0;
      // Push our current geometry so the PTY matches the viewport.
      doFit();
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") {
        handleControl(ev.data);
      } else {
        term.value?.write(new Uint8Array(ev.data as ArrayBuffer));
      }
    };
    ws.onclose = (ev) => scheduleReconnect(ev.code);
    ws.onerror = () => {
      // onclose fires after onerror; let scheduleReconnect there handle it.
      ws?.close();
    };
  }

  // scheduleReconnect applies the policy in utils/reconnect.ts: backoff for a
  // connection that dropped under a live session, and nothing at all for one
  // the server says is gone — that one is reconnected by the attached frame a
  // restart pushes, or by TerminalPage when the polled list says the session is
  // running again.
  function scheduleReconnect(code?: number) {
    ws = null;
    if (disposed) return;

    const plan = planReconnect(status.value, code, reconnectAttempts);
    status.value = plan.status;
    if (plan.delayMs === null) return;
    reconnectAttempts++;
    reconnectTimer = setTimeout(openSocket, plan.delayMs);
  }

  function handleControl(data: string) {
    const msg = parseControl(data);
    if (!msg) return;
    switch (msg.type) {
      case "attached":
        // Clear before the ring-buffer replay so it renders from a clean slate.
        term.value?.reset();
        resetKeyboardProtocol(keyboard);
        // Also after a restart, where the new session has not heard it yet.
        size.attached();
        // A second attach on a live connection is a restart: the session ended,
        // someone — not necessarily this browser — started it again, and the
        // server moved us to the new shell. Saying so here is what takes the
        // "session ended" banner down everywhere, rather than only in the tab
        // whose button was clicked.
        status.value = "connected";
        break;
      case "size":
        // Behind the output already queued, which was drawn for the old size:
        // resize() would otherwise overtake it.
        term.value?.write("", () => size.received(msg));
        break;
      case "exit":
        status.value = "exited";
        break;
      case "error":
        term.value?.write(`\r\n\x1b[31m[sessile] ${msg.message}\x1b[0m\r\n`);
        break;
    }
  }

  function dispose() {
    disposed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    stopMomentum();
    endTouchSelect(false);
    clearImeSettle();
    if (pasteFallbackTimer) {
      clearTimeout(pasteFallbackTimer);
      pasteFallbackTimer = null;
    }
    observer?.disconnect();
    observer = null;
    if (hostEl) {
      // Capture flag included: it is part of what identifies the listener.
      hostEl.removeEventListener("touchstart", onTouchStart, true);
      hostEl.removeEventListener("touchmove", onTouchMove, true);
      hostEl.removeEventListener("pointerdown", onPointerDown);
      hostEl.removeEventListener("pointermove", onPointerMove);
      hostEl.removeEventListener("pointerup", onPointerUp);
      hostEl.removeEventListener("pointercancel", onPointerCancel);
      hostEl.removeEventListener("contextmenu", onContextMenu, true);
      hostEl.removeEventListener("scroll", onViewportScroll, true);
      hostEl.removeEventListener("compositionstart", onCompositionStart, true);
      hostEl.removeEventListener("compositionend", onCompositionEnd, true);
      hostEl.removeEventListener("input", gateCompositionInput, true);
      hostEl.removeEventListener("paste", onPaste, true);
      hostEl.removeEventListener("beforeinput", onBeforeInput, true);
      hostEl.removeEventListener("input", onPasteInput, true);
      hostEl.removeEventListener("mousedown", onSelectionMouseDown, true);
      hostEl = null;
    }
    // Not on the host: this one is the document's, and outlives the element.
    document.removeEventListener("mouseup", onSelectionMouseUp);
    if (ws) {
      ws.onclose = null;
      ws.onerror = null;
      ws.onmessage = null;
      ws.close();
      ws = null;
    }
    term.value?.dispose();
    term.value = null;
    fit = null;
  }

  return {
    status,
    term,
    mods,
    open,
    connect,
    dispose,
    toggleMod,
    pressSpecial,
    focus,
    fit: doFit,
  };
}
