package session

import (
	"bytes"
	"strings"
	"testing"
)

func TestRingBuffer(t *testing.T) {
	tests := []struct {
		name   string
		max    int
		writes [][]byte
		want   []byte
	}{
		{
			name:   "under capacity",
			max:    16,
			writes: [][]byte{[]byte("abc"), []byte("def")},
			want:   []byte("abcdef"),
		},
		{
			name:   "exact capacity",
			max:    6,
			writes: [][]byte{[]byte("abc"), []byte("def")},
			want:   []byte("abcdef"),
		},
		{
			name:   "overflow drops oldest",
			max:    4,
			writes: [][]byte{[]byte("abc"), []byte("def")},
			want:   []byte("cdef"),
		},
		{
			name:   "single write larger than capacity keeps tail",
			max:    4,
			writes: [][]byte{[]byte("abcdefgh")},
			want:   []byte("efgh"),
		},
		{
			name:   "boundary: fill then one more",
			max:    3,
			writes: [][]byte{[]byte("abc"), []byte("d")},
			want:   []byte("bcd"),
		},
		{
			name:   "many small writes",
			max:    3,
			writes: [][]byte{[]byte("a"), []byte("b"), []byte("c"), []byte("d"), []byte("e")},
			want:   []byte("cde"),
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			rb := NewRingBuffer(tc.max)
			for _, w := range tc.writes {
				n, err := rb.Write(w)
				if err != nil {
					t.Fatalf("Write(%q) error: %v", w, err)
				}
				if n != len(w) {
					t.Fatalf("Write(%q) = %d, want %d", w, n, len(w))
				}
			}
			if got := rb.Snapshot(); !bytes.Equal(got, tc.want) {
				t.Fatalf("Snapshot() = %q, want %q", got, tc.want)
			}
			if rb.Len() != len(tc.want) {
				t.Fatalf("Len() = %d, want %d", rb.Len(), len(tc.want))
			}
		})
	}
}

func TestRingBufferSnapshotIsCopy(t *testing.T) {
	rb := NewRingBuffer(8)
	rb.Write([]byte("hello"))
	snap := rb.Snapshot()
	snap[0] = 'H'
	if got := rb.Snapshot(); !bytes.Equal(got, []byte("hello")) {
		t.Fatalf("mutating a snapshot leaked into the buffer: %q", got)
	}
}

// A full-screen program that ran longer than the buffer is long: its switch to
// the alternate screen is gone, its drawing and its switch back are not.
func TestSnapshotPutsTheAlternateScreenBack(t *testing.T) {
	const enter, leave = "\x1b[?1049h", "\x1b[?1049l"
	frames := strings.Repeat("\x1b[Hframe\r\n", 20)

	rb := NewRingBuffer(64)
	_, _ = rb.Write([]byte("$ htop\r\n" + enter))
	_, _ = rb.Write([]byte(frames))
	_, _ = rb.Write([]byte(leave + "$ exit\r\n"))

	snap := string(rb.Snapshot())
	if !strings.HasPrefix(snap, enter) || !strings.HasSuffix(snap, leave+"$ exit\r\n") {
		t.Fatalf("Snapshot() = %q, want it to open on the alternate screen", snap)
	}

	// A restart loads that into a fresh buffer of the same size and adds to it,
	// which drops the restored switch again.
	next := NewRingBuffer(64)
	_, _ = next.Write([]byte(snap))
	_, _ = next.Write([]byte("-- restored --"))
	if got := string(next.Snapshot()); !strings.HasPrefix(got, enter) {
		t.Errorf("after a reload Snapshot() = %q", got)
	}

	// Once the switch back has been dropped too, nothing is put in front.
	_, _ = rb.Write([]byte(strings.Repeat("x", 100)))
	if got := string(rb.Snapshot()); strings.Contains(got, enter) {
		t.Errorf("on the normal screen Snapshot() = %q", got)
	}
}

// Wherever the drop falls inside a switch, no half of it is left at the front.
func TestSnapshotNeverStartsInsideASequence(t *testing.T) {
	const enter, rest = "\x1b[?1049h", "0123456789"
	for keep := 1; keep < len(enter); keep++ {
		rb := NewRingBuffer(keep + len(rest))
		_, _ = rb.Write([]byte(enter))
		_, _ = rb.Write([]byte(rest))
		if got := string(rb.Snapshot()); got != enter+rest {
			t.Errorf("keep %d: Snapshot() = %q, want %q", keep, got, enter+rest)
		}
	}
}

func TestResetLeavesTheAlternateScreen(t *testing.T) {
	rb := NewRingBuffer(8)
	_, _ = rb.Write([]byte("\x1b[?1049h\x1bc"))
	_, _ = rb.Write([]byte("01234567"))
	if got := string(rb.Snapshot()); got != "01234567" {
		t.Errorf("Snapshot() = %q", got)
	}
}
