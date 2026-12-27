package session

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

// sizeRecorder is a Backend that only remembers the sizes it was given.
type sizeRecorder struct {
	Backend
	mu    sync.Mutex
	sizes []string
}

func (r *sizeRecorder) Resize(rows, cols uint16) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.sizes = append(r.sizes, fmt.Sprintf("%dx%d", rows, cols))
	return nil
}

func (r *sizeRecorder) recorded() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.sizes...)
}

func TestTruncatedReplayForcesARedraw(t *testing.T) {
	for _, tc := range []struct {
		name   string
		output string
		want   []string
	}{
		{"whole output replayed", "short", nil},
		{"only the tail replayed", "far more than sixteen bytes", []string{"29x100", "30x100"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			backend := &sizeRecorder{}
			s := &Session{
				Status: StatusRunning, Rows: 30, Cols: 100,
				backend: backend, buffer: NewRingBuffer(16),
				clients: map[Client]clientGeom{},
			}
			s.broadcast([]byte(tc.output))
			c := &recordingClient{id: "back again"}
			s.attach(c)
			// Twice, as a browser does: on open and again on "attached".
			for range 2 {
				if err := s.resize(c, 30, 100); err != nil {
					t.Fatalf("resize: %v", err)
				}
			}
			time.Sleep(3 * redrawPause)
			if got := backend.recorded(); fmt.Sprint(got) != fmt.Sprint(tc.want) {
				t.Errorf("PTY sizes = %v, want %v", got, tc.want)
			}
		})
	}
}
