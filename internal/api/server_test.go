package api

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/aloks98/dnsaur/internal/auth"
	"github.com/aloks98/dnsaur/internal/filter"
	"github.com/aloks98/dnsaur/internal/store"
)

type fakeReloader struct {
	mu                                              sync.Mutex
	clients, records, filters, recompiles, notifies int
	settings                                        int
	refreshed                                       []int64
	nextRefreshAt                                   int64
}

func (f *fakeReloader) ReloadClients(ctx context.Context) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.clients++
	return nil
}
func (f *fakeReloader) ReloadZones(ctx context.Context) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.records++
	return nil
}
func (f *fakeReloader) RefreshFilters(ctx context.Context) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.filters++
	return nil
}

func (f *fakeReloader) RefreshList(ctx context.Context, id int64) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.refreshed = append(f.refreshed, id)
	return nil
}

func (f *fakeReloader) refreshedLists() []int64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]int64(nil), f.refreshed...)
}

func (f *fakeReloader) NextFilterRefresh() int64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.nextRefreshAt
}

func (f *fakeReloader) ReloadSettings(ctx context.Context) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.settings++
	return nil
}

func (f *fakeReloader) RecompileFilters(ctx context.Context) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.recompiles++
	return nil
}

func (f *fakeReloader) recompileCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.recompiles
}

func (f *fakeReloader) NotifyZones() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.notifies++
}

func (f *fakeReloader) counts() (clients, records, filters int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.clients, f.records, f.filters
}

func (f *fakeReloader) notifyCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.notifies
}

func testServer(t *testing.T, opts ...func(*Deps)) (*Server, store.Store, *fakeReloader) {
	t.Helper()
	s, err := store.Open(context.Background(), "sqlite", t.TempDir()+"/t.db")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	svc := auth.New(s.Users(), s.Tokens())
	rl := &fakeReloader{}
	d := Deps{Store: s, Auth: svc, Engine: filter.NewEngine(), Reloader: rl, Version: "test"}
	for _, opt := range opts {
		opt(&d)
	}
	srv := New(d)
	return srv, s, rl
}

// login creates the admin (if needed) and returns a session cookie.
func login(t *testing.T, srv *Server, s store.Store) *http.Cookie {
	t.Helper()
	_ = srv.deps.Auth.CreateAdmin(context.Background(), "admin", "password123")
	tok, err := srv.deps.Auth.Login(context.Background(), "admin", "password123", "")
	if err != nil {
		t.Fatal(err)
	}
	return &http.Cookie{Name: "dnsaur_session", Value: tok}
}

func doReq(t *testing.T, h http.Handler, method, path, body string, cookie *http.Cookie) *httptest.ResponseRecorder {
	t.Helper()
	var req *http.Request
	if body == "" {
		req = httptest.NewRequest(method, path, nil)
	} else {
		req = httptest.NewRequest(method, path, stringsReader(body))
		req.Header.Set("Content-Type", "application/json")
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

// tailStream opens a live SSE tail, calls publish, and returns the response together
// with the first line the handler wrote to it.
func tailStream(t *testing.T, h http.Handler, cookie *http.Cookie, reqHeader http.Header, publish func()) (*http.Response, string) {
	t.Helper()
	ts := httptest.NewServer(h)
	// Registered first, so LIFO closes the body before this: ts.Close waits
	// for the handler, and the handler returns when the client hangs up.
	t.Cleanup(ts.Close)

	req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/v1/queries/tail", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(cookie)
	for k, vs := range reqHeader {
		for _, v := range vs {
			req.Header.Add(k, v)
		}
	}
	resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("tail: %d", resp.StatusCode)
	}

	rd := bufio.NewReader(resp.Body)
	greeting, err := rd.ReadString('\n')
	if err != nil {
		t.Fatalf("reading the SSE greeting: %v", err)
	}
	if greeting != ": connected\n" {
		t.Fatalf("first SSE line %q, want %q", greeting, ": connected\n")
	}
	if blank, err := rd.ReadString('\n'); err != nil || blank != "\n" {
		t.Fatalf("after the greeting: %q, %v; want the frame's blank line", blank, err)
	}

	publish()

	line, err := rd.ReadString('\n')
	if err != nil {
		t.Fatalf("reading the first SSE line: %v", err)
	}
	return resp, line
}

func TestHealthUnauthenticated(t *testing.T) {
	srv, _, _ := testServer(t)
	w := doReq(t, srv.Handler(), "GET", "/api/v1/health", "", nil)
	if w.Code != 200 {
		t.Fatalf("health: %d", w.Code)
	}
	var body map[string]string
	_ = json.Unmarshal(w.Body.Bytes(), &body)
	if body["status"] != "ok" || body["version"] != "test" {
		t.Fatalf("body: %v", body)
	}
}

func TestUnknownRouteIs404JSON(t *testing.T) {
	srv, _, _ := testServer(t)
	w := doReq(t, srv.Handler(), "GET", "/api/v1/nope", "", nil)
	if w.Code != 404 || w.Header().Get("Content-Type") != "application/json; charset=utf-8" {
		t.Fatalf("%d %s", w.Code, w.Header().Get("Content-Type"))
	}
}

func TestWrongMethodIs405WithAllow(t *testing.T) {
	srv, _, _ := testServer(t)
	h := srv.Handler()
	for _, tc := range []struct {
		method, path, allow string
	}{
		{"DELETE", "/api/v1/settings", "GET, PUT"},
		{"POST", "/api/v1/zones/1", "DELETE, GET, PATCH"},
	} {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			w := doReq(t, h, tc.method, tc.path, "", nil)
			if w.Code != http.StatusMethodNotAllowed {
				t.Errorf("%s %s = %d %s, want 405", tc.method, tc.path, w.Code,
					strings.TrimSpace(w.Body.String()))
			}
			if got := w.Header().Get("Allow"); got != tc.allow {
				t.Errorf("%s %s answered Allow %q, want %q", tc.method, tc.path, got, tc.allow)
			}
			if ct := w.Header().Get("Content-Type"); ct != "application/json; charset=utf-8" {
				t.Errorf("Content-Type %q: a 405 is an error and carries the error envelope", ct)
			}
		})
	}
}

func TestStaticMountDoesNotShadowAPI(t *testing.T) {
	s, err := store.Open(context.Background(), "sqlite", t.TempDir()+"/t.db")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	static := fstest.MapFS{
		"index.html": {Data: []byte("<!doctype html><title>dnsaur</title>")},
	}
	srv := New(Deps{
		Store: s, Auth: auth.New(s.Users(), s.Tokens()), Engine: filter.NewEngine(),
		Reloader: &fakeReloader{}, Version: "test", Static: static,
	})

	// The API must still answer JSON, not be shadowed by the SPA mount.
	w := doReq(t, srv.Handler(), "GET", "/api/v1/health", "", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("health: %d", w.Code)
	}
	if ct := w.Header().Get("Content-Type"); ct != "application/json; charset=utf-8" {
		t.Fatalf("health content-type: %s", ct)
	}
	var body map[string]string
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || body["status"] != "ok" {
		t.Fatalf("health body: %s (err %v)", w.Body.String(), err)
	}

	// An unknown /api/ path must still 404 as JSON, not fall through to the
	// SPA's index.html.
	w = doReq(t, srv.Handler(), "GET", "/api/v1/nope", "", nil)
	if w.Code != http.StatusNotFound || w.Header().Get("Content-Type") != "application/json; charset=utf-8" {
		t.Fatalf("unknown api route: %d %s", w.Code, w.Header().Get("Content-Type"))
	}

	// A deep client-side route (e.g. /settings) must fall back to the SPA's
	// index.html with a 200, not a 404.
	w = doReq(t, srv.Handler(), "GET", "/settings", "", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("deep route: %d", w.Code)
	}
	if !strings.Contains(w.Body.String(), "dnsaur") {
		t.Fatalf("deep route body isn't the SPA index: %s", w.Body.String())
	}
}

func TestAuthRequired(t *testing.T) {
	srv, s, _ := testServer(t)
	srv.route("GET /api/v1/_probe", srv.requireAuth(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]string{"user": userFrom(r).Username})
	}))
	if w := doReq(t, srv.Handler(), "GET", "/api/v1/_probe", "", nil); w.Code != 401 {
		t.Fatalf("no auth: %d", w.Code)
	}
	cookie := login(t, srv, s)
	if w := doReq(t, srv.Handler(), "GET", "/api/v1/_probe", "", cookie); w.Code != 200 {
		t.Fatalf("cookie auth: %d %s", w.Code, w.Body.String())
	}
	// bearer path
	_, tok, _ := srv.deps.Auth.CreateAPIToken(context.Background(), 1, "t", "write", 0)
	req := httptest.NewRequest("GET", "/api/v1/_probe", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	w := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatalf("bearer auth: %d", w.Code)
	}
}

// RFC 9110 §11.1: an authentication scheme name is case-insensitive.
func TestBearerSchemeIsCaseInsensitive(t *testing.T) {
	srv, s, _ := testServer(t)
	srv.route("GET /api/v1/_probe", srv.requireAuth(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"user": userFrom(r).Username})
	}))
	_ = login(t, srv, s)
	_, tok, err := srv.deps.Auth.CreateAPIToken(context.Background(), 1, "case", "write", 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, scheme := range []string{"Bearer", "bearer", "BEARER", "BeArEr"} {
		req := httptest.NewRequest("GET", "/api/v1/_probe", nil)
		req.Header.Set("Authorization", scheme+" "+tok)
		w := httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Errorf("scheme %q: status = %d %s", scheme, w.Code, w.Body)
		}
	}
}

// http.ErrAbortHandler is the one panic value net/http defines as *not* an error: it
// means "stop this response silently", and the server itself recovers it.
func TestRecoverPanicRepanicsAbortHandler(t *testing.T) {
	srv, _, _ := testServer(t)
	srv.route("GET /api/v1/_abort", func(w http.ResponseWriter, r *http.Request) {
		panic(http.ErrAbortHandler)
	})
	srv.route("GET /api/v1/_boom", func(w http.ResponseWriter, r *http.Request) {
		panic("boom")
	})
	h := srv.Handler()

	var recovered any
	func() {
		defer func() { recovered = recover() }()
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/api/v1/_abort", nil))
	}()
	if recovered != http.ErrAbortHandler {
		t.Fatalf("recovered = %v; want ErrAbortHandler to travel on to net/http", recovered)
	}

	// The other half: an ordinary panic is still turned into a 500 rather
	// than taking the connection down.
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/api/v1/_boom", nil))
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("ordinary panic: status = %d, want 500", w.Code)
	}
}

func TestReadScopeToken(t *testing.T) {
	srv, s, _ := testServer(t)
	probe := srv.requireAuth(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]string{"user": userFrom(r).Username})
	})
	srv.route("GET /api/v1/_probe", probe)
	srv.route("POST /api/v1/_probe", probe)

	// login first so the admin user (id 1) exists before minting an API
	// token for it, mirroring TestAuthRequired's ordering.
	_ = login(t, srv, s)
	_, tok, err := srv.deps.Auth.CreateAPIToken(context.Background(), 1, "ro", "read", 0)
	if err != nil {
		t.Fatal(err)
	}

	getReq := httptest.NewRequest("GET", "/api/v1/_probe", nil)
	getReq.Header.Set("Authorization", "Bearer "+tok)
	getW := httptest.NewRecorder()
	srv.Handler().ServeHTTP(getW, getReq)
	if getW.Code != 200 {
		t.Fatalf("read-scope GET: %d %s", getW.Code, getW.Body.String())
	}

	postReq := httptest.NewRequest("POST", "/api/v1/_probe", nil)
	postReq.Header.Set("Authorization", "Bearer "+tok)
	postW := httptest.NewRecorder()
	srv.Handler().ServeHTTP(postW, postReq)
	if postW.Code != 403 || !strings.Contains(postW.Body.String(), "read-only token") {
		t.Fatalf("read-scope POST: %d %s", postW.Code, postW.Body.String())
	}
}

func TestStoreErr(t *testing.T) {
	cases := []struct {
		name     string
		err      error
		wantCode int
		wantMsg  string
	}{
		{"not found", store.ErrNotFound, http.StatusNotFound, "not found"},
		{"in use", store.ErrInUse, http.StatusConflict, "resource in use"},
		{"duplicate", store.ErrDuplicate, http.StatusConflict, "already exists"},
		{"duplicate wrapped", errors.Join(store.ErrDuplicate, errors.New("UNIQUE constraint failed: groups.name")), http.StatusConflict, "already exists"},
		{"other", errors.New("boom"), http.StatusServiceUnavailable, "storage unavailable"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			storeErr(w, tc.err)
			if w.Code != tc.wantCode {
				t.Fatalf("code = %d, want %d", w.Code, tc.wantCode)
			}
			var body map[string]string
			if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
				t.Fatalf("unmarshal: %v", err)
			}
			if body["error"] != tc.wantMsg {
				t.Fatalf("body = %v, want error=%q", body, tc.wantMsg)
			}
		})
	}
}

type decodeProbe struct {
	Name string `json:"name"`
}

func TestDecode(t *testing.T) {
	t.Run("valid", func(t *testing.T) {
		req := httptest.NewRequest("POST", "/x", strings.NewReader(`{"a":1}`))
		v, err := decode[map[string]any](req)
		if err != nil {
			t.Fatalf("decode: %v", err)
		}
		if v["a"] != float64(1) {
			t.Fatalf("v = %v", v)
		}
	})

	t.Run("unknown field", func(t *testing.T) {
		req := httptest.NewRequest("POST", "/x", strings.NewReader(`{"name":"a","extra":"b"}`))
		if _, err := decode[decodeProbe](req); err == nil {
			t.Fatal("expected error for unknown field")
		}
	})

	t.Run("body too large", func(t *testing.T) {
		big := `{"name":"` + strings.Repeat("a", 2<<20) + `"}`
		req := httptest.NewRequest("POST", "/x", strings.NewReader(big))
		if _, err := decode[decodeProbe](req); err == nil {
			t.Fatal("expected error for oversized body")
		}
	})
}

func stringsReader(s string) *strings.Reader { return strings.NewReader(s) }

func TestCrossSiteCookieWriteRefused(t *testing.T) {
	srv, s, _ := testServer(t)
	cookie := login(t, srv, s)
	_, tok, err := srv.deps.Auth.CreateAPIToken(t.Context(), 1, "csrf", "write", 0)
	if err != nil {
		t.Fatal(err)
	}
	h := srv.Handler()

	req := func(method, site, bearer string, c *http.Cookie) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "/api/v1/auth/logout", nil)
		if site != "" {
			r.Header.Set("Sec-Fetch-Site", site)
		}
		if bearer != "" {
			r.Header.Set("Authorization", "Bearer "+bearer)
		}
		if c != nil {
			r.AddCookie(c)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}

	if w := req("POST", "cross-site", "", cookie); w.Code != http.StatusForbidden {
		t.Fatalf("cross-site cookie POST = %d %s, want 403", w.Code, strings.TrimSpace(w.Body.String()))
	}
	var body map[string]string
	_ = json.Unmarshal(req("POST", "cross-site", "", cookie).Body.Bytes(), &body)
	if body["error"] != "cross-site request" {
		t.Fatalf("error string = %q", body["error"])
	}
	// A bearer credential is not ambient, so the same header changes nothing.
	if w := req("POST", "cross-site", tok, nil); w.Code == http.StatusForbidden {
		t.Fatalf("cross-site bearer POST refused: %d %s", w.Code, strings.TrimSpace(w.Body.String()))
	}
	// Everything a browser or a script legitimately sends still works.
	for _, site := range []string{"same-origin", "same-site", "none", ""} {
		if w := req("POST", site, "", cookie); w.Code == http.StatusForbidden {
			t.Errorf("Sec-Fetch-Site: %q cookie POST refused: %d", site, w.Code)
		}
		// A fresh session, since a successful logout revoked the last one.
		cookie = login(t, srv, s)
	}
	// Reads are not state-changing, so they are not the target.
	if w := req("GET", "cross-site", "", cookie); w.Code == http.StatusForbidden {
		t.Fatalf("cross-site cookie GET refused: %d", w.Code)
	}
}
