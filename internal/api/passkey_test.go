package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/aloks98/dnsaur/internal/store"
	"github.com/pquerna/otp/totp"
)

const keySettings = "/api/v1/settings/passkeys"

func TestPasskeySettings(t *testing.T) {
	srv, st, _ := testServer(t, func(d *Deps) {
		d.Sync = &fakeSync{peer: "https://main.lan"}
		d.PasskeyEnv = map[string]string{"enabled": "true"}
	})
	h := srv.Handler()
	c := login(t, srv, st)
	save := func(fields, password string, want int) {
		t.Helper()
		w := doReq(t, h, "PUT", keySettings, `{"current_password":"`+password+`","values":`+fields+`}`, c)
		if w.Code != want {
			t.Fatalf("%s: %d %s", fields, w.Code, w.Body.String())
		}
	}
	save(`{"origin":"https://dns.example"}`, "wrong", 400)
	save(`{"origin":"http://dns.example"}`, "password123", 400)
	save(`{"origin":"https://192.168.1.10"}`, "password123", 400)
	save(`{"origin":"https://dns.example/path"}`, "password123", 400)
	save(`{"enabled":"false"}`, "password123", 400)
	save(`{"origin":"https://dns.example:8443"}`, "password123", 204)
	w := doReq(t, New(srv.deps).Handler(), http.MethodGet, keySettings, "", c)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"locked":["enabled"]`) || !strings.Contains(w.Body.String(), `"origin":"https://dns.example:8443"`) {
		t.Fatal(w.Body.String())
	}
	if strings.Contains(doReq(t, h, "GET", "/api/v1/settings", "", c).Body.String(), "dns.example") {
		t.Fatal("passkeys in shared settings")
	}
	bundle, err := st.ExportBundle(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range bundle.Settings {
		if strings.Contains(v, "dns.example") {
			t.Fatal("passkeys in replica bundle")
		}
	}
}

const pkOrigin = "https://dns.example"
const pkPath = "/api/v1/auth/passkeys"

func keyRequest(h http.Handler, path, origin, body string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", pkOrigin+pkPath+path, strings.NewReader(body))
	r.Header.Set("Origin", origin)
	r.Header.Set("Content-Type", "application/json")
	for _, cookie := range cookies {
		r.AddCookie(cookie)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestPasskeyRegistration(t *testing.T) {
	srv, st, _ := testServer(t, func(d *Deps) { d.PasskeyEnv = map[string]string{"enabled": "true", "origin": pkOrigin} })
	h := srv.Handler()
	c := login(t, srv, st)
	body := `{"name":"Phone","current_password":"password123"}`
	start := "/register/start"
	if w := keyRequest(h, start, pkOrigin, body); w.Code != 401 {
		t.Fatal(w.Code)
	}
	if w := keyRequest(h, start, "https://other.example", body, c); w.Code != 403 {
		t.Fatal(w.Code)
	}
	if w := keyRequest(h, start, pkOrigin, `{"name":"Phone","current_password":"wrong"}`, c); w.Code != 400 {
		t.Fatal(w.Code)
	}
	w := keyRequest(h, start, pkOrigin, body, c)
	if w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	for _, part := range []string{`"residentKey":"required"`, `"userVerification":"required"`, `"id":"dns.example"`, `"challenge":`} {
		if !strings.Contains(w.Body.String(), part) {
			t.Fatalf("missing %s: %s", part, w.Body.String())
		}
	}
	cookies := w.Result().Cookies()
	if len(cookies) != 1 || !cookies[0].Secure || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteStrictMode {
		t.Fatal("unbound challenge")
	}
	finish := "/register/finish"
	if w := keyRequest(h, finish, pkOrigin, "{}", c, cookies[0]); w.Code != 400 {
		t.Fatal(w.Code)
	}
	if w := keyRequest(h, finish, pkOrigin, "{}", c, cookies[0]); w.Code != 400 || !strings.Contains(w.Body.String(), "expired") {
		t.Fatal("challenge not consumed")
	}
}

func TestPasskeyLogin(t *testing.T) {
	env := map[string]string{"enabled": "true", "origin": pkOrigin}
	srv, st, _ := testServer(t, func(d *Deps) { d.PasskeyEnv = env })
	h := srv.Handler()
	local := login(t, srv, st)
	now := time.Now()
	srv.deps.Auth.Now = func() time.Time { return now }
	if strings.Contains(doReq(t, h, "GET", pkOrigin+"/api/v1/setup", "", nil).Body.String(), `"passkey_enabled":true`) {
		t.Fatal("advertised login before enrollment")
	}
	if w := keyRequest(h, "/login/start", "https://other.example", "{}"); w.Code != 403 {
		t.Fatal(w.Code)
	}
	w := keyRequest(h, "/login/start", pkOrigin, "{}")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"userVerification":"required"`) || strings.Contains(w.Body.String(), "admin") {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	c := w.Result().Cookies()[0]
	now = now.Add(4 * time.Minute)
	if w := keyRequest(h, "/login/finish", pkOrigin, "{}", c); w.Code != 400 || !strings.Contains(w.Body.String(), "expired") {
		t.Fatal(w.Code)
	}
	if w := doReq(t, h, "GET", "/api/v1/auth/me", "", local); w.Code != 200 {
		t.Fatal("lost fallback")
	}
}

func TestPasskeyLocalOnly(t *testing.T) {
	srv, st, _ := testServer(t, func(d *Deps) { d.OIDCEnv = oidcEnv(testIssuer(t)) })
	h := srv.Handler()
	local := login(t, srv, st)
	admin := oidcSession(t, h, "valid")
	if admin == nil {
		t.Fatal("SSO login")
	}
	u, _, err := srv.deps.Auth.Authenticate(t.Context(), local.Value)
	if err != nil {
		t.Fatal(err)
	}
	_, token, err := srv.deps.Auth.CreateAPIToken(t.Context(), u.ID, "automation", "write", 0)
	if err != nil {
		t.Fatal(err)
	}
	for method, paths := range map[string][]string{"GET": {keySettings, pkPath}, "PUT": {keySettings, pkPath + "/1"}, "POST": {pkPath + "/register/start", pkPath + "/register/finish", pkPath + "/1/revoke"}} {
		for _, path := range paths {
			if w := doReq(t, h, method, path, "{}", admin); w.Code != 403 {
				t.Errorf("SSO %s %s: %d", method, path, w.Code)
			}
			if w := bearerReq(h, method, path, token); w.Code != 403 {
				t.Errorf("API token %s %s: %d", method, path, w.Code)
			}
		}
	}
}

func TestPasskeyRequiresLocalFactors(t *testing.T) {
	srv, st, _ := testServer(t, func(d *Deps) { d.PasskeyEnv = map[string]string{"enabled": "true", "origin": pkOrigin} })
	h := srv.Handler()
	c := login(t, srv, st)
	now := time.Now()
	srv.deps.Auth.Now = func() time.Time { return now }
	start := doReq(t, h, "POST", "/api/v1/auth/totp/start", "", c)
	var enrollment struct {
		Secret string `json:"secret"`
	}
	if json.Unmarshal(start.Body.Bytes(), &enrollment) != nil || enrollment.Secret == "" {
		t.Fatal("TOTP setup failed")
	}
	code, err := totp.GenerateCode(enrollment.Secret, now)
	if err != nil {
		t.Fatal(err)
	}
	if w := doReq(t, h, "POST", "/api/v1/auth/totp/confirm", confirmBody(enrollment.Secret, code, "password123"), c); w.Code != 204 {
		t.Fatal(w.Code)
	}
	now = now.Add(time.Minute)
	code, err = totp.GenerateCode(enrollment.Secret, now)
	if err != nil {
		t.Fatal(err)
	}
	enroll := func(otp string, want int) {
		t.Helper()
		w := keyRequest(h, "/register/start", pkOrigin, `{"name":"Phone","current_password":"password123","totp_code":"`+otp+`"}`, c)
		if w.Code != want {
			t.Fatalf("enroll got %d want %d", w.Code, want)
		}
	}
	enroll("", 400)
	enroll(code, 200)
	enroll(code, 400)
}

func TestPasskeyPendingLoginPolicyChange(t *testing.T) {
	srv, st, _ := testServer(t)
	h := srv.Handler()
	c := login(t, srv, st)
	set := func(enabled string) {
		t.Helper()
		w := doReq(t, h, "PUT", keySettings, `{"current_password":"password123","values":{"enabled":"`+enabled+`","origin":"`+pkOrigin+`"}}`, c)
		if w.Code != 204 {
			t.Fatal(w.Code)
		}
	}
	set("true")
	w := keyRequest(h, "/login/start", pkOrigin, "{}")
	if w.Code != 200 {
		t.Fatal(w.Code)
	}
	pending := w.Result().Cookies()[0]
	set("false")
	if w := keyRequest(h, "/login/start", pkOrigin, "{}"); w.Code != 400 {
		t.Fatal(w.Code)
	}
	set("true")
	if w := keyRequest(h, "/login/finish", pkOrigin, "{}", pending); w.Code != 400 || !strings.Contains(w.Body.String(), "expired") {
		t.Fatal("old challenge survived policy rollback")
	}
}

func TestPasskeyDisableRevokesOnlyPasskeySessions(t *testing.T) {
	for _, source := range []string{"settings", "environment"} {
		t.Run(source, func(t *testing.T) {
			ctx := t.Context()
			srv, st, _ := testServer(t, func(d *Deps) { d.OIDCEnv = oidcEnv(testIssuer(t)) })
			h := srv.Handler()
			local := login(t, srv, st)
			oidc := oidcSession(t, h, "valid")
			if oidc == nil {
				t.Fatal("SSO login")
			}
			save := func(c *http.Cookie, enabled string) {
				t.Helper()
				w := doReq(t, h, "PUT", keySettings, `{"current_password":"password123","values":{"enabled":"`+enabled+`","origin":"`+pkOrigin+`"}}`, c)
				if w.Code != 204 {
					t.Fatalf("save: %d %s", w.Code, w.Body.String())
				}
				if c != local && (len(w.Result().Cookies()) != 1 || w.Result().Cookies()[0].MaxAge >= 0) {
					t.Error("passkey cookie not expired")
				}
			}
			save(local, "true")
			u, _, err := srv.deps.Auth.Authenticate(ctx, local.Value)
			if err != nil {
				t.Fatal(err)
			}
			_, apiToken, err := srv.deps.Auth.CreateAPIToken(ctx, u.ID, "automation", "write", 0)
			if err != nil {
				t.Fatal(err)
			}
			if err := st.Passkeys().Create(ctx, u.ID, "test-key", store.Passkey{RPID: "dns.example", Name: "Laptop", Credential: "{}"}); err != nil {
				t.Fatal(err)
			}
			keys, err := st.Passkeys().List(ctx, u.ID)
			if err != nil || len(keys) != 1 {
				t.Fatalf("list: %v", err)
			}
			issue := func() *http.Cookie {
				t.Helper()
				token, err := srv.deps.Auth.NewPasskeySession(ctx, u, keys[0].ID)
				if err != nil {
					t.Fatal(err)
				}
				return &http.Cookie{Name: local.Name, Value: token}
			}
			first, second := issue(), issue()
			check := func(want int) {
				t.Helper()
				for _, c := range []*http.Cookie{first, second} {
					if got := doReq(t, h, "GET", "/api/v1/auth/me", "", c).Code; got != want {
						t.Errorf("passkey session returned %d, want %d", got, want)
					}
				}
				for _, c := range []*http.Cookie{local, oidc} {
					if got := doReq(t, h, "GET", "/api/v1/auth/me", "", c).Code; got != 200 {
						t.Fatalf("other session lost: %d", got)
					}
				}
				if got := bearerReq(h, "GET", "/api/v1/auth/me", apiToken).Code; got != 200 {
					t.Fatalf("API token lost: %d", got)
				}
			}
			restart := func(enabled string) {
				deps := srv.deps
				deps.PasskeyEnv = map[string]string{"enabled": enabled}
				next := New(deps)
				if err := next.ReconcilePasskeySessions(ctx); err != nil {
					t.Fatal(err)
				}
				h = next.Handler()
			}
			restart("true")
			check(200)
			revoked := st.Revocations()
			if source == "settings" {
				h = srv.Handler()
				save(first, "false")
			} else {
				restart("false")
			}
			check(401)
			select {
			case <-revoked:
			default:
				t.Error("active streams not notified")
			}
			if source == "settings" {
				save(local, "true")
			} else {
				restart("true")
			}
			check(401)
			if w := doReq(t, h, "GET", pkPath, "", local); w.Code != 200 || !strings.Contains(w.Body.String(), "Laptop") {
				t.Error("registered key lost")
			}
		})
	}
}
