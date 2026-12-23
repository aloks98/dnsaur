package api

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/pquerna/otp/totp"
)

const factorPath = "/api/v1/auth/totp/"

func TestTOTPManagementRequiresLocalSession(t *testing.T) {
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
	for _, action := range []string{"start", "confirm", "disable"} {
		path := factorPath + action
		if w := bearerReq(h, "POST", path, token); w.Code != 403 {
			t.Errorf("write token %s returned %d", action, w.Code)
		}
		if w := doReq(t, h, "POST", path, "{}", admin); w.Code != 403 {
			t.Errorf("OIDC %s returned %d", action, w.Code)
		}
	}
}

func newFactor(t *testing.T, h http.Handler, c *http.Cookie) string {
	t.Helper()
	w := doReq(t, h, "POST", factorPath+"start", "", c)
	var enrollment struct {
		Secret string `json:"secret"`
	}
	if json.Unmarshal(w.Body.Bytes(), &enrollment) != nil || enrollment.Secret == "" {
		t.Fatalf("TOTP setup failed: %d", w.Code)
	}
	return enrollment.Secret
}

func codeAt(t *testing.T, secret string, now time.Time) string {
	t.Helper()
	code, err := totp.GenerateCode(secret, now)
	if err != nil {
		t.Fatal(err)
	}
	return code
}

func confirmBody(secret, code, password string) string {
	return `{"current_password":"` + password + `","secret":"` + secret + `","code":"` + code + `"}`
}

func TestTOTPEnrollmentBoundToLocalSession(t *testing.T) {
	srv, st, _ := testServer(t)
	h := srv.Handler()
	c := login(t, srv, st)
	other := login(t, srv, st)
	now := time.Now()
	srv.deps.Auth.Now = func() time.Time { return now }
	secret := newFactor(t, h, c)
	code := codeAt(t, secret, now)
	confirm := func(cookie *http.Cookie, password string, want int) {
		t.Helper()
		w := doReq(t, h, "POST", factorPath+"confirm", confirmBody(secret, code, password), cookie)
		if w.Code != want {
			t.Fatalf("confirm got %d, want %d", w.Code, want)
		}
	}
	confirm(other, "password123", 400)
	confirm(c, "wrong", 400)
	confirm(c, "password123", 204)
	if w := doReq(t, h, "POST", factorPath+"start", "", c); w.Code != 409 {
		t.Fatalf("replacement started: %d", w.Code)
	}
	confirm(c, "password123", 409)
}

func TestTOTPSetupRequiresCurrentUnexpiredSecret(t *testing.T) {
	srv, st, _ := testServer(t)
	h := srv.Handler()
	c := login(t, srv, st)
	now := time.Now()
	srv.deps.Auth.Now = func() time.Time { return now }
	checkRejected := func(secret string) {
		t.Helper()
		body := confirmBody(secret, codeAt(t, secret, now), "password123")
		if w := doReq(t, h, "POST", factorPath+"confirm", body, c); w.Code != 400 {
			t.Fatalf("stale setup: %d", w.Code)
		}
	}
	old := newFactor(t, h, c)
	current := newFactor(t, h, c)
	checkRejected(old)
	now = now.Add(5 * time.Minute)
	checkRejected(current)
}

func TestTOTPCodeSingleUseAcrossOperations(t *testing.T) {
	srv, st, _ := testServer(t)
	h := srv.Handler()
	c := login(t, srv, st)
	now := time.Now()
	srv.deps.Auth.Now = func() time.Time { return now }
	secret := newFactor(t, h, c)
	code := codeAt(t, secret, now)
	if w := doReq(t, h, "POST", factorPath+"confirm", confirmBody(secret, code, "password123"), c); w.Code != 204 {
		t.Fatal(w.Code)
	}
	passwordLogin := func(code string) int {
		return doReq(t, h, "POST", "/api/v1/auth/login", `{"username":"admin","password":"password123","totp_code":"`+code+`"}`, nil).Code
	}
	if got := passwordLogin(code); got != 401 {
		t.Errorf("setup code accepted for login: %d", got)
	}
	now = now.Add(time.Minute)
	code = codeAt(t, secret, now)
	if got := passwordLogin(code); got != 200 {
		t.Fatalf("fresh login: %d", got)
	}
	disable := func(password, code string) int {
		return doReq(t, h, "POST", factorPath+"disable", `{"current_password":"`+password+`","code":"`+code+`"}`, c).Code
	}
	if got := disable("password123", code); got != 400 {
		t.Fatalf("login code reused to disable: %d", got)
	}
	now = now.Add(time.Minute)
	code = codeAt(t, secret, now)
	if got := disable("wrong", code); got != 400 {
		t.Fatalf("wrong password: %d", got)
	}
	if got := disable("password123", code); got != 204 {
		t.Fatalf("fresh disable: %d", got)
	}
	if got := passwordLogin(""); got != 200 {
		t.Errorf("password recovery: %d", got)
	}
}

func TestPasskeyEnrollmentInvalidatedByFactorChange(t *testing.T) {
	for _, change := range []string{"password", "enable TOTP", "disable TOTP"} {
		t.Run(change, func(t *testing.T) {
			srv, st, _ := testServer(t, func(d *Deps) { d.PasskeyEnv = map[string]string{"enabled": "true", "origin": pkOrigin} })
			h := srv.Handler()
			c := login(t, srv, st)
			now := time.Now()
			srv.deps.Auth.Now = func() time.Time { return now }
			enrollTOTP := func() string {
				secret := newFactor(t, h, c)
				if w := doReq(t, h, "POST", factorPath+"confirm", confirmBody(secret, codeAt(t, secret, now), "password123"), c); w.Code != 204 {
					t.Fatal(w.Code)
				}
				return secret
			}
			var secret, otp string
			if change == "disable TOTP" {
				secret = enrollTOTP()
				now = now.Add(time.Minute)
				otp = codeAt(t, secret, now)
			}
			start := keyRequest(h, "/register/start", pkOrigin, `{"name":"Laptop","current_password":"password123","totp_code":"`+otp+`"}`, c)
			if start.Code != 200 {
				t.Fatalf("start: %d %s", start.Code, start.Body.String())
			}
			challenge := start.Result().Cookies()[0]
			switch change {
			case "password":
				if w := doReq(t, h, "POST", "/api/v1/auth/password", `{"current_password":"password123","new_password":"newpassword456"}`, c); w.Code != 204 {
					t.Fatal(w.Code)
				}
			case "enable TOTP":
				enrollTOTP()
			case "disable TOTP":
				now = now.Add(time.Minute)
				if w := doReq(t, h, "POST", factorPath+"disable", `{"current_password":"password123","code":"`+codeAt(t, secret, now)+`"}`, c); w.Code != 204 {
					t.Fatal(w.Code)
				}
			}
			if w := doReq(t, h, "GET", "/api/v1/auth/me", "", c); w.Code != 200 {
				t.Fatal("current session lost")
			}
			if w := keyRequest(h, "/register/finish", pkOrigin, "{}", c, challenge); w.Code != 400 || !strings.Contains(w.Body.String(), "expired") {
				t.Fatalf("old registration still accepted for verification: %d %s", w.Code, w.Body.String())
			}
		})
	}
}
