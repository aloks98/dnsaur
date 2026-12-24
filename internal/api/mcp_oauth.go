package api

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"html/template"
	"io"
	"maps"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aloks98/dnsaur/internal/auth"
	"github.com/aloks98/dnsaur/internal/store"
	"golang.org/x/oauth2"
)

func (c oidcConfig) origin() string { return strings.TrimSuffix(c["dashboard_url"], "/") }

type oauthEndpoint func(http.ResponseWriter, *http.Request, oidcConfig, map[string]bool)

func (s *Server) registerMCPOAuth(mux *http.ServeMux) {
	route := func(pattern string, handle oauthEndpoint) {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Referrer-Policy", "no-referrer")
			cfg, err := s.mcpConfig(r.Context())
			if err != nil || !cfg["enabled"] || !cfg["allow_oauth"] {
				http.NotFound(w, r)
				return
			}
			oidc, ok := s.oidcRequest(r)
			if !ok {
				http.NotFound(w, r)
				return
			}
			handle(w, r, oidc, cfg)
		})
	}
	resource := func(w http.ResponseWriter, _ *http.Request, c oidcConfig, cfg map[string]bool) {
		writeJSON(w, 200, map[string]any{
			"resource": c.origin() + "/mcp", "authorization_servers": []string{c.origin()},
			"scopes_supported": s.oauthScopes(cfg), "bearer_methods_supported": []string{"header"},
		})
	}
	route("POST /oauth/register", s.registerAgent)
	route("GET /oauth/authorize", s.authorizeAgent)
	route("POST /oauth/authorize", s.approveAgent)
	route("POST /oauth/token", s.exchangeAgent)
	route("POST /oauth/revoke", s.revokeAgent)
	route("GET /.well-known/oauth-protected-resource/mcp", resource)
	route("GET /.well-known/oauth-protected-resource", resource)
	route("GET /.well-known/oauth-authorization-server", func(w http.ResponseWriter, _ *http.Request, c oidcConfig, cfg map[string]bool) {
		origin := c.origin()
		writeJSON(w, 200, map[string]any{
			"issuer":                 origin,
			"authorization_endpoint": origin + "/oauth/authorize",
			"token_endpoint":         origin + "/oauth/token",
			"registration_endpoint":  origin + "/oauth/register",
			"revocation_endpoint":    origin + "/oauth/revoke",
			"revocation_endpoint_auth_methods_supported":     []string{"none"},
			"response_types_supported":                       []string{"code"},
			"grant_types_supported":                          []string{"authorization_code"},
			"code_challenge_methods_supported":               []string{"S256"},
			"token_endpoint_auth_methods_supported":          []string{"none"},
			"scopes_supported":                               s.oauthScopes(cfg),
			"authorization_response_iss_parameter_supported": true,
		})
	})
}

func (s *Server) oauthScopes(cfg map[string]bool) []string {
	scopes := []string{auth.MCPRead}
	if cfg["allow_writes"] && s.peerURL() == "" {
		scopes = append(scopes, auth.MCPWrite)
	}
	return scopes
}

type agentClient struct {
	Name      string   `json:"client_name"`
	Redirects []string `json:"redirect_uris"`
	Method    string   `json:"token_endpoint_auth_method"`
	ID        string   `json:"client_id"`
	Grants    []string `json:"grant_types"`
	Responses []string `json:"response_types"`
	expires   time.Time
}

type agentRequest struct {
	Client, Name, Redirect, Scope, State, Challenge, Policy, Browser string
	Logs                                                             bool
	Epoch                                                            uint64
	Expires                                                          time.Time
}

type agentGrant struct {
	Request       agentRequest
	CodeHash      string
	UserID        int64
	Subject, Role string
	Expires       time.Time
}

type oauthState struct {
	mu      sync.Mutex
	limiter *attemptLimiter
	clients map[string]agentClient
	consent map[string]agentRequest
	codes   map[string]agentGrant
	tokens  map[string]agentGrant
	epoch   uint64
}

func newOAuthState() oauthState {
	return oauthState{
		limiter: newAttemptLimiter(),
		clients: map[string]agentClient{}, consent: map[string]agentRequest{},
		codes: map[string]agentGrant{}, tokens: map[string]agentGrant{},
	}
}

func (o *oauthState) prune(now time.Time) {
	maps.DeleteFunc(o.clients, func(_ string, c agentClient) bool { return !now.Before(c.expires) })
	maps.DeleteFunc(o.consent, func(_ string, c agentRequest) bool { return !now.Before(c.Expires) })
	for _, m := range []map[string]agentGrant{o.codes, o.tokens} {
		maps.DeleteFunc(m, func(_ string, g agentGrant) bool { return !now.Before(g.Expires) })
	}
}

func oauthError(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}

func loopbackRedirect(raw string) (*url.URL, bool) {
	u, err := url.Parse(raw)
	if err != nil || len(raw) > 1024 || u.Scheme != "http" || u.User != nil || strings.ContainsAny(raw, "?#\\") ||
		!slices.Contains([]string{"127.0.0.1", "[::1]", "localhost"}, strings.TrimSuffix(u.Host, ":"+u.Port())) {
		return nil, false
	}
	port, err := strconv.ParseUint(u.Port(), 10, 16)
	return u, err == nil && port != 0
}

func (c agentClient) accepts(raw string) bool {
	u, ok := loopbackRedirect(raw)
	if !ok {
		return false
	}
	for _, registered := range c.Redirects {
		if registered == raw {
			return true
		}
		// RFC 8252 permits a fresh ephemeral port on a loopback IP.
		v, valid := loopbackRedirect(registered)
		if valid && u.Hostname() != "localhost" && u.Hostname() == v.Hostname() && u.EscapedPath() == v.EscapedPath() {
			return true
		}
	}
	return false
}

func (s *Server) registerAgent(w http.ResponseWriter, r *http.Request, _ oidcConfig, _ map[string]bool) {
	o := &s.agentOAuth
	if _, ok := o.limiter.allow(s.clientIP(r)); !ok {
		oauthError(w, 429, "temporarily_unavailable")
		return
	}
	var c agentClient
	media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 16<<10))
	if err != nil || media != "application/json" || json.Unmarshal(raw, &c) != nil ||
		(c.Method != "" && c.Method != "none") || len(c.Name) > 100 || len(c.Redirects) < 1 || len(c.Redirects) > 8 {
		oauthError(w, 400, "invalid_client_metadata")
		return
	}
	if (len(c.Grants) > 0 && !slices.Contains(c.Grants, "authorization_code")) || (len(c.Responses) > 0 && !slices.Equal(c.Responses, []string{"code"})) {
		oauthError(w, 400, "invalid_client_metadata")
		return
	}
	c.Grants = []string{"authorization_code"}
	c.Responses = []string{"code"}
	for _, uri := range c.Redirects {
		if _, ok := loopbackRedirect(uri); !ok {
			oauthError(w, 400, "invalid_redirect_uri")
			return
		}
	}
	if strings.TrimSpace(c.Name) == "" {
		c.Name = "Unnamed desktop client"
	}
	c.Method = "none"
	c.ID = rand.Text()
	c.expires = s.deps.Auth.Now().Add(24 * time.Hour)
	o.mu.Lock()
	o.prune(s.deps.Auth.Now())
	if len(o.clients) >= 512 {
		o.mu.Unlock()
		oauthError(w, 503, "temporarily_unavailable")
		return
	}
	o.clients[c.ID] = c
	o.mu.Unlock()
	writeJSON(w, 201, c)
}

func uniqueValues(q url.Values) bool {
	for _, v := range q {
		if len(v) != 1 {
			return false
		}
	}
	return true
}

func oauthForm(w http.ResponseWriter, r *http.Request) (url.Values, bool) {
	media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	if media != "application/x-www-form-urlencoded" || r.URL.RawQuery != "" || r.ParseForm() != nil || !uniqueValues(r.PostForm) {
		oauthError(w, 400, "invalid_request")
		return nil, false
	}
	return r.PostForm, true
}

func (s *Server) consentCookie(r *http.Request) *http.Cookie {
	c := s.oidcCookie(r)
	c.Name += "_consent"
	c.SameSite = http.SameSiteStrictMode
	return c
}

func (s *Server) authorizationScope(q url.Values, c oidcConfig, cfg map[string]bool) (string, string) {
	if !uniqueValues(q) || q.Get("response_type") == "" {
		return "", "invalid_request"
	}
	if q.Get("response_type") != "code" {
		return "", "unsupported_response_type"
	}
	if q.Get("resource") != c.origin()+"/mcp" {
		return "", "invalid_target"
	}
	challenge, err := base64.RawURLEncoding.Strict().DecodeString(q.Get("code_challenge"))
	if q.Get("code_challenge_method") != "S256" || err != nil || len(challenge) != 32 || len(q.Get("code_challenge")) != 43 {
		return "", "invalid_request"
	}
	allowed := s.oauthScopes(cfg)
	scope := auth.MCPRead
	for _, v := range strings.Fields(q.Get("scope")) {
		if !slices.Contains(allowed, v) {
			return "", "invalid_scope"
		}
		if v == auth.MCPWrite {
			scope = v
		}
	}
	return scope, ""
}

func (s *Server) authorizeAgent(w http.ResponseWriter, r *http.Request, c oidcConfig, cfg map[string]bool) {
	o := &s.agentOAuth
	if delay, ok := o.limiter.allow("authorize:" + s.clientIP(r)); !ok {
		w.Header().Set("Retry-After", strconv.Itoa(int((delay+time.Second-1)/time.Second)))
		oauthError(w, 429, "temporarily_unavailable")
		return
	}

	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(r.URL.RawQuery) > 8192 || len(q["client_id"]) != 1 || len(q["redirect_uri"]) != 1 || len(q["state"]) > 1 || len(q.Get("state")) > 1024 {
		oauthError(w, 400, "invalid_request")
		return
	}
	scope, problem := s.authorizationScope(q, c, cfg)
	o.mu.Lock()
	o.prune(s.deps.Auth.Now())
	client, ok := o.clients[q.Get("client_id")]
	if !ok || !client.accepts(q.Get("redirect_uri")) {
		o.mu.Unlock()
		oauthError(w, 400, "invalid_request")
		return
	}
	req := agentRequest{
		Client: client.ID, Name: client.Name, Redirect: q.Get("redirect_uri"),
		Scope: scope, State: q.Get("state"), Challenge: q.Get("code_challenge"),
		Policy: c.policy(), Logs: cfg["allow_logs"], Epoch: o.epoch,
		Browser: rand.Text(), Expires: s.deps.Auth.Now().Add(oidcLifetime),
	}
	// Only a registered client and a validated callback may receive OAuth errors.
	if problem != "" {
		o.mu.Unlock()
		req.redirect(w, r, c, "error", problem)
		return
	}
	pending := 0
	for _, p := range o.consent {
		if p.Client == client.ID {
			pending++
		}
	}
	if _, allowed := o.limiter.allow("client:" + client.ID); !allowed || pending >= 4 || len(o.consent) >= 512 {
		o.mu.Unlock()
		req.redirect(w, r, c, "error", "temporarily_unavailable")
		return
	}
	id := rand.Text()
	o.consent[id] = req
	o.mu.Unlock()
	cookie := s.consentCookie(r)
	cookie.MaxAge = int(oidcLifetime / time.Second)
	cookie.Value = req.Browser
	http.SetCookie(w, cookie)
	// Keep Origin on same-site form posts without leaking the query to the IdP.
	w.Header().Set("Referrer-Policy", "same-origin")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
	w.Header().Set("X-Frame-Options", "DENY")
	_ = consentPage.Execute(w, struct {
		ID      string
		Request agentRequest
		Scopes  string
	}{id, req, strings.Join(c.loginScopes(false), " ")})
}

var consentPage = template.Must(template.New("consent").Parse(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect to dnsaur</title>
<style>
:root{color-scheme:light dark;font:16px/1.5 system-ui}
body{margin:9vh auto;padding:1.5rem;max-width:30rem;overflow-wrap:anywhere}
code{display:block;padding:.7rem;border:1px solid #8886}
button{font:inherit;padding:.6rem 1rem;cursor:pointer;border:1px solid #8888}
button[value=allow]{background:#146440;color:white}
</style>
<main><strong>dnsaur / MCP</strong><h1>Connect an agent?</h1>
<p><bdi>{{.Request.Name}}</bdi> requests <strong>{{.Request.Scope}}</strong> access for one hour. This app supplied its name. Only continue if you started this connection.</p>
<ul><li>Read DNS records, filtering rules and server status.</li>
{{if .Request.Logs}}<li>Read DNS history and client statistics when logging is enabled.</li>{{end}}
{{if eq .Request.Scope "mcp:write"}}<li>Edit records and rules, and pause or resume blocking.</li>{{end}}</ul>
<p>Client ID <code>{{.Request.Client}}</code></p>
<p>Return address <code>{{.Request.Redirect}}</code></p>
<p>SSO scopes <code>{{.Scopes}}</code></p>
<form method="post" action="/oauth/authorize"><input type="hidden" name="request" value="{{.ID}}">
<button name="decision" value="deny">Deny</button> <button name="decision" value="allow">Continue with SSO</button></form></main></html>`))

func (s *Server) approveAgent(w http.ResponseWriter, r *http.Request, c oidcConfig, cfg map[string]bool) {
	form, ok := oauthForm(w, r)
	if !ok {
		return
	}
	cookie, err := r.Cookie(s.consentCookie(r).Name)
	if err != nil || len(r.Header.Values("Origin")) != 1 || r.Header.Get("Origin") != c.origin() {
		oauthError(w, 403, "access_denied")
		return
	}
	o := &s.agentOAuth
	o.mu.Lock()
	id := form.Get("request")
	req, exists := o.consent[id]
	if exists && req.Browser == cookie.Value {
		delete(o.consent, id)
	} else {
		exists = false
	}
	o.mu.Unlock()
	if !exists || !s.deps.Auth.Now().Before(req.Expires) || req.Policy != c.policy() || req.Logs != cfg["allow_logs"] {
		oauthError(w, 403, "access_denied")
		return
	}
	expired := s.consentCookie(r)
	expired.MaxAge = -1
	http.SetCookie(w, expired)
	if form.Get("decision") != "allow" {
		req.redirect(w, r, c, "error", "access_denied")
		return
	}
	if !s.beginOIDC(w, r, &req) {
		req.redirect(w, r, c, "error", "temporarily_unavailable")
	}
}

func (a agentRequest) redirect(w http.ResponseWriter, r *http.Request, c oidcConfig, key, value string) {
	q := url.Values{key: {value}, "iss": {c.origin()}}
	if a.State != "" {
		q.Set("state", a.State)
	}
	http.Redirect(w, r, a.Redirect+"?"+q.Encode(), http.StatusSeeOther)
}

const agentTokenPrefix = "mcp."

func (o *oauthState) invalidate() {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.epoch++
	clear(o.consent)
	clear(o.codes)
	clear(o.tokens)
}

func (o *oauthState) checkRole(subject, role string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for _, m := range []map[string]agentGrant{o.codes, o.tokens} {
		maps.DeleteFunc(m, func(_ string, g agentGrant) bool { return g.Subject == subject && g.Role != role })
	}
}

func (s *Server) finishAgent(w http.ResponseWriter, r *http.Request, c oidcConfig, req agentRequest, u store.User) {
	cfg, err := s.mcpConfig(r.Context())
	o := &s.agentOAuth
	o.mu.Lock()
	o.prune(s.deps.Auth.Now())
	if err != nil || !cfg["enabled"] || !cfg["allow_oauth"] || req.Policy != c.policy() || req.Epoch != o.epoch ||
		!slices.Contains(s.oauthScopes(cfg), req.Scope) || (req.Scope == auth.MCPWrite && u.OIDCRole != "admin") ||
		len(o.codes) >= 512 {
		o.mu.Unlock()
		req.redirect(w, r, c, "error", "access_denied")
		return
	}
	code := rand.Text()
	o.codes[auth.HashToken(code)] = agentGrant{Request: req, UserID: u.ID, Subject: u.OIDCSubject, Role: u.OIDCRole, Expires: s.deps.Auth.Now().Add(time.Minute)}
	o.mu.Unlock()
	req.redirect(w, r, c, "code", code)
}

var verifierPattern = regexp.MustCompile(`^[a-zA-Z0-9._~-]{43,128}$`)

func (a agentRequest) matchesExchange(q url.Values, resource string) bool {
	verifier := q.Get("code_verifier")
	return a.Client == q.Get("client_id") && a.Redirect == q.Get("redirect_uri") &&
		q.Get("resource") == resource && verifierPattern.MatchString(verifier) &&
		oauth2.S256ChallengeFromVerifier(verifier) == a.Challenge
}

func (s *Server) exchangeAgent(w http.ResponseWriter, r *http.Request, c oidcConfig, cfg map[string]bool) {
	q, ok := oauthForm(w, r)
	if !ok {
		return
	}
	if q.Get("grant_type") != "authorization_code" {
		oauthError(w, 400, "unsupported_grant_type")
		return
	}
	o := &s.agentOAuth
	o.mu.Lock()
	now := s.deps.Auth.Now()
	o.prune(now)
	key := auth.HashToken(q.Get("code"))
	grant, ok := o.codes[key]
	resource := c.origin() + "/mcp"
	if !ok {
		// RFC 6749 §4.1.2. Require the original PKCE proof before revoking a live token.
		maps.DeleteFunc(o.tokens, func(_ string, g agentGrant) bool {
			return g.CodeHash == key && g.Request.matchesExchange(q, resource)
		})
	}
	delete(o.codes, key)
	req := grant.Request
	if !ok || !req.matchesExchange(q, resource) || (q.Has("scope") && q.Get("scope") != req.Scope) || req.Policy != c.policy() ||
		!slices.Contains(s.oauthScopes(cfg), req.Scope) {
		o.mu.Unlock()
		oauthError(w, 400, "invalid_grant")
		return
	}
	if len(o.tokens) >= 2048 {
		o.mu.Unlock()
		oauthError(w, 503, "temporarily_unavailable")
		return
	}
	token := agentTokenPrefix + rand.Text()
	grant.CodeHash = key
	grant.Expires = now.Add(time.Hour)
	o.tokens[auth.HashToken(token)] = grant
	o.mu.Unlock()
	writeJSON(w, 200, map[string]any{"access_token": token, "token_type": "Bearer", "expires_in": 3600, "scope": req.Scope})
}

func (s *Server) revokeAgent(w http.ResponseWriter, r *http.Request, _ oidcConfig, _ map[string]bool) {
	q, ok := oauthForm(w, r)
	if !ok {
		return
	}
	if q.Get("token") == "" || q.Get("client_id") == "" {
		oauthError(w, 400, "invalid_request")
		return
	}
	o := &s.agentOAuth
	key := auth.HashToken(q.Get("token"))
	o.mu.Lock()
	if grant, ok := o.tokens[key]; ok && grant.Request.Client != q.Get("client_id") {
		o.mu.Unlock()
		oauthError(w, 400, "invalid_client")
		return
	}
	delete(o.tokens, key)
	o.mu.Unlock()
	w.WriteHeader(200)
}

func (s *Server) oauthCredential(ctx context.Context, hash string, c oidcConfig, cfg map[string]bool) (store.AuthToken, bool) {
	o := &s.agentOAuth
	o.mu.Lock()
	g, ok := o.tokens[hash]
	o.mu.Unlock()
	if !ok || !s.deps.Auth.Now().Before(g.Expires) || !cfg["allow_oauth"] || g.Request.Policy != c.policy() || g.Request.Logs != cfg["allow_logs"] {
		return store.AuthToken{}, false
	}
	u, ok, err := s.deps.Store.Users().ByID(ctx, g.UserID)
	if err != nil || !ok || u.OIDCIssuer != c["issuer"] || u.OIDCSubject != g.Subject ||
		u.OIDCRole != g.Role || (g.Request.Scope == auth.MCPWrite && u.OIDCRole != "admin") {
		return store.AuthToken{}, false
	}
	return store.AuthToken{UserID: g.UserID, Kind: "oauth", Scope: g.Request.Scope, TokenHash: hash, ExpiresAt: g.Expires.UnixMilli()}, true
}
