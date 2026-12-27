package session

import "time"

// JSON is the wire shape of a session (PROJECT_PLAN.md §6) — the single source
// of truth, mirrored in frontend/src/api/types.ts.
//
// It lives here rather than in internal/api because two packages serialise it:
// the REST handlers and the event channel in internal/ws (§5.1). api imports
// ws, so a shape owned by api could not be reached from either of the places
// that push it — the same import-cycle reason the control messages below are
// defined in this package.
type JSON struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	TargetType string `json:"targetType"`
	Directory  string `json:"directory"`
	Shell      string `json:"shell"`
	HostID     string `json:"hostId"`
	// HostDisplayName is the empty string for a local session (encoded as
	// `null` by omitempty would be wrong here — see the frontend Session
	// type, which models it as `string | null` only for hostId/hostDisplayName
	// together via target discrimination, not per-field nullability).
	HostDisplayName string `json:"hostDisplayName"`
	// Group is "" for a session the user filed under no group — the majority
	// case, and the one the UI renders exactly as it did before groups
	// existed (§4.11).
	Group        string `json:"group"`
	Status       string `json:"status"`
	PID          int    `json:"pid"`
	Created      string `json:"created"`
	LastActivity string `json:"lastActivity"`
	Rows         uint16 `json:"rows"`
	Cols         uint16 `json:"cols"`
	ClientCount  int    `json:"clientCount"`

	// Derived state (§4.7, §4.8). All three are "" for a stopped session,
	// where they could not be determined, and Command/Cwd are always "" for
	// an SSH session.
	Command string `json:"command"`
	Cwd     string `json:"cwd"`
	Title   string `json:"title"`

	// Env is the session's environment (issue #123), always an array. A
	// secret entry carries no value: ToJSON is the single place that
	// guarantees it, and every REST response and every event goes through it.
	Env        []EnvJSON `json:"env"`
	LoadDotenv bool      `json:"loadDotenv"`
}

// EnvJSON is one environment entry on the wire. Value is a pointer so an
// empty non-secret value ("") is still sent while a secret's is omitted
// altogether. IsSet is always true — an entry that exists has a value — and is
// there so the client can render a secret row without ever seeing the value.
type EnvJSON struct {
	Name      string  `json:"name"`
	Value     *string `json:"value,omitempty"`
	Secret    bool    `json:"secret"`
	IsSet     bool    `json:"isSet"`
	Inherited bool    `json:"inherited"`
}

// EnvToJSON converts env entries to their wire shape, never nil. The value of
// a secret entry is dropped here and nowhere else gets a second chance to
// leak it.
func EnvToJSON(env []EnvVar) []EnvJSON {
	out := make([]EnvJSON, 0, len(env))
	for _, e := range env {
		j := EnvJSON{Name: e.Name, Secret: e.Secret, IsSet: true, Inherited: e.Default}
		if !e.Secret {
			v := e.Value
			j.Value = &v
		}
		out = append(out, j)
	}
	return out
}

// ToJSON converts a session snapshot to its wire shape.
func ToJSON(i Info) JSON {
	return JSON{
		Env:             EnvToJSON(i.Env),
		LoadDotenv:      i.DotEnv,
		ID:              i.ID,
		Name:            i.Name,
		TargetType:      string(i.TargetType),
		Directory:       i.Directory,
		Shell:           i.Shell,
		HostID:          i.HostID,
		HostDisplayName: i.HostDisplayName,
		Group:           i.Group,
		Status:          string(i.Status),
		PID:             i.PID,
		Created:         rfc3339(i.Created),
		LastActivity:    rfc3339(i.LastActivity),
		Rows:            i.Rows,
		Cols:            i.Cols,
		ClientCount:     i.ClientCount,
		Command:         i.Command,
		Cwd:             i.Cwd,
		Title:           i.Title,
	}
}

// rfc3339 formats a timestamp the way §6 requires, and renders the zero time as
// an empty string rather than year 1: "0001-01-01T00:00:00Z" would arrive in
// the browser as a date to render rather than as the absence of one.
func rfc3339(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339)
}

// Client is the session's view of an attached WebSocket connection. The ws
// package implements it. Kept as an interface here to avoid an import cycle
// (ws imports session, not the reverse).
//
// Send / SendControl must be non-blocking: they enqueue onto the client's
// bounded write channel and report false if it is full, which the session
// treats as a slow consumer and drops (PROJECT_PLAN.md §4.4).
type Client interface {
	ID() string
	Send(data []byte) bool  // binary terminal bytes
	SendControl(v any) bool // text JSON control message
	Close(code int, reason string)
}

// Server → client control messages (PROJECT_PLAN.md §5).

// AttachedMsg is sent immediately after upgrade, before the buffer replay.
type AttachedMsg struct {
	Type        string `json:"type"` // "attached"
	SessionID   string `json:"sessionId"`
	ReplayBytes int    `json:"replayBytes"`
}

// SizeMsg tells a client the size the PTY has, which is what it has to draw
// with: smaller than its own window whenever a smaller one is attached.
type SizeMsg struct {
	Type string `json:"type"` // "size"
	Cols uint16 `json:"cols"`
	Rows uint16 `json:"rows"`
}

func newSize(rows, cols uint16) SizeMsg { return SizeMsg{Type: "size", Cols: cols, Rows: rows} }

// ExitMsg is sent when the shell process ends.
type ExitMsg struct {
	Type string `json:"type"` // "exit"
}

// ErrorMsg carries a human-readable error to the client.
type ErrorMsg struct {
	Type    string `json:"type"` // "error"
	Message string `json:"message"`
}

func newAttached(id string, replayBytes int) AttachedMsg {
	return AttachedMsg{Type: "attached", SessionID: id, ReplayBytes: replayBytes}
}

// Event-channel messages (PROJECT_PLAN.md §5.1). These travel on /ws/events,
// which carries session list state and never terminal bytes.

// SessionsMsg is the full snapshot sent once, immediately after subscribing.
type SessionsMsg struct {
	Type     string `json:"type"` // "sessions"
	Sessions []JSON `json:"sessions"`
}

// SessionMsg carries one session that was created or changed.
type SessionMsg struct {
	Type    string `json:"type"` // "session"
	Session JSON   `json:"session"`
}

// SessionGoneMsg carries the id of a session that was deleted.
type SessionGoneMsg struct {
	Type      string `json:"type"` // "sessionGone"
	SessionID string `json:"sessionId"`
}

// Hostop progress messages (§4.10, §5.2) — Delete and same-target Copy are
// the only two hostops that take long enough to need progress reported as
// they run, rather than just a synchronous response. They ride this same
// channel: one more message type, not a new socket.

// HostopStartedMsg announces a Delete or Copy has begun.
type HostopStartedMsg struct {
	Type      string `json:"type"` // "hostopStarted"
	SessionID string `json:"sessionId"`
	OpID      string `json:"opId"`
	Kind      string `json:"kind"` // "delete" | "copy"
	Path      string `json:"path"`
}

// HostopProgressMsg reports how far a Delete or Copy has gotten. Total is 0
// while still being discovered (Delete counts entries as its walk finds
// them); Done/Total count files for Delete, bytes for Copy — the two are
// not the same unit and must not be compared across kinds.
type HostopProgressMsg struct {
	Type      string `json:"type"` // "hostopProgress"
	SessionID string `json:"sessionId"`
	OpID      string `json:"opId"`
	Done      int64  `json:"done"`
	Total     int64  `json:"total"`
}

// HostopDoneMsg reports a Delete or Copy's terminal state.
type HostopDoneMsg struct {
	Type      string `json:"type"` // "hostopDone"
	SessionID string `json:"sessionId"`
	OpID      string `json:"opId"`
	Status    string `json:"status"` // "ok" | "error"
	Message   string `json:"message"`
}
