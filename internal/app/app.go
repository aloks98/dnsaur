package app

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/netip"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aloks98/dnsaur/internal/api"
	"github.com/aloks98/dnsaur/internal/auth"
	"github.com/aloks98/dnsaur/internal/cache"
	"github.com/aloks98/dnsaur/internal/clients"
	"github.com/aloks98/dnsaur/internal/config"
	"github.com/aloks98/dnsaur/internal/confsync"
	"github.com/aloks98/dnsaur/internal/dhcp"
	"github.com/aloks98/dnsaur/internal/dnssrv"
	"github.com/aloks98/dnsaur/internal/filter"
	"github.com/aloks98/dnsaur/internal/qlog"
	"github.com/aloks98/dnsaur/internal/stats"
	"github.com/aloks98/dnsaur/internal/store"
	"github.com/aloks98/dnsaur/internal/upstream"
	"github.com/aloks98/dnsaur/internal/zones"
	"github.com/aloks98/dnsaur/web"
)

func defaultSettings() map[string]string {
	return map[string]string{
		"instance.id":             rand.Text(),
		"upstreams":               "1.1.1.1:53,1.0.0.1:53,9.9.9.9:53",
		"upstream.strategy":       "race",
		"blocking.mode":           "null-ip",
		"blocking.ttl":            "30",
		"cache.min_ttl":           "0",
		"cache.max_ttl":           "86400",
		"cache.max_entries":       "10000",
		"cache.serve_stale_for":   "86400",
		"lists.refresh_hours":     "24",
		"qlog.retention_days":     "90",
		"qlog.privacy":            "full",
		qlog.ExclusionsKey:        "[]",
		"stats.retention_days":    "365",
		"serve.dot.enabled":       "false",
		"serve.dot.listen":        ":853",
		"serve.doh.enabled":       "false",
		"serve.doh.listen":        ":443",
		"serve.tls.cert":          "",
		"serve.tls.key":           "",
		"sync.peer_url":           "",
		"sync.token":              "",
		"sync.interval_seconds":   "30",
		"sync.primary_dns":        "",
		"sync.tsig_key_id":        "0",
		dhcpDomainSetting:         "",
		dhcpLeaseSetting:          "3600",
		"dhcp.lease_poll_seconds": "10",
		dhcpHAPortSetting:         strconv.Itoa(defaultHAPort),
		dhcpHAPrimarySetting:      "",
		dhcpHAStandbySetting:      "",
		dhcpInterfacesSetting:     "",
	}
}

// swappable lets us rebuild the tail of the pipeline (forwarder) on settings changes
// without restarting listeners.
type swappable struct {
	mu  sync.RWMutex
	h   dnssrv.Handler
	f   *upstream.Forwarder
	has bool // true once set has been called at least once
}

// set installs f and returns the Forwarder it displaced, or nil if this is the
// first.
func (s *swappable) set(f *upstream.Forwarder) *upstream.Forwarder {
	s.mu.Lock()
	old := s.f
	s.f = f
	s.h = f.Handler()
	s.has = true
	s.mu.Unlock()
	return old
}

// forwarder returns the Forwarder currently serving queries, or nil before the first
// set.
func (s *swappable) forwarder() *upstream.Forwarder {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.f
}

// isSet reports whether a handler has ever been installed.
func (s *swappable) isSet() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.has
}

func (s *swappable) ServeDNS(ctx context.Context, req *dnssrv.Request) (*dnssrv.Response, error) {
	s.mu.RLock()
	h := s.h
	s.mu.RUnlock()
	return h.ServeDNS(ctx, req)
}

type App struct {
	cfg      *config.Config
	version  string
	st       store.Store
	registry *clients.Registry
	engine   *filter.Engine
	resolver *zones.Resolver
	// refresher keeps blocklists current; zoneRefresh keeps secondary zones
	// current. Different schedules, different stores, same shape.
	refresher   *filter.Refresher
	zoneRefresh *zones.Refresher
	// xfrOut answers AXFR and IXFR from a.st.Zones() — the D3 counterpart of
	// zoneRefresh's D2 client.
	xfrOut *zones.TransferServer
	// notifier sends zone changes. notifyIn shares zoneRefresh's lock
	// so incoming NOTIFYs cannot race scheduled transfers.
	notifier *zones.Notifier
	notifyIn *zones.NotifyServer
	logger   *qlog.Logger
	// replica is the config-sync pull loop and replicas is the registry of the boxes
	// that pull from this one.
	replica  *confsync.Replica
	replicas *confsync.Registry
	// dhcp is the engine manager, nil when kea_socket is empty — which is
	// every install that does not run Kea, and the state every DHCP path in
	// this package checks for first.
	dhcp *dhcp.Manager
	// dhcpReady closes when the manager's first discovery, render and poll have
	// finished.
	dhcpReady chan struct{}
	fwd       *swappable
	// Purge cached answers whenever the route for a suffix changes.
	dnsCache *cache.Cache
	// routes holds the last table under routeMu so only changed suffixes
	// need cache invalidation.
	routes map[string][]string
	// routeMu serializes zone reloads with forwarder replacement so neither can
	// publish stale routes.
	routeMu sync.Mutex
	// Track plaintext fallback so the dashboard can warn about an encryption
	// downgrade.
	downgrade atomic.Pointer[downgradeState]
	// settingsPasses counts the reconcile passes the configuration watcher has
	// finished, the ones it decided to skip included.
	settingsPasses atomic.Uint64
	// handler is the shared DNS pipeline for plain, DoT and DoH queries.
	handler dnssrv.Handler
	// serving is the encrypted-listener reconciler's own state: which of
	// DoT and DoH are actually running, and what applySettings last found
	// out trying to converge them to settings. See serve.go.
	serving   servingReconciler
	servers   []*dnssrv.Server
	apiSrv    *http.Server
	apiAddr   string
	apiCancel context.CancelFunc
	bg        []func(context.Context)
	cancel    context.CancelFunc
	ready     chan struct{}
	wg        sync.WaitGroup
	// badSettings tracks the last warning per key across concurrent settings
	// reloads and retention checks.
	badSettings sync.Map
}

func New(ctx context.Context, cfg *config.Config, version string) (*App, error) {
	if err := os.MkdirAll(cfg.DataDir, 0o755); err != nil {
		return nil, err
	}
	st, err := store.Open(ctx, cfg.Storage.Driver, cfg.Storage.DSN)
	if err != nil {
		return nil, err
	}
	if cfg.LocalAdminUsername != "" {
		err := auth.New(st.Users(), st.Tokens()).CreateAdmin(ctx, cfg.LocalAdminUsername, cfg.LocalAdminPassword)
		if err != nil && !errors.Is(err, auth.ErrSetupDone) {
			_ = st.Close()
			return nil, fmt.Errorf("create local administrator: %w", err)
		}
	}
	if err := st.Settings().SeedDefaults(ctx, defaultSettings()); err != nil {
		return nil, err
	}
	if gs, err := st.Clients().Groups(ctx); err != nil {
		return nil, err
	} else if len(gs) == 0 {
		if _, err := st.Clients().AddGroup(ctx, "default"); err != nil {
			return nil, err
		}
	}
	a := &App{
		cfg:      cfg,
		version:  version,
		st:       st,
		registry: clients.NewRegistry(st.Clients()),
		engine:   filter.NewEngine(),
		resolver: zones.NewResolver(st.Zones()),
		fwd:      &swappable{},
		ready:    make(chan struct{}),
	}
	a.refresher = filter.NewRefresher(st.Filters(), st.Clients(), a.engine, cfg.DataDir)
	a.replicas = confsync.NewRegistry(st)
	// The address this box registers with its main is the first dns_listen entry
	// verbatim.
	var dnsAddr string
	if len(cfg.DNSListen) > 0 {
		dnsAddr = cfg.DNSListen[0]
	}
	a.replica = confsync.NewReplica(st, a, a.getSetting(ctx, "instance.id"), dnsAddr, cfg.KeaSocket != "")
	// The resolver every hostname in a zone's configuration is looked up through: a
	// secondary's primaries, a NOTIFY target, a stub's out-of-zone nameserver.
	zoneRes := a.zoneLookup()
	// Built before the Transferrer, which takes its Wake for the cascade.
	a.notifier = zones.NewNotifier(st.Zones(), st.Notifies(), st.TSIGKeys(),
		zones.WithNotifyResolver(zoneRes),
		zones.WithReplicaTargets(a.replicaNotifyTargets))
	// The transfer republishes the served snapshot itself: a zone installed into the
	// store that nothing reloaded is answering from the copy it just replaced.
	a.zoneRefresh = zones.NewRefresher(st.Zones(),
		zones.NewTransferrer(st.Zones(), st.TSIGKeys(),
			zones.WithTransferResolver(zoneRes),
			// ReloadZones updates the routing table as well as the zone index.
			zones.WithReload(a.ReloadZones),
			// The cascade: a secondary that just installed a zone may have
			// downstream secondaries of its own.
			zones.WithNotifyWake(a.notifier.Wake)),
		// The same scheduler refreshes stub delegations.
		zones.WithStubFetcher(zones.NewStubFetcher(st.Zones(), st.TSIGKeys(),
			zones.WithStubResolver(zoneRes),
			zones.WithStubReload(a.ReloadZones))))
	a.xfrOut = zones.NewTransferServer(a.resolver, st.Zones(),
		zones.WithReplicaAllow(a.replicaMayTransfer))
	if cfg.KeaSocket != "" {
		a.dhcp = dhcp.NewManager(dhcp.NewClient(cfg.KeaSocket), a, st.Settings(), slog.Default())
		a.dhcpReady = make(chan struct{})
	}
	a.notifyIn = zones.NewNotifyServer(a.resolver, st.Zones(), a.zoneRefresh,
		zones.WithNotifyServerResolver(zoneRes),
		// Resolve the key at request time so rotation takes effect immediately.
		zones.WithNotifyKeys(st.TSIGKeys()),
		zones.WithNotifyProbes(a.zoneRefresh.Transferrer()))
	return a, nil
}

func (a *App) Store() store.Store { return a.st }

// pruneExpiredTokens deletes expired auth tokens. Errors are logged and
// swallowed: cleanup is best-effort housekeeping, not on the request path.
func (a *App) pruneExpiredTokens(ctx context.Context) {
	if err := a.st.Tokens().DeleteExpired(ctx, time.Now().UnixMilli()); err != nil {
		slog.Warn("token cleanup failed", "err", err)
	}
}

// runTokenCleanup prunes expired auth tokens once at startup and then daily,
// mirroring qlog.Pruner's cadence for the query-log retention job.
func (a *App) runTokenCleanup(ctx context.Context) {
	t := time.NewTicker(24 * time.Hour)
	defer t.Stop()
	a.pruneExpiredTokens(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			a.pruneExpiredTokens(ctx)
		}
	}
}

func (a *App) getSetting(ctx context.Context, key string) string {
	v, _, _ := a.st.Settings().Get(ctx, key)
	return v
}

// restorePauses puts the blocking pauses a previous run recorded back in force, and
// arranges for every later change to be recorded too.
func (a *App) restorePauses(ctx context.Context) {
	a.loadPauses(ctx)
	a.engine.OnPauseChange(func(p filter.Pauses) {
		b, err := json.Marshal(p)
		if err != nil {
			slog.Error("encoding the blocking pauses failed", "err", err)
			return
		}
		// A pause changes shared configuration and must advance the sync version.
		if err := a.st.Settings().Set(ctx, filter.PausesKey, string(b)); err != nil {
			slog.Error("storing the blocking pauses failed", "err", err)
		}
	})
}

// loadPauses installs the stored pause state in the engine.
func (a *App) loadPauses(ctx context.Context) {
	var p filter.Pauses
	v, ok, err := a.st.Settings().Get(ctx, filter.PausesKey)
	if err != nil {
		// The row could not be read, which is not the same as "nothing is
		// paused": installing the empty state on a failed read would resume
		// blocking on a box someone deliberately paused.
		slog.Error("reading the stored blocking pauses failed", "err", err)
		return
	}
	if ok {
		if err := json.Unmarshal([]byte(v), &p); err != nil {
			slog.Error("the stored blocking pauses could not be read", "err", err, "value", v)
			return
		}
	}
	a.engine.Restore(p)
}

// settingValue is getSetting for the keys where "the store could not answer" and
// "the key is unset" have to stay apart.
func (a *App) settingValue(ctx context.Context, key string) (string, error) {
	v, _, err := a.st.Settings().Get(ctx, key)
	if err != nil {
		return "", fmt.Errorf("reading %s: %w", key, err)
	}
	return v, nil
}

func (a *App) getInt(ctx context.Context, key string, fallback int64) int64 {
	v, err := a.st.Settings().GetInt(ctx, key)
	if err != nil {
		a.warnUnusableSetting(key, fallback, err)
		return fallback
	}
	a.badSettings.Delete(key)
	return v
}

// warnUnusableSetting reports an integer setting that could not be used, once per
// distinct failure per key.
func (a *App) warnUnusableSetting(key string, fallback int64, err error) {
	if prev, had := a.badSettings.Swap(key, err.Error()); had && prev == err.Error() {
		return
	}
	slog.Warn("unusable setting, falling back to the default", "key", key, "default", fallback, "err", err)
}

// buildForwarder wraps upstream.New with the same defaulted timeout/strategy
// handling applySettings needs in more than one place.
func buildForwarder(upstreams []string, strategy string) (*upstream.Forwarder, error) {
	return upstream.New(upstream.Config{Upstreams: upstreams, Strategy: strategy})
}

// conditionalRoutes maps each enabled forwarder and stub zone's apex to the
// addresses its queries go to.
func (a *App) conditionalRoutes() map[string][]string {
	routes := map[string][]string{}
	for _, z := range a.resolver.Snapshot().Zones() {
		if !z.Enabled {
			continue
		}
		switch strings.ToLower(z.Type) {
		case "forwarder":
			targets, err := zones.ParseForwardTo(z.ForwardTo)
			if err != nil {
				// Fails closed: an unparseable stored value names no upstreams, so
				// the zone SERVFAILs rather than forwarding somewhere unintended.
				slog.Warn("zone forward_to will not parse; the zone will answer SERVFAIL",
					"zone", z.Name, "err", err)
				routes[z.Name] = nil
				continue
			}
			addrs := make([]string, 0, len(targets))
			for _, t := range targets {
				addrs = append(addrs, t.Addr())
			}
			routes[z.Name] = addrs
		case "stub":
			// Derived from the fetched NS set; empty until the first fetch
			// lands, which claims the suffix and SERVFAILs meanwhile.
			routes[z.Name] = zones.StubUpstreams(z)
		}
	}
	return routes
}

// installConditional replaces routes and purges cached answers for changed suffixes
// before the new forwarder goes live.
func (a *App) installConditional(f *upstream.Forwarder) {
	if f == nil {
		return // no forwarder has ever been installed; applySettings is about to
	}
	routes := a.conditionalRoutes()
	if err := f.SetConditional(routes); err != nil {
		// Nothing was installed, so nothing changed and a.routes is left
		// alone: the next install still sees this table as new and purges it.
		slog.Error("installing conditional routes failed", "err", err)
		return
	}
	changed := changedSuffixes(a.routes, routes)
	a.routes = routes
	if len(changed) == 0 || a.dnsCache == nil {
		return
	}
	if n := a.dnsCache.Purge(changed...); n > 0 {
		slog.Debug("cache purged where routing changed", "suffixes", len(changed), "entries", n)
	}
}

// changedSuffixes lists every suffix that is in exactly one of prev and next, or in
// both against a different set of upstreams.
func changedSuffixes(prev, next map[string][]string) []string {
	var out []string
	for suffix, ups := range next {
		if was, ok := prev[suffix]; !ok || !sameUpstreams(was, ups) {
			out = append(out, suffix)
		}
	}
	for suffix := range prev {
		if _, ok := next[suffix]; !ok {
			out = append(out, suffix)
		}
	}
	return out
}

func sameUpstreams(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	x, y := slices.Clone(a), slices.Clone(b)
	slices.Sort(x)
	slices.Sort(y)
	return slices.Equal(x, y)
}

// applySettings re-reads DB settings into live components. downgradeState is why the
// running forwarder is not what the operator configured.
type downgradeState struct {
	reason string
}

// UpstreamDowngrade reports a fallback from encrypted upstreams to plain DNS.
func (a *App) UpstreamDowngrade() (bool, string) {
	if d := a.downgrade.Load(); d != nil {
		return true, d.reason
	}
	return false, ""
}

// setDowngrade records reason, or clears the record when reason is empty.
func (a *App) setDowngrade(reason string) {
	if reason == "" {
		a.downgrade.Store(nil)
		return
	}
	a.downgrade.Store(&downgradeState{reason: reason})
}

// namesEncryptedScheme reports whether raw — the stored `upstreams` string,
// unparsed, because the point is that it would not parse — asks for an encrypted
// transport anywhere in it.
func namesEncryptedScheme(raw string) bool {
	for entry := range strings.SplitSeq(raw, ",") {
		e := strings.ToLower(strings.TrimSpace(entry))
		if strings.HasPrefix(e, string(upstream.SchemeDoT)+"://") ||
			strings.HasPrefix(e, string(upstream.SchemeDoH)+"://") {
			return true
		}
	}
	return false
}

func (a *App) applySettings(ctx context.Context) {
	// Reconcile listeners even if rebuilding the forwarder fails.
	defer a.reconcileServing(ctx)

	if mode, err := a.settingValue(ctx, "blocking.mode"); err != nil {
		slog.Warn("keeping the blocking mode already in force", "err", err)
	} else {
		a.engine.SetBlocking(mode, uint32(a.getInt(ctx, "blocking.ttl", 30)))
	}
	if err := a.registry.Reload(ctx); err != nil {
		slog.Error("client reload failed", "err", err)
	}
	if err := a.resolver.Reload(ctx); err != nil {
		slog.Error("zones reload failed", "err", err)
	}
	if a.logger != nil {
		if privacy, err := a.settingValue(ctx, "qlog.privacy"); err != nil {
			slog.Warn("keeping the query-log privacy mode already in force", "err", err)
		} else {
			a.logger.SetPrivacy(privacy)
		}
		raw, found, err := a.st.Settings().Get(ctx, qlog.ExclusionsKey)
		var exclusions *qlog.Exclusions
		if err == nil && found {
			exclusions, err = qlog.ParseExclusions(raw)
		}
		if err != nil {
			slog.Warn("keeping the query log exclusions already in force", "err", err)
		} else {
			// A bundle from an older main may omit the setting entirely.
			a.logger.SetExclusions(exclusions)
		}
	}

	rawUpstreams := a.getSetting(ctx, "upstreams")
	upstreams := strings.Split(rawUpstreams, ",")
	strategy := a.getSetting(ctx, "upstream.strategy")
	// Empty unless the ladder below reaches its last rung with an encrypted
	// value stored; see setDowngrade, and note that it is written on every
	// successful path too, because clearing matters as much as setting.
	var downgradeReason string
	fwd, err := buildForwarder(upstreams, strategy)
	if err != nil {
		if a.fwd.isSet() {
			slog.Error("keeping previous upstream config", "err", err)
			a.routeMu.Lock()
			a.installConditional(a.fwd.forwarder())
			a.routeMu.Unlock()
			return
		}
		// Without an installed forwarder the handler would be nil.
		slog.Error("invalid upstream settings, retrying with default strategy", "err", err, "strategy", strategy)
		fwd, err = buildForwarder(upstreams, "race")
		if err != nil {
			// Upstream addresses themselves are unusable too: fall all the
			// way back to the hardcoded defaults so the server can resolve
			// something instead of staying dead.
			slog.Error("invalid upstream settings, using defaults", "err", err)
			// The defaults use plaintext. Surface a downgrade whenever invalid
			// encrypted settings force a fallback.
			if namesEncryptedScheme(rawUpstreams) {
				downgradeReason = err.Error()
			}
			fwd, err = buildForwarder(strings.Split(defaultSettings()["upstreams"], ","), "race")
			if err != nil {
				// The hardcoded defaults are static and known-good; this
				// should be unreachable, but don't panic — leave the
				// forwarder unset and let Recover() keep serving SERVFAIL.
				slog.Error("default upstream config failed to build", "err", err)
				return
			}
		}
	}
	// Install routes before publishing the forwarder so private queries
	// cannot reach the default upstreams during a settings change.
	a.routeMu.Lock()
	a.installConditional(fwd)
	old := a.fwd.set(fwd)
	a.routeMu.Unlock()
	// Set beside the forwarder it describes, and on every path that reaches
	// here, so a later apply that succeeds clears what an earlier one
	// recorded.
	a.setDowngrade(downgradeReason)
	if old != nil && old != fwd {
		// After the swap and outside routeMu: the new forwarder is already serving,
		// so nothing waits on this.
		_ = old.Close()
	}
}

func (a *App) Start(ctx context.Context) error {
	runCtx, cancel := context.WithCancel(context.Background())
	a.cancel = cancel

	// Create the cache before applySettings installs conditional routes.
	a.dnsCache = cache.New(cache.Options{
		MinTTL:        time.Duration(a.getInt(ctx, "cache.min_ttl", 0)) * time.Second,
		MaxTTL:        time.Duration(a.getInt(ctx, "cache.max_ttl", 86400)) * time.Second,
		ServeStaleFor: time.Duration(a.getInt(ctx, "cache.serve_stale_for", 86400)) * time.Second,
		MaxEntries:    int(a.getInt(ctx, "cache.max_entries", 10000)),
	})

	// Initialize dependencies before applySettings builds the forwarder.
	instanceID := a.getSetting(ctx, "instance.id")
	a.logger = qlog.New(a.st.QueryLog(), qlog.Options{
		Privacy: a.getSetting(ctx, "qlog.privacy"), InstanceID: instanceID,
	})
	stages := []dnssrv.Middleware{
		a.logger.Middleware(),
		dnssrv.Recover(),
		a.registry.Middleware(),
		a.engine.Middleware(),
	}
	if a.dhcp != nil {
		// Explicit zone records take precedence over inferred DHCP names.
		stages = append(stages, dhcp.Names(a.dhcp, a.dhcpScopes, a.zoneHas))
		// The `mac` client matcher resolves through the same table, and
		// re-resolves on every swap, so a device keeps its group across a
		// renewal that moved it.
		a.dhcp.Subscribe(func(t *dhcp.Table) { a.registry.SetLeaseLookup(leaseAddrOf(t)) })
	}
	stages = append(stages, a.resolver.Middleware(), a.dnsCache.Middleware())
	a.handler = dnssrv.Chain(a.fwd, stages...)

	a.applySettings(ctx)
	// applySettings has, by this line, possibly started DoT and/or DoH from settings
	// a previous run stored.
	stopWhatStarted := func() {
		if err := a.serving.shutdownAll(context.Background()); err != nil {
			slog.Error("stopping encrypted listeners after a failed start", "err", err)
		}
		for _, s := range a.servers {
			if err := s.Shutdown(context.Background()); err != nil {
				slog.Error("stopping a DNS listener after a failed start", "err", err)
			}
		}
		a.servers = nil
		cancel()
	}

	// Compile before binding, from the list copies already on disk and the stored
	// rules.
	if err := a.refresher.Recompile(ctx); err != nil {
		slog.Error("compiling filters from the list cache at startup failed", "err", err)
	}

	// Also before binding: the first query a listener answers must already
	// know about a pause the previous run was in the middle of. runCtx, not
	// ctx, because the sink it installs outlives Start.
	a.restorePauses(runCtx)

	for _, addr := range a.cfg.DNSListen {
		// Look up live keys so rotation takes effect on the next request.
		s := dnssrv.NewServer(addr, a.handler,
			dnssrv.WithTSIGKeys(a.st.TSIGKeys()),
			dnssrv.WithTransfers(a.xfrOut),
			dnssrv.WithNotifies(a.notifyIn))
		if err := s.Start(); err != nil {
			stopWhatStarted()
			return err
		}
		a.servers = append(a.servers, s)
	}

	// Start DNS first. Kea discovery and the initial lease poll may block.
	if a.dhcp != nil {
		a.wg.Add(1)
		go func() {
			defer a.wg.Done()
			defer close(a.dhcpReady)
			if err := a.dhcp.Start(runCtx); err != nil {
				slog.Error("starting the dhcp engine manager failed", "err", err)
				return
			}
			slog.Info("dhcp engine manager started", "socket", a.cfg.KeaSocket)
		}()
	}

	deps := api.Deps{
		MCPEnv:     a.cfg.MCPEnv,
		PasskeyEnv: a.cfg.PasskeyEnv,
		OIDCEnv:    a.cfg.OIDCEnv,
		Store:      a.st, Auth: auth.New(a.st.Users(), a.st.Tokens()),
		Engine: a.engine, Reloader: a, Logger: a.logger, Refresher: a.refresher,
		ZoneRefresher: a.zoneRefresh,
		// a, again: App is what knows the ladder fell to plaintext defaults.
		ResolverStatus: a,
		// And again: App is the one object that can say which half of the
		// sync subsystem answers.
		Sync:    a,
		Version: a.version, Static: web.Dist(),
		TrustedProxies: a.cfg.TrustedProxies,
		DataDir:        a.cfg.DataDir,
	}
	if a.dhcp != nil {
		// Both left nil on a box with no engine, which is what makes every
		// /dhcp route but the status one a 404 and leaves every query-log row
		// exactly as it is stored.
		deps.DHCP = a.dhcp
		deps.LeaseHostname = a.leaseHostname
	}
	apiSrv := api.New(deps)
	if err := apiSrv.ReconcileOIDCSessions(ctx); err != nil {
		stopWhatStarted()
		return fmt.Errorf("reconcile OIDC sessions: %w", err)
	}
	if err := apiSrv.ReconcilePasskeySessions(ctx); err != nil {
		stopWhatStarted()
		return fmt.Errorf("reconcile passkey sessions: %w", err)
	}
	ln, err := net.Listen("tcp", a.cfg.HTTPListen)
	if err != nil {
		stopWhatStarted()
		return err
	}
	a.apiAddr = ln.Addr().String()
	// apiCtx is the base context for every API request (via BaseContext below).
	apiCtx, apiCancel := context.WithCancel(context.Background())
	a.apiCancel = apiCancel
	a.apiSrv = &http.Server{
		Handler:           apiSrv.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		BaseContext:       func(net.Listener) context.Context { return apiCtx },
	}
	go func() {
		if err := a.apiSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			slog.Error("api server exited", "err", err)
		}
	}()

	// Use the server lifetime for work that outlives Start.
	pruner := qlog.NewPruner(a.st.QueryLog(), a.st.Stats(),
		func() int64 { return a.getInt(runCtx, "qlog.retention_days", 90) },
		func() int64 { return a.getInt(runCtx, "stats.retention_days", 365) })
	rollups := stats.NewRunner(a.st.Stats(), a.st.Settings(), time.Minute)
	refreshEvery := time.Duration(a.getInt(ctx, "lists.refresh_hours", 24)) * time.Hour
	changes := a.st.Settings().Changes()

	a.bg = []func(context.Context){
		a.logger.Run,
		pruner.Run,
		a.runTokenCleanup,
		rollups.Run,
		// Secondary zones, on each zone's own SOA schedule.
		a.zoneRefresh.Run,
		// Outbound NOTIFY.
		a.notifier.Run,
		// Keep inbound NOTIFY work alive until shutdown.
		a.notifyIn.Run,
		// The config-sync pull loop.
		a.replica.Run,
		a.runServingRetry,
		func(c context.Context) { a.refresher.Run(c, refreshEvery) },
		func(c context.Context) {
			// The settings as this loop last applied them.
			var applied map[string]string
			for {
				select {
				case <-c.Done():
					return
				case <-changes:
					// Coalesce a burst into one pass.
					for len(changes) > 0 {
						<-changes
					}
					switch cur, err := a.st.Settings().All(c); {
					case err != nil:
						slog.Warn("comparing the settings with the last applied set failed", "err", err)
						applied = nil
					case applied != nil && maps.Equal(applied, cur):
						a.settingsPasses.Add(1)
						continue
					default:
						applied = cur
					}
					a.applySettings(c)
					// Compile, do not download.
					if err := a.refresher.Recompile(c); err != nil {
						slog.Error("recompiling filters after a settings change failed", "err", err)
					}
					a.reconcileDHCP(c)
					a.settingsPasses.Add(1)
				}
			}
		},
	}
	for _, f := range a.bg {
		a.wg.Add(1)
		go func(f func(context.Context)) { defer a.wg.Done(); f(runCtx) }(f)
	}
	a.wg.Add(1)
	go func() { // initial list load; readiness gate for tests
		defer a.wg.Done()
		if err := a.refresher.RefreshAll(runCtx); err != nil {
			slog.Error("initial blocklist refresh failed", "err", err)
		}
		close(a.ready)
	}()
	return nil
}

func (a *App) WaitReady(d time.Duration) {
	select {
	case <-a.ready:
	case <-time.After(d):
	}
}

func (a *App) DNSAddr() string {
	if len(a.servers) == 0 {
		return ""
	}
	return a.servers[0].Addr()
}

func (a *App) HTTPAddr() string { return a.apiAddr }

func (a *App) ReloadClients(ctx context.Context) error { return a.registry.Reload(ctx) }

// ReloadZones rebuilds the served snapshot and installs the routing table it
// implies, in that order: the table is derived from the snapshot, so pushing it
// first would publish the previous reload's routes.
func (a *App) ReloadZones(ctx context.Context) error {
	if err := a.resolver.Reload(ctx); err != nil {
		return err
	}
	// Keep forwarder selection and route installation under the same lock.
	a.routeMu.Lock()
	defer a.routeMu.Unlock()
	a.installConditional(a.fwd.forwarder())
	return nil
}

func (a *App) RefreshFilters(ctx context.Context) error   { return a.refresher.RefreshAll(ctx) }
func (a *App) RecompileFilters(ctx context.Context) error { return a.refresher.Recompile(ctx) }
func (a *App) NotifyZones()                               { a.notifier.Wake() }

func (a *App) RefreshList(ctx context.Context, id int64) error {
	return a.refresher.RefreshOne(ctx, id)
}
func (a *App) NextFilterRefresh() int64 { return a.refresher.NextRefresh() }

// ReloadSettings rebuilds everything applySettings owns — the forwarder, the
// blocking mode, the encrypted listeners — for a caller that wrote settings straight
// into the store rather than through the API.
func (a *App) ReloadSettings(ctx context.Context) error {
	a.applySettings(ctx)
	a.loadPauses(ctx)
	a.reconcileDHCP(ctx)
	return nil
}

// The methods from here to DNSPort are App's api.Syncer half.
func (a *App) PeerURL() string { return a.replica.PeerURL() }

func (a *App) Status() api.SyncStatus {
	if a.replica.PeerURL() != "" {
		return a.replica.Status()
	}
	// Status takes no context — it answers a status endpoint and a background
	// warning strip alike — so the deadline is made here rather than inherited.
	ctx, cancel := context.WithTimeout(context.Background(), syncStatusTimeout)
	defer cancel()
	return a.replicas.Status(ctx)
}

// syncStatusTimeout bounds the store reads behind GET /sync/status on a main.
const syncStatusTimeout = 5 * time.Second

func (a *App) Forget(ctx context.Context, instanceID string) error {
	return a.replicas.Forget(ctx, instanceID)
}

func (a *App) NewPairingCode(ctx context.Context) (string, int64, error) {
	return a.replicas.NewPairingCode(ctx)
}

// Pair spends a code on one replica and answers what that box needs to follow this
// one: its secret and the port to transfer from.
func (a *App) Pair(ctx context.Context, req api.PairRequest) (api.PairResult, error) {
	secret, err := a.replicas.Pair(ctx, req.Code, req.InstanceID, req.DNSAddr)
	if errors.Is(err, confsync.ErrPairingRefused) {
		return api.PairResult{}, api.ErrPairingRefused
	}
	if err != nil {
		return api.PairResult{}, err
	}
	// After the code is spent, not before: Registry.Pair refuses a bad code without
	// a side effect, and a key minted ahead of it would be one more key on the TSIG
	// page for every guess somebody made.
	if _, err := a.ensureSyncKey(ctx); err != nil {
		return api.PairResult{}, err
	}
	return api.PairResult{Secret: secret, DNSPort: a.DNSPort()}, nil
}

// ensureSyncKey is the key a main's replicas transfer under, made on the first
// pairing because the operator never picks one.
func (a *App) ensureSyncKey(ctx context.Context) (int64, error) {
	id, err := a.st.Settings().GetInt(ctx, "sync.tsig_key_id")
	if err != nil {
		return 0, err
	}
	if id != 0 {
		switch _, found, err := a.st.TSIGKeys().Get(ctx, id); {
		case err != nil:
			return 0, err
		case found:
			return id, nil
		}
	}
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return 0, err
	}
	// Use the lowercase base32 prefix to generate a DNS-safe key name.
	id, err = a.st.TSIGKeys().Create(ctx, store.TSIGKey{
		Name:      "sync-" + strings.ToLower(rand.Text()[:6]) + ".",
		Algorithm: "hmac-sha256.",
		Secret:    base64.StdEncoding.EncodeToString(secret),
		CreatedAt: time.Now().UnixMilli(),
	})
	if err != nil {
		return 0, err
	}
	// Record the replica before acknowledging pairing.
	if err := a.st.Settings().Set(ctx, "sync.tsig_key_id", strconv.FormatInt(id, 10)); err != nil {
		return 0, err
	}
	return id, nil
}

func (a *App) Authenticate(ctx context.Context, secret string) (string, bool, error) {
	return a.replicas.Authenticate(ctx, secret)
}

// Heartbeat maps the registry's "forgotten while probing" onto the API's,
// for Pair's reason: the endpoint that turns it into a 401 is over there.
func (a *App) Heartbeat(ctx context.Context, instanceID string, applied int64, dhcp bool) error {
	err := a.replicas.Heartbeat(ctx, instanceID, applied, dhcp)
	if errors.Is(err, confsync.ErrNotRegistered) {
		return api.ErrNotRegistered
	}
	return err
}

// Follow is the replica half of the same handshake, with confsync's refusal mapped
// onto the API's for Pair's reason.
func (a *App) Follow(ctx context.Context, peerURL, code string) error {
	err := a.replica.Follow(ctx, peerURL, code)
	if errors.Is(err, confsync.ErrFollowRefused) {
		slog.Warn("pairing with the main was refused", "peer", peerURL, "err", err)
		return api.ErrFollowRefused
	}
	return err
}

// DNSPort is the port this box answers DNS on, which a replica joins its peer URL's
// host to when sync.primary_dns names no override.
func (a *App) DNSPort() int {
	if len(a.cfg.DNSListen) > 0 {
		if _, port, err := net.SplitHostPort(a.cfg.DNSListen[0]); err == nil {
			if n, err := strconv.Atoi(port); err == nil {
				return n
			}
		}
	}
	return 53
}

// replicaHookTimeout bounds the store reads behind the two hooks below.
const replicaHookTimeout = 2 * time.Second

// replicaMayTransfer is zones.ReplicaAllow: the request signed with the key
// sync.tsig_key_id designates, from a box registered as a replica.
func (a *App) replicaMayTransfer(keyName string, peer netip.Addr) bool {
	ctx, cancel := context.WithTimeout(context.Background(), replicaHookTimeout)
	defer cancel()
	syncKey := a.replicas.SyncKeyName(ctx)
	if syncKey == "" || !strings.EqualFold(keyName, syncKey) {
		return false
	}
	reps, err := a.replicas.List(ctx)
	if err != nil {
		slog.Warn("reading the registered replicas failed; the transfer is left to allow_transfer",
			"peer", peer, "err", err)
		return false
	}
	for _, r := range reps {
		if ip, ok := replicaIP(r.DNSAddr); ok && ip == peer {
			return true
		}
	}
	return false
}

// replicaNotifyTargets is zones.ReplicaTargets: every registered replica that is not
// stale, signed with the sync key.
func (a *App) replicaNotifyTargets(ctx context.Context) ([]zones.NotifyTarget, error) {
	ctx, cancel := context.WithTimeout(ctx, replicaHookTimeout)
	defer cancel()
	// Propagate registry errors so reconciliation cannot mistake a failed
	// read for an empty replica set and remove valid targets.
	reps, err := a.replicas.List(ctx)
	if err != nil {
		return nil, err
	}
	if len(reps) == 0 {
		return nil, nil
	}
	// No designated key means no replica is following this main's zones at
	// all: a replica's derived secondaries transfer under the sync key, so
	// there is nothing an unsigned NOTIFY would usefully invite.
	syncKey := a.replicas.SyncKeyName(ctx)
	if syncKey == "" {
		return nil, nil
	}
	var out []zones.NotifyTarget
	for _, r := range reps {
		if r.Stale {
			continue
		}
		// dns_addr is exactly the `host:port` half of one notify_to entry, so
		// it is read by that format's own parser rather than assembled here:
		// an address the format cannot express is dropped with a line saying
		// so, instead of becoming a target nothing can ever send to.
		ts, err := zones.ParseNotifyTo(r.DNSAddr + " key:" + syncKey)
		if err != nil {
			slog.Warn("a registered replica's dns_addr is not a usable notify target",
				"instance_id", r.InstanceID, "dns_addr", r.DNSAddr, "err", err)
			continue
		}
		out = append(out, ts...)
	}
	return out, nil
}

// replicaIP extracts the registered DNS address for transfer authorization.
func replicaIP(dnsAddr string) (netip.Addr, bool) {
	host, _, err := net.SplitHostPort(dnsAddr)
	if err != nil {
		return netip.Addr{}, false
	}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return netip.Addr{}, false
	}
	// Unmapped, because the peer a transfer arrives from is (see peerAddr):
	// ::ffff:10.0.0.6 and 10.0.0.6 are one address, and must compare equal.
	return ip.Unmap(), true
}

func (a *App) Shutdown(ctx context.Context) error {
	if a.apiCancel != nil {
		// Cancel request contexts before waiting for handlers to finish.
		a.apiCancel()
	}
	if a.apiSrv != nil {
		_ = a.apiSrv.Shutdown(ctx)
	}
	var errs []error
	for _, s := range a.servers {
		if err := s.Shutdown(ctx); err != nil {
			errs = append(errs, err)
		}
	}
	// Cancel before stopping the listeners so an in-flight settings update cannot
	// restart them during shutdown.
	if a.cancel != nil {
		a.cancel()
	}
	// The encrypted listeners the reconciler is holding, if any — a.servers
	// above is only ever the plain :53 listeners built once in Start.
	if err := a.serving.shutdownAll(ctx); err != nil {
		errs = append(errs, err)
	}
	a.wg.Wait() // qlog drains its buffer on ctx cancel before returning
	// The lease poller is not in a.wg — Manager.Start owns it, and it outlives the
	// goroutine that called Start.
	if a.dhcp != nil {
		a.dhcp.Wait()
	}
	if f := a.fwd.forwarder(); f != nil {
		_ = f.Close()
	}
	// Joined rather than "first wins": a socket that would not close is a
	// separate fact from a store that would not close, and the caller
	// (cmd/dnsaur) prints whatever comes back.
	errs = append(errs, a.st.Close())
	return errors.Join(errs...)
}
