package api

import (
	"context"
	"errors"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/aloks98/dnsaur/internal/filter"
	"github.com/aloks98/dnsaur/internal/store"
)

// Syncer is what this package needs from the sync subsystem: a replica's pull loop
// on one side, a main's registry of replicas on the other.
type Syncer interface {
	// PeerURL returns the main's URL or an empty string on the main itself.
	PeerURL() string
	// Status is everything the settings screen and the warning strip show.
	Status() SyncStatus
	// Forget removes one registered replica, by the id it paired with, and revokes
	// its secret.
	Forget(ctx context.Context, instanceID string) error
	// NewPairingCode replaces any live code and returns the expiry in Unix
	// milliseconds.
	NewPairingCode(ctx context.Context) (code string, expiresAt int64, err error)
	// Pair consumes a valid pairing code and registers a replica.
	Pair(ctx context.Context, req PairRequest) (PairResult, error)
	// Authenticate maps the secret a replica presents to the instance id it was
	// minted for.
	Authenticate(ctx context.Context, secret string) (instanceID string, ok bool, err error)
	// Heartbeat records the replica's applied version and DHCP capability on each
	// probe.
	Heartbeat(ctx context.Context, instanceID string, applied int64, dhcp bool) error
	// Follow exchanges the code for credentials and starts the first pull.
	Follow(ctx context.Context, peerURL, code string) error
	// DNSPort supplies the transfer port when the replica has no override.
	DNSPort() int
}

var (
	ErrPairingRefused = errors.New("pairing code refused")
	ErrFollowRefused  = errors.New("the main refused the pairing code")
	// ErrNotRegistered can occur if a replica is forgotten while its probe is in
	// flight.
	ErrNotRegistered = errors.New("no such replica is registered")
)

// Replica is one registered replica as the main records and reports it.
type Replica struct {
	InstanceID string `json:"instance_id"`
	// DNSAddr is where this replica answers DNS (host:port) — the address
	// an AXFR arrives from and a NOTIFY is sent to, which is why it is
	// validated as an address rather than stored as whatever was sent.
	DNSAddr        string `json:"dns_addr"`
	VersionApplied int64  `json:"version_applied"`
	LastSeen       int64  `json:"last_seen"`
	// Stale is set by the main when nothing has been heard for three intervals.
	Stale bool `json:"stale"`
	// DHCP reports whether the replica runs an engine eligible for hot standby.
	DHCP bool `json:"dhcp"`
}

// PairRequest is what a replica posts to POST /sync/pair: the code the operator
// carried from the main's screen, and who is spending it.
type PairRequest struct {
	Code       string `json:"code"`
	InstanceID string `json:"instance_id"`
	// DNSAddr is where this box answers DNS, for the main's registry: the address an
	// AXFR arrives from and a NOTIFY goes to.
	DNSAddr string `json:"dns_addr"`
}

// PairResult contains the replica credential and the main's DNS port.
type PairResult struct {
	Secret  string `json:"secret"`
	DNSPort int    `json:"dns_port"`
}

// SyncStatus is the sync subsystem's whole visible state, on either kind of
// instance.
type SyncStatus struct {
	Role           string    `json:"role"` // "main" | "replica"
	PeerURL        string    `json:"peer_url,omitempty"`
	PeerVersion    int64     `json:"peer_version,omitempty"`
	AppliedVersion int64     `json:"applied_version,omitempty"`
	AppliedAt      int64     `json:"applied_at,omitempty"`
	LastPullAt     int64     `json:"last_pull_at,omitempty"`
	LastError      string    `json:"last_error,omitempty"`
	PlainHTTP      bool      `json:"plain_http,omitempty"`
	SyncKey        string    `json:"sync_key,omitempty"`
	Replicas       []Replica `json:"replicas,omitempty"`
}

func (s *Server) syncRoutes() {
	// Restrict version and bundle reads to paired replicas. A bundle includes TSIG
	// secrets.
	s.route("GET /api/v1/sync/version", s.managed(s.requireReplica(s.handleSyncVersion)))
	s.route("GET /api/v1/sync/bundle", s.managed(s.requireReplica(s.handleSyncBundle)))
	s.route("GET /api/v1/sync/status", s.requireAuth(s.handleSyncStatus))
	// Minting a code and spending one are both a main's business: a replica
	// keeps no registry, so a box that paired with it would be recorded
	// where nothing notifies it and no transfer is let through.
	s.route("POST /api/v1/sync/pairing-code", s.requireAuth(s.managed(s.handlePairingCode)))
	// No auth: the code the operator carried from the main's screen is the
	// proof. See handlePair for what stands in for a credential.
	s.route("POST /api/v1/sync/pair", s.managed(s.handlePair))
	// The replica's own side of the same handshake, and not managed: it is
	// what makes this box a replica, and a box that already follows one is
	// refused by the handler with the peer it is following.
	s.route("POST /api/v1/sync/follow", s.requireAuth(s.handleFollow))
	s.route("DELETE /api/v1/sync/replicas/{instance_id}", s.requireAuth(s.handleReplicaForget))
}

// peerURL is the main this instance follows, "" when it follows none.
func (s *Server) peerURL() string {
	if s.deps.Sync == nil {
		return ""
	}
	return s.deps.Sync.PeerURL()
}

// syncStatus is Syncer.Status with the nil case folded in.
func (s *Server) syncStatus() SyncStatus {
	if s.deps.Sync == nil {
		return SyncStatus{Role: "main"}
	}
	return s.deps.Sync.Status()
}

// managed rejects writes to shared configuration while following another node.
func (s *Server) managed(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if peer := s.peerURL(); peer != "" {
			errJSON(w, http.StatusConflict, "managed by "+peer)
			return
		}
		h(w, r)
	}
}

// requireReplica is the credential the two pull-loop reads take: the secret one
// paired replica was given, presented as a bearer token, and never a session or an
// API token.
func (s *Server) requireReplica(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		header := r.Header.Get("Authorization")
		if len(header) <= len(bearerPrefix) || !strings.EqualFold(header[:len(bearerPrefix)], bearerPrefix) ||
			s.deps.Sync == nil {
			errJSON(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		id, ok, err := s.deps.Sync.Authenticate(r.Context(), header[len(bearerPrefix):])
		if err != nil {
			storeErr(w, err)
			return
		}
		if !ok {
			errJSON(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		next(w, r.WithContext(context.WithValue(r.Context(), replicaKey, id)))
	}
}

// replicaFrom is the instance id requireReplica authenticated. Only the two
// routes behind it ever read this, so the zero value is unreachable.
func replicaFrom(r *http.Request) string {
	id, _ := r.Context().Value(replicaKey).(string)
	return id
}

type syncVersion struct {
	ConfigVersion int64  `json:"config_version"`
	InstanceID    string `json:"instance_id"`
	DNSPort       int    `json:"dns_port"`
}

func (s *Server) handleSyncVersion(w http.ResponseWriter, r *http.Request) {
	// The version probe also reports which configuration the replica has applied.
	switch err := s.deps.Sync.Heartbeat(r.Context(), replicaFrom(r),
		max(qInt(r, "applied"), 0), r.URL.Query().Get("dhcp") == "1"); {
	case errors.Is(err, ErrNotRegistered):
		// Forgotten between the secret being checked and the entry being stamped.
		errJSON(w, http.StatusUnauthorized, "unauthorized")
		return
	case err != nil:
		storeErr(w, err)
		return
	}
	settings := s.deps.Store.Settings()
	version, err := settings.ConfigVersion(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	// instance.id is seeded at first start and never absent in practice;
	// an empty string is a truthful answer either way, and not a reason to
	// fail a probe.
	id, _, err := settings.Get(r.Context(), instanceIDSetting)
	if err != nil {
		storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, syncVersion{
		ConfigVersion: version, InstanceID: id, DNSPort: s.deps.Sync.DNSPort(),
	})
}

const (
	// instanceIDSetting is this box's identity.
	instanceIDSetting = "instance.id"
	// syncTokenSetting is the credential a replica pulls with. Editable,
	// and stripped from GET /settings — see handleSettingsGet.
	syncTokenSetting = "sync.token"
	// syncPeerURLSetting is the main this instance follows, and the one
	// setting that decides which kind of instance it is.
	syncPeerURLSetting = "sync.peer_url"
	// syncReplicasSetting is the main's registry of registered replicas —
	// bookkeeping, not configuration, and stripped from GET /settings for
	// the reason the rollup watermark is.
	syncReplicasSetting = "sync.replicas"
	// syncPairingSetting is the live pairing code — its hash, its expiry and the
	// guesses made against it.
	syncPairingSetting = "sync.pairing"
	// syncKeyIDSetting is the TSIG key this main's replicas transfer under.
	syncKeyIDSetting          = "sync.tsig_key_id"
	syncAppliedVersionSetting = "sync.applied_version"
	// syncAppliedPeerSetting is the peer that version was applied from, so a
	// re-point to a main that happens to be at the same number still pulls.
	syncAppliedPeerSetting = "sync.applied_peer"
	syncAppliedAtSetting   = "sync.applied_at"
	syncLastPullAtSetting  = "sync.last_pull_at"
	syncLastErrorSetting   = "sync.last_error"
	// The main chooses which two instance IDs participate in DHCP failover.
	dhcpHAPrimarySetting = "dhcp.ha_primary"
	dhcpHAStandbySetting = "dhcp.ha_standby"
)

func (s *Server) handleSyncBundle(w http.ResponseWriter, r *http.Request) {
	b, err := s.deps.Store.ExportBundle(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, b)
}

func (s *Server) handleSyncStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.syncStatus())
}

type pairingCode struct {
	Code      string `json:"code"`
	ExpiresAt int64  `json:"expires_at"`
}

func (s *Server) handlePairingCode(w http.ResponseWriter, r *http.Request) {
	if s.deps.Sync == nil {
		errJSON(w, http.StatusServiceUnavailable, "sync unavailable")
		return
	}
	code, expiresAt, err := s.deps.Sync.NewPairingCode(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, pairingCode{Code: code, ExpiresAt: expiresAt})
}

// handlePair is the one unauthenticated write in this API: a box that has not paired
// yet holds no credential to present, so the code the operator carried from this
// main's screen is the proof.
func (s *Server) handlePair(w http.ResponseWriter, r *http.Request) {
	if !s.throttle(w, r) {
		return
	}
	body, ok := decodeOr400[PairRequest](w, r)
	if !ok {
		return
	}
	switch {
	case body.InstanceID == "":
		// An entry keyed on nothing would make Authenticate answer for a
		// stranger; the registry refuses it too, and this says why.
		errJSON(w, http.StatusBadRequest, "instance_id required")
		return
	case strings.Contains(body.InstanceID, "/"):
		// DELETE /sync/replicas/{instance_id} is the only address such an
		// entry has, and a slash in the id is an entry with no address.
		errJSON(w, http.StatusBadRequest, "instance_id must not contain a slash")
		return
	}
	// clientIP falls back to RemoteAddr verbatim when that is not an address
	// at all (a unix socket), and a dns_addr completed from it then fails
	// hostPort below — closed, with the 400 saying so, never recorded.
	addr := withClientHost(body.DNSAddr, s.clientIP(r))
	if err := hostPort(addr); err != nil {
		errJSON(w, http.StatusBadRequest, "dns_addr "+err.Error())
		return
	}
	// A box pairing with itself: the URL in the Follow form names this very
	// instance.
	id, _, err := s.deps.Store.Settings().Get(r.Context(), instanceIDSetting)
	if err != nil {
		storeErr(w, err)
		return
	}
	if id != "" && id == body.InstanceID {
		errJSON(w, http.StatusBadRequest, "a main cannot pair with itself")
		return
	}
	if s.deps.Sync == nil {
		errJSON(w, http.StatusServiceUnavailable, "sync unavailable")
		return
	}
	result, err := s.deps.Sync.Pair(r.Context(), PairRequest{
		Code: body.Code, InstanceID: body.InstanceID, DNSAddr: addr,
	})
	switch {
	case errors.Is(err, ErrPairingRefused):
		// One answer for wrong, expired, voided and already spent. A
		// guesser told which one it was learns whether a code is live.
		errJSON(w, http.StatusForbidden, "pairing code refused")
	case err != nil:
		storeErr(w, err)
	default:
		writeJSON(w, http.StatusOK, result)
	}
}

// followReq is the body of POST /sync/follow: what the operator typed into
// the Sync band on a box that follows nobody yet.
type followReq struct {
	PeerURL string `json:"peer_url"`
	Code    string `json:"code"`
}

// syncFollowTimeout bounds the Follow action, and is what Server.followTimeout is
// set to.
const syncFollowTimeout = 15 * time.Second

func (s *Server) handleFollow(w http.ResponseWriter, r *http.Request) {
	// Not s.managed: following is what makes this box a replica, and the
	// answer to "follow a second main" is to stop following the first, not
	// to go and ask it.
	if peer := s.peerURL(); peer != "" {
		errJSON(w, http.StatusConflict, "already following "+peer)
		return
	}
	body, ok := decodeOr400[followReq](w, r)
	if !ok {
		return
	}
	// Use the same peer URL validation as PUT /settings.
	peer := strings.TrimRight(strings.TrimSpace(body.PeerURL), "/")
	if err := peerURL(peer); peer == "" || err != nil {
		errJSON(w, http.StatusBadRequest, "peer_url must be an absolute http or https URL, scheme and host only")
		return
	}
	if strings.TrimSpace(body.Code) == "" {
		// Sent anyway it would cost one of the five guesses the main allows
		// before it voids the code, which is the operator's code to lose.
		errJSON(w, http.StatusBadRequest, "code required")
		return
	}
	if s.deps.Sync == nil {
		errJSON(w, http.StatusServiceUnavailable, "sync unavailable")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), s.followTimeout)
	defer cancel()
	err := s.deps.Sync.Follow(ctx, peer, body.Code)
	switch {
	case errors.Is(err, ErrFollowRefused):
		// 502: this box did its part and the far one said no. The message
		// is fixed, because what the main was willing to say about which
		// way the code was wrong is not much.
		errJSON(w, http.StatusBadGateway, "the main refused the pairing code")
	case err != nil:
		errJSON(w, http.StatusBadGateway, err.Error())
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

// withClientHost uses the request's client address when a replica advertises only a
// port.
func withClientHost(addr, clientIP string) string {
	host, port, err := net.SplitHostPort(addr)
	if err != nil || host != "" || clientIP == "" {
		return addr
	}
	return net.JoinHostPort(clientIP, port)
}

// internalSetting hides instance bookkeeping from the editable settings API.
func internalSetting(key string) bool {
	switch key {
	case store.StatsWatermarkKey, filter.PausesKey, syncReplicasSetting,
		syncPairingSetting, syncKeyIDSetting,
		syncAppliedVersionSetting, syncAppliedPeerSetting, syncAppliedAtSetting,
		syncLastPullAtSetting, syncLastErrorSetting,
		dhcpHAPrimarySetting, dhcpHAStandbySetting:
		return true
	}
	return false
}

func (s *Server) handleReplicaForget(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("instance_id")
	if id == "" {
		errJSON(w, http.StatusBadRequest, "instance_id required")
		return
	}
	if s.deps.Sync == nil {
		errJSON(w, http.StatusServiceUnavailable, "sync unavailable")
		return
	}
	// Removing a replica that is not registered is the state the caller
	// asked for, so it is not an error — the operator's button is idempotent.
	if err := s.deps.Sync.Forget(r.Context(), id); err != nil {
		storeErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
