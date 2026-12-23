package api

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestOIDCRoleLifecycle(t *testing.T) {
	env := oidcEnv(testIssuer(t))
	delete(env, "admin_subjects")
	env["allowed_groups"] = "operators,viewers"
	env["admin_groups"] = "operators"
	srv, _, _ := testServer(t, func(d *Deps) { d.OIDCEnv = env })
	h := srv.Handler()
	first := oidcSession(t, h, "operator")
	if first == nil {
		t.Fatal("admin login")
	}
	me := func(c *http.Cookie) int { return doReq(t, h, "GET", "/api/v1/auth/me", "", c).Code }
	viewer := oidcSession(t, h, "viewer")
	if viewer == nil || oidcSession(t, h, "operator") == nil || me(first) != 200 {
		t.Fatal("unchanged role lost access")
	}
	demoted := oidcSession(t, h, "demoted")
	if demoted == nil {
		t.Fatal("demotion failed")
	}
	if me(first) != 401 {
		t.Fatal("expected immediate rejection")
	}
	if oidcSession(t, h, "operator") == nil {
		t.Fatal("new admin login")
	}
	if got := me(first); got != 401 {
		t.Errorf("expected original session to stay revoked, got HTTP %d", got)
	}
	if me(demoted) != 401 || me(viewer) != 200 {
		t.Fatal("role change did not revoke only the affected user's sessions")
	}
	beforeDenial := oidcSession(t, h, "operator")
	if beforeDenial == nil || oidcSession(t, h, "valid") != nil || oidcSession(t, h, "operator") == nil || me(beforeDenial) != 401 {
		t.Fatal("restored access revived a denied session")
	}
}

func TestOIDCPolicyLifecycle(t *testing.T) {
	env := oidcEnv(testIssuer(t))
	delete(env, "enabled")
	srv, st, _ := testServer(t, func(d *Deps) { d.OIDCEnv = env })
	h := srv.Handler()
	local := login(t, srv, st)
	change := func(enabled string) {
		if w := doReq(t, h, "PUT", oidcSettingsPath, `{"current_password":"password123","values":{"enabled":"`+enabled+`"}}`, local); w.Code != 204 {
			t.Fatal(w.Code)
		}
	}
	change("true")
	previous := oidcSession(t, h, "valid")
	if previous == nil {
		t.Fatal("login")
	}
	change("false")
	if doReq(t, h, "GET", "/api/v1/auth/me", "", previous).Code != 401 {
		t.Fatal("disable")
	}
	change("true")
	if got := doReq(t, h, "GET", "/api/v1/auth/me", "", previous).Code; got != 401 {
		t.Errorf("expected a fresh sign-in after policy change, got HTTP %d", got)
	}
}

func TestOIDCFallbackSafety(t *testing.T) {
	env := oidcEnv(testIssuer(t))
	srv, _, _ := testServer(t, func(d *Deps) { d.OIDCEnv = env })
	h := srv.Handler()
	admin := oidcSession(t, h, "valid")
	if admin == nil {
		t.Fatal("initial login")
	}
	for _, rule := range []string{`"allowed_subjects":"other-user"`, `"allowed_groups":"other"`, `"scopes":"different"`} {
		if w := doReq(t, h, "PUT", oidcSettingsPath, `{"values":{`+rule+`}}`, admin); w.Code != 400 {
			t.Fatalf("unsafe change %s got %d", rule, w.Code)
		}
	}
	if w := doReq(t, h, "PUT", oidcSettingsPath, `{"values":{"allowed_subjects":"alice-123"}}`, admin); w.Code != 204 {
		t.Fatalf("safe edit failed: %d", w.Code)
	}
	if oidcSession(t, h, "valid") == nil {
		t.Fatal("admin locked out")
	}
}

func TestOIDCSecretBinding(t *testing.T) {
	srv, st, _ := testServer(t, func(d *Deps) { d.OIDCEnv = map[string]string{"client_secret": "fixture-only"} })
	h := srv.Handler()
	local := login(t, srv, st)
	save := func(v string) int {
		return doReq(t, h, "PUT", oidcSettingsPath, `{"current_password":"password123","values":`+v+`}`, local).Code
	}
	if got := save(`{"issuer":"https://first.example","client_id":"web","dashboard_url":"https://dns.example","enabled":"true","admin_subjects":"alice"}`); got != 204 {
		t.Fatal(got)
	}
	settings := doReq(t, h, "GET", oidcSettingsPath, "", local).Body.String()
	if !strings.Contains(settings, `"locked":["issuer","client_secret"]`) || strings.Contains(settings, "fixture-only") {
		t.Error("issuer must be locked and secret hidden")
	}
	if got := save(`{"enabled":"false","issuer":""}`); got != 400 {
		t.Error("issuer binding cleared")
	}
	if got := save(`{"issuer":"https://second.example"}`); got != 400 {
		t.Error("provider changed while the original environment secret stayed bound")
	}
}

func TestOIDCEnvironmentRollback(t *testing.T) {
	env := oidcEnv(testIssuer(t))
	srv, _, _ := testServer(t, func(d *Deps) { d.OIDCEnv = env })
	h := srv.Handler()
	c := oidcSession(t, h, "valid")
	if c == nil {
		t.Fatal("login")
	}
	for _, enabled := range []string{"false", "true"} {
		env["enabled"] = enabled
		if err := New(srv.deps).ReconcileOIDCSessions(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	if w := doReq(t, h, "GET", "/api/v1/auth/me", "", c); w.Code != 401 {
		t.Fatal(w.Code)
	}
}

func TestOIDCStoredSecretWithIssuerOverride(t *testing.T) {
	env := map[string]string{"issuer": "https://first.example"}
	srv, st, _ := testServer(t, func(d *Deps) { d.OIDCEnv = env })
	h := srv.Handler()
	local := login(t, srv, st)
	if w := doReq(t, h, "PUT", oidcSettingsPath, `{"current_password":"password123","values":{"client_secret":"fixture-only","client_id":"web","dashboard_url":"https://dns.example","enabled":"true","admin_subjects":"alice"}}`, local); w.Code != 204 {
		t.Fatal(w.Code)
	}
	env["issuer"] = "https://second.example"
	if w := doReq(t, New(srv.deps).Handler(), "GET", oidcSettingsPath, "", local); !strings.Contains(w.Body.String(), `"has_secret":false`) {
		t.Fatal("stored secret followed an environment override")
	}
}

func TestOIDCRecentAuthentication(t *testing.T) {
	env := oidcEnv(testIssuer(t))
	for _, scenario := range []string{"no-time", "old-time", "future-time", "nine-minutes"} {
		t.Run(scenario, func(t *testing.T) {
			srv, _, _ := testServer(t, func(d *Deps) { d.OIDCEnv = env })
			h := srv.Handler()
			admin := oidcSession(t, h, scenario)
			if admin == nil {
				t.Fatal("normal login failed")
			}
			if scenario == "nine-minutes" {
				srv.deps.Auth.Now = func() time.Time { return time.Now().Add(2 * time.Minute) }
			}
			if w := doReq(t, h, "PUT", "/api/v1/settings/local-admin", `{"username":"admin","password":"password123"}`, admin); w.Code != 403 {
				t.Errorf("local admin creation returned %d", w.Code)
			}
			if w := doReq(t, h, "PUT", oidcSettingsPath, `{"values":{"session_hours":"1"}}`, admin); w.Code != 403 {
				t.Errorf("settings update returned %d", w.Code)
			}
		})
	}
}

func TestOIDCReauthenticate(t *testing.T) {
	env := oidcEnv(testIssuer(t))
	srv, _, _ := testServer(t, func(d *Deps) { d.OIDCEnv = env })
	h := srv.Handler()
	for _, scenario := range []string{"no-time", "old-time", "nine-minutes", "future-time", "valid"} {
		callback, browser := startOIDCAt(t, h, scenario, oidcStart+"?reauth=1")
		w := doReq(t, h, "GET", callback, "", browser)
		want := oidcFailure
		if scenario == "valid" {
			want = "/settings#oidc"
		}
		if got := w.Header().Get("Location"); got != want {
			t.Fatalf("%s redirected to %s", scenario, got)
		}
	}
}
