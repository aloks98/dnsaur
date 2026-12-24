package api

import (
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/go-jose/go-jose/v4"
	"github.com/go-jose/go-jose/v4/jwt"
	"golang.org/x/oauth2"
)

const oidcSettingsPath = "/api/v1/settings/oidc"

func TestOIDCSettings(t *testing.T) {
	srv, st, _ := testServer(t, func(d *Deps) {
		d.Sync = &fakeSync{peer: "https://main.lan"}
		d.OIDCEnv = map[string]string{"client_id": "web", "issuer": "https://id.example"}
	})
	h := srv.Handler()
	cookie := login(t, srv, st)
	put := func(password, values string, want int) {
		t.Helper()
		w := doReq(t, h, "PUT", oidcSettingsPath, `{"current_password":"`+password+`","values":`+values+`}`, cookie)
		if w.Code != want {
			t.Fatalf("PUT settings: %d %s", w.Code, w.Body.String())
		}
	}
	put("password123", `{"enabled":"true"}`, 400)
	put("password123", `{"issuer":"https://other.example"}`, 400)
	put("wrong", `{"client_secret":"hidden"}`, 400)
	put("password123", `{"enabled":"true","client_secret":"hidden","dashboard_url":"https://dns.example","admin_subjects":"alice-123"}`, 204)
	put("password123", `{"admin_subjects":"alice-456"}`, 204)
	put("password123", `{"dashboard_url":"http://insecure.example"}`, 400)
	put("password123", `{"dashboard_url":"https://dns.example/other"}`, 400)
	bundle, err := st.ExportBundle(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range bundle.Settings {
		if strings.Contains(v, "hidden") {
			t.Fatal("OIDC secret included in sync bundle")
		}
	}
	for _, path := range []string{oidcSettingsPath, "/api/v1/settings", "/api/v1/setup"} {
		w := doReq(t, h, "GET", path, "", cookie)
		body := w.Body.String()
		if w.Code != 200 || strings.Contains(body, "hidden") {
			t.Fatalf("failed or leaked secret at %s", path)
		}
		switch path {
		case oidcSettingsPath:
			var got struct {
				Values    map[string]string
				Locked    []string
				HasSecret bool `json:"has_secret"`
			}
			if json.Unmarshal(w.Body.Bytes(), &got) != nil || !got.HasSecret || got.Values["admin_subjects"] != "alice-456" || got.Values["client_id"] != "web" || strings.Join(got.Locked, ",") != "issuer,client_id" {
				t.Fatal("missing settings or override metadata")
			}
		case "/api/v1/setup":
			if !strings.Contains(body, `"oidc_enabled":true`) || strings.Contains(body, "alice") {
				t.Fatal("unexpected login metadata")
			}
		}
	}
	put("password123", `{"enabled":"false","client_secret":""}`, 204)
	if !strings.Contains(doReq(t, h, http.MethodGet, "/api/v1/setup", "", nil).Body.String(), `"oidc_enabled":false`) {
		t.Fatal("OIDC did not turn off")
	}
}

const (
	oidcStart    = "https://dns.example/api/v1/auth/oidc/start"
	oidcCallback = "https://dns.example/api/v1/auth/oidc/callback"
)

func testIssuer(t *testing.T) string {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := jose.NewSigner(jose.SigningKey{Algorithm: jose.RS256, Key: key}, nil)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	ts := httptest.NewServer(mux)
	t.Cleanup(ts.Close)
	mux.HandleFunc("GET /.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"issuer": ts.URL, "authorization_endpoint": ts.URL + "/authorize", "token_endpoint": ts.URL + "/token", "jwks_uri": ts.URL + "/keys"})
	})
	mux.HandleFunc("GET /keys", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, jose.JSONWebKeySet{Keys: []jose.JSONWebKey{{Key: &key.PublicKey, Use: "sig", Algorithm: "RS256"}}})
	})
	mux.HandleFunc("POST /token", func(w http.ResponseWriter, r *http.Request) {
		id, secret, _ := r.BasicAuth()
		code := strings.Split(r.FormValue("code"), ":")
		if id != "web" || secret != "secret" || len(code) != 3 || r.FormValue("redirect_uri") != oidcCallback || code[1] != oauth2.S256ChallengeFromVerifier(r.FormValue("code_verifier")) {
			http.Error(w, "bad exchange", 400)
			return
		}
		claims := map[string]any{"iss": ts.URL, "sub": "alice-123", "aud": "web", "exp": time.Now().Add(time.Minute).Unix(), "iat": time.Now().Unix(), "nonce": code[0], "auth_time": time.Now().Unix()}
		switch code[2] {
		case "profile":
			claims["preferred_username"] = " alice "
			claims["name"] = "Alice Smith"
		case "full-name":
			claims["preferred_username"] = claims["sub"]
			claims["name"] = "Alice Smith"
		case "no-time":
			delete(claims, "auth_time")
		case "old-time":
			claims["auth_time"] = time.Now().Add(-time.Hour).Unix()
		case "future-time":
			claims["auth_time"] = time.Now().Add(time.Hour).Unix()
		case "nine-minutes":
			claims["auth_time"] = time.Now().Add(-9 * time.Minute).Unix()
		case "verified", "unverified":
			claims["email"] = "alice@example.org"
			claims["email_verified"] = code[2] == "verified"
		case "custom":
			claims["roles"] = []string{"dns-admin"}
		case "operator":
			claims["groups"] = []string{"operators"}
		case "viewer":
			claims["sub"] = "viewer-2"
			claims["groups"] = []string{"viewers"}
		case "demoted":
			claims["groups"] = []string{"viewers"}
		case "wrong-issuer":
			claims["iss"] = "https://other.example"
		case "wrong-party":
			claims["azp"] = "other"
		case "wrong-user":
			claims["preferred_username"] = "alice-123"
			claims["sub"] = "someone-else"
		case "wrong-nonce":
			claims["nonce"] = "unrelated"
		case "wrong-audience":
			claims["aud"] = "another-client"
		case "expired":
			claims["exp"] = time.Now().Add(-time.Minute).Unix()
		}
		raw, err := jwt.Signed(signer).Claims(claims).Serialize()
		if err != nil {
			t.Error(err)
			w.WriteHeader(500)
			return
		}
		writeJSON(w, 200, map[string]string{"access_token": "unused", "token_type": "Bearer", "id_token": raw})
	})
	return ts.URL
}

func startOIDC(t *testing.T, h http.Handler, scenario string) (string, *http.Cookie) {
	t.Helper()
	return startOIDCAt(t, h, scenario, oidcStart)
}

func startOIDCAt(t *testing.T, h http.Handler, scenario, path string) (string, *http.Cookie) {
	t.Helper()
	w := doReq(t, h, "GET", path, "", nil)
	u, err := url.Parse(w.Header().Get("Location"))
	if w.Code != 302 || err != nil || u.Path != "/authorize" {
		t.Fatalf("start: %d %v %v", w.Code, u, err)
	}
	q := u.Query()
	if path != oidcStart && (q.Get("max_age") != "0" || q.Get("prompt") != "login") {
		t.Fatal("reauthentication not requested")
	}
	if q.Get("state") == "" || q.Get("nonce") == "" || q.Get("code_challenge_method") != "S256" || q.Get("redirect_uri") != oidcCallback || !strings.HasPrefix(q.Get("scope"), "openid") {
		t.Fatal("missing OIDC parameters")
	}
	cookies := w.Result().Cookies()
	if len(cookies) != 1 || !cookies[0].HttpOnly || !cookies[0].Secure || cookies[0].SameSite != http.SameSiteLaxMode {
		t.Fatal("missing browser binding")
	}
	code := q.Get("nonce") + ":" + q.Get("code_challenge") + ":" + scenario
	return oidcCallback + "?state=" + q.Get("state") + "&code=" + url.QueryEscape(code), cookies[0]
}

func oidcEnv(issuer string) map[string]string {
	return map[string]string{"enabled": "true", "issuer": issuer, "client_id": "web", "client_secret": "secret", "admin_subjects": "alice-123", "dashboard_url": "https://dns.example"}
}

func TestOIDCSessionDisplayName(t *testing.T) {
	issuer := testIssuer(t)
	srv, _, _ := testServer(t, func(d *Deps) { d.OIDCEnv = oidcEnv(issuer) })
	h := srv.Handler()
	start := doReq(t, h, "GET", oidcStart, "", nil)
	u, err := url.Parse(start.Header().Get("Location"))
	if got := (oidcConfig{}).scopes([]string{"openid"}); strings.Join(got, " ") != "openid" {
		t.Errorf("requested unsupported scopes: %v", got)
	}
	if err != nil || u.Query().Get("scope") != "openid profile" {
		t.Error("missing default profile scope")
	}
	var userID int64
	for _, tc := range []struct{ scenario, display string }{
		{"profile", "alice"}, {"full-name", "Alice Smith"}, {"verified", "alice@example.org"}, {"unverified", ""}, {"valid", ""},
	} {
		c := oidcSession(t, h, tc.scenario)
		if c == nil {
			t.Fatalf("login failed: %s", tc.scenario)
		}
		me := doReq(t, New(srv.deps).Handler(), "GET", "/api/v1/auth/me", "", c)
		var body struct {
			ID       int64
			Username string
			Display  string `json:"display_name"`
			Role     string
		}
		if json.Unmarshal(me.Body.Bytes(), &body) != nil || body.Username != "alice-123" || body.Role != "admin" || body.Display != tc.display || body.ID == 0 || (userID != 0 && body.ID != userID) {
			t.Errorf("%s: %s", tc.scenario, me.Body.String())
		}
		userID = body.ID
	}
}

func TestOIDCLogin(t *testing.T) {
	issuer := testIssuer(t)
	srv, st, _ := testServer(t, func(d *Deps) { d.OIDCEnv = oidcEnv(issuer) })
	h := srv.Handler()
	login(t, srv, st)
	callback, cookie := startOIDC(t, h, "valid")
	w := doReq(t, h, "GET", callback, "", cookie)
	if w.Code != 303 || w.Header().Get("Location") != "/" {
		t.Fatalf("callback: %d %s", w.Code, w.Header().Get("Location"))
	}
	var session *http.Cookie
	for _, c := range w.Result().Cookies() {
		if c.Name == "dnsaur_session" {
			session = c
		}
	}
	if session == nil || !session.HttpOnly || !session.Secure || session.SameSite != http.SameSiteStrictMode {
		t.Fatal("missing secure dashboard session")
	}
	me := doReq(t, h, "GET", "/api/v1/auth/me", "", session)
	if me.Code != 200 || !strings.Contains(me.Body.String(), `"username":"alice-123"`) {
		t.Fatalf("me: %d", me.Code)
	}
	if doReq(t, h, "POST", "/api/v1/auth/logout", "", session).Code != 204 || doReq(t, h, "GET", "/api/v1/auth/me", "", session).Code != 401 {
		t.Fatal("logout did not revoke session")
	}
}

func TestOIDCRejectsInvalidCallbacks(t *testing.T) {
	issuer := testIssuer(t)
	srv, st, _ := testServer(t, func(d *Deps) { d.OIDCEnv = oidcEnv(issuer) })
	h := srv.Handler()
	denied := func(callback string, cookie *http.Cookie) {
		t.Helper()
		w := doReq(t, h, "GET", callback, "", cookie)
		if w.Code != 303 || w.Header().Get("Location") != "/?oidc=failed" {
			t.Fatalf("expected local fallback, got %d %s", w.Code, w.Header().Get("Location"))
		}
		for _, c := range w.Result().Cookies() {
			if c.Name == "dnsaur_session" {
				t.Fatal("unexpected session")
			}
		}
	}
	login(t, srv, st)
	for _, scenario := range []string{"wrong-issuer", "wrong-party", "wrong-user", "wrong-nonce", "wrong-audience", "expired"} {
		callback, cookie := startOIDC(t, h, scenario)
		denied(callback, cookie)
	}
	callback, cookie := startOIDC(t, h, "valid")
	denied(callback, nil)
	denied(callback, &http.Cookie{Name: cookie.Name, Value: "other-browser"})
	denied(strings.Replace(callback, "state=", "state=bad", 1), cookie)
	if w := doReq(t, h, "GET", callback, "", cookie); w.Header().Get("Location") != "/" {
		t.Fatal("valid callback failed")
	}
	denied(callback, cookie)
}

func TestOIDCOutageKeepsLocalLogin(t *testing.T) {
	issuer := httptest.NewServer(http.NotFoundHandler())
	defer issuer.Close()
	srv, st, _ := testServer(t, func(d *Deps) { d.OIDCEnv = oidcEnv(issuer.URL) })
	login(t, srv, st)
	h := srv.Handler()
	for range 12 {
		w := doReq(t, h, "GET", oidcStart, "", nil)
		if w.Header().Get("Location") != "/?oidc=failed" {
			t.Fatal("missing local fallback")
		}
	}
	loginCookie(t, h, "admin", "password123")
}

func TestOIDCSettingsChangeInvalidatesPendingLogin(t *testing.T) {
	issuer := testIssuer(t)
	srv, st, _ := testServer(t)
	h := srv.Handler()
	admin := login(t, srv, st)
	update := func(values map[string]string, want int) {
		t.Helper()
		body, err := json.Marshal(map[string]any{"current_password": "password123", "values": values})
		if err != nil {
			t.Fatal(err)
		}
		if w := doReq(t, h, "PUT", oidcSettingsPath, string(body), admin); w.Code != want {
			t.Fatalf("save: got %d, want %d", w.Code, want)
		}
	}
	update(oidcEnv(issuer), 204)
	callback, cookie := startOIDC(t, h, "valid")
	update(map[string]string{"enabled": "false"}, 204)
	update(map[string]string{"enabled": "true"}, 204)
	if w := doReq(t, h, "GET", callback, "", cookie); w.Header().Get("Location") != "/?oidc=failed" {
		t.Fatal("pending login survived disable")
	}
	update(map[string]string{"enabled": "false"}, 204)
	update(map[string]string{"issuer": "https://another.example"}, 400)
	update(map[string]string{"issuer": "https://another.example", "client_secret": "new-secret"}, 204)
}

func TestOIDCFirstRunRoles(t *testing.T) {
	env := oidcEnv(testIssuer(t))
	delete(env, "admin_subjects")
	env["allowed_groups"] = "operators, viewers"
	env["admin_groups"] = "operators"
	env["auto_provision"] = "true"
	srv, _, _ := testServer(t, func(d *Deps) { d.OIDCEnv = env })
	h := srv.Handler()
	setup := doReq(t, h, "GET", "/api/v1/setup", "", nil)
	if !strings.Contains(setup.Body.String(), `"setup_required":false`) || !strings.Contains(setup.Body.String(), `"oidc_enabled":true`) {
		t.Fatal(setup.Body.String())
	}
	if w := doReq(t, h, "POST", "/api/v1/setup", `{"username":"stranger","password":"password123"}`, nil); w.Code != 409 {
		t.Fatalf("public admin creation: %d", w.Code)
	}
	signIn := func(scenario, role string) (*http.Cookie, int64) {
		t.Helper()
		callback, cookie := startOIDC(t, h, scenario)
		w := doReq(t, h, "GET", callback, "", cookie)
		for _, c := range w.Result().Cookies() {
			if c.Name != "dnsaur_session" {
				continue
			}
			me := doReq(t, h, "GET", "/api/v1/auth/me", "", c)
			var got struct {
				ID         int64
				Role       string
				AuthMethod string `json:"auth_method"`
			}
			if json.Unmarshal(me.Body.Bytes(), &got) != nil || got.ID == 0 || got.Role != role || got.AuthMethod != "oidc" {
				t.Fatalf("unexpected %s account: %s", scenario, me.Body.String())
			}
			return c, got.ID
		}
		t.Fatalf("no session for %s", scenario)
		return nil, 0
	}
	viewer, vid := signIn("viewer", "read")
	if w := doReq(t, h, "PUT", "/api/v1/settings", `{"blocking.mode":"nxdomain"}`, viewer); w.Code != 403 {
		t.Fatalf("viewer write: %d", w.Code)
	}
	if w := doReq(t, h, "POST", "/api/v1/auth/logout", "", viewer); w.Code != 204 {
		t.Fatalf("logout: %d", w.Code)
	}
	admin, aid := signIn("operator", "admin")
	if aid == vid {
		t.Fatal("two subjects share an account")
	}
	if w := doReq(t, h, "PUT", "/api/v1/settings", `{"blocking.mode":"nxdomain"}`, admin); w.Code != 204 {
		t.Fatalf("admin write: %d %s", w.Code, w.Body.String())
	}
	if _, id := signIn("viewer", "read"); id != vid {
		t.Fatal("subject was not reused")
	}
	if _, id := signIn("demoted", "read"); id != aid {
		t.Fatal("role change created a new identity")
	}
	if w := doReq(t, h, "PUT", "/api/v1/settings", `{"blocking.mode":"nxdomain"}`, admin); w.Code != 403 && w.Code != 401 {
		t.Fatal("old admin session still writable")
	}
}

func oidcSession(t *testing.T, h http.Handler, scenario string) *http.Cookie {
	t.Helper()
	callback, cookie := startOIDC(t, h, scenario)
	w := doReq(t, h, "GET", callback, "", cookie)
	for _, c := range w.Result().Cookies() {
		if c.Name == "dnsaur_session" {
			return c
		}
	}
	return nil
}

func TestOIDCLocalFallback(t *testing.T) {
	env := oidcEnv(testIssuer(t))
	delete(env, "admin_subjects")
	env["admin_groups"] = "operators"
	env["allowed_groups"] = "operators,viewers"
	srv, _, _ := testServer(t, func(d *Deps) { d.OIDCEnv = env })
	h := srv.Handler()
	viewer := oidcSession(t, h, "viewer")
	admin := oidcSession(t, h, "operator")
	if viewer == nil || admin == nil {
		t.Fatal("missing sessions")
	}
	creds := `{"username":"admin","password":"password123"}`
	create := func(c *http.Cookie, want int) {
		t.Helper()
		w := doReq(t, h, "PUT", "/api/v1/settings/local-admin", creds, c)
		if w.Code != want {
			t.Fatalf("local fallback: %d want %d: %s", w.Code, want, w.Body.String())
		}
	}
	create(nil, 401)
	create(viewer, 403)
	create(admin, 204)
	create(admin, 409)
	local := loginCookie(t, h, "admin", "password123")
	if w := doReq(t, h, "GET", "/api/v1/auth/me", "", local); !strings.Contains(w.Body.String(), `"auth_method":"local"`) {
		t.Fatal(w.Body.String())
	}
	if w := doReq(t, h, "PUT", oidcSettingsPath, `{"values":{"auto_provision":"false"}}`, admin); w.Code != 204 {
		t.Fatalf("OIDC admin update: %d %s", w.Code, w.Body.String())
	}
	if w := doReq(t, h, "GET", "/api/v1/auth/me", "", admin); w.Code != 401 {
		t.Fatal("settings change should invalidate earlier OIDC sessions")
	}
	if oidcSession(t, h, "operator") == nil {
		t.Fatal("existing account refused with provisioning off")
	}
}

func TestOIDCAccessRules(t *testing.T) {
	issuer := testIssuer(t)
	for _, tc := range []struct {
		scenario string
		rules    map[string]string
		role     string
	}{
		{"verified", map[string]string{"allowed_emails": "someone@example.org, ALICE@example.org"}, "read"},
		{"unverified", map[string]string{"admin_emails": "alice@example.org"}, ""},
		{"verified", map[string]string{"admin_emails": "alice@example.org"}, "admin"},
		{"verified", map[string]string{"allowed_subjects": "other", "admin_emails": "alice@example.org"}, ""},
		{"operator", map[string]string{"allowed_subjects": "alice-123,another"}, "read"},
		{"operator", map[string]string{"allowed_subjects": "alice-123", "auto_provision": "false"}, ""},
		{"custom", map[string]string{"groups_claim": "roles", "admin_groups": "dns-admin", "scopes": "profile,groups"}, "admin"},
		{"viewer", map[string]string{"allowed_groups": "view"}, ""},
	} {
		env := oidcEnv(issuer)
		delete(env, "admin_subjects")
		for k, v := range tc.rules {
			env[k] = v
		}
		srv, _, _ := testServer(t, func(d *Deps) { d.OIDCEnv = env })
		h := srv.Handler()
		c := oidcSession(t, h, tc.scenario)
		if tc.role == "" {
			if c != nil {
				t.Fatalf("admitted %s: %v", tc.scenario, tc.rules)
			}
			continue
		}
		if c == nil {
			t.Fatalf("rejected %s: %v", tc.scenario, tc.rules)
		}
		if w := doReq(t, h, "GET", "/api/v1/auth/me", "", c); !strings.Contains(w.Body.String(), `"role":"`+tc.role+`"`) {
			t.Fatalf("role: %s", w.Body.String())
		}
		if w := doReq(t, h, "POST", "/api/v1/tokens", `{"name":"permanent","scope":"write"}`, c); w.Code != 403 {
			t.Fatalf("unexpected durable token: %d", w.Code)
		}
	}
}

func TestOIDCSessionExpiry(t *testing.T) {
	env := oidcEnv(testIssuer(t))
	env["session_hours"] = "2"
	srv, _, _ := testServer(t, func(d *Deps) { d.OIDCEnv = env })
	h := srv.Handler()
	now := time.Now()
	srv.deps.Auth.Now = func() time.Time { return now }
	session := oidcSession(t, h, "valid")
	if session == nil || session.MaxAge != 7200 {
		t.Fatal("unexpected lifetime")
	}
	now = now.Add(90 * time.Minute)
	if w := doReq(t, h, "GET", "/api/v1/auth/me", "", session); w.Code != 200 {
		t.Fatal("early expiry")
	}
	now = now.Add(31 * time.Minute)
	if w := doReq(t, h, "GET", "/api/v1/auth/me", "", session); w.Code != 401 {
		t.Fatal("OIDC session renewed without rechecking membership")
	}
}
