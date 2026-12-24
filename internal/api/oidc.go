package api

import (
	"context"
	"crypto/rand"
	"maps"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/aloks98/dnsaur/internal/auth"
	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

const (
	oidcLifetime = 5 * time.Minute
	oidcFailure  = "/?oidc=failed"
)

var oidcClient = &http.Client{
	Timeout: 10 * time.Second,
	// Never forward the client secret or authorization code across redirects.
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

type oidcAttempt struct {
	agent                    *agentRequest
	cfg                      oidcConfig
	provider                 *oidc.Provider
	oauth                    oauth2.Config
	browser, nonce, verifier string
	expires                  time.Time
	reauthSince              int64
	generation               uint64
}

type oidcLogins struct {
	settingsMu sync.Mutex
	generation uint64
	recent     map[string]oidcIdentity
	limiter    *attemptLimiter
	mu         sync.Mutex
	pending    map[string]*oidcAttempt
}

func (l *oidcLogins) save(state string, a *oidcAttempt) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	maps.DeleteFunc(l.pending, func(_ string, p *oidcAttempt) bool { return !now.Before(p.expires) })
	if len(l.pending) >= 512 {
		return false
	}
	l.pending[state] = a
	return true
}

func (l *oidcLogins) take(state, browser string) *oidcAttempt {
	l.mu.Lock()
	defer l.mu.Unlock()
	a := l.pending[state]
	if a == nil || a.browser != browser {
		return nil
	}
	delete(l.pending, state)
	if !time.Now().Before(a.expires) {
		return nil
	}
	return a
}

func (s *Server) oidcCookie(r *http.Request) *http.Cookie {
	c := &http.Cookie{Name: "dnsaur_oidc", Path: "/", HttpOnly: true, Secure: s.overHTTPS(r), SameSite: http.SameSiteLaxMode}
	if c.Secure {
		c.Name = "__Host-dnsaur_oidc"
	}
	return c
}

func (s *Server) oidcRequest(r *http.Request) (oidcConfig, bool) {
	cfg, err := s.oidcConfig(r.Context())
	if err != nil || !cfg.enabled() {
		return nil, false
	}
	base, _ := url.Parse(cfg["dashboard_url"])
	return cfg, strings.EqualFold(r.Host, base.Host) && s.overHTTPS(r) == (base.Scheme == "https")
}

func (s *Server) handleOIDCStart(w http.ResponseWriter, r *http.Request) {
	if !s.beginOIDC(w, r, nil) {
		http.Redirect(w, r, oidcFailure, http.StatusSeeOther)
	}
}

func (s *Server) beginOIDC(w http.ResponseWriter, r *http.Request, agent *agentRequest) bool {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	s.oidc.settingsMu.Lock()
	generation := s.oidc.generation
	cfg, ok := s.oidcRequest(r)
	s.oidc.settingsMu.Unlock()
	if _, allowed := s.oidc.limiter.allow(s.clientIP(r)); !ok || !allowed || (agent != nil && agent.Policy != cfg.policy()) {
		return false
	}
	ctx := oidc.ClientContext(r.Context(), oidcClient)
	provider, err := oidc.NewProvider(ctx, cfg["issuer"])
	if err != nil {
		return false
	}
	endpoint := provider.Endpoint()
	var metadata struct {
		Keys   string   `json:"jwks_uri"`
		Scopes []string `json:"scopes_supported"`
	}
	if provider.Claims(&metadata) != nil {
		return false
	}
	for _, raw := range []string{endpoint.AuthURL, endpoint.TokenURL, metadata.Keys} {
		base, _, _ := strings.Cut(raw, "?")
		if !oidcURL(base, false) || strings.HasPrefix(cfg["issuer"], "https:") && !strings.HasPrefix(raw, "https:") {
			return false
		}
	}
	// Only dashboard sessions need a display name. Keep MCP scopes identical to consent.
	var scopes []string
	if agent == nil {
		scopes = cfg.scopes(metadata.Scopes)
	} else {
		scopes = cfg.loginScopes(false)
	}
	a := &oidcAttempt{
		agent:      agent,
		cfg:        cfg,
		generation: generation,
		provider:   provider,
		oauth: oauth2.Config{
			ClientID:     cfg["client_id"],
			ClientSecret: cfg["client_secret"],
			Endpoint:     endpoint,
			RedirectURL:  strings.TrimSuffix(cfg["dashboard_url"], "/") + "/api/v1/auth/oidc/callback",
			Scopes:       scopes,
		},
		browser:  rand.Text(),
		nonce:    rand.Text(),
		verifier: oauth2.GenerateVerifier(),
		expires:  time.Now().Add(oidcLifetime),
	}
	opts := []oauth2.AuthCodeOption{oidc.Nonce(a.nonce), oauth2.S256ChallengeOption(a.verifier)}
	if r.URL.Query().Get("reauth") == "1" {
		a.reauthSince = s.deps.Auth.Now().Unix()
		opts = append(opts, oauth2.SetAuthURLParam("max_age", "0"), oauth2.SetAuthURLParam("prompt", "login"))
	}
	state := rand.Text()
	if !s.oidc.save(state, a) {
		return false
	}
	cookie := s.oidcCookie(r)
	cookie.Value, cookie.MaxAge = a.browser, int(oidcLifetime/time.Second)
	http.SetCookie(w, cookie)
	target := a.oauth.AuthCodeURL(state, opts...)
	status := http.StatusFound
	if agent != nil {
		status = http.StatusSeeOther
	}
	http.Redirect(w, r, target, status)
	return true
}

func (a *oidcAttempt) verify(ctx context.Context, code string) *oidc.IDToken {
	ctx, cancel := context.WithTimeout(oidc.ClientContext(ctx, oidcClient), 15*time.Second)
	defer cancel()
	token, err := a.oauth.Exchange(ctx, code, oauth2.VerifierOption(a.verifier))
	if err != nil {
		return nil
	}
	raw, ok := token.Extra("id_token").(string)
	if !ok {
		return nil
	}
	id, err := a.provider.Verifier(&oidc.Config{ClientID: a.oauth.ClientID}).Verify(ctx, raw)
	if err != nil || id.Nonce != a.nonce || strings.TrimSpace(id.Subject) == "" || id.Issuer != a.cfg["issuer"] {
		return nil
	}
	var claims struct {
		Party string `json:"azp"`
	}
	if id.Claims(&claims) != nil {
		return nil
	}
	if claims.Party == a.oauth.ClientID || (claims.Party == "" && len(id.Audience) == 1) {
		return id
	}
	return nil
}

func (s *Server) handleOIDCCallback(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	fail := func() { http.Redirect(w, r, oidcFailure, http.StatusSeeOther) }
	cookie := s.oidcCookie(r)
	sent, err := r.Cookie(cookie.Name)
	if err != nil {
		fail()
		return
	}
	q := r.URL.Query()
	a := s.oidc.take(q.Get("state"), sent.Value)
	if a == nil {
		fail()
		return
	}
	if a.agent != nil {
		fail = func() { a.agent.redirect(w, r, a.cfg, "error", "access_denied") }
	}
	cookie.MaxAge = -1
	http.SetCookie(w, cookie)
	if q.Has("error") || q.Get("code") == "" || (q.Has("iss") && q.Get("iss") != a.cfg["issuer"]) {
		fail()
		return
	}
	cfg, ok := s.oidcRequest(r)
	if !ok || !maps.Equal(cfg, a.cfg) {
		fail()
		return
	}
	id := a.verify(r.Context(), q.Get("code"))
	if id == nil {
		fail()
		return
	}
	// Settings can change while the provider handles the exchange.
	s.oidc.settingsMu.Lock()
	defer s.oidc.settingsMu.Unlock()
	current, err := s.oidcConfig(r.Context())
	if err != nil || a.generation != s.oidc.generation || !maps.Equal(cfg, current) {
		fail()
		return
	}
	identity := cfg.identity(id)
	now := s.deps.Auth.Now()
	if a.reauthSince != 0 && (!identity.recent(now) || identity.authTime < a.reauthSince) {
		fail()
		return
	}
	role := cfg.role(identity)
	u, found, err := s.deps.Store.Users().OIDCUser(r.Context(), id.Issuer, id.Subject, role, cfg["auto_provision"] != "false")
	if err == nil {
		s.agentOAuth.checkRole(id.Subject, role)
	}
	if err != nil || !found || role == "" {
		fail()
		return
	}
	if a.agent != nil {
		s.finishAgent(w, r, cfg, *a.agent, u)
		return
	}
	tok, err := s.deps.Auth.NewOIDCSession(r.Context(), u, cfg.policy(), identity.displayName, cfg.ttl())
	if err != nil {
		fail()
		return
	}
	// Keep only recent admin claims on this node, never provider tokens.
	maps.DeleteFunc(s.oidc.recent, func(_ string, i oidcIdentity) bool { return !i.recent(now) })
	if role == "admin" && identity.recent(now) {
		if s.oidc.recent == nil {
			s.oidc.recent = make(map[string]oidcIdentity)
		}
		s.oidc.recent[auth.HashToken(tok)] = identity
	}
	http.SetCookie(w, s.sessionCookie(tok, int(cfg.ttl()/time.Second), r))
	if a.reauthSince != 0 {
		http.Redirect(w, r, "/settings#oidc", http.StatusSeeOther)
		return
	}
	http.Redirect(w, r, "/", http.StatusSeeOther)
}
