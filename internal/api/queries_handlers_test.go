package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/aloks98/dnsaur/internal/auth"
	"github.com/aloks98/dnsaur/internal/dnssrv"
	"github.com/aloks98/dnsaur/internal/qlog"
	"github.com/aloks98/dnsaur/internal/store"
	"github.com/miekg/dns"
)

// seedAPIQlog writes two entries dated within the last hour.
func seedAPIQlog(t *testing.T, s store.Store) {
	t.Helper()
	now := time.Now().UnixMilli()
	err := s.QueryLog().InsertBatch(t.Context(), []store.QueryLogEntry{
		{At: now - 2000, InstanceID: "i", ClientIP: "10.0.0.5", QName: "a.example", QType: "A", Decision: "forwarded", RCode: "NOERROR"},
		{At: now - 1000, InstanceID: "i", ClientIP: "10.0.0.6", QName: "ads.example", QType: "A", Decision: "blocked", RCode: "NOERROR", ListID: 3, Matched: "ads.example"},
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestQueriesSearch(t *testing.T) {
	srv, s, _ := testServer(t)
	cookie := login(t, srv, s)
	seedAPIQlog(t, s)
	w := doReq(t, srv.Handler(), "GET", "/api/v1/queries?decision=blocked", "", cookie)
	var entries []store.QueryLogEntry
	_ = json.Unmarshal(w.Body.Bytes(), &entries)
	if w.Code != 200 || len(entries) != 1 || entries[0].QName != "ads.example" {
		t.Fatalf("search: %d %v", w.Code, entries)
	}
}

func TestQueriesSearchCarriesMatched(t *testing.T) {
	srv, s, _ := testServer(t)
	cookie := login(t, srv, s)
	seedAPIQlog(t, s)
	w := doReq(t, srv.Handler(), "GET", "/api/v1/queries", "", cookie)
	if w.Code != 200 {
		t.Fatalf("search: %d %s", w.Code, w.Body.String())
	}
	var rows []map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &rows); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	byName := map[string]map[string]any{}
	for _, r := range rows {
		byName[fmt.Sprint(r["q_name"])] = r
	}
	blocked, ok := byName["ads.example"]
	if !ok {
		t.Fatalf("blocked row missing from %v", rows)
	}
	if got, ok := blocked["matched"]; !ok || got != "ads.example" {
		t.Fatalf("blocked row matched = %v (present %v), want the list entry that fired", got, ok)
	}
	if got := byName["a.example"]["matched"]; got != "" {
		t.Fatalf("forwarded row matched = %v, want empty", got)
	}
}

func TestQueriesSearchNegativeOffset(t *testing.T) {
	srv, s, _ := testServer(t)
	cookie := login(t, srv, s)
	seedAPIQlog(t, s)
	w := doReq(t, srv.Handler(), "GET", "/api/v1/queries?offset=-5", "", cookie)
	if w.Code != 200 {
		t.Fatalf("negative offset: %d %s", w.Code, w.Body.String())
	}
	var entries []store.QueryLogEntry
	if err := json.Unmarshal(w.Body.Bytes(), &entries); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(entries) != 2 {
		t.Fatalf("expected both seeded entries, got %v", entries)
	}
}

func TestStatsEndpoints(t *testing.T) {
	srv, s, _ := testServer(t)
	cookie := login(t, srv, s)
	seedAPIQlog(t, s)
	if _, err := s.Stats().Rollup(t.Context(), 0); err != nil {
		t.Fatal(err)
	}
	const farHours = 48
	w := doReq(t, srv.Handler(), "GET", fmt.Sprintf("/api/v1/stats/overview?hours=%d", farHours), "", cookie)
	var ov map[string]int64
	_ = json.Unmarshal(w.Body.Bytes(), &ov)
	if ov["total"] != 2 || ov["blocked"] != 1 {
		t.Fatalf("overview: %v", ov)
	}
	w = doReq(t, srv.Handler(), "GET", fmt.Sprintf("/api/v1/stats/top?metric=blocked_domain&n=5&hours=%d", farHours), "", cookie)
	var top []map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &top)
	if len(top) != 1 || top[0]["key"] != "ads.example" {
		t.Fatalf("top: %v", top)
	}
	if w := doReq(t, srv.Handler(), "GET", "/api/v1/stats/top?metric=passwords", "", cookie); w.Code != 400 {
		t.Fatalf("bad metric accepted: %d", w.Code)
	}
}

func TestStatsOverviewReportsDropped(t *testing.T) {
	srv, s, _ := testServer(t)
	cookie := login(t, srv, s)

	w := doReq(t, srv.Handler(), "GET", "/api/v1/stats/overview", "", cookie)
	var ov map[string]int64
	if err := json.Unmarshal(w.Body.Bytes(), &ov); err != nil {
		t.Fatal(err)
	}
	if _, ok := ov["dropped"]; !ok {
		t.Fatalf("no dropped field with no logger installed: %v", ov)
	}
	if ov["dropped"] != 0 {
		t.Fatalf("dropped = %d with no logger installed", ov["dropped"])
	}

	// A logger whose buffer overflowed: four entries emitted into room for
	// two, so two were dropped.
	logger := qlog.New(&nullQLStore{}, qlog.Options{InstanceID: "i", Buffer: 2, BatchSize: 100, FlushEvery: time.Hour})
	h := logger.Middleware()(dnssrv.HandlerFunc(func(ctx context.Context, req *dnssrv.Request) (*dnssrv.Response, error) {
		m := new(dns.Msg)
		m.SetReply(req.Msg)
		return &dnssrv.Response{Msg: m, Decision: dnssrv.DecisionForwarded}, nil
	}))
	for i := 0; i < 4; i++ {
		m := new(dns.Msg)
		m.SetQuestion(fmt.Sprintf("q%d.example.", i), dns.TypeA)
		if _, err := h.ServeDNS(t.Context(), &dnssrv.Request{Msg: m}); err != nil {
			t.Fatal(err)
		}
	}
	srv.deps.Logger = logger

	w = doReq(t, srv.Handler(), "GET", "/api/v1/stats/overview", "", cookie)
	ov = map[string]int64{}
	if err := json.Unmarshal(w.Body.Bytes(), &ov); err != nil {
		t.Fatal(err)
	}
	if ov["dropped"] != 2 {
		t.Fatalf("dropped = %d, want 2", ov["dropped"])
	}
}

type nullQLStore struct{}

func (nullQLStore) InsertBatch(ctx context.Context, entries []store.QueryLogEntry) error {
	return nil
}

func (nullQLStore) DeleteBefore(ctx context.Context, cutoffMs int64) (int64, error) {
	return 0, nil
}

func (nullQLStore) Search(ctx context.Context, f store.QueryLogFilter) ([]store.QueryLogEntry, error) {
	return nil, nil
}

func TestSSETail(t *testing.T) {
	srv, s, _ := testServer(t)
	cookie := login(t, srv, s)
	logger := qlog.New(&nullQLStore{}, qlog.Options{InstanceID: "i", FlushEvery: time.Hour, BatchSize: 100})
	srv.deps.Logger = logger

	_, line := tailStream(t, srv.Handler(), cookie, nil, func() {
		logger.Publish(store.QueryLogEntry{QName: "live.example", Decision: "blocked"})
	})
	if !strings.HasPrefix(line, "data: ") || !strings.Contains(line, "live.example") {
		t.Fatalf("sse line: %q", line)
	}
}

func TestSSETailHeartbeat(t *testing.T) {
	srv, s, _ := testServer(t)
	cookie := login(t, srv, s)
	srv.deps.Logger = qlog.New(&nullQLStore{}, qlog.Options{InstanceID: "i", FlushEvery: time.Hour, BatchSize: 100})
	srv.tailHeartbeat = 10 * time.Millisecond

	// Nothing published: the only thing that can arrive is the heartbeat.
	_, line := tailStream(t, srv.Handler(), cookie, nil, func() {})
	if line != ": ping\n" {
		t.Fatalf("idle stream wrote %q, want a %q comment frame — an idle tail that writes "+
			"nothing is closed by any proxy in front of it", line, ": ping\n")
	}
}

func TestSSETailGreetsBeforeAnyEvent(t *testing.T) {
	srv, s, _ := testServer(t)
	cookie := login(t, srv, s)
	srv.deps.Logger = qlog.New(&nullQLStore{}, qlog.Options{InstanceID: "i", FlushEvery: time.Hour, BatchSize: 100})
	srv.tailHeartbeat = time.Hour

	entry := store.QueryLogEntry{QName: "greet.example", QType: "A", Decision: "forwarded"}
	_, line := tailStream(t, srv.Handler(), cookie, nil, func() { srv.deps.Logger.Publish(entry) })
	if !strings.HasPrefix(line, "data: ") {
		t.Fatalf("after the greeting, first frame %q, want the published event", line)
	}
}

func TestStatsHoursIsClamped(t *testing.T) {
	srv, s, _ := testServer(t)
	cookie := login(t, srv, s)
	h := srv.Handler()
	seedAPIQlog(t, s)
	if _, err := s.Stats().Rollup(t.Context(), 0); err != nil {
		t.Fatal(err)
	}

	want := hoursFromSec(httptest.NewRequest("GET", "/api/v1/stats/overview?hours="+strconv.Itoa(maxStatsHours), nil))
	got := hoursFromSec(httptest.NewRequest("GET", "/api/v1/stats/overview?hours=999999999999", nil))
	if got != want {
		t.Errorf("hours=999999999999 resolved to %d, want the %d-hour clamp at %d", got, maxStatsHours, want)
	}

	for _, path := range []string{
		"/api/v1/stats/overview?hours=999999999999",
		"/api/v1/stats/timeline?hours=999999999999",
		"/api/v1/stats/top?metric=domain&hours=999999999999",
	} {
		w := doReq(t, h, "GET", path, "", cookie)
		if w.Code != http.StatusOK {
			t.Fatalf("GET %s: %d %s", path, w.Code, w.Body.String())
		}
		if strings.Contains(w.Body.String(), `"total":0`) {
			t.Errorf("GET %s answered an empty window: %s", path, w.Body.String())
		}
	}
}

func TestQueryLogRowsCarryLeaseHostnames(t *testing.T) {
	srv, s, _ := testServer(t, func(d *Deps) {
		d.LeaseHostname = func(ip netip.Addr) (string, bool) {
			return "my-laptop", ip == netip.MustParseAddr("10.0.0.5")
		}
	})
	cookie := login(t, srv, s)
	seedAPIQlog(t, s)

	w := doReq(t, srv.Handler(), "GET", "/api/v1/queries", "", cookie)
	if w.Code != 200 {
		t.Fatalf("search: %d %s", w.Code, w.Body.String())
	}
	rows := rowsByClient(t, w.Body.Bytes())
	if got, ok := rows["10.0.0.5"]["hostname"]; !ok || got != "my-laptop" {
		t.Errorf("leased row hostname = %v (present %v), want my-laptop", got, ok)
	}
	if _, ok := rows["10.0.0.6"]["hostname"]; ok {
		t.Errorf("a row with no lease carries a hostname field: %v", rows["10.0.0.6"])
	}
	// The row is otherwise untouched: the decoration adds a field, it does
	// not replace the entry.
	if got := rows["10.0.0.5"]["q_name"]; got != "a.example" {
		t.Errorf("decorated row q_name = %v, want a.example", got)
	}
}

func TestQueryLogRowsCarryNoHostnamesWithoutDHCP(t *testing.T) {
	srv, s, _ := testServer(t)
	cookie := login(t, srv, s)
	seedAPIQlog(t, s)

	w := doReq(t, srv.Handler(), "GET", "/api/v1/queries", "", cookie)
	if w.Code != 200 {
		t.Fatalf("search: %d %s", w.Code, w.Body.String())
	}
	for ip, row := range rowsByClient(t, w.Body.Bytes()) {
		if _, ok := row["hostname"]; ok {
			t.Errorf("row for %s carries a hostname with DHCP off: %v", ip, row)
		}
	}
}

func rowsByClient(t *testing.T, body []byte) map[string]map[string]any {
	t.Helper()
	var rows []map[string]any
	if err := json.Unmarshal(body, &rows); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	byClient := map[string]map[string]any{}
	for _, r := range rows {
		byClient[fmt.Sprint(r["client_ip"])] = r
	}
	return byClient
}

func TestQueryLogRowsCarryNoHostnameWhenAnonymised(t *testing.T) {
	srv, s, _ := testServer(t, func(d *Deps) {
		d.LeaseHostname = func(netip.Addr) (string, bool) { return "my-laptop", true }
	})
	srv.deps.Logger = qlog.New(&nullQLStore{}, qlog.Options{
		InstanceID: "i", FlushEvery: time.Hour, BatchSize: 100, Privacy: "anon",
	})
	cookie := login(t, srv, s)
	seedAPIQlog(t, s)

	w := doReq(t, srv.Handler(), "GET", "/api/v1/queries", "", cookie)
	if w.Code != 200 {
		t.Fatalf("search: %d %s", w.Code, w.Body.String())
	}
	for ip, row := range rowsByClient(t, w.Body.Bytes()) {
		if _, ok := row["hostname"]; ok {
			t.Errorf("row for %s carries a hostname under qlog.privacy=anon: %v", ip, row)
		}
	}
}

func TestSSETailRevocation(t *testing.T) {
	for _, reason := range []string{"logout", "policy", "demotion", "expiry"} {
		t.Run(reason, func(t *testing.T) {
			env := oidcEnv(testIssuer(t))
			if reason == "demotion" {
				delete(env, "admin_subjects")
				env["admin_groups"] = "operators"
				env["allowed_groups"] = "operators,viewers"
			}
			srv, st, _ := testServer(t, func(d *Deps) { d.OIDCEnv = env })
			srv.deps.Logger = qlog.New(&nullQLStore{}, qlog.Options{InstanceID: "i", FlushEvery: time.Hour, BatchSize: 100})
			srv.tailHeartbeat = time.Hour
			h := srv.Handler()
			c := oidcSession(t, h, "operator")
			if c == nil {
				t.Fatal("login")
			}
			if reason == "expiry" {
				tok, ok, err := st.Tokens().ByHash(t.Context(), auth.HashToken(c.Value))
				if err != nil || !ok {
					t.Fatal("missing token")
				}
				if err := st.Tokens().SetExpiry(t.Context(), tok.ID, time.Now().Add(300*time.Millisecond).UnixMilli()); err != nil {
					t.Fatal(err)
				}
			}
			ts := httptest.NewServer(h)
			defer ts.Close()
			req, err := http.NewRequest("GET", ts.URL+"/api/v1/queries/tail", nil)
			if err != nil {
				t.Fatal(err)
			}
			req.AddCookie(c)
			client := ts.Client()
			client.Timeout = 2 * time.Second
			resp, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = resp.Body.Close() }()
			if resp.StatusCode != 200 {
				t.Fatal(resp.Status)
			}
			switch reason {
			case "demotion":
				if oidcSession(t, h, "demoted") == nil {
					t.Fatal("role update")
				}
			case "logout":
				if w := doReq(t, h, "POST", "/api/v1/auth/logout", "", c); w.Code >= 300 {
					t.Fatal(w.Code)
				}
			case "policy":
				if w := doReq(t, h, "PUT", oidcSettingsPath, `{"values":{"session_hours":"1"}}`, c); w.Code != 204 {
					t.Fatal(w.Code)
				}
			}
			if _, err = io.Copy(io.Discard, resp.Body); err != nil {
				t.Fatal("stream failed to close cleanly", err)
			}
		})
	}
}
