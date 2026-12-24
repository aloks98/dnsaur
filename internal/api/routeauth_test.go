package api

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

// unauthenticatedRoutes is the allowlist of registered patterns that deliberately
// answer without credentials, mapped to the reason each one is exempt.
var unauthenticatedRoutes = map[string]string{
	"POST /api/v1/auth/passkeys/login/start":  "Creates a discoverable WebAuthn challenge.",
	"POST /api/v1/auth/passkeys/login/finish": "Authenticates the assertion before issuing a session.",
	"GET /api/v1/auth/oidc/start":             "Starts a browser-bound OIDC login.",
	"GET /api/v1/auth/oidc/callback":          "Validates state, the code and the ID token before creating a session.",
	"GET /api/v1/health": "liveness probe: container/monitoring healthchecks have no credentials to " +
		"present, and it discloses only that the process is up and its version.",

	"GET /api/v1/readyz": "readiness probe, the counterpart of the liveness one above: a load " +
		"balancer or container runtime asking whether this instance can serve has no credentials " +
		"to present. It discloses only whether the store answers and whether a DNS socket is " +
		"bound — nothing about what is stored, and nothing an unauthenticated caller could not " +
		"learn by sending one query.",

	"GET /api/v1/openapi.yaml": "serves this API's own description, which is public documentation " +
		"rather than user data; the dashboard also fetches it before anyone has logged in.",

	"POST /api/v1/auth/login": "mints the session in the first place. Requiring a session to log in " +
		"is circular. It authenticates by credentials in the body and answers 401 on bad ones.",

	"GET /api/v1/setup": "Reports setup and sign-in options. The dashboard " +
		"must be able to ask before any credential can exist.",

	"POST /api/v1/setup": "first-run admin creation. Cannot require a credential because it is what " +
		"creates the first one. Self-guarding rather than unprotected: once an admin exists it " +
		"refuses with 409 (auth.ErrSetupDone), so it is only usable on a virgin install.",

	"POST /api/v1/sync/pair": "the pairing handshake. A box that has not paired yet holds no " +
		"credential to present — the code the operator carried from the main's screen is the " +
		"proof (spec §3). It is 40 bits, lives ten minutes, dies after five wrong guesses or one " +
		"right one, and the endpoint is throttled per source address on login's own budget (§9).",

	"/api/": "not an endpoint. The method-less catch-all that turns any unmatched /api/... request " +
		"into a JSON 404 instead of letting it fall through to the SPA mount. It reaches no data " +
		"and answers 404 to everything, authenticated or not. openapi_test.go excludes it from the " +
		"spec comparison for the same reason.",
}

// replicaSecretRoutes are the registered routes whose credential is a replica's
// pairing secret rather than a session or an API token (Server.requireReplica).
var replicaSecretRoutes = map[string]string{
	"GET /api/v1/sync/version": "the pull loop's probe, and the main's heartbeat for the replica " +
		"it names: it stamps that replica's registry entry, so it is that replica's call to make.",
	"GET /api/v1/sync/bundle": "carries every TSIG secret on the box (§9). It goes to the replicas " +
		"this main paired with and to nobody else — an API token is not one of them.",
}

// knownRouteParams are the path-parameter names the probe URL builder knows how to
// fill in.
var knownRouteParams = map[string]bool{
	"id":          true,
	"rid":         true,
	"instance_id": true,
	// A lease's address.
	"ip": true,
}

// catchAllProbePath is the concrete URL used to exercise the method-less
// "/api/" catch-all, which has no path of its own to substitute into.
const catchAllProbePath = "/api/v1/_route_auth_probe_unmatched"

// probeURL turns a registered pattern into a concrete request, filling every path
// parameter with value.
func probeURL(t *testing.T, pattern, value string) (method, url string) {
	t.Helper()
	method, path, ok := strings.Cut(pattern, " ")
	if !ok {
		if pattern != "/api/" {
			t.Fatalf("route pattern %q has no method prefix and is not the known /api/ catch-all", pattern)
		}
		return http.MethodGet, catchAllProbePath
	}
	segs := strings.Split(path, "/") // leading "" keeps the leading slash on rejoin
	for i, seg := range segs {
		if !strings.HasPrefix(seg, "{") || !strings.HasSuffix(seg, "}") {
			continue
		}
		name := strings.TrimSuffix(strings.TrimPrefix(seg, "{"), "}")
		if !knownRouteParams[name] {
			t.Fatalf("route %q has path parameter {%s}, which probeURL has no value for. "+
				"Add it to knownRouteParams with a value that routes to this pattern — do not "+
				"let it be guessed: a request that misses the route answers 404, and a 404 must "+
				"never be mistaken for the 401 these tests are asserting.", pattern, name)
		}
		segs[i] = value
	}
	return method, strings.Join(segs, "/")
}

// assertResolvesTo proves that url is served by want and nothing else.
func assertResolvesTo(t *testing.T, srv *Server, method, url, want string) {
	t.Helper()
	if srv.mux == nil {
		t.Fatal("srv.mux is nil: call srv.Handler() before resolving patterns")
	}
	_, pattern := srv.mux.Handler(httptest.NewRequest(method, url, nil))
	if pattern != want {
		t.Fatalf("probe %s %s resolves to pattern %q, want %q — the probe is not hitting the route "+
			"under test, so any status it returns says nothing about that route's auth", method, url, pattern, want)
	}
}

// bearerReq issues method+url against h with an optional bearer token.
func bearerReq(h http.Handler, method, url, token string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, url, nil)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

// TestEveryRouteEnforcesAuth exercises each registered route without credentials.
func TestEveryRouteEnforcesAuth(t *testing.T) {
	srv, s, _ := testServer(t)
	h := srv.Handler() // also builds srv.mux, which assertResolvesTo needs

	registered := make(map[string]bool, len(srv.routes))
	for _, rt := range srv.routes {
		if registered[rt.pattern] {
			t.Errorf("route %q is registered twice", rt.pattern)
		}
		registered[rt.pattern] = true
	}
	// An exemption that names nothing is a stale exemption. Fail rather than
	// let it sit here looking like considered policy.
	for pattern := range unauthenticatedRoutes {
		if !registered[pattern] {
			t.Errorf("unauthenticatedRoutes exempts %q, but no route registers that pattern. "+
				"If the route was renamed, move the exemption; if it was removed, delete it.", pattern)
		}
	}
	for pattern := range replicaSecretRoutes {
		if !registered[pattern] {
			t.Errorf("replicaSecretRoutes names %q, but no route registers that pattern. "+
				"If the route was renamed, move the entry; if it was removed, delete it.", pattern)
		}
	}

	session := login(t, srv, s) // creates admin user id 1
	_, readTok, err := srv.deps.Auth.CreateAPIToken(context.Background(), 1, "route-auth-read", "read", 0)
	if err != nil {
		t.Fatal(err)
	}
	_, writeTok, err := srv.deps.Auth.CreateAPIToken(context.Background(), 1, "route-auth-write", "write", 0)
	if err != nil {
		t.Fatal(err)
	}

	for _, rt := range srv.routes {
		t.Run(rt.pattern, func(t *testing.T) {
			method, url := probeURL(t, rt.pattern, "1")
			assertResolvesTo(t, srv, method, url, rt.pattern)

			if reason, exempt := unauthenticatedRoutes[rt.pattern]; exempt {
				// The exemption is itself a claim: this endpoint is supposed to be
				// usable with no credentials.
				if w := bearerReq(h, method, url, ""); w.Code == http.StatusUnauthorized {
					t.Fatalf("%s is listed in unauthenticatedRoutes but answers 401 unauthenticated.\n"+
						"Recorded reason: %s\nIf it is now authenticated, remove the exemption.", rt.pattern, reason)
				}
				return
			}

			if w := bearerReq(h, method, url, ""); w.Code != http.StatusUnauthorized {
				t.Errorf("unauthenticated %s %s = %d %s, want 401.\n"+
					"This route is not wired to requireAuth (or is exempt and missing from "+
					"unauthenticatedRoutes). Note a 404 here is not an acceptable substitute: the "+
					"probe URL is proven to resolve to this pattern.",
					method, url, w.Code, strings.TrimSpace(w.Body.String()))
			}

			if method == http.MethodGet || method == http.MethodHead {
				if reason, replicaOnly := replicaSecretRoutes[rt.pattern]; replicaOnly {
					// The write-token probe cannot apply: this route's credential is
					// a replica secret, and an API token is meant to be refused.
					if w := bearerReq(h, method, url, writeTok); w.Code != http.StatusUnauthorized {
						t.Fatalf("%s is listed in replicaSecretRoutes but answers %d to a write-scope "+
							"API token, want 401.\nRecorded reason: %s", rt.pattern, w.Code, reason)
					}
					return
				}
				if url == "/api/v1/auth/passkeys" || url == "/api/v1/settings/passkeys" || url == "/api/v1/settings/mcp" {
					if bearerReq(h, method, url, writeTok).Code != 403 || doReq(t, h, method, url, "", session).Code != 200 {
						t.Fatal("expected local session access only")
					}
					return
				}
				// Read-only method: no 403 to assert.
				w := bearerReq(h, method, url, writeTok)
				if w.Code == http.StatusUnauthorized || w.Code == http.StatusForbidden {
					t.Errorf("%s %s with a write-scope token = %d %s, want anything but 401/403. "+
						"The route rejects a valid credential, so its 401 above proves nothing about auth wiring.",
						method, url, w.Code, strings.TrimSpace(w.Body.String()))
				}
				return
			}

			if w := bearerReq(h, method, url, readTok); w.Code != http.StatusForbidden {
				t.Errorf("%s %s with a read-scope token = %d %s, want 403. "+
					"A read-scoped token must not be able to drive a mutating endpoint; this route "+
					"is not wired to requireAuth.", method, url, w.Code, strings.TrimSpace(w.Body.String()))
			}
		})
	}
}

// specResponses maps "/path" -> "METHOD" -> set of documented status codes,
// read from the served openapi.yaml.
func specResponses(t *testing.T, h http.Handler) map[string]map[string]map[string]bool {
	t.Helper()
	w := bearerReq(h, http.MethodGet, "/api/v1/openapi.yaml", "")
	if w.Code != http.StatusOK {
		t.Fatalf("fetch spec: %d", w.Code)
	}
	var doc struct {
		Paths map[string]map[string]any `yaml:"paths"`
	}
	if err := yaml.Unmarshal(w.Body.Bytes(), &doc); err != nil {
		t.Fatalf("invalid yaml: %v", err)
	}
	out := map[string]map[string]map[string]bool{}
	for path, item := range doc.Paths {
		for key, val := range item {
			if !specOperationKeys[key] {
				continue
			}
			op, ok := val.(map[string]any)
			if !ok {
				t.Fatalf("openapi.yaml: %s %s is not a mapping", key, path)
			}
			resp, ok := op["responses"].(map[string]any)
			if !ok {
				t.Fatalf("openapi.yaml: %s %s has no responses mapping", key, path)
			}
			codes := map[string]bool{}
			for code := range resp {
				// Normalise: a status written 200 rather than "200" decodes
				// as an int key, and must not read as a different code.
				codes[fmt.Sprint(code)] = true
			}
			if out[path] == nil {
				out[path] = map[string]map[string]bool{}
			}
			out[path][strings.ToUpper(key)] = codes
		}
	}
	return out
}

func specCodesFor(t *testing.T, spec map[string]map[string]map[string]bool, pattern string) (string, map[string]bool) {
	t.Helper()
	method, path, ok := strings.Cut(pattern, " ")
	if !ok {
		t.Fatalf("pattern %q has no method", pattern)
	}
	specPath := strings.TrimPrefix(path, "/api/v1")
	codes, ok := spec[specPath][method]
	if !ok {
		t.Fatalf("openapi.yaml documents no %s operation for %s", method, specPath)
	}
	return method, codes
}

// TestOpenAPIDocumentsAuthStatuses checks the documented authentication failures
// against route policy.
func TestOpenAPIDocumentsAuthStatuses(t *testing.T) {
	srv, _, _ := testServer(t)
	spec := specResponses(t, srv.Handler())

	for _, rt := range srv.routes {
		if _, exempt := unauthenticatedRoutes[rt.pattern]; exempt {
			// requireAuth guarantees nothing about a route it does not wrap.
			continue
		}
		t.Run(rt.pattern, func(t *testing.T) {
			method, codes := specCodesFor(t, spec, rt.pattern)
			if !codes["401"] {
				t.Errorf("%s is behind requireAuth and answers 401 without credentials "+
					"(TestEveryRouteEnforcesAuth asserts it), but openapi.yaml documents only %v",
					rt.pattern, sortedKeys(codes))
			}
			if method != http.MethodGet && method != http.MethodHead && !codes["403"] {
				t.Errorf("%s is a mutating route behind requireAuth and answers 403 to a read-scope "+
					"token (TestEveryRouteEnforcesAuth asserts it), but openapi.yaml documents only %v",
					rt.pattern, sortedKeys(codes))
			}
		})
	}
}

func TestOpenAPIDocumentsObservedGETStatuses(t *testing.T) {
	srv, s, _ := testServer(t)
	h := srv.Handler()
	spec := specResponses(t, h)

	_ = login(t, srv, s)
	_, readTok, err := srv.deps.Auth.CreateAPIToken(context.Background(), 1, "spec-observe-read", "read", 0)
	if err != nil {
		t.Fatal(err)
	}

	paramValues := []string{"1", "999999", "abc"}

	for _, rt := range srv.routes {
		method, _, hasMethod := strings.Cut(rt.pattern, " ")
		if !hasMethod || method != http.MethodGet {
			continue
		}
		t.Run(rt.pattern, func(t *testing.T) {
			_, codes := specCodesFor(t, spec, rt.pattern)

			values := paramValues
			if !strings.Contains(rt.pattern, "{") {
				values = values[:1] // no parameter to vary
			}
			type probe struct {
				token, label string
			}
			for _, v := range values {
				method, url := probeURL(t, rt.pattern, v)
				assertResolvesTo(t, srv, method, url, rt.pattern)
				for _, p := range []probe{
					{readTok, "read-scope token"},
					{"", "no credentials"},
				} {
					w := bearerReq(h, method, url, p.token)
					got := fmt.Sprint(w.Code)
					if !codes[got] {
						t.Errorf("%s %s (%s) returned %s, which openapi.yaml does not document for %s "+
							"(documented: %v)\nbody: %s",
							method, url, p.label, got, rt.pattern, sortedKeys(codes),
							strings.TrimSpace(w.Body.String()))
					}
				}
			}
		})
	}
}
