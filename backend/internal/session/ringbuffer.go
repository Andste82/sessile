package session

import "sync"

// RingBuffer is a fixed-capacity byte buffer that retains the most recent
// bytes written to it, dropping the oldest on overflow. It backs per-session
// scrollback replay (PROJECT_PLAN.md §3): raw PTY output is appended here and
// replayed verbatim to newly-attached clients — no terminal emulation.
//
// It is safe for concurrent use.
type RingBuffer struct {
	mu  sync.Mutex
	buf []byte
	max int
	// truncated: something has been dropped, so a snapshot no longer starts
	// where the output did.
	truncated bool
	// dropped has read everything that was dropped, so it knows which screen
	// the terminal was on where the retained bytes begin.
	dropped modeScanner
}

// maxSequenceTail bounds how far a drop reaches to end on a whole sequence.
const maxSequenceTail = maxParams + 8

// NewRingBuffer returns a buffer retaining at most max bytes. max must be > 0.
func NewRingBuffer(max int) *RingBuffer {
	if max <= 0 {
		max = 1
	}
	return &RingBuffer{max: max, buf: make([]byte, 0, min(max, 64<<10))}
}

// Write appends p, dropping the oldest bytes if the total would exceed max.
// It never returns an error and always reports len(p) written, matching
// io.Writer semantics closely enough for a fan-out sink.
func (r *RingBuffer) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	n := len(p)
	// If the incoming chunk alone exceeds capacity, keep only its tail.
	if len(p) >= r.max {
		if cut := len(p) - r.max; cut > 0 || len(r.buf) > 0 {
			r.truncated = true
			r.dropped.scan(r.buf)
			r.dropped.scan(p[:cut])
			p = p[cut:]
			r.buf = append(r.buf[:0], p[r.finishSequence(p):]...)
		} else {
			r.buf = append(r.buf[:0], p...)
		}
		return n, nil
	}

	// Drop just enough of the oldest bytes to make room for p.
	if len(r.buf)+len(p) > r.max {
		drop := len(r.buf) + len(p) - r.max
		r.truncated = true
		r.dropped.scan(r.buf[:drop])
		drop += r.finishSequence(r.buf[drop:])
		r.buf = append(r.buf[:0], r.buf[drop:]...)
	}
	r.buf = append(r.buf, p...)
	return n, nil
}

// finishSequence reports how many further bytes of rest belong to an escape or
// control sequence the drop has cut in two, so that no half of one is left at
// the front. String payloads are not followed: they have no useful bound.
func (r *RingBuffer) finishSequence(rest []byte) int {
	n := 0
	for n < len(rest) && n < maxSequenceTail &&
		(r.dropped.st == vtEsc || r.dropped.st == vtCSI) {
		r.dropped.scan(rest[n : n+1])
		n++
	}
	return n
}

// Snapshot returns the retained output, oldest byte first. If the switch to the
// alternate screen has been dropped, it is put back in front: without it the
// rest of a full-screen program's drawing would be replayed into the history.
func (r *RingBuffer) Snapshot() []byte {
	alt, data := r.contents()
	if alt == "" {
		return data
	}
	return append(termModes{alt: alt}.preamble(), data...)
}

// contents returns a copy of the retained bytes and the alternate-screen mode
// in force where they begin, empty for the normal screen.
func (r *RingBuffer) contents() (alt string, data []byte) {
	r.mu.Lock()
	defer r.mu.Unlock()
	data = make([]byte, len(r.buf))
	copy(data, r.buf)
	return r.dropped.modes.alt, data
}

// Truncated reports whether output has ever been dropped to make room.
func (r *RingBuffer) Truncated() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.truncated
}

// Len returns the number of bytes currently retained.
func (r *RingBuffer) Len() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.buf)
}
