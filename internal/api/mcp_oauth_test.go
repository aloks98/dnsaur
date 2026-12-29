package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	mcpauth "github.com/modelcontextprotocol/go-sdk/auth"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/modelcontextprotocol/go-sdk/oauthex"
	"golang.org/x/oauth2"
)

const agentOrigin = "https://dns.example"
const agentResource = agentOrigin + "/mcp"

func TestMCPOAuthDiscovery(t *testing.T) {
	srv, st, _ := testServer(t, func(d *Deps) {
		d.OIDCEnv = oidcEnv("https://sso.example")
		d.MCPEnv = map[string]bool{"enabled": true}
	})
	h := srv.Handler()
	cookie := login(t, srv, st)
	challenge := func(url string) string {
		w := doReq(t, h, "POST", url, "", nil)
		if w.Code != 401 {
			t.Fatalf("challenge: %d", w.Code)
		}
		return w.Header().Get("WWW-Authenticate")
	}
	if strings.Contains(challenge(agentResource), "resource_metadata") {
		t.Fatal("OAuth enabled by default")
	}
	w := doReq(t, h, "PUT", "/api/v1/settings/mcp", `{"current_password":"password123","values":{"allow_oauth":true}}`, cookie)
	if w.Code != 204 {
		t.Fatalf("enable: %d %s", w.Code, w.Body)
	}
	if got := challenge(agentResource); !strings.Contains(got, `resource_metadata="https://dns.example/.well-known/oauth-protected-resource/mcp"`) {
		t.Fatal(got)
	}
	if strings.Contains(challenge("https://other.example/mcp"), "resource_metadata") {
		t.Fatal("unexpected discovery on alternate origin")
	}
	for _, path := range []string{"/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server"} {
		w := doReq(t, h, http.MethodGet, agentOrigin+path, "", nil)
		var m map[string]any
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &m) != nil || strings.Contains(w.Body.String(), "secret") {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body)
		}
		if strings.Contains(path, "protected-resource") {
			if m["resource"] != agentResource || !strings.Contains(w.Body.String(), `"authorization_servers":["https://dns.example"]`) {
				t.Fatal(w.Body)
			}
		} else if m["issuer"] != agentOrigin || m["token_endpoint"] != agentOrigin+"/oauth/token" || !strings.Contains(w.Body.String(), "S256") {
			t.Fatal(w.Body)
		}
	}
}

const agentRedirect = "http://127.0.0.1:43123/callback"

type oauthTransport struct{ h http.Handler }

func (tr oauthTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	w := httptest.NewRecorder()
	req := httptest.NewRequestWithContext(r.Context(), r.Method, r.URL.String(), r.Body)
	req.Header = r.Header.Clone()
	tr.h.ServeHTTP(w, req)
	resp := w.Result()
	resp.Request = r
	return resp, nil
}

func agentPost(h http.Handler, path string, q url.Values, cookie *http.Cookie) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", agentOrigin+path, strings.NewReader(q.Encode()))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	r.Header.Set("Origin", agentOrigin)
	if cookie != nil {
		r.AddCookie(cookie)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func agentConsent(t *testing.T, h http.Handler, path string) (url.Values, *http.Cookie) {
	t.Helper()
	return parseAgentConsent(t, doReq(t, h, "GET", path, "", nil))
}

func parseAgentConsent(t *testing.T, w *httptest.ResponseRecorder) (url.Values, *http.Cookie) {
	t.Helper()
	match := regexp.MustCompile(`name="request" value="([^"]+)"`).FindStringSubmatch(w.Body.String())
	cookies := w.Result().Cookies()
	if w.Header().Get("Referrer-Policy") != "same-origin" || w.Code != 200 || len(match) != 2 || len(cookies) != 1 || !cookies[0].Secure || !cookies[0].HttpOnly ||
		!strings.Contains(w.Body.String(), agentRedirect) || !strings.Contains(w.Body.String(), "Test agent") || !strings.Contains(w.Header().Get("Content-Security-Policy"), "frame-ancestors 'none'") {
		t.Fatalf("consent %d %s", w.Code, w.Body)
	}
	return url.Values{"request": {match[1]}, "decision": {"allow"}}, cookies[0]
}

func agentSignIn(t *testing.T, h http.Handler, path, scenario string) *httptest.ResponseRecorder {
	t.Helper()
	form, browser := agentConsent(t, h, path)
	w := agentPost(h, "/oauth/authorize", form, browser)
	u, err := url.Parse(w.Header().Get("Location"))
	if err != nil || w.Code != 303 || u.Path != "/authorize" {
		t.Fatalf("SSO redirect %d %s", w.Code, w.Body)
	}
	q := u.Query()
	code := q.Get("nonce") + ":" + q.Get("code_challenge") + ":" + scenario
	var cookie *http.Cookie
	for _, c := range w.Result().Cookies() {
		if c.Name == "__Host-dnsaur_oidc" {
			cookie = c
		}
	}
	if cookie == nil {
		t.Fatal("missing OIDC cookie")
	}
	w = doReq(t, h, "GET", oidcCallback+"?state="+q.Get("state")+"&code="+url.QueryEscape(code), "", cookie)
	for _, c := range w.Result().Cookies() {
		if c.Name == "dnsaur_session" {
			t.Fatal("agent received dashboard session")
		}
	}
	return w
}

func oauthServer(t *testing.T) *agentTest {
	t.Helper()
	issuer := testIssuer(t)
	return newAgentTest(t, func(d *Deps) {
		d.OIDCEnv = oidcEnv(issuer)
		delete(d.OIDCEnv, "admin_subjects")
		d.OIDCEnv["allowed_groups"] = "operators,viewers"
		d.OIDCEnv["admin_groups"] = "operators"
		d.MCPEnv["allow_oauth"] = true
	})
}

func TestMCPOAuthClient(t *testing.T) {
	a := oauthServer(t)
	h := a.Handler()
	client := &http.Client{Transport: oauthTransport{h}}
	var clientID string
	handler, err := mcpauth.NewAuthorizationCodeHandler(&mcpauth.AuthorizationCodeHandlerConfig{
		Client: client,
		DynamicClientRegistrationConfig: &mcpauth.DynamicClientRegistrationConfig{Metadata: &oauthex.ClientRegistrationMetadata{
			ClientName: "Test agent", RedirectURIs: []string{agentRedirect}, TokenEndpointAuthMethod: "none",
		}},
		ScopeFilter: func(_ []string) []string { return []string{"mcp:read", "mcp:write"} },
		AuthorizationCodeFetcher: func(_ context.Context, args *mcpauth.AuthorizationArgs) (*mcpauth.AuthorizationResult, error) {
			start, err := url.Parse(args.URL)
			if err != nil {
				return nil, err
			}
			clientID = start.Query().Get("client_id")
			w := agentSignIn(t, h, args.URL, "operator")
			u, err := url.Parse(w.Header().Get("Location"))
			if err != nil || !strings.HasPrefix(u.String(), agentRedirect+"?") {
				t.Fatalf("callback failed %d %s", w.Code, w.Body)
			}
			q := u.Query()
			return &mcpauth.AuthorizationResult{Code: q.Get("code"), State: q.Get("state"), Iss: q.Get("iss")}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	session, err := mcp.NewClient(&mcp.Implementation{Name: "Test agent", Version: "1"}, nil).Connect(t.Context(), &mcp.StreamableClientTransport{Endpoint: agentResource, HTTPClient: client, OAuthHandler: handler, MaxRetries: -1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = session.Close() })
	checkTools(t, session, 22, 7)
	invoke(t, session, "pause_blocking", args{"scope": "global", "minutes": 1})
	source, err := handler.TokenSource(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	token, err := source.Token()
	if err != nil {
		t.Fatal(err)
	}
	if w := bearerReq(h, "GET", "/api/v1/auth/me", token.AccessToken); w.Code != 401 {
		t.Fatal("oauth granted REST")
	}
	form := url.Values{"token": {token.AccessToken}}
	if w := agentPost(h, "/oauth/revoke", form, nil); w.Code != 400 {
		t.Errorf("missing client ID: %d", w.Code)
	}
	other, _ := agentParams(t, h, "mcp:read")
	form.Set("client_id", other.Get("client_id"))
	if w := agentPost(h, "/oauth/revoke", form, nil); w.Code != 400 || !strings.Contains(w.Body.String(), "invalid_client") {
		t.Errorf("unrelated client: %d", w.Code)
	}
	checkAgentAccess(t, h, token.AccessToken, 200)
	form.Set("client_id", clientID)
	for range 2 {
		if w := agentPost(h, "/oauth/revoke", form, nil); w.Code != 200 {
			t.Fatalf("revoke: %d", w.Code)
		}
	}
	if w := bearerReq(h, "POST", agentResource, token.AccessToken); w.Code != 401 {
		t.Fatal("revoked token accepted")
	}
}

func agentParams(t *testing.T, h http.Handler, scope string) (url.Values, string) {
	t.Helper()
	w := doReq(t, h, "POST", agentOrigin+"/oauth/register", `{"client_name":"Test agent","redirect_uris":["`+agentRedirect+`"]}`, nil)
	var client struct {
		ID string `json:"client_id"`
	}
	if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &client) != nil || client.ID == "" {
		t.Fatalf("register %d %s", w.Code, w.Body)
	}
	verifier := oauth2.GenerateVerifier()
	return url.Values{
		"client_id": {client.ID}, "redirect_uri": {agentRedirect}, "response_type": {"code"},
		"code_challenge_method": {"S256"}, "code_challenge": {oauth2.S256ChallengeFromVerifier(verifier)},
		"scope": {scope}, "state": {"from-agent"}, "resource": {agentResource},
	}, verifier
}

func TestMCPOAuthConsent(t *testing.T) {
	h := oauthServer(t).Handler()
	for _, body := range []string{
		`{"redirect_uris":["https://other.example/callback"]}`,
		`{"redirect_uris":["http://127.0.0.1:1234@evil.example:80/"]}`,
		`{"redirect_uris":["` + agentRedirect + `"],"grant_types":["client_credentials"]}`,
		`{"redirect_uris":["` + agentRedirect + `"],"response_types":["token"]}`,
	} {
		if w := doReq(t, h, "POST", agentOrigin+"/oauth/register", body, nil); w.Code != 400 {
			t.Errorf("registered %s", body)
		}
	}
	q, _ := agentParams(t, h, "mcp:read")
	const start = agentOrigin + "/oauth/authorize?"
	for name, bad := range map[string]string{"client_id": "other", "redirect_uri": agentRedirect + "/other"} {
		prev := q.Get(name)
		q.Set(name, bad)
		if w := doReq(t, h, "GET", start+q.Encode(), "", nil); w.Code != 400 || w.Header().Get("Location") != "" {
			t.Errorf("accepted invalid %s", name)
		}
		q.Set(name, prev)
	}
	if w := doReq(t, h, "GET", start+q.Encode()+"&redirect_uri="+url.QueryEscape(agentRedirect), "", nil); w.Code != 400 {
		t.Fatal("duplicate redirect")
	}
	form, cookie := agentConsent(t, h, start+q.Encode())
	_, other := agentConsent(t, h, start+q.Encode())
	for _, bad := range []*http.Cookie{nil, other} {
		if w := agentPost(h, "/oauth/authorize", form, bad); w.Code != 403 {
			t.Errorf("allowed mismatched cookie: %d", w.Code)
		}
	}
	form.Set("decision", "deny")
	w := agentPost(h, "/oauth/authorize", form, cookie)
	loc, err := url.Parse(w.Header().Get("Location"))
	if w.Code != 303 || err != nil || loc.Query().Get("error") != "access_denied" || loc.Query().Get("state") != "from-agent" || loc.Query().Has("code") {
		t.Fatal("invalid refusal")
	}
	form.Set("decision", "allow")
	if w := agentPost(h, "/oauth/authorize", form, cookie); w.Code != 403 {
		t.Fatal("consent replay accepted")
	}
}

func agentCode(t *testing.T, h http.Handler, scope, scenario string) url.Values {
	t.Helper()
	q, verifier := agentParams(t, h, scope)
	w := agentSignIn(t, h, agentOrigin+"/oauth/authorize?"+q.Encode(), scenario)
	u, err := url.Parse(w.Header().Get("Location"))
	if err != nil || w.Code != 303 || !strings.HasPrefix(u.String(), agentRedirect+"?") || u.Query().Get("state") != "from-agent" {
		t.Fatalf("callback %d %s", w.Code, w.Body)
	}
	if u.Query().Get("error") == "access_denied" && !u.Query().Has("code") {
		return nil
	}
	if u.Query().Get("code") == "" {
		t.Fatal("missing code")
	}
	return url.Values{"grant_type": {"authorization_code"}, "code": {u.Query().Get("code")}, "code_verifier": {verifier}, "resource": {agentResource}, "client_id": {q.Get("client_id")}, "redirect_uri": {agentRedirect}}
}

func agentToken(t *testing.T, h http.Handler, form url.Values, scope string) string {
	t.Helper()
	w := agentPost(h, "/oauth/token", form, nil)
	var resp struct {
		Token string `json:"access_token"`
		Scope string `json:"scope"`
		TTL   int    `json:"expires_in"`
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &resp) != nil || resp.Token == "" || resp.Scope != scope || resp.TTL != 3600 {
		t.Fatalf("exchange %d %s", w.Code, w.Body)
	}
	return resp.Token
}

func TestMCPOAuthCodeBinding(t *testing.T) {
	a := oauthServer(t)
	h := a.Handler()
	for name, bad := range map[string]string{"code_verifier": oauth2.GenerateVerifier(), "client_id": "other", "redirect_uri": "http://127.0.0.1:5555/callback", "resource": agentOrigin + "/api/v1", "scope": "mcp:write"} {
		form := agentCode(t, h, "mcp:read", "operator")
		form.Set(name, bad)
		if w := agentPost(h, "/oauth/token", form, nil); w.Code != 400 {
			t.Errorf("accepted invalid %s", name)
		}
	}
	form := agentCode(t, h, "mcp:read", "operator")
	now := time.Now()
	a.deps.Auth.Now = func() time.Time { return now.Add(2 * time.Minute) }
	if w := agentPost(h, "/oauth/token", form, nil); w.Code != 400 {
		t.Fatal("expired code accepted")
	}
}

func TestMCPOAuthPermissions(t *testing.T) {
	a := oauthServer(t)
	h := a.Handler()
	if form := agentCode(t, h, "mcp:read", "valid"); form != nil {
		t.Fatal("identity outside access rules authorized")
	}
	if form := agentCode(t, h, "mcp:write", "viewer"); form != nil {
		t.Fatal("viewer granted write")
	}
	viewer := agentToken(t, h, agentCode(t, h, "", "viewer"), "mcp:read")
	client := &http.Client{Transport: &oauth2.Transport{Base: oauthTransport{h}, Source: oauth2.StaticTokenSource(&oauth2.Token{AccessToken: viewer})}}
	session, err := mcp.NewClient(&mcp.Implementation{Name: "viewer", Version: "1"}, nil).Connect(t.Context(), &mcp.StreamableClientTransport{Endpoint: agentResource, HTTPClient: client, MaxRetries: -1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = session.Close() })
	checkTools(t, session, 15, 0)
	rejectCall(t, session, "pause_blocking", args{"scope": "global", "minutes": 1})
	admin := agentToken(t, h, agentCode(t, h, "mcp:write", "operator"), "mcp:write")
	if oidcSession(t, h, "demoted") == nil || oidcSession(t, h, "operator") == nil {
		t.Fatal("role change failed")
	}
	if w := bearerReq(h, "POST", agentResource, admin); w.Code != 401 {
		t.Fatal("grant revived after role change")
	}
	invoke(t, session, "get_status", nil)
	now := time.Now()
	a.deps.Auth.Now = func() time.Time { return now.Add(time.Hour + time.Second) }
	if w := bearerReq(h, "POST", agentResource, viewer); w.Code != 401 {
		t.Fatal("expired token accepted")
	}
}

func TestMCPOAuthDisable(t *testing.T) {
	a := oauthServer(t)
	h := a.Handler()
	token := agentToken(t, h, agentCode(t, h, "mcp:read", "operator"), "mcp:read")
	pending := agentCode(t, h, "mcp:read", "operator")
	delete(a.deps.MCPEnv, "allow_oauth")
	for _, value := range []string{"false", "true"} {
		w := doReq(t, h, "PUT", "/api/v1/settings/mcp", `{"current_password":"password123","values":{"allow_oauth":`+value+`}}`, a.cookie)
		if w.Code != 204 {
			t.Fatalf("update %d %s", w.Code, w.Body)
		}
		if w := bearerReq(h, "POST", agentResource, token); w.Code != 401 {
			t.Fatal("token survived policy change")
		}
	}
	if w := agentPost(h, "/oauth/token", pending, nil); w.Code != 400 {
		t.Fatal("code survived policy change")
	}
}

func TestMCPOAuthConsentLimits(t *testing.T) {
	h := oauthServer(t).Handler()
	const start = agentOrigin + "/oauth/authorize?"
	q, _ := agentParams(t, h, "mcp:read")
	path := start + q.Encode()
	form, cookie := agentConsent(t, h, path)
	for range 3 {
		agentConsent(t, h, path)
	}
	limited := doReq(t, h, "GET", path, "", nil)
	if limited.Code != 303 || !strings.Contains(limited.Header().Get("Location"), "error=temporarily_unavailable") || len(limited.Result().Cookies()) != 0 {
		t.Fatalf("pending limit: %d", limited.Code)
	}
	other, _ := agentParams(t, h, "mcp:read")
	agentConsent(t, h, start+other.Encode())
	form.Set("decision", "deny")
	if w := agentPost(h, "/oauth/authorize", form, cookie); w.Code != 303 {
		t.Fatal(w.Code)
	}
	agentConsent(t, h, path) // Consuming a pending request frees its slot.
	for range 3 {
		agentConsent(t, h, start+other.Encode())
	}
	third, _ := agentParams(t, h, "mcp:read")
	if w := doReq(t, h, "GET", start+third.Encode(), "", nil); w.Code != 429 || w.Header().Get("Retry-After") == "" {
		t.Fatalf("source limit: %d", w.Code)
	}
}

func TestMCPOAuthAuthorizationErrors(t *testing.T) {
	issuer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(503) }))
	defer issuer.Close()
	a := newAgentTest(t, func(d *Deps) { d.MCPEnv["allow_oauth"] = true; d.OIDCEnv = oidcEnv(issuer.URL) })
	h := a.Handler()
	q, _ := agentParams(t, h, "mcp:read")
	const start = agentOrigin + "/oauth/authorize?"
	check := func(w *httptest.ResponseRecorder, want string) {
		t.Helper()
		loc := w.Header().Get("Location")
		u, err := url.Parse(loc)
		if err != nil || w.Code != 303 || !strings.HasPrefix(loc, agentRedirect+"?") || u.Query().Get("error") != want ||
			u.Query().Get("iss") != agentOrigin || u.Query().Get("state") != "from-agent" || u.Query().Has("code") {
			t.Errorf("want %s callback, got %d %s", want, w.Code, loc)
		}
	}
	for _, tc := range []struct{ key, bad, want string }{
		{"response_type", "token", "unsupported_response_type"},
		{"resource", agentOrigin + "/api", "invalid_target"},
		{"scope", "write", "invalid_scope"},
		{"code_challenge_method", "plain", "invalid_request"},
		{"code_challenge", "short", "invalid_request"},
	} {
		prev := q.Get(tc.key)
		q.Set(tc.key, tc.bad)
		check(doReq(t, h, "GET", start+q.Encode(), "", nil), tc.want)
		q.Set(tc.key, prev)
	}
	check(doReq(t, h, "GET", start+q.Encode()+"&scope=mcp:write", "", nil), "invalid_request")
	form, cookie := agentConsent(t, h, start+q.Encode())
	check(agentPost(h, "/oauth/authorize", form, cookie), "temporarily_unavailable")
	if w := doReq(t, h, "GET", agentOrigin+"/api/v1/auth/oidc/start", "", nil); w.Header().Get("Location") != oidcFailure {
		t.Fatalf("dashboard error redirect: %d %s", w.Code, w.Header().Get("Location"))
	}
}

func checkAgentAccess(t *testing.T, h http.Handler, token string, want int) {
	t.Helper()
	r := httptest.NewRequest("POST", agentResource, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_status","arguments":{}}}`))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Accept", "application/json, text/event-stream")
	r.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != want || (want == 200 && !strings.Contains(w.Body.String(), "structuredContent")) {
		t.Fatalf("tool status %d, want %d", w.Code, want)
	}
}

func TestMCPOAuthReplayRevokesOnlyMatchingGrant(t *testing.T) {
	h := oauthServer(t).Handler()
	form := agentCode(t, h, "mcp:write", "operator")
	token := agentToken(t, h, form, "mcp:write")
	other := agentToken(t, h, agentCode(t, h, "mcp:write", "operator"), "mcp:write")
	verifier := form.Get("code_verifier")
	for _, v := range []string{oauth2.GenerateVerifier(), verifier} {
		checkAgentAccess(t, h, token, 200)
		form.Set("code_verifier", v)
		w := agentPost(h, "/oauth/token", form, nil)
		if w.Code != 400 || !strings.Contains(w.Body.String(), "invalid_grant") {
			t.Fatalf("repeated exchange: %d", w.Code)
		}
	}
	checkAgentAccess(t, h, token, 401)
	checkAgentAccess(t, h, other, 200)
}

func TestMCPOAuthClientLimitAcrossSources(t *testing.T) {
	h := oauthServer(t).Handler()
	q, _ := agentParams(t, h, "mcp:read")
	path := agentOrigin + "/oauth/authorize?" + q.Encode()
	for range 10 {
		form, cookie := agentConsent(t, h, path)
		form.Set("decision", "deny")
		if w := agentPost(h, "/oauth/authorize", form, cookie); w.Code != 303 {
			t.Fatal(w.Code)
		}
	}
	req := httptest.NewRequest("GET", path, nil)
	req.RemoteAddr = "192.0.2.99:443"
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != 303 || !strings.Contains(w.Header().Get("Location"), "error=temporarily_unavailable") {
		t.Fatalf("client limit: %d", w.Code)
	}
}

func TestMCPOAuthConsentPermissions(t *testing.T) {
	issuer := testIssuer(t)
	for _, logs := range []bool{false, true} {
		a := newAgentTest(t, func(d *Deps) {
			d.OIDCEnv = oidcEnv(issuer)
			d.MCPEnv["allow_oauth"] = true
			d.MCPEnv["allow_logs"] = logs
		})
		h := a.Handler()
		for _, scope := range []string{"mcp:read", "mcp:write"} {
			q, _ := agentParams(t, h, scope)
			w := doReq(t, h, "GET", agentOrigin+"/oauth/authorize?"+q.Encode(), "", nil)
			parseAgentConsent(t, w)
			body := w.Body.String()
			for fragment, want := range map[string]bool{
				"What it can read":                        true,
				"read-only access":                        scope == "mcp:read",
				"read and write access":                   scope == "mcp:write",
				"What it can change":                      scope == "mcp:write",
				"Pause or resume blocking":                scope == "mcp:write",
				"DNS history and client activity":         logs,
				"<code>" + q.Get("client_id") + "</code>": true,
				"<code>" + scope + "</code>":              true,
				`name="decision" value="deny"`:            true,
				`name="decision" value="allow"`:           true,
				"<script":                                 false,
				"<img":                                    false,
			} {
				if strings.Contains(body, fragment) != want {
					t.Errorf("scope=%s logs=%t: expected %q visible=%t", scope, logs, fragment, want)
				}
			}
		}
	}
}

func TestMCPOAuthConsentAssetsAndEscaping(t *testing.T) {
	static := fstest.MapFS{
		"favicon.svg": {},
		"assets/space-grotesk-latin-700-normal-example.woff2": {},
		"assets/ibm-plex-mono-latin-400-normal-example.woff2": {},
	}
	var html strings.Builder
	err := consentPage.Execute(&html, consentView{
		Request: agentRequest{Name: "Example & <team>", Scope: "mcp:read"},
		Assets:  consentAssets(static),
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"<bdi>Example &amp; &lt;team&gt;</bdi>",
		`src="/favicon.svg"`,
		`url("/assets/space-grotesk-latin-700-normal-example.woff2")`,
		`url("/assets/ibm-plex-mono-latin-400-normal-example.woff2")`,
	} {
		if !strings.Contains(html.String(), want) {
			t.Errorf("missing %q", want)
		}
	}
}

func TestMCPOAuthConsentMatchesProviderScopes(t *testing.T) {
	issuer := testIssuer(t)
	for _, extra := range []string{"", "groups", "profile groups"} {
		t.Run("scopes="+extra, func(t *testing.T) {
			a := newAgentTest(t, func(d *Deps) {
				d.OIDCEnv = oidcEnv(issuer)
				d.OIDCEnv["scopes"] = extra
				d.MCPEnv["allow_oauth"] = true
			})
			h := a.Handler()
			q, _ := agentParams(t, h, "mcp:read")
			path := agentOrigin + "/oauth/authorize?" + q.Encode()
			want := strings.TrimSpace("openid " + extra)
			w := doReq(t, h, "GET", path, "", nil)
			if !strings.Contains(w.Body.String(), "<dt>SSO scopes</dt><dd><code>"+want+"</code>") {
				t.Errorf("consent did not show %q", want)
			}
			form, cookie := parseAgentConsent(t, w)
			w = agentPost(h, "/oauth/authorize", form, cookie)
			u, err := url.Parse(w.Header().Get("Location"))
			if err != nil || w.Code != 303 || u.Query().Get("scope") != want {
				t.Errorf("provider did not receive %q", want)
			}
		})
	}
}
