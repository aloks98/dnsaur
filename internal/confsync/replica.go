package confsync

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aloks98/dnsaur/internal/api"
	"github.com/aloks98/dnsaur/internal/store"
)

const (
	peerURLSetting = "sync.peer_url"
	tokenSetting   = "sync.token"
	primaryDNSKey  = "sync.primary_dns"
	// Bookkeeping the replica writes about its own pulls, with SetInternal:
	// none of it is configuration, and a version bump per poll would make
	// the box reconfigure itself every interval.
	appliedVersionSetting = "sync.applied_version"
	// appliedPeerSetting is the peer appliedVersionSetting was applied from.
	appliedPeerSetting = "sync.applied_peer"
	appliedAtSetting   = "sync.applied_at"
	lastPullAtSetting  = "sync.last_pull_at"
	lastErrorSetting   = "sync.last_error"

	// LastErrorSetting identifies the most recent sync error.
	LastErrorSetting = lastErrorSetting
	TokenRefused     = "peer refused the token"

	versionPath = "/api/v1/sync/version"
	bundlePath  = "/api/v1/sync/bundle"
	pairPath    = "/api/v1/sync/pair"

	// probeTimeout bounds the version probe and the pairing call, both a few
	// hundred bytes; fetchTimeout bounds the bundle, which carries every
	// group, client, rule, list assignment, key and zone the main has.
	probeTimeout  = 10 * time.Second
	fetchTimeout  = 60 * time.Second
	maxProbeBytes = 64 << 10
	// maxBundleBytes is the same for the bundle, which is the only large answer:
	// every group, client, list, rule, key and zone definition the main holds.
	maxBundleBytes = 32 << 20
	// maxPeerMessage is how much of what a peer says about a refusal is
	// repeated back: enough for a sentence, and short of a peer writing the
	// settings screen a paragraph.
	maxPeerMessage = 200
	// peerReadTimeout bounds PeerURL's settings read.
	peerReadTimeout = 5 * time.Second

	// minIntervalSeconds mirrors the settings validator's floor. A stored
	// value below it (or unparseable) is not a reason to spin.
	minIntervalSeconds = 5
	minInterval        = minIntervalSeconds * time.Second
	// defaultInterval is defaultSettings()' sync.interval_seconds.
	defaultInterval = 30 * time.Second
	// idleInterval is how often a box with no peer looks again.
	idleInterval = 5 * time.Second
)

// Reloader refreshes the running configuration after a replica applies a bundle.
type Reloader interface {
	ReloadClients(ctx context.Context) error
	RecompileFilters(ctx context.Context) error
	ReloadZones(ctx context.Context) error
	ReloadSettings(ctx context.Context) error
	// RefreshFilters downloads every enabled list and then compiles.
	RefreshFilters(ctx context.Context) error
}

// Replica is the pull loop: every interval it asks the main whether its
// config_version moved, and applies the bundle when it has.
type Replica struct {
	st     store.Store
	reload Reloader
	// client has no Timeout of its own: each request carries its own
	// deadline, and the two differ by an order of magnitude.
	client              *http.Client
	now                 func() time.Time
	instanceID, dnsAddr string
	dhcp                bool

	// dnsPort is the DNS port the peer last advertised in a probe, which is what a
	// derived secondary transfers from when sync.primary_dns names no override.
	dnsPort atomic.Int64

	// pullMu is held for the length of a cycle, so two can never be in
	// flight together.
	pullMu sync.Mutex
	// kick is how something that cannot wait out an interval — a pairing just stored
	// — tells the poll loop to go now.
	kick chan struct{}

	mu   sync.Mutex
	last api.SyncStatus
	// runCtx is non-nil while Run is in its loop, which is how Follow knows whether
	// there is a loop to wake at all.
	runCtx context.Context
	// peer is the last peer URL successfully read, the answer PeerURL falls back to
	// when the store will not answer.
	peer atomic.Value // string
}

// dhcp says whether this box runs a DHCP engine of its own (its kea_socket names
// one).
func NewReplica(st store.Store, reload Reloader, instanceID, dnsAddr string, dhcp bool) *Replica {
	return &Replica{
		st:     st,
		reload: reload,
		client: &http.Client{
			// A redirect is never followed.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		now:        time.Now,
		instanceID: instanceID,
		dnsAddr:    dnsAddr,
		dhcp:       dhcp,
		kick:       make(chan struct{}, 1),
	}
}

// ErrFollowRefused is a main that would not spend the code: mistyped, expired,
// already used, or guessed at five times.
var ErrFollowRefused = errors.New("the main refused the pairing code")

// Follow exchanges the pairing code for a replica credential and saves it with the
// main URL in one write.
func (r *Replica) Follow(ctx context.Context, peerURL, code string) error {
	peer, err := ParsePeerURL(strings.TrimSpace(peerURL))
	if err != nil {
		return err
	}
	// Normalised here as well as on the main, so the case and the grouping
	// dash are the operator's to get wrong on either screen.
	body, err := json.Marshal(api.PairRequest{
		Code:       normalizePairingCode(strings.TrimSpace(code)),
		InstanceID: r.instanceID,
		DNSAddr:    r.dnsAddr,
	})
	if err != nil {
		return err
	}
	result, err := r.pair(ctx, peer, body)
	if err != nil {
		return err
	}
	if result.DNSPort > 0 {
		// The pairing carries the main's DNS port too, so the secondaries
		// the pull below derives are built on it rather than on 53 until
		// the first probe that answers one.
		r.dnsPort.Store(int64(result.DNSPort))
	}
	// One write: half of it is the broken state the settings validator
	// refuses to be put in by hand.
	if err := r.st.Settings().SetMany(ctx, map[string]string{
		peerURLSetting: peer, tokenSetting: result.Secret,
	}); err != nil {
		return fmt.Errorf("storing what %s paired: %w", peer, err)
	}
	// Handed to the poll loop rather than run beside it.
	if !r.wake() {
		go func() {
			if err := r.PullOnce(context.Background()); err != nil {
				slog.Warn("the first pull after pairing failed", "peer", peer, "err", err)
			}
		}()
	}
	return nil
}

// wake asks the poll loop to pull now instead of at its next tick, and reports
// whether there was a loop to ask.
func (r *Replica) wake() bool {
	r.mu.Lock()
	running := r.runCtx != nil
	r.mu.Unlock()
	if !running {
		return false
	}
	select {
	case r.kick <- struct{}{}:
	default:
	}
	return true
}

// pair is Follow's one request, kept apart so the response body is closed
// before anything is written to the store.
func (r *Replica) pair(ctx context.Context, peer string, body []byte) (api.PairResult, error) {
	var result api.PairResult
	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, peer+pairPath, bytes.NewReader(body))
	if err != nil {
		return result, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	// No Authorization: the code is the proof. The client's
	// CheckRedirect still applies, so a 3xx is reported rather than
	// followed — a redirect here would carry the code to whatever answered.
	resp, err := r.client.Do(req)
	if err != nil {
		return result, err
	}
	defer func() { _ = resp.Body.Close() }()
	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusForbidden:
		return result, fmt.Errorf("%w: %s", ErrFollowRefused, peerMessage(resp))
	case http.StatusTooManyRequests:
		// The main never looked at the code: its throttle is per source
		// address and measured in a minute, so what this costs is a wait,
		// not the code.
		drain(resp)
		return result, errors.New("the main is refusing attempts for now — wait a minute and try again")
	case http.StatusNotFound:
		// A peer with no pairing route is a main too old to pair with,
		// which the operator fixes by upgrading it — not by retyping the
		// code, and not by looking for a network fault.
		drain(resp)
		return result, errors.New("that box has no pairing endpoint")
	case http.StatusConflict:
		if mainURL, ok := strings.CutPrefix(peerMessage(resp), "managed by "); ok {
			return result, fmt.Errorf("that box is a replica of %s", mainURL)
		}
		return result, statusErr(peer+pairPath, resp)
	default:
		drain(resp)
		return result, statusErr(peer+pairPath, resp)
	}
	if err := decodeLimited(resp.Body, maxProbeBytes, peer+pairPath, &result); err != nil {
		return result, err
	}
	if result.Secret == "" {
		return result, fmt.Errorf("%s answered no secret", peer+pairPath)
	}
	return result, nil
}

// peerMessage is what the peer said about a refusal — the {"error": …} every
// handler in this API answers with — and its status when it said nothing
// this build can read. Clipped, because it ends up in an error the settings
// screen shows and a peer is not the judge of how long that line is.
func peerMessage(resp *http.Response) string {
	var e struct {
		Error string `json:"error"`
	}
	if err := decodeLimited(resp.Body, maxProbeBytes, "", &e); err != nil || e.Error == "" {
		return resp.Status
	}
	// Runes, so a clip never lands in the middle of one.
	if msg := []rune(e.Error); len(msg) > maxPeerMessage {
		return string(msg[:maxPeerMessage]) + "…"
	}
	return e.Error
}

// ParsePeerURL is the grammar for the main a box follows: an absolute http or https
// URL, scheme and host and nothing else, returned with the one trailing slash an
// operator pastes taken back off.
func ParsePeerURL(s string) (string, error) {
	u, err := url.Parse(s)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", errors.New("must be an absolute http or https URL")
	}
	if (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" || u.User != nil {
		return "", errors.New("must be a scheme and host only, with no path, query or credentials")
	}
	return u.Scheme + "://" + u.Host, nil
}

// PeerURL is the main this box follows, "" when it follows none.
func (r *Replica) PeerURL() string {
	ctx, cancel := context.WithTimeout(context.Background(), peerReadTimeout)
	defer cancel()
	v, _, err := r.st.Settings().Get(ctx, peerURLSetting)
	if err != nil {
		slog.Warn("reading the sync peer failed, keeping the last one known", "err", err)
		last, _ := r.peer.Load().(string)
		return last
	}
	r.peer.Store(v)
	return v
}

// Status is what the settings screen and the warning strip show.
func (r *Replica) Status() api.SyncStatus {
	r.mu.Lock()
	s := r.last
	r.mu.Unlock()
	s.Role = "replica"
	s.PeerURL = r.PeerURL()
	s.PlainHTTP = strings.HasPrefix(s.PeerURL, "http://")
	return s
}

// Run polls until ctx ends.
func (r *Replica) Run(ctx context.Context) {
	r.mu.Lock()
	r.runCtx = ctx
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		r.runCtx = nil
		r.mu.Unlock()
	}()
	for {
		if err := r.PullOnce(ctx); err != nil && ctx.Err() == nil {
			slog.Warn("config sync pull failed", "err", err)
		}
		t := time.NewTimer(r.pollInterval(ctx))
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-r.kick:
			// Something that cannot wait out an interval.
			t.Stop()
		case <-t.C:
		}
	}
}

// pollInterval is how long to wait before looking again: the configured
// interval while following, and idleInterval while not.
func (r *Replica) pollInterval(ctx context.Context) time.Duration {
	if r.PeerURL() == "" {
		return idleInterval
	}
	n, err := r.st.Settings().GetInt(ctx, intervalSetting)
	switch {
	case err != nil:
		return defaultInterval
	case n < minIntervalSeconds:
		// Already refused by the settings validator; a value that got in
		// another way (a hand-edited database) must not become a busy loop.
		return minInterval
	}
	return time.Duration(n) * time.Second
}

// PullOnce is one cycle.
func (r *Replica) PullOnce(ctx context.Context) error {
	r.pullMu.Lock()
	defer r.pullMu.Unlock()
	// The one key that decides whether there is anything to do, before the
	// whole settings table is read for the rest of them: this runs every
	// five seconds on a box that follows nobody.
	peer, _, err := r.st.Settings().Get(ctx, peerURLSetting)
	if err != nil {
		// The store this would record the failure in is the store that just
		// failed. Nothing to write, nothing applied.
		return fmt.Errorf("reading the sync peer: %w", err)
	}
	if peer == "" {
		r.mu.Lock()
		r.last = api.SyncStatus{}
		r.mu.Unlock()
		// Clearing sync.peer_url is the promotion: this box owns its configuration
		// from here, and what it last took from a main is a number it no longer
		// follows.
		if v, _, err := r.st.Settings().Get(ctx, appliedVersionSetting); err == nil && v != "" {
			r.record(ctx, appliedVersionSetting, "")
			r.record(ctx, appliedPeerSetting, "")
		}
		return nil
	}
	all, err := r.st.Settings().All(ctx)
	if err != nil {
		return fmt.Errorf("reading the sync settings: %w", err)
	}

	s := api.SyncStatus{Role: "replica", PeerURL: peer}
	// The last version this peer was known to hold.
	r.mu.Lock()
	if r.last.PeerURL == peer {
		s.PeerVersion = r.last.PeerVersion
	}
	r.mu.Unlock()
	s.AppliedVersion, _ = strconv.ParseInt(all[appliedVersionSetting], 10, 64)
	s.AppliedAt, _ = strconv.ParseInt(all[appliedAtSetting], 10, 64)
	// Fetch the initial bundle even if the main's version is zero.
	applied := all[appliedVersionSetting] != "" && all[appliedPeerSetting] == peer

	err = r.pull(ctx, peer, all, applied, &s)
	s.LastPullAt = r.now().UnixMilli()
	if err != nil {
		s.LastError = err.Error()
	}
	r.mu.Lock()
	r.last = s
	r.mu.Unlock()

	if ctx.Err() != nil {
		// Shutting down. Recording "context canceled" as the last error
		// would leave the Sync band accusing the peer of something this
		// process did to itself, and it would still be there after the
		// restart that cleared it.
		return err
	}
	// Written on every outcome: clearing the last error is how the warning
	// strip goes away on its own once a pull succeeds.
	r.record(ctx, lastPullAtSetting, strconv.FormatInt(s.LastPullAt, 10))
	r.record(ctx, lastErrorSetting, s.LastError)
	return err
}

// record writes one bookkeeping key.
func (r *Replica) record(ctx context.Context, key, value string) {
	if err := r.st.Settings().SetInternal(ctx, key, value); err != nil {
		slog.Warn("recording a config sync pull failed", "key", key, "err", err)
	}
}

// pull is one cycle's work, from the version probe to the reloads. It fills
// s as it goes so a failure still reports how far it got.
func (r *Replica) pull(ctx context.Context, peer string, all map[string]string, applied bool, s *api.SyncStatus) error {
	token := all[tokenSetting]
	reported := int64(0)
	if applied {
		reported = s.AppliedVersion
	}
	probeURL := peer + versionPath + "?applied=" + strconv.FormatInt(reported, 10)
	if r.dhcp {
		probeURL += "&dhcp=1"
	}
	var probe syncVersion
	if err := r.get(ctx, probeTimeout, maxProbeBytes, probeURL, token, &probe); err != nil {
		return err
	}
	s.PeerVersion = probe.ConfigVersion
	if probe.DNSPort > 0 {
		// Kept rather than used and dropped, so a probe that answers without
		// one — an older main — does not move every derived secondary to
		// port 53 for a cycle.
		r.dnsPort.Store(int64(probe.DNSPort))
	}
	if probe.InstanceID != "" && probe.InstanceID == r.instanceID {
		// Pointed at itself: applying its own bundle would be a no-op the
		// operator would never see, and this box would go on refusing its
		// own writes as configuration managed by itself.
		return fmt.Errorf("%s reports this box's own instance.id: a replica cannot follow itself "+
			"(a database restored from the main shares its instance.id — a replica has to be a fresh install)", peer)
	}
	if applied && probe.ConfigVersion == s.AppliedVersion {
		// Nothing to apply, and nothing else to say: the probe above was
		// the heartbeat, and the main has already stamped this box from it.
		return nil
	}

	var b store.Bundle
	if err := r.get(ctx, fetchTimeout, maxBundleBytes, peer+bundlePath, token, &b); err != nil {
		return err
	}
	if err := Validate(b); err != nil {
		return fmt.Errorf("bundle from %s: %w", peer, err)
	}
	if b.ConfigVersion != probe.ConfigVersion {
		// A write landed between the two requests.
		slog.Info("config sync: the peer's version moved while the bundle was being fetched, retrying next cycle",
			"peer", peer, "probed", probe.ConfigVersion, "bundle", b.ConfigVersion)
		return nil
	}
	b.Zones = DeriveZones(b.Zones, primaryDNS(all[primaryDNSKey], peer, int(r.dnsPort.Load())), b.SyncKey)
	if err := r.st.ImportBundle(ctx, b); err != nil {
		return fmt.Errorf("applying the bundle from %s: %w", peer, err)
	}

	s.AppliedVersion, s.AppliedAt = b.ConfigVersion, r.now().UnixMilli()
	var errs []error
	if err := r.st.Settings().SetInternal(ctx, appliedVersionSetting, strconv.FormatInt(s.AppliedVersion, 10)); err != nil {
		errs = append(errs, err)
	}
	if err := r.st.Settings().SetInternal(ctx, appliedPeerSetting, peer); err != nil {
		errs = append(errs, err)
	}
	if err := r.st.Settings().SetInternal(ctx, appliedAtSetting, strconv.FormatInt(s.AppliedAt, 10)); err != nil {
		errs = append(errs, err)
	}
	// The order the API handlers run after their own writes: clients, then the
	// ruleset that groups them, then zones, then the settings the forwarder and the
	// listeners are built from.
	for _, step := range []struct {
		what string
		run  func(context.Context) error
	}{
		{"clients", r.reload.ReloadClients},
		{"filters", r.reload.RecompileFilters},
		{"zones", r.reload.ReloadZones},
		{"settings", r.reload.ReloadSettings},
	} {
		if err := step.run(ctx); err != nil {
			errs = append(errs, fmt.Errorf("reloading %s after the pull: %w", step.what, err))
		}
	}
	r.kickFirstDownload(ctx)
	return errors.Join(errs...)
}

// kickFirstDownload starts a background refresh when the bundle brought a list this
// box has never fetched.
func (r *Replica) kickFirstDownload(ctx context.Context) {
	lists, err := r.st.Filters().Lists(ctx)
	if err != nil {
		slog.Warn("config sync: checking which lists still need downloading failed", "err", err)
		return
	}
	for _, l := range lists {
		// LastRefreshed is 0 until a download of this box's own succeeds,
		// which is exactly the state an imported row starts in.
		if l.Enabled && l.LastRefreshed == 0 {
			go func() {
				if err := r.reload.RefreshFilters(ctx); err != nil {
					slog.Error("config sync: downloading the lists the bundle brought failed", "err", err)
				}
			}()
			return
		}
	}
}

// syncVersion is what GET /sync/version answers: the counter that says
// whether anything changed, the id of the box that answered — so a replica
// pointed at itself can see that it is — and the port that box serves DNS on.
type syncVersion struct {
	ConfigVersion int64  `json:"config_version"`
	InstanceID    string `json:"instance_id"`
	DNSPort       int    `json:"dns_port"`
}

// get reads one JSON document from the peer under its own deadline.
func (r *Replica) get(ctx context.Context, timeout time.Duration, limit int64, url, token string, out any) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	setBearer(req, token)
	resp, err := r.client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		drain(resp)
		return statusErr(url, resp)
	}
	return decodeLimited(resp.Body, limit, url, out)
}

// decodeLimited reads one JSON document, and refuses a body over limit rather than
// decoding the prefix that fits.
func decodeLimited(body io.Reader, limit int64, url string, out any) error {
	lr := &io.LimitedReader{R: body, N: limit + 1}
	err := json.NewDecoder(lr).Decode(out)
	if lr.N <= 0 {
		// Checked before err, because the error a truncated document
		// produces describes the truncation rather than its cause.
		return fmt.Errorf("%s: the answer is larger than the %d byte cap", url, limit)
	}
	if err != nil {
		return fmt.Errorf("%s: %w", url, err)
	}
	return nil
}

// setBearer sends the pull credential, and sends no header at all when there
// is none: an empty Authorization is a header a proxy or a peer may judge
// differently from its absence, and "no token configured" is the honest
// state of a half-configured replica.
func setBearer(req *http.Request, token string) {
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
}

// drain reads what is left of an error response so the connection can go
// back to the idle pool, bounded because a peer answering 500 with a
// gigabyte of HTML is not something to read in full.
func drain(resp *http.Response) { _, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxProbeBytes)) }

// statusErr turns a refusal into the sentence the Sync band shows.
func statusErr(url string, resp *http.Response) error {
	if loc := resp.Header.Get("Location"); loc != "" && resp.StatusCode/100 == 3 {
		// CheckRedirect stopped here deliberately, so the status alone would
		// say nothing an operator could act on.
		return fmt.Errorf("%s: %s, not followed, to %q", url, resp.Status, loc)
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return fmt.Errorf("%s: %s (%s)", url, TokenRefused, resp.Status)
	}
	return fmt.Errorf("%s: %s", url, resp.Status)
}

// primaryDNS uses the transfer override or the peer host with its
// advertised DNS port (default 53).
func primaryDNS(override, peer string, port int) string {
	if override != "" {
		return override
	}
	u, err := url.Parse(peer)
	if err != nil || u.Hostname() == "" {
		return ""
	}
	if port == 0 {
		port = 53
	}
	return net.JoinHostPort(u.Hostname(), strconv.Itoa(port))
}
