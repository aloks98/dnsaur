package api

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"net/netip"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aloks98/dnsaur/internal/auth"
	"github.com/aloks98/dnsaur/internal/dhcp"
	"github.com/aloks98/dnsaur/internal/filter"
	"github.com/aloks98/dnsaur/internal/qlog"
	"github.com/aloks98/dnsaur/internal/store"
	"github.com/aloks98/dnsaur/internal/zones"
)

//go:embed openapi.yaml
var openapiDoc []byte

type Reloader interface {
	ReloadClients(ctx context.Context) error
	ReloadZones(ctx context.Context) error
	// RefreshFilters downloads every enabled list and then compiles.
	RefreshFilters(ctx context.Context) error
	RecompileFilters(ctx context.Context) error
	// RefreshList downloads one list and then compiles, for the row's own
	// "Refresh now". An id naming no list is store.ErrNotFound.
	RefreshList(ctx context.Context, id int64) error
	// NextFilterRefresh is unix ms of the moment the periodic list download runs
	// next, 0 when no cadence is running.
	NextFilterRefresh() int64
	// ReloadSettings re-runs everything a settings write reconfigures — the
	// forwarder, the blocking mode, the encrypted listeners.
	ReloadSettings(ctx context.Context) error
	// NotifyZones wakes the outbound NOTIFY pass.
	NotifyZones()
}

// ZoneRefresher transfers one secondary zone on demand — the manual path behind POST
// /zones/{id}/refresh, as opposed to the SOA schedule the same component runs on its
// own.
type ZoneRefresher interface {
	Refresh(ctx context.Context, zoneID int64) (zones.TransferResult, error)
	// Status is the scheduler's process-local view of one zone: when the next
	// attempt is allowed and how many have failed in a row.
	Status(zoneID int64) (zones.RefreshStatus, bool)
}

// ResolverStatus reports state of the running resolver that the dashboard has to
// show but that is not a setting.
type ResolverStatus interface {
	// UpstreamDowngrade reports whether encrypted upstreams were replaced by
	// plaintext defaults, and why.
	UpstreamDowngrade() (active bool, reason string)
	// Serving reports configured and actual listener state separately for DoT
	// and DoH.
	Serving() (dot, doh ProtocolStatus)
	// CertExpiry reports the loaded certificate's expiry and whether to warn.
	// It returns ok=false until a certificate loads successfully.
	CertExpiry() (notAfter time.Time, expiringSoon, ok bool)
	// DNSListening reports whether any socket is actually answering DNS — a plain
	// listener, or DoT or DoH.
	DNSListening() bool
}

// ProtocolStatus is one encrypted protocol's status as the API reports it.
type ProtocolStatus struct {
	Enabled   bool   `json:"enabled"`
	Listening bool   `json:"listening"`
	Addr      string `json:"addr"`
	Err       string `json:"error,omitempty"`
}

type Deps struct {
	MCPEnv     map[string]bool
	PasskeyEnv map[string]string
	OIDCEnv    map[string]string
	Store      store.Store
	Auth       *auth.Service
	Engine     *filter.Engine
	Reloader   Reloader
	Logger     *qlog.Logger
	// Refresher keeps filter lists current; ZoneRefresher keeps secondary zones
	// current.
	Refresher *filter.Refresher
	// ZoneRefresher may be nil, and is in every test server that has no business
	// transferring zones.
	ZoneRefresher ZoneRefresher
	// ResolverStatus may be nil, and is in every test server with no App behind it.
	ResolverStatus ResolverStatus
	// DHCP is the engine manager: what renders kea-dhcp4's configuration, holds the
	// lease table and knows whether the engine is answering.
	DHCP *dhcp.Manager
	// Sync may be nil, and is in every test server with no App behind it.
	Sync    Syncer
	Version string
	// Static serves the embedded web dashboard on non-/api paths. Nil
	// disables it (e.g. tests that don't care about the SPA).
	Static fs.FS
	// DataDir is config.Config.DataDir — the directory this instance owns.
	DataDir string
	// LeaseHostname looks up the current hostname of a leased address.
	LeaseHostname func(netip.Addr) (string, bool)
	// TrustedProxies are the networks a reverse proxy in front of this server may
	// connect from (config.Config.TrustedProxies).
	TrustedProxies []netip.Prefix
}

// routeReg is one handler registered through route(): the pattern handed to
// the mux, and the handler itself.
type routeReg struct {
	pattern string
	handler http.HandlerFunc
}

type Server struct {
	localAuth  localAuthState
	oidc       oidcLogins
	agentOAuth oauthState
	deps       Deps
	// routes records registrations for route coverage and authentication tests.
	routes      []routeReg
	mux         *http.ServeMux
	toolMux     *http.ServeMux
	buildMuxOne sync.Once
	pathMux     *http.ServeMux
	allow       map[string]string
	// attempts throttles the two unauthenticated endpoints that cost an
	// argon2id hash. See attemptLimiter in auth_handlers.go.
	attempts *attemptLimiter
	// tailHeartbeat is how often an idle SSE stream writes a comment frame
	// (handleQueriesTail).
	tailHeartbeat time.Duration
	// followTimeout bounds POST /sync/follow, which is one pairing request
	// (handleFollow). A field for tailHeartbeat's reason.
	followTimeout time.Duration
}

func New(d Deps) *Server {
	s := &Server{
		deps:          d,
		agentOAuth:    newOAuthState(),
		localAuth:     localAuthState{totp: make(map[string]totpSetup), limiter: newAttemptLimiter(), pending: make(map[string]keyChallenge)},
		oidc:          oidcLogins{limiter: newAttemptLimiter(), pending: make(map[string]*oidcAttempt)},
		attempts:      newAttemptLimiter(),
		tailHeartbeat: sseHeartbeat,
		followTimeout: syncFollowTimeout}
	s.registerRoutes()
	return s
}

// route registers a handler, remembering both the pattern and the handler — see the
// routes field.
func (s *Server) route(pattern string, h http.HandlerFunc) {
	s.routes = append(s.routes, routeReg{pattern, h})
}

func (s *Server) registerRoutes() {
	s.route("GET /api/v1/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "version": s.deps.Version})
	})
	s.route("GET /api/v1/readyz", s.handleReadyz)
	s.route("GET /api/v1/openapi.yaml", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/yaml")
		_, _ = w.Write(openapiDoc)
	})
	s.authRoutes()
	s.passkeyRoutes()
	s.route("GET /api/v1/settings/mcp", s.localSession(s.mcpSettings))
	s.route("PUT /api/v1/settings/mcp", s.localSession(s.updateMCPSettings))
	s.settingsRoutes()
	s.clientsRoutes()
	s.filtersRoutes()
	s.queriesRoutes()
	s.tokensRoutes()
	s.zonesRoutes()
	s.zoneRecordsRoutes()
	s.zoneFileRoutes()
	s.tsigKeysRoutes()
	s.notifiesRoutes()
	s.syncRoutes()
	s.dhcpRoutes()
	s.route("/api/", func(w http.ResponseWriter, r *http.Request) {
		// Report unsupported methods as 405 and list the allowed methods.
		if allow := s.allowedMethods(r); allow != "" {
			w.Header().Set("Allow", allow)
			errJSON(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		errJSON(w, http.StatusNotFound, "not found")
	})
}

// readyzTimeout bounds the store ping.
const readyzTimeout = 2 * time.Second

// handleReadyz requires a working store and a bound DNS listener.
func (s *Server) handleReadyz(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), readyzTimeout)
	defer cancel()
	if err := s.deps.Store.Ping(ctx); err != nil {
		errJSON(w, http.StatusServiceUnavailable, "storage unavailable")
		return
	}
	// Nil ResolverStatus means no App behind this server, which is every test
	// fixture and nothing in production.
	if s.deps.ResolverStatus == nil || !s.deps.ResolverStatus.DNSListening() {
		errJSON(w, http.StatusServiceUnavailable, "no DNS listener is bound")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// buildMux turns the recorded routes slice into a real *http.ServeMux.
func (s *Server) buildMux() {
	s.buildMuxOne.Do(func() {
		mux := http.NewServeMux()
		pathMux := http.NewServeMux()
		methods := map[string][]string{}
		for _, rt := range s.routes {
			mux.HandleFunc(rt.pattern, rt.handler)
			method, path, ok := strings.Cut(rt.pattern, " ")
			if !ok {
				continue // the method-less "/api/" catch-all itself
			}
			if methods[path] == nil {
				// Registered once per path; a second HandleFunc for the same pattern
				// panics.
				pathMux.Handle(path, http.NotFoundHandler())
			}
			methods[path] = append(methods[path], method)
		}
		s.allow = make(map[string]string, len(methods))
		for path, ms := range methods {
			sort.Strings(ms)
			s.allow[path] = strings.Join(ms, ", ")
		}
		s.pathMux = pathMux
		s.toolMux = s.mcpRoutes()
		s.registerMCPOAuth(mux)
		mux.Handle("/mcp", s.mcpHandler())
		// The SPA owns everything else.
		if s.deps.Static != nil {
			mux.Handle("/", StaticHandler(s.deps.Static))
		}
		s.mux = mux
	})
}

// allowedMethods is the Allow header for a request whose path some route serves
// under a different method, and "" for a path no route serves at all.
func (s *Server) allowedMethods(r *http.Request) string {
	if s.pathMux == nil {
		return ""
	}
	_, pattern := s.pathMux.Handler(r)
	return s.allow[pattern]
}

func (s *Server) Handler() http.Handler {
	s.buildMux()
	var h http.Handler = s.mux
	h = requestLog(h)
	h = recoverPanic(h)
	return h
}

func recoverPanic(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			rec := recover()
			if rec == nil {
				return
			}
			// Let net/http handle ErrAbortHandler without reporting a server panic.
			if rec == http.ErrAbortHandler {
				panic(rec)
			}
			slog.Error("api panic", "path", r.URL.Path, "panic", rec)
			errJSON(w, http.StatusInternalServerError, "internal error")
		}()
		next.ServeHTTP(w, r)
	})
}

func requestLog(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		sw := &statusWriter{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(sw, r)
		slog.Debug("api", "method", r.Method, "path", r.URL.Path, "status", sw.status, "dur", time.Since(start))
	})
}

type statusWriter struct {
	http.ResponseWriter
	status int
}

func (s *statusWriter) WriteHeader(code int) {
	s.status = code
	s.ResponseWriter.WriteHeader(code)
}

func (s *statusWriter) Flush() {
	if f, ok := s.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func errJSON(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

// created answers a write that made a row: 201, a Location header naming the row's
// own URL, and the row itself as the body.
func created(w http.ResponseWriter, location string, v any) {
	w.Header().Set("Location", location)
	writeJSON(w, http.StatusCreated, v)
}

// resourceURL is the URL of one row of a collection, for created()'s Location.
func resourceURL(collection string, id int64) string {
	return "/api/v1/" + collection + "/" + strconv.FormatInt(id, 10)
}

func storeErr(w http.ResponseWriter, err error) {
	storeErrDup(w, err, "already exists")
}

func storeErrDup(w http.ResponseWriter, err error, dupMsg string) {
	storeErrDupRef(w, err, dupMsg, "")
}

// storeErrDupRef is storeErrDup with the reference case named too, for a write whose
// foreign key came from the request *body*: refMsg says which field named a row that
// does not exist, and the answer is 400.
func storeErrDupRef(w http.ResponseWriter, err error, dupMsg, refMsg string) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		errJSON(w, http.StatusNotFound, "not found")
	case errors.Is(err, store.ErrInUse):
		errJSON(w, http.StatusConflict, "resource in use")
	case errors.Is(err, store.ErrDuplicate):
		errJSON(w, http.StatusConflict, dupMsg)
	case errors.Is(err, store.ErrReference):
		if refMsg == "" {
			errJSON(w, http.StatusNotFound, "not found")
			return
		}
		errJSON(w, http.StatusBadRequest, refMsg)
	default:
		errJSON(w, http.StatusServiceUnavailable, "storage unavailable")
	}
}

func decode[T any](r *http.Request) (T, error) {
	var v T
	dec := json.NewDecoder(io.LimitReader(r.Body, 1<<20))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&v); err != nil {
		return v, err
	}
	return v, nil
}

// decodeOr400 decodes the body and answers 400 "invalid json" itself when it cannot,
// returning ok == false so the handler simply returns.
func decodeOr400[T any](w http.ResponseWriter, r *http.Request) (T, bool) {
	v, err := decode[T](r)
	if err != nil {
		errJSON(w, http.StatusBadRequest, "invalid json")
		return v, false
	}
	return v, true
}

func decodeInto[T any](w http.ResponseWriter, r *http.Request, v *T) bool {
	dec := json.NewDecoder(io.LimitReader(r.Body, 1<<20))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		errJSON(w, http.StatusBadRequest, "invalid json")
		return false
	}
	return true
}

type ctxKey int

const (
	userKey ctxKey = iota
	// tokenKey carries the credential the request authenticated with, not just the
	// account behind it.
	tokenKey
	// replicaKey carries the instance id of the replica whose pairing secret
	// authenticated the request (Server.requireReplica).
	replicaKey
)

// bearerPrefix is the Authorization scheme, with its separating space.
// Compared case-insensitively — see requireAuth.
const bearerPrefix = "Bearer "

func userFrom(r *http.Request) store.User {
	u, _ := r.Context().Value(userKey).(store.User)
	return u
}

// tokenFrom returns the token the request authenticated with.
func tokenFrom(r *http.Request) store.AuthToken {
	t, _ := r.Context().Value(tokenKey).(store.AuthToken)
	return t
}

// remoteIP is the address the request's connection actually came from — the socket's
// peer, never a header.
func remoteIP(r *http.Request) (netip.Addr, bool) {
	if ap, err := netip.ParseAddrPort(r.RemoteAddr); err == nil {
		return ap.Addr().Unmap(), true
	}
	if a, err := netip.ParseAddr(r.RemoteAddr); err == nil {
		return a.Unmap(), true
	}
	return netip.Addr{}, false
}

func (s *Server) isTrustedProxy(addr netip.Addr) bool {
	for _, p := range s.deps.TrustedProxies {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

// fromTrustedProxy reports whether this request's X-Forwarded-* headers may
// be believed: it arrived from one of the networks the operator named in
// trusted_proxies.
func (s *Server) fromTrustedProxy(r *http.Request) bool {
	addr, ok := remoteIP(r)
	return ok && s.isTrustedProxy(addr)
}

// clientIP is the address a request is attributed to when counting login attempts.
func (s *Server) clientIP(r *http.Request) string {
	addr, ok := remoteIP(r)
	if !ok {
		return r.RemoteAddr
	}
	if !s.isTrustedProxy(addr) {
		return addr.String()
	}
	hops := strings.Split(r.Header.Get("X-Forwarded-For"), ",")
	for i := len(hops) - 1; i >= 0; i-- {
		hop, err := netip.ParseAddr(strings.TrimSpace(hops[i]))
		if err != nil {
			break
		}
		if hop = hop.Unmap(); !s.isTrustedProxy(hop) {
			return hop.String()
		}
	}
	return addr.String()
}

func (s *Server) validAccess(ctx context.Context, u store.User, at store.AuthToken) bool {
	if u.OIDCIssuer == "" {
		return true
	}
	cfg, err := s.oidcConfig(ctx)
	return err == nil && cfg.enabled() && at.Kind == "session" && at.Name == cfg.policy() && u.OIDCRole != "" && (u.OIDCRole == "admin" || at.Scope == "read")
}

func (s *Server) revalidate(r *http.Request) bool {
	tok := tokenFrom(r)
	u, at, err := s.deps.Auth.Revalidate(r.Context(), tok.TokenHash)
	return err == nil && at.ID == tok.ID && at.Scope == tok.Scope && s.validAccess(r.Context(), u, at)
}

func (s *Server) requireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var token string
		var viaCookie bool
		// RFC 9110 §11.1: the scheme name is case-insensitive, so "bearer <token>"
		// is the same request as "Bearer <token>".
		if h := r.Header.Get("Authorization"); len(h) > len(bearerPrefix) && strings.EqualFold(h[:len(bearerPrefix)], bearerPrefix) {
			token = h[len(bearerPrefix):]
		} else if c, err := r.Cookie("dnsaur_session"); err == nil {
			token, viaCookie = c.Value, true
		}
		if token == "" {
			errJSON(w, http.StatusUnauthorized, "authentication required")
			return
		}
		// CSRF, behind SameSite=Strict rather than instead of it.
		if viaCookie && r.Method != http.MethodGet && r.Method != http.MethodHead &&
			strings.EqualFold(r.Header.Get("Sec-Fetch-Site"), "cross-site") {
			errJSON(w, http.StatusForbidden, "cross-site request")
			return
		}
		u, at, err := s.deps.Auth.Authenticate(r.Context(), token)
		if err != nil || (at.Scope != "read" && at.Scope != "write") {
			errJSON(w, http.StatusUnauthorized, "authentication required")
			return
		}
		if u.OIDCIssuer != "" {
			if !s.validAccess(r.Context(), u, at) {
				errJSON(w, 401, "sign in again")
				return
			}
			if at.Scope == "read" {
				u.OIDCRole = "read"
			}
			if strings.HasPrefix(r.URL.Path, "/api/v1/auth/totp/") || r.URL.Path == "/api/v1/auth/password" || (r.URL.Path == "/api/v1/tokens" && r.Method == "POST") {
				errJSON(w, 403, "requires a local account")
				return
			}
		}
		logout := at.Kind == "session" && r.URL.Path == "/api/v1/auth/logout"
		if at.Scope == "read" && r.Method != http.MethodGet && r.Method != http.MethodHead && !logout {
			errJSON(w, http.StatusForbidden, "read-only token")
			return
		}
		ctx := context.WithValue(r.Context(), userKey, u)
		next(w, r.WithContext(context.WithValue(ctx, tokenKey, at)))
	}
}
