package api

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/url"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/aloks98/dnsaur/internal/filter"
	"github.com/aloks98/dnsaur/internal/qlog"
	"github.com/aloks98/dnsaur/internal/store"
	"github.com/aloks98/dnsaur/internal/upstream"
)

// A validator returns why a value is refused, so the 400 can say it.
var editableSettings = map[string]func(string) error{
	"upstreams":             validUpstreams,
	"upstream.strategy":     oneOf("failover", "fastest", "race"),
	"blocking.mode":         oneOf("null-ip", "nxdomain"),
	"blocking.ttl":          nonNegInt,
	"cache.min_ttl":         nonNegInt,
	"cache.max_ttl":         nonNegInt,
	"cache.max_entries":     nonNegInt,
	"cache.serve_stale_for": nonNegInt,
	"lists.refresh_hours":   positiveInt,
	"qlog.retention_days":   nonNegInt,
	"qlog.privacy":          oneOf("full", "anon", "none"),
	qlog.ExclusionsKey: func(v string) error {
		_, err := qlog.ParseExclusions(v)
		return err
	},
	"stats.retention_days":  positiveInt,
	"serve.dot.enabled":     boolean,
	"serve.dot.listen":      listenAddr,
	"serve.doh.enabled":     boolean,
	"serve.doh.listen":      listenAddr,
	"serve.tls.cert":        absPathOrEmpty,
	"serve.tls.key":         absPathOrEmpty,
	syncPeerURLSetting:      peerURL,
	syncTokenSetting:        anyString,
	"sync.interval_seconds": syncInterval,
	"sync.primary_dns":      hostPortOrEmpty,
	// Only the main renderer may set dhcp.ha_standby and dhcp.ha_primary so both
	// peers agree on the pair.
	"dhcp.domain":             domainSuffixOrEmpty,
	"dhcp.lease_seconds":      atLeast(300),
	"dhcp.lease_poll_seconds": atLeast(2),
	"dhcp.ha_port":            portNumber,
	"serve.dhcp_interfaces":   interfaceList,
}

func atLeast(floor int64) func(string) error {
	return func(v string) error {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n < floor {
			return fmt.Errorf("must be a whole number of seconds, %d or more", floor)
		}
		return nil
	}
}

// portNumber validates the port Kea uses in both peers' HA URLs.
func portNumber(v string) error {
	n, err := strconv.Atoi(v)
	if err != nil || n < 1 || n > 65535 {
		return errors.New("must be a port number, 1-65535")
	}
	return nil
}

func domainSuffixOrEmpty(v string) error {
	if v == "" {
		return nil
	}
	if !validDomainLabels(v, false) {
		return errors.New("must be a domain suffix like home.lan, with no trailing dot")
	}
	return nil
}

// interfaceList is the grammar for serve.dhcp_interfaces: empty — Kea binds every
// interface — or comma-separated interface names ("eth0", "eth0.10").
func interfaceList(v string) error {
	if strings.TrimSpace(v) == "" {
		return nil
	}
	for _, part := range strings.Split(v, ",") {
		name := strings.TrimSpace(part)
		if name == "" {
			return errors.New("an entry is empty; separate interface names with one comma")
		}
		if strings.ContainsAny(name, " \t/") {
			return fmt.Errorf("%q is not an interface name", name)
		}
	}
	return nil
}

// validUpstreams runs the same parser applySettings runs, so a value that
// saves is a value that will build a forwarder.
func validUpstreams(v string) error {
	_, err := upstream.ParseUpstreams(v)
	return err
}

func oneOf(vals ...string) func(string) error {
	return func(v string) error {
		if slices.Contains(vals, v) {
			return nil
		}
		return fmt.Errorf("must be one of: %s", strings.Join(vals, ", "))
	}
}

func nonNegInt(v string) error {
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n < 0 {
		return errors.New("must be a whole number, zero or more")
	}
	return nil
}

// positiveInt rejects zero because lists.refresh_hours drives a ticker
// that would panic on the next start.
func positiveInt(v string) error {
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n < 1 {
		return errors.New("must be a whole number, one or more")
	}
	return nil
}

// boolean accepts only the literal strings "true" and "false" used by clients.
func boolean(v string) error {
	if v == "true" || v == "false" {
		return nil
	}
	return errors.New("must be true or false")
}

// listenAddr checks the shape a net.Listen call needs — a host (possibly empty,
// meaning all interfaces) and a numeric port — without attempting to bind it.
func listenAddr(v string) error {
	_, port, err := net.SplitHostPort(v)
	if err != nil {
		return fmt.Errorf("must be a host:port address: %w", err)
	}
	n, err := strconv.Atoi(port)
	if err != nil || n < 1 || n > 65535 {
		return errors.New("port must be numeric, 1-65535")
	}
	return nil
}

// absPathOrEmpty is the grammar for serve.tls.cert/key: empty (no certificate
// configured yet) or an absolute path.
func absPathOrEmpty(v string) error {
	if v == "" || filepath.IsAbs(v) {
		return nil
	}
	return errors.New("must be an absolute path")
}

// peerURL is the grammar for sync.peer_url: empty (this instance is a main) or an
// absolute http/https URL naming the main it follows.
func peerURL(v string) error {
	if v == "" {
		return nil
	}
	u, err := url.Parse(v)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return errors.New("must be an absolute http or https URL")
	}
	if (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" || u.User != nil {
		return errors.New("must be a scheme and host only, with no path, query or credentials")
	}
	return nil
}

// anyString accepts whatever was sent, for sync.token: it is a credential minted on
// another box, and this one has no grammar to judge it by.
func anyString(string) error { return nil }

// syncInterval is the replica's poll period in seconds.
func syncInterval(v string) error {
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n < 5 {
		return errors.New("must be a whole number of seconds, five or more")
	}
	return nil
}

func hostPort(v string) error {
	if err := listenAddr(v); err != nil {
		return err
	}
	if host, _, _ := net.SplitHostPort(v); host == "" {
		return errors.New("must name a host, not just a port")
	}
	return nil
}

// An empty sync.primary_dns defaults to the peer URL's host on port 53.
func hostPortOrEmpty(v string) error {
	if v == "" {
		return nil
	}
	return hostPort(v)
}

// validateCrossField runs after the per-key validator, with the value that is about
// to be written and the store's current values for everything else.
func (s *Server) validateCrossField(ctx context.Context, key, value string, current map[string]string) error {
	switch key {
	case syncPeerURLSetting:
		if value != "" && current[syncTokenSetting] == "" {
			// Validate the token first so enabling sync cannot leave a replica
			// polling without credentials.
			return errors.New("set sync.token first")
		}
		return nil
	case syncTokenSetting:
		if value == "" && current[syncPeerURLSetting] != "" {
			return errors.New("clear sync.peer_url first")
		}
		return nil
	case "serve.dot.enabled", "serve.doh.enabled":
		if value != "true" {
			// Allow disabling a protocol even if its certificate is missing.
			return nil
		}
		return validCertPair(current["serve.tls.cert"], current["serve.tls.key"])
	case "serve.tls.cert", "serve.tls.key":
		cert, certKey := current["serve.tls.cert"], current["serve.tls.key"]
		if key == "serve.tls.cert" {
			cert = value
		} else {
			certKey = value
		}
		if cert == "" || certKey == "" {
			// Allow either keypair path to be configured first while the listener
			// is disabled.
			if current["serve.dot.enabled"] == "true" || current["serve.doh.enabled"] == "true" {
				return errors.New("turn DNS-over-TLS and DNS-over-HTTPS off before clearing the certificate")
			}
			return nil
		}
		return validCertPair(cert, certKey)
	default:
		return nil
	}
}

func validCertPair(cert, key string) error {
	if cert == "" || key == "" {
		return errors.New("set serve.tls.cert and serve.tls.key first")
	}
	if _, err := tls.LoadX509KeyPair(cert, key); err != nil {
		return err
	}
	return nil
}

func (s *Server) settingsRoutes() {
	s.route("GET /api/v1/settings", s.requireAuth(s.handleSettingsGet))
	s.route("PUT /api/v1/settings", s.requireAuth(s.handleSettingsPut))
	s.route("GET /api/v1/resolver/status", s.requireAuth(s.handleResolverStatus))
	s.route("POST /api/v1/backup", s.requireAuth(s.handleBackup))
	s.route("GET /api/v1/blocking", s.requireAuth(s.handleBlockingGet))
	s.route("POST /api/v1/blocking/pause", s.requireAuth(s.managed(s.handlePause)))
	s.route("DELETE /api/v1/blocking/pause", s.requireAuth(s.managed(s.handleResume)))
}

// handleBackup writes a consistent SQLite snapshot under the configured data
// directory.
func (s *Server) handleBackup(w http.ResponseWriter, r *http.Request) {
	path, size, err := s.deps.Store.Backup(r.Context(), filepath.Join(s.deps.DataDir, "backups"))
	switch {
	case errors.Is(err, store.ErrNoBackup):
		errJSON(w, http.StatusConflict, err.Error())
	case err != nil:
		// Report copy failures separately so operators know to check the
		// filesystem.
		slog.Error("backup failed", "err", err)
		errJSON(w, http.StatusInternalServerError, "couldn't write the backup: "+err.Error())
	default:
		created(w, path, backupResult{Path: path, Bytes: size})
	}
}

type backupResult struct {
	Path  string `json:"path"`
	Bytes int64  `json:"bytes"`
}

func (s *Server) handleSettingsGet(w http.ResponseWriter, r *http.Request) {
	all, err := s.deps.Store.Settings().All(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	// Keep internal bookkeeping and credentials out of settings responses.
	for k := range all {
		if strings.HasPrefix(k, "instance.") || internalSetting(k) || k == syncTokenSetting {
			delete(all, k)
		}
	}
	writeJSON(w, http.StatusOK, all)
}

// resolverStatus reports listener state and certificate health independently of
// configuration.
type resolverStatus struct {
	// EncryptionDowngraded indicates invalid encrypted upstreams caused a fallback
	// to plaintext defaults.
	EncryptionDowngraded bool `json:"encryption_downgraded"`
	// Reason is the parse failure, verbatim, or "" when nothing is wrong.
	Reason string `json:"reason"`
	// Serving tracks configured and bound listeners independently for each
	// encrypted protocol.
	Serving servingStatus `json:"serving"`
	// Certificate is the loaded certificate's expiry, or absent entirely
	// when none has ever loaded successfully.
	Certificate *certificateStatus `json:"certificate,omitempty"`
	// Sync is this instance's relationship to a main, or its own replicas.
	Sync SyncStatus `json:"sync"`
	// DHCP includes the engine status so the warning strip needs only one request.
	DHCP dhcpStatusView `json:"dhcp"`
}

// servingStatus carries DoT and DoH's api.ProtocolStatus side by side.
type servingStatus struct {
	DoT ProtocolStatus `json:"dot"`
	DoH ProtocolStatus `json:"doh"`
}

// certificateStatus is the loaded certificate's expiry as the API reports it.
type certificateStatus struct {
	NotAfter     time.Time `json:"not_after"`
	ExpiringSoon bool      `json:"expiring_soon"`
}

// handleResolverStatus answers the one round trip the settings page makes for server
// state.
func (s *Server) handleResolverStatus(w http.ResponseWriter, r *http.Request) {
	var out resolverStatus
	if s.deps.ResolverStatus != nil {
		out.EncryptionDowngraded, out.Reason = s.deps.ResolverStatus.UpstreamDowngrade()
		dot, doh := s.deps.ResolverStatus.Serving()
		out.Serving = servingStatus{DoT: dot, DoH: doh}
		if notAfter, expiringSoon, ok := s.deps.ResolverStatus.CertExpiry(); ok {
			out.Certificate = &certificateStatus{NotAfter: notAfter, ExpiringSoon: expiringSoon}
		}
	}
	out.Sync = s.syncStatus()
	out.DHCP = s.dhcpStatus()
	writeJSON(w, http.StatusOK, out)
}

// protocolEnabledKey identifies listener toggles that must be applied after
// certificate changes.
func protocolEnabledKey(key string) bool {
	return key == "serve.dot.enabled" || key == "serve.doh.enabled"
}

// settingsPhases orders a batch so dependent listeners are disabled before
// credential changes and enabled only after validation.
var settingsPhases = []func(key, value string) bool{
	func(k, v string) bool { return (protocolEnabledKey(k) && v != "true") || clearingPeer(k, v) },
	func(k, _ string) bool { return k == "serve.tls.cert" },
	func(k, _ string) bool { return k == "serve.tls.key" },
	func(k, _ string) bool { return k == syncTokenSetting },
	func(k, v string) bool { return !protocolEnabledKey(k) && !stagedFirst(k) && !clearingPeer(k, v) },
	func(k, v string) bool { return protocolEnabledKey(k) && v == "true" },
}

// clearingPeer reports whether this write stops following a main — the promotion.
func clearingPeer(k, v string) bool { return k == syncPeerURLSetting && v == "" }

// stagedFirst names the credentials phases 2-4 judge, because a key later in
// the same write is validated against them.
func stagedFirst(k string) bool {
	return k == "serve.tls.cert" || k == "serve.tls.key" || k == syncTokenSetting
}

// orderSettings sorts the keys of a write into settingsPhases order, sorted
// within each phase so the same body always fails on the same key.
func orderSettings(values map[string]string) []string {
	keys := slices.Sorted(maps.Keys(values))
	ordered := make([]string, 0, len(keys))
	for _, inPhase := range settingsPhases {
		for _, k := range keys {
			if inPhase(k, values[k]) {
				ordered = append(ordered, k)
			}
		}
	}
	return ordered
}

// settingsWrite reads the body of PUT /settings, which takes two shapes: a map of
// settings, and the original single `{"key": ..., "value": ...}`.
func settingsWrite(w http.ResponseWriter, r *http.Request) (map[string]string, bool) {
	raw, ok := decodeOr400[map[string]any](w, r)
	if !ok {
		return nil, false
	}
	values := make(map[string]string, len(raw))
	for k, v := range raw {
		sv, isString := v.(string)
		if !isString {
			errJSON(w, http.StatusBadRequest, "invalid json")
			return nil, false
		}
		values[k] = sv
	}
	if key, single := values["key"]; single && len(values) <= 2 {
		return map[string]string{key: values["value"]}, true
	}
	return values, true
}

// handleSettingsPut writes one setting or several.
func (s *Server) handleSettingsPut(w http.ResponseWriter, r *http.Request) {
	values, ok := settingsWrite(w, r)
	if !ok {
		return
	}
	if len(values) == 0 {
		errJSON(w, http.StatusBadRequest, "no settings to write")
		return
	}
	// The pull loop appends a path starting with a slash.
	if v, ok := values[syncPeerURLSetting]; ok {
		values[syncPeerURLSetting] = strings.TrimRight(v, "/")
	}
	if peer := s.peerURL(); peer != "" {
		for key := range values {
			if !store.LocalSettingKey(key) {
				errJSON(w, http.StatusConflict, "managed by "+peer)
				return
			}
		}
	}
	// The per-key validators only ever see one value each.
	current, err := s.deps.Store.Settings().All(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	for _, key := range orderSettings(values) {
		validate, editable := editableSettings[key]
		if !editable {
			errJSON(w, http.StatusBadRequest, "setting not editable: "+key)
			return
		}
		value := values[key]
		if err := validate(value); err != nil {
			// The prefix stays: it is what the existing suite and the web
			// form both key off. The reason is appended, not substituted.
			errJSON(w, http.StatusBadRequest, "invalid value for "+key+": "+err.Error())
			return
		}
		if err := s.validateCrossField(r.Context(), key, value, current); err != nil {
			errJSON(w, http.StatusBadRequest, "invalid value for "+key+": "+err.Error())
			return
		}
		current[key] = value
	}
	if err := s.deps.Store.Settings().SetMany(r.Context(), values); err != nil {
		storeErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

type pauseReq struct {
	GroupID  int64 `json:"group_id"`
	ClientID int64 `json:"client_id"`
	Minutes  int   `json:"minutes"`
}

type pauseTarget struct {
	kind    filter.PauseKind
	id      int64
	groupID int64
}

// A client can inherit a group pause, but changing its own pause only uses id.
func (s *Server) pauseScope(w http.ResponseWriter, r *http.Request, groupID, clientID int64) (pauseTarget, bool) {
	switch {
	case groupID != 0 && clientID != 0:
		errJSON(w, 400, "send group_id or client_id, not both")
	case clientID != 0:
		clients, err := s.deps.Store.Clients().Clients(r.Context())
		if err != nil {
			storeErr(w, err)
			return pauseTarget{}, false
		}
		for _, c := range clients {
			if c.ID == clientID {
				return pauseTarget{kind: filter.PauseClient, id: clientID, groupID: c.GroupID}, true
			}
		}
		errJSON(w, 404, "client not found")
	case groupID != 0:
		groups, err := s.deps.Store.Clients().Groups(r.Context())
		if err != nil {
			storeErr(w, err)
			return pauseTarget{}, false
		}
		if slices.ContainsFunc(groups, func(g store.Group) bool { return g.ID == groupID }) {
			return pauseTarget{kind: filter.PauseGroup, id: groupID, groupID: groupID}, true
		}
		errJSON(w, 404, "group not found")
	default:
		return pauseTarget{kind: filter.PauseGlobal}, true
	}
	return pauseTarget{}, false
}

func (s *Server) handlePause(w http.ResponseWriter, r *http.Request) {
	body, err := decode[pauseReq](r)
	if err != nil {
		errJSON(w, http.StatusBadRequest, "invalid json")
		return
	}
	if body.Minutes < 1 || body.Minutes > 1440 {
		errJSON(w, http.StatusBadRequest, "minutes must be 1-1440")
		return
	}
	target, ok := s.pauseScope(w, r, body.GroupID, body.ClientID)
	if !ok {
		return
	}
	s.deps.Engine.Pause(target.kind, target.id, time.Duration(body.Minutes)*time.Minute)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleResume(w http.ResponseWriter, r *http.Request) {
	target, ok := s.pauseScope(w, r, qInt(r, "group_id"), qInt(r, "client_id"))
	if !ok {
		return
	}
	s.deps.Engine.Pause(target.kind, target.id, 0)
	w.WriteHeader(http.StatusNoContent)
}

// blockingStatus is what a pause control reads.
type blockingStatus struct {
	PausedUntil int64            `json:"paused_until"`
	Scope       filter.PauseKind `json:"scope,omitempty"`
}

func (s *Server) handleBlockingGet(w http.ResponseWriter, r *http.Request) {
	groupID, clientID := qInt(r, "group_id"), qInt(r, "client_id")
	target, ok := s.pauseScope(w, r, groupID, clientID)
	if !ok {
		return
	}
	until, kind := s.deps.Engine.PausedUntil(target.groupID, clientID)
	var ms int64
	if !until.IsZero() {
		ms = until.UnixMilli()
	}
	writeJSON(w, http.StatusOK, blockingStatus{PausedUntil: ms, Scope: kind})
}
