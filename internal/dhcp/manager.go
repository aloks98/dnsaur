package dhcp

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	"os"
	"path"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aloks98/dnsaur/internal/store"
)

// Report connection failures separately from configuration rejections.
const (
	engineOK       = "ok"
	engineDown     = "unreachable"
	engineRejected = "config rejected"
	pollSetting    = "dhcp.lease_poll_seconds"
)

const (
	// leasePageLimit is how many leases one lease4-get-page carries. A home
	// LAN is one page; the poller keeps asking until a page comes back short.
	leasePageLimit = 500
	// defaultPollSeconds and minPollSeconds bracket dhcp.lease_poll_seconds.
	defaultPollSeconds = 10
	minPollSeconds     = 2
)

// hookDirs are the two packaged hook directories, Debian's first.
var hookDirs = []string{"/usr/lib/x86_64-linux-gnu/kea/hooks", "/usr/lib/kea/hooks"}

// Inputs is everything the manager needs from the rest of dnsaur to render a
// configuration: the scopes and reservations, the settings behind them, and this
// box's place in the pair.
type Inputs interface {
	RenderInput(ctx context.Context) (RenderInput, error)
	// Rendered says what became of one render: in as this method's other half
	// supplied it — the engine's own two facts are not in it — and err nil once the
	// engine has taken that configuration.
	Rendered(ctx context.Context, in RenderInput, err error)
}

// ScopeUsage is how full one scope's pool is.
type ScopeUsage struct {
	ID       int64
	PoolSize int
	Leased   int
}

// Status is the whole of what dnsaur knows about the engine: whether
// DHCP runs at all, what state the engine is in and why, how old the lease
// table is, and the HA relationship when there is one.
type Status struct {
	Enabled         bool
	Engine          string
	EngineVersion   string
	Message         string
	TableAgeSeconds int64
	HA              *HAStatus
	Scopes          []ScopeUsage
}

// Manager is dnsaur's half of the engine: it renders and applies the
// configuration, polls the leases into a table readers share, and keeps the
// one-line answer to "is DHCP working".
type Manager struct {
	client   *Client
	inputs   Inputs
	settings store.SettingsStore
	log      *slog.Logger

	// polling is the poll loop's own lifetime, so a caller that cancels the
	// context can wait for it — see Wait.
	polling sync.WaitGroup

	// applyMu serialises renders.
	applyMu sync.Mutex

	table atomic.Pointer[Table]
	// Publish the table and notify subscribers in the same order.
	tableMu       sync.Mutex
	tableRevision atomic.Uint64

	mu   sync.Mutex
	subs []func(*Table)
	// Track connection, configuration and polling failures independently.
	down    bool
	downErr string
	// returned is an engine that has answered since it was last unreachable, and has
	// not been re-discovered and re-rendered for it yet.
	returned     bool
	applyErr     string
	pollErr      string
	version      string
	hookDir      string
	engineSocket string
	ha           *HAStatus
	// hash identifies the configuration the engine was last given, accepted or
	// refused, and is what ApplyIfChanged compares against.
	hash string
	// The last inputs seen, kept so Status can size the pools and a poll can
	// mark reserved leases without asking the app again when it cannot.
	scopes       []store.Scope
	reservations []store.Reservation
	classes      []store.Class
	domain       string
}

// NewManager wires a manager to one engine. logger may be nil, which is the
// default logger.
func NewManager(client *Client, inputs Inputs, settings store.SettingsStore, logger *slog.Logger) *Manager {
	if logger == nil {
		logger = slog.Default()
	}
	m := &Manager{
		client:   client,
		inputs:   inputs,
		settings: settings,
		log:      logger,
		// Nothing has answered yet, which is the honest state to start in:
		// the first exchange of Start replaces it either way.
		down:    true,
		hookDir: hookDirs[0],
	}
	m.table.Store(newTable(nil))
	return m
}

// Start asks the engine what it is, renders once, and leaves a poller running until
// ctx ends.
func (m *Manager) Start(ctx context.Context) error {
	m.discover(ctx)
	if err := m.Apply(ctx); err != nil {
		m.log.Warn("applying the dhcp configuration failed", "err", err)
	}
	if err := m.Poll(ctx); err != nil {
		m.log.Warn("the first dhcp lease poll failed", "err", err)
	}
	m.polling.Add(1)
	go func() {
		defer m.polling.Done()
		m.loop(ctx)
	}()
	return nil
}

// Wait blocks until the poll loop has stopped, which it does when the context Start
// was given ends.
func (m *Manager) Wait() { m.polling.Wait() }

// discover checks Kea's version and hook directory on each start.
// If discovery fails, use the older syntax and packaged hooks.
func (m *Manager) discover(ctx context.Context) {
	version, err := m.client.Version(ctx)
	if err != nil {
		m.log.Warn("reading the dhcp engine's version failed", "err", err)
	}
	cfg, err := m.client.ConfigGet(ctx)
	if err != nil {
		m.log.Warn("reading the dhcp engine's configuration failed", "err", err)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.version, m.hookDir, m.engineSocket = version, hookDirOf(cfg), socketNameOf(cfg)
}

// socketNameOf is the unix control socket the engine's own configuration names,
// under whichever key this engine spells it, or "" when it names none.
func socketNameOf(cfg map[string]any) string {
	dhcp4, _ := cfg["Dhcp4"].(map[string]any)
	if one, ok := dhcp4["control-socket"].(map[string]any); ok {
		if name, _ := one["socket-name"].(string); name != "" {
			return name
		}
	}
	many, _ := dhcp4["control-sockets"].([]any)
	for _, s := range many {
		entry, _ := s.(map[string]any)
		if entry["socket-type"] == "unix" {
			if name, _ := entry["socket-name"].(string); name != "" {
				return name
			}
		}
	}
	return ""
}

// hookDirOf is the directory the engine's own first hook library sits in,
// which is how Debian's and Alpine's layouts both work without a setting.
func hookDirOf(cfg map[string]any) string {
	dhcp4, _ := cfg["Dhcp4"].(map[string]any)
	hooks, _ := dhcp4["hooks-libraries"].([]any)
	for _, h := range hooks {
		entry, _ := h.(map[string]any)
		if lib, _ := entry["library"].(string); lib != "" {
			return path.Dir(lib)
		}
	}
	for _, dir := range hookDirs {
		if info, err := os.Stat(dir); err == nil && info.IsDir() {
			return dir
		}
	}
	return hookDirs[0]
}

// Apply renders the current configuration and sends it as one config-set.
func (m *Manager) Apply(ctx context.Context) error {
	m.applyMu.Lock()
	defer m.applyMu.Unlock()

	in, err := m.inputs.RenderInput(ctx)
	if err != nil {
		return fmt.Errorf("reading the dhcp configuration: %w", err)
	}
	return m.apply(ctx, in)
}

// ApplyInput is Apply for a caller that has already read the configuration: it sends
// exactly that input rather than reading a second, possibly different one.
func (m *Manager) ApplyInput(ctx context.Context, in RenderInput) error {
	m.applyMu.Lock()
	defer m.applyMu.Unlock()
	return m.apply(ctx, in)
}

// ApplyIfChanged sends in only when the engine is not already running exactly what
// it renders to.
func (m *Manager) ApplyIfChanged(ctx context.Context, in RenderInput) error {
	m.applyMu.Lock()
	defer m.applyMu.Unlock()
	cfg, err := m.build(in)
	if err == nil && hashOf(cfg) == m.lastHash() {
		return nil
	}
	return m.finish(ctx, in, cfg, err)
}

// apply is the render and the config-set. Callers hold applyMu.
func (m *Manager) apply(ctx context.Context, in RenderInput) error {
	cfg, err := m.build(in)
	return m.finish(ctx, in, cfg, err)
}

func (m *Manager) finish(ctx context.Context, in RenderInput, cfg map[string]any, err error) error {
	if err != nil {
		// Report a scope with no usable DNS address as a configuration error.
		m.refuse(err.Error())
	} else {
		err = m.send(ctx, cfg)
	}
	m.inputs.Rendered(ctx, in, err)
	return err
}

func (m *Manager) send(ctx context.Context, cfg map[string]any) error {
	if err := m.client.ConfigSet(ctx, cfg); err != nil {
		var rejected *RejectedError
		switch {
		case errors.As(err, &rejected):
			// Remember rejected configurations to avoid retrying them on every poll.
			m.refusedConfig(rejected.Text)
			m.setHash(hashOf(cfg))
		case Unanswered(err):
			// Retry on reconnect because Kea never received this configuration.
			m.unreachable(err)
		}
		return err
	}
	m.setHash(hashOf(cfg))
	m.accepted()
	return nil
}

// build is Render with the two facts the engine reported about itself filled in, and
// the input remembered for Status and the next poll.
func (m *Manager) build(in RenderInput) (map[string]any, error) {
	m.mu.Lock()
	in.HookDir, in.KeaVersion, in.EngineSocket = m.hookDir, m.version, m.engineSocket
	m.mu.Unlock()
	m.remember(in)
	return Render(in)
}

// hashOf is one rendered configuration, identified.
func hashOf(cfg map[string]any) string {
	b, err := json.Marshal(cfg)
	if err != nil {
		// Unreachable for these types, and "" compares equal to nothing, so
		// the next comparison renders rather than skips.
		return ""
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func (m *Manager) applyError() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.applyErr
}

func (m *Manager) lastHash() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.hash
}

func (m *Manager) setHash(sum string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.hash = sum
}

// Unanswered reports whether err is a command the engine took no view of: one it
// never received (unreachable), one it received and let the deadline run out on, and
// one this process abandoned.
func Unanswered(err error) bool {
	return errors.Is(err, ErrUnreachable) ||
		errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled)
}

// Poll replaces the lease table with what the engine holds now, and renders when
// what dnsaur would give the engine has moved.
func (m *Manager) Poll(ctx context.Context) error {
	revision := m.tableRevision.Load()
	leases, err := m.leases(ctx)
	if err != nil {
		// A cancelled poll is dnsaur shutting down, not the engine failing.
		if ctx.Err() == nil {
			m.pollFailed(err)
		}
		return err
	}
	in, read := m.config(ctx)
	scopes, classes, reservations, domain := m.remembered()
	table := tableFrom(leases, scopes, classes, reservations, domain)
	m.polled()
	m.readHA(ctx)
	m.tableMu.Lock()
	if revision == m.tableRevision.Load() {
		m.publish(table)
	}
	m.tableMu.Unlock()
	switch {
	case m.takeReturned():
		// An engine that has come back is serving whatever it started with, not what
		// dnsaur last rendered, and it may not even be the same engine.
		m.discover(ctx)
		if err := m.Apply(ctx); err != nil {
			m.log.Warn("rendering for the dhcp engine that came back failed", "err", err)
		}
	case read:
		// The convergence loop.
		before := m.applyError()
		if err := m.ApplyIfChanged(ctx, in); err != nil {
			if m.applyError() != before {
				m.log.Warn("applying the changed dhcp configuration on a poll failed", "err", err)
			} else {
				m.log.Debug("applying the changed dhcp configuration on a poll failed", "err", err)
			}
		}
	}
	return nil
}

// leases pages through the whole lease database.
func (m *Manager) leases(ctx context.Context) ([]Lease, error) {
	var all []Lease
	for from := ""; ; {
		page, next, err := m.client.LeasePage(ctx, from, leasePageLimit)
		if err != nil {
			return nil, err
		}
		all = append(all, page...)
		if next == "" {
			return all, nil
		}
		from = next
	}
}

// config re-reads the configuration this poll works from, and reports whether it got
// one.
func (m *Manager) config(ctx context.Context) (RenderInput, bool) {
	in, err := m.inputs.RenderInput(ctx)
	if err != nil {
		m.log.Warn("reading the dhcp configuration failed, polling against the last one read", "err", err)
		return RenderInput{}, false
	}
	m.remember(in)
	return in, true
}

// remembered is the last input's half the lease table is built from.
func (m *Manager) remembered() ([]store.Scope, []store.Class, []store.Reservation, string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.scopes, m.classes, m.reservations, m.domain
}

func (m *Manager) remember(in RenderInput) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.scopes, m.classes, m.reservations, m.domain = in.Scopes, in.Classes, in.Reservations, in.Domain
}

// readHA reads the HA relationship on the same poll.
func (m *Manager) readHA(ctx context.Context) {
	_, ha, err := m.client.Status(ctx)
	if err != nil {
		m.log.Debug("reading the dhcp engine's status failed", "err", err)
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.ha = ha
}

func (m *Manager) pollFailed(err error) {
	var rejected *RejectedError
	changed := false
	switch {
	case Unanswered(err):
		changed = m.unreachable(err)
	case errors.As(err, &rejected):
		// Kea's own words, the way a refused config is shown.
		changed = m.refusedPoll(rejected.Text)
	default:
		changed = m.refusedPoll(err.Error())
	}
	// An engine that has been down for a day must not write a line every
	// poll interval; the state is on the dashboard the whole time.
	if changed {
		m.log.Warn("reading dhcp leases failed", "err", err)
		return
	}
	m.log.Debug("reading dhcp leases failed", "err", err)
}

// Table is the leases as of the last successful poll.
func (m *Manager) Table() *Table { return m.table.Load() }

// Subscribe registers fn to receive tables in publication order. Callbacks
// run synchronously and must not call Poll or Release on this manager.
func (m *Manager) Subscribe(fn func(*Table)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.subs = append(m.subs, fn)
}

// publish is called with tableMu held.
func (m *Manager) publish(t *Table) {
	m.table.Store(t)
	m.tableRevision.Add(1)
	m.mu.Lock()
	subs := slices.Clone(m.subs)
	m.mu.Unlock()
	for _, fn := range subs {
		fn(t)
	}
}

// Release hands one address back to the pool.
func (m *Manager) Release(ctx context.Context, ip netip.Addr) error {
	if err := m.client.DeleteLease(ctx, ip.String()); err != nil {
		return err
	}
	m.tableMu.Lock()
	defer m.tableMu.Unlock()
	m.publish(m.table.Load().without(ip))
	return nil
}

// Status combines the last configuration and polling results.
func (m *Manager) Status() Status {
	table := m.table.Load()
	leased := make(map[int64]int, len(table.entries))
	for _, e := range table.entries {
		// A reservation nothing has leased is a name, not an address in use.
		if !e.ExpiresAt.IsZero() {
			leased[e.ScopeID]++
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	s := Status{
		Enabled:         true,
		Engine:          engineOK,
		EngineVersion:   m.version,
		TableAgeSeconds: int64(table.Age() / time.Second),
		HA:              m.ha,
		Scopes:          make([]ScopeUsage, 0, len(m.scopes)),
	}
	// Rejected config takes precedence over engine downtime.
	// A failed poll alone leaves the engine healthy with a warning.
	switch {
	case m.applyErr != "":
		s.Engine, s.Message = engineRejected, m.applyErr
	case m.down:
		s.Engine, s.Message = engineDown, m.downErr
	default:
		s.Message = m.pollErr
	}
	for _, sc := range m.scopes {
		s.Scopes = append(s.Scopes, ScopeUsage{ID: sc.ID, PoolSize: poolSize(sc), Leased: leased[sc.ID]})
	}
	return s
}

// refusedConfig records a config-set the engine answered with a no: it is there,
// which is a reconnect if it had not been, and it is running something other than
// what dnsaur asked for.
func (m *Manager) refusedConfig(text string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.cameBack()
	m.down, m.downErr, m.applyErr = false, "", text
}

// cameBack notes an engine that has answered after being unreachable, for the next
// poll to act on.
func (m *Manager) cameBack() {
	if m.down && m.downErr != "" {
		m.returned = true
	}
}

// takeReturned reports whether the engine has come back since the last time
// anything asked, and clears it: the reconnect is owed exactly one discovery
// and one render.
func (m *Manager) takeReturned() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	returned := m.returned
	m.returned = false
	return returned
}

// unreachable records an engine that did not reply, and reports whether that
// is news.
func (m *Manager) unreachable(err error) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	changed := !m.down || m.downErr != err.Error()
	m.down, m.downErr = true, err.Error()
	return changed
}

// refuse records a configuration that never took: one the engine would not run, or
// one that could not be built at all.
func (m *Manager) refuse(text string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.applyErr = text
}

// accepted is a config-set the engine took: the one thing that clears a
// refusal, and an answer besides.
func (m *Manager) accepted() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.down, m.downErr, m.applyErr = false, "", ""
}

// refusedPoll records a command the engine would not run, and reports whether that
// is news.
func (m *Manager) refusedPoll(text string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	changed := m.pollErr != text || m.down
	m.cameBack()
	m.down, m.downErr, m.pollErr = false, "", text
	return changed
}

// polled is a poll that got what it asked for: the engine is there, and
// whatever command it refused on the poll before has been run since.
func (m *Manager) polled() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.cameBack()
	m.down, m.downErr, m.pollErr = false, "", ""
}

// loop polls until ctx ends, re-reading the interval every time: a setting
// changed on the dashboard takes effect on the next tick rather than at the
// next restart.
func (m *Manager) loop(ctx context.Context) {
	for {
		timer := time.NewTimer(m.interval(ctx))
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		if ctx.Err() != nil {
			return
		}
		_ = m.Poll(ctx) // Poll records and logs its own failures.
	}
}

func (m *Manager) interval(ctx context.Context) time.Duration {
	n, err := m.settings.GetInt(ctx, pollSetting)
	if err != nil {
		n = defaultPollSeconds
	}
	return max(time.Duration(n), minPollSeconds) * time.Second
}

// poolSize is how many addresses a scope's pools hold, both ends of each included.
func poolSize(s store.Scope) int {
	if s.ReservationsOnly {
		return 0
	}
	n := 0
	for _, p := range s.Pools {
		start, err := netip.ParseAddr(p.Start)
		if err != nil || !start.Is4() {
			continue
		}
		end, err := netip.ParseAddr(p.End)
		if err != nil || !end.Is4() {
			continue
		}
		from, to := start.As4(), end.As4()
		first, last := binary.BigEndian.Uint32(from[:]), binary.BigEndian.Uint32(to[:])
		if last >= first {
			n += int(last-first) + 1
		}
	}
	return n
}
