package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/aloks98/dnsaur/internal/qlog"
	"github.com/aloks98/dnsaur/internal/store"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"golang.org/x/oauth2"
)

type agentTest struct {
	*Server
	url    string
	cookie *http.Cookie
	uid    int64
}

func newAgentTest(t *testing.T, opts ...func(*Deps)) *agentTest {
	t.Helper()
	srv, st, _ := testServer(t, func(d *Deps) {
		d.MCPEnv = map[string]bool{"enabled": true, "allow_writes": true, "allow_logs": true}
		d.Logger = qlog.New(d.Store.QueryLog(), qlog.Options{Privacy: "full"})
		for _, f := range opts {
			f(d)
		}
	})
	c := login(t, srv, st)
	u, _, err := srv.deps.Auth.Authenticate(t.Context(), c.Value)
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return &agentTest{srv, ts.URL + "/mcp", c, u.ID}
}

func (a *agentTest) token(t *testing.T, scope string) (int64, string) {
	t.Helper()
	id, token, err := a.deps.Auth.CreateAPIToken(t.Context(), a.uid, "agent-"+scope, scope, 0)
	if err != nil {
		t.Fatal(err)
	}
	return id, token
}

func (a *agentTest) connect(t *testing.T, token string) *mcp.ClientSession {
	t.Helper()
	client := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1.0"}, nil)
	httpClient := oauth2.NewClient(t.Context(), oauth2.StaticTokenSource(&oauth2.Token{AccessToken: token}))
	session, err := client.Connect(t.Context(), &mcp.StreamableClientTransport{Endpoint: a.url, HTTPClient: httpClient, MaxRetries: -1}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = session.Close() })
	return session
}

type args = map[string]any

func invoke(t *testing.T, c *mcp.ClientSession, name string, in args) string {
	t.Helper()
	if in == nil {
		in = args{}
	}
	out, err := c.CallTool(t.Context(), &mcp.CallToolParams{Name: name, Arguments: in})
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	if out.IsError {
		t.Fatalf("%s: %v", name, out.Content[0].(*mcp.TextContent).Text)
	}
	raw, err := json.Marshal(out.StructuredContent)
	if err != nil || string(raw) == "null" {
		t.Fatalf("%s missing structured response", name)
	}
	return string(raw)
}

func rejectCall(t *testing.T, c *mcp.ClientSession, name string, in args) {
	t.Helper()
	out, err := c.CallTool(t.Context(), &mcp.CallToolParams{Name: name, Arguments: in})
	if err == nil && !out.IsError {
		t.Fatalf("unexpectedly allowed %s", name)
	}
}

func checkTools(t *testing.T, c *mcp.ClientSession, count, writes int) {
	t.Helper()
	result, err := c.ListTools(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	var mutations int
	for _, tool := range result.Tools {
		if tool.Annotations == nil {
			t.Fatalf("missing annotations for %s", tool.Name)
		}
		if !tool.Annotations.ReadOnlyHint {
			mutations++
		}
	}
	if len(result.Tools) != count || mutations != writes {
		t.Fatalf("got %d tools and %d writes, want %d and %d", len(result.Tools), mutations, count, writes)
	}
}

func TestMCPAccess(t *testing.T) {
	a := newAgentTest(t)
	_, read := a.token(t, "mcp:read")
	id, write := a.token(t, "mcp:write")
	reader, writer := a.connect(t, read), a.connect(t, write)
	checkTools(t, reader, 15, 0)
	checkTools(t, writer, 22, 7)
	if out := invoke(t, reader, "get_status", nil); !strings.Contains(out, `"version":"test"`) {
		t.Fatal(out)
	}
	pause := args{"scope": "global", "minutes": 10}
	rejectCall(t, reader, "pause_blocking", pause)
	rejectCall(t, writer, "create_api_token", args{})
	rejectCall(t, writer, "pause_blocking", args{"scope": "group", "minutes": 5})
	rejectCall(t, writer, "pause_blocking", args{"scope": "global", "minutes": 1441})
	invoke(t, writer, "pause_blocking", pause)
	if out := invoke(t, reader, "get_blocking", args{"scope": "global"}); strings.Contains(out, `"paused_until":0`) {
		t.Fatal(out)
	}
	invoke(t, writer, "resume_blocking", args{"scope": "global"})
	if out := invoke(t, reader, "get_blocking", args{"scope": "global"}); !strings.Contains(out, `"paused_until":0`) {
		t.Fatal(out)
	}
	if err := a.deps.Auth.RevokeToken(t.Context(), a.uid, id); err != nil {
		t.Fatal(err)
	}
	if _, err := writer.ListTools(t.Context(), nil); err == nil {
		t.Fatal("revoked token still valid")
	}
}

func TestMCPRecordsAndRules(t *testing.T) {
	a := newAgentTest(t)
	_, token := a.token(t, "mcp:write")
	c := a.connect(t, token)
	ctx := t.Context()
	zid, err := a.deps.Store.Zones().AddZone(ctx, store.Zone{Name: "lab.example", Type: "primary", Enabled: true, SOASerial: 1})
	if err != nil {
		t.Fatal(err)
	}
	if out := invoke(t, c, "list_zones", args{"limit": 50}); !strings.Contains(out, "lab.example") {
		t.Fatal(out)
	}
	record := args{"zone_id": zid, "name": "nas", "type": "A", "rdata": "192.0.2.2", "ttl": 300}
	var created store.ZoneRecord
	if json.Unmarshal([]byte(invoke(t, c, "create_record", record)), &created) != nil || created.ID <= 0 {
		t.Fatal("missing record ID")
	}
	record["record_id"] = created.ID
	record["rdata"] = "192.0.2.3"
	record["enabled"] = false
	record["comment"] = "maintenance"
	invoke(t, c, "update_record", record)
	list := args{"zone_id": zid, "type": "a", "name": "nas", "limit": 10}
	if out := invoke(t, c, "list_records", list); !strings.Contains(out, "192.0.2.3") || !strings.Contains(out, `"enabled":false`) {
		t.Fatal(out)
	}
	delete(record, "enabled")
	delete(record, "comment")
	record["ttl"] = 600
	invoke(t, c, "update_record", record)
	if out := invoke(t, c, "list_records", list); !strings.Contains(out, `"enabled":false`) || !strings.Contains(out, `"comment":"maintenance"`) || !strings.Contains(out, `"ttl":600`) {
		t.Fatal(out)
	}
	record["enabled"] = true
	record["comment"] = ""
	invoke(t, c, "update_record", record)
	if out := invoke(t, c, "list_records", list); !strings.Contains(out, `"enabled":true`) || !strings.Contains(out, `"comment":""`) {
		t.Fatal(out)
	}
	record["rdata"] = "not-an-ip"
	rejectCall(t, c, "update_record", record)
	invoke(t, c, "delete_record", args{"zone_id": zid, "record_id": created.ID})
	if out := invoke(t, c, "list_records", list); !strings.Contains(out, `"total":0`) {
		t.Fatal(out)
	}
	gid, err := a.deps.Store.Clients().AddGroup(ctx, "family")
	if err != nil {
		t.Fatal(err)
	}
	if out := invoke(t, c, "list_groups", nil); !strings.Contains(out, "family") {
		t.Fatal(out)
	}
	var rule store.Rule
	if json.Unmarshal([]byte(invoke(t, c, "create_rule", args{"group_id": gid, "action": "block", "pattern": "ads.example"})), &rule) != nil || rule.ID <= 0 {
		t.Fatal("missing rule ID")
	}
	if out := invoke(t, c, "list_rules", args{"group_id": gid}); !strings.Contains(out, "ads.example") {
		t.Fatal(out)
	}
	invoke(t, c, "delete_rule", args{"rule_id": rule.ID})
	if out := invoke(t, c, "list_rules", args{"group_id": gid}); !strings.Contains(out, `"total":0`) {
		t.Fatal(out)
	}
}

func TestMCPLogs(t *testing.T) {
	a := newAgentTest(t)
	_, token := a.token(t, "mcp:read")
	c := a.connect(t, token)
	ctx := t.Context()
	st := a.deps.Store
	seedAPIQlog(t, st)
	now := time.Now().UnixMilli()
	if err := st.QueryLog().InsertBatch(ctx, []store.QueryLogEntry{
		{At: now - 100, ClientIP: "10.0.0.5", ClientID: 1234, QName: "slow.example", QType: "A", Upstream: "https://192.0.2.1:443/private-profile#resolver.test", RCode: "SERVFAIL", DurationMs: 550, Decision: "error"},
		{At: now, ClientIP: "2001:db8::42", QName: "missing.example", QType: "AAAA", RCode: "NXDOMAIN", DurationMs: 100, Decision: "forwarded"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Stats().Rollup(ctx, 0); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		in   args
		want string
	}{
		{"get_recent_queries", args{"limit": 1}, "missing.example"},
		{"get_slow_queries", args{"min_duration_ms": 550}, "slow.example"},
		{"get_failed_queries", args{"offset": 1, "limit": 1}, "SERVFAIL"},
		{"search_query_logs", args{"type": "a", "client_ip": "10.0.0.5", "domain": "slow", "from_ms": now - 1000, "to_ms": now}, "slow.example"},
		{"get_blocked_queries", nil, `"matched":"ads.example"`},
		{"get_stats_overview", nil, `"total":4`},
		{"get_stats_timeline", nil, `"blocked":1`},
		{"get_top_domains", args{"blocked": true}, "ads.example"},
		{"get_top_clients", nil, "10.0.0.5"},
	} {
		if out := invoke(t, c, tc.name, tc.in); !strings.Contains(out, tc.want) {
			t.Fatalf("%s: %s", tc.name, out)
		}
	}
	rejectCall(t, c, "get_recent_queries", args{"limit": 101})
	rejectCall(t, c, "search_query_logs", args{"from_ms": 123, "to_ms": 1})
	checkUpstream := func() {
		t.Helper()
		out := invoke(t, c, "get_recent_queries", nil)
		if strings.Contains(out, "private-profile") || !strings.Contains(out, "https://192.0.2.1:443") {
			t.Fatal(out)
		}
	}
	checkUpstream()
	if out := invoke(t, c, "get_stats_overview", nil); !strings.Contains(out, `"clients":3`) {
		t.Fatal(out)
	}
	a.deps.Logger.SetPrivacy("anon")
	checkUpstream()
	if out := invoke(t, c, "get_stats_overview", nil); !strings.Contains(out, `"clients":2`) {
		t.Fatal(out)
	}
	if out := invoke(t, c, "get_top_clients", nil); !strings.Contains(out, `"total":2`) {
		t.Fatal(out)
	}
	for _, name := range []string{"get_top_clients", "get_recent_queries"} {
		out := invoke(t, c, name, nil)
		if strings.Contains(out, "10.0.0.5") || strings.Contains(out, "2001:db8::42") || strings.Contains(out, `"client_id":1234`) || !strings.Contains(out, "10.0.0.0") {
			t.Fatal(out)
		}
	}
	rejectCall(t, c, "search_query_logs", args{"client_ip": "10.0.0.5"})
	a.deps.Logger.SetPrivacy("none")
	checkTools(t, c, 6, 0)
	rejectCall(t, c, "get_recent_queries", args{})
}

func TestMCPTransport(t *testing.T) {
	a := newAgentTest(t)
	_, token := a.token(t, "mcp:write")
	_, expired, err := a.deps.Auth.CreateAPIToken(t.Context(), a.uid, "expired", "mcp:read", time.Now().Add(-time.Minute).UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		token, origin string
		want          int
	}{{"", "", 401}, {"bad", "", 401}, {expired, "", 401}, {a.cookie.Value, "", 401}, {token, "https://other.example", 403}} {
		r := httptest.NewRequest("POST", "https://dns.example/mcp", strings.NewReader("{}"))
		r.AddCookie(a.cookie)
		if test.origin != "" {
			r.Header.Set("Origin", test.origin)
		}
		if test.token != "" {
			r.Header.Set("Authorization", "Bearer "+test.token)
		}
		w := httptest.NewRecorder()
		a.Handler().ServeHTTP(w, r)
		if w.Code != test.want {
			t.Errorf("got %d, want %d", w.Code, test.want)
		}
	}
	post := func(body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "https://dns.example/mcp", strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+token)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Accept", "application/json, text/event-stream")
		r.Header.Set("Mcp-Protocol-Version", "2025-11-25")
		w := httptest.NewRecorder()
		a.Handler().ServeHTTP(w, r)
		return w
	}
	if w := post(strings.Repeat(" ", 70<<10)); w.Code != 413 {
		t.Errorf("oversize: %d", w.Code)
	}
	if w := post(`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`); w.Code != 200 || !strings.Contains(w.Body.String(), "list_zones") {
		t.Errorf("tools/list: %d %s", w.Code, w.Body.String())
	}
	if w := bearerReq(a.Handler(), "GET", "/mcp", token); w.Code != 405 {
		t.Error(w.Code)
	}
}

type onFirstRead struct {
	*strings.Reader
	before func()
}

func (r *onFirstRead) Read(p []byte) (int, error) {
	if r.before != nil {
		r.before()
		r.before = nil
	}
	return r.Reader.Read(p)
}

func TestMCPDisableDuringRequest(t *testing.T) {
	a := newAgentTest(t, func(d *Deps) { d.MCPEnv = nil })
	_, token := a.token(t, "mcp:read")
	enable := func(value string) {
		if err := a.deps.Store.Settings().SetInternal(t.Context(), mcpSettingsKey, `{"enabled":`+value+`}`); err != nil {
			t.Fatal(err)
		}
	}
	enable("true")
	body := &onFirstRead{strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_status","arguments":{}}}`), func() { enable("false") }}
	r := httptest.NewRequest("POST", "https://dns.example/mcp", body)
	r.Header.Set("Authorization", "Bearer "+token)
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Accept", "application/json, text/event-stream")
	w := httptest.NewRecorder()
	a.Handler().ServeHTTP(w, r)
	if !strings.Contains(w.Body.String(), "MCP access changed") {
		t.Fatalf("request not denied: %d %s", w.Code, w.Body.String())
	}
}

func TestMCPProxy(t *testing.T) {
	a := newAgentTest(t, func(d *Deps) { d.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")} })
	_, token := a.token(t, "mcp:read")
	for _, tc := range []struct {
		src, origin string
		want        int
	}{
		{"127.0.0.1:1234", "https://dns.example", 200},
		{"127.0.0.1:1234", "https://other.example", 403},
		{"127.0.0.2:1234", "", 403},
	} {
		ctx := context.WithValue(t.Context(), http.LocalAddrContextKey, &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 8080})
		r := httptest.NewRequestWithContext(ctx, "POST", "http://dns.example/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`))
		r.RemoteAddr = tc.src
		if tc.origin != "" {
			r.Header.Set("Origin", tc.origin)
		}
		r.Header.Set("X-Forwarded-Proto", "https")
		r.Header.Set("Authorization", "Bearer "+token)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Accept", "application/json, text/event-stream")
		w := httptest.NewRecorder()
		a.Handler().ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Errorf("proxy %s origin %q: %d, want %d", tc.src, tc.origin, w.Code, tc.want)
		}
	}
}

func TestMCPReplica(t *testing.T) {
	a := newAgentTest(t, func(d *Deps) {
		d.Sync = &fakeSync{peer: "https://main.example", status: SyncStatus{Role: "replica", SyncKey: "private"}}
	})
	_, token := a.token(t, "mcp:write")
	c := a.connect(t, token)
	checkTools(t, c, 15, 0)
	if out := invoke(t, c, "get_status", nil); strings.Contains(out, "private") {
		t.Fatal(out)
	}
	rejectCall(t, c, "pause_blocking", args{"scope": "global", "minutes": 5})
}

func TestMCPSettings(t *testing.T) {
	a := newAgentTest(t, func(d *Deps) { d.MCPEnv = map[string]bool{"allow_logs": false} })
	_, token := a.token(t, "mcp:write")
	h := a.Handler()
	if got := bearerReq(h, "POST", "/mcp", token).Code; got != 404 {
		t.Fatalf("disabled: %d", got)
	}
	_, rest := a.token(t, "write")
	if w := bearerReq(h, "PUT", "/api/v1/settings/mcp", rest); w.Code != 403 {
		t.Errorf("API token settings: %d", w.Code)
	}
	if w := doReq(t, h, "PUT", "/api/v1/settings/mcp", `{"current_password":"wrong","values":{"enabled":true}}`, a.cookie); w.Code != 400 {
		t.Errorf("wrong password: %d", w.Code)
	}
	save := func(fields string, want int) {
		t.Helper()
		w := doReq(t, h, "PUT", "/api/v1/settings/mcp", fmt.Sprintf(`{"current_password":"password123","values":%s}`, fields), a.cookie)
		if w.Code != want {
			t.Fatalf("save: %d %s", w.Code, w.Body.String())
		}
	}
	save(`{"allow_logs":true}`, 400)
	save(`{"enabled":true}`, 204)
	c := a.connect(t, token)
	checkTools(t, c, 6, 0)
	rejectCall(t, c, "get_recent_queries", args{})
	save(`{"allow_writes":true}`, 204)
	checkTools(t, c, 13, 7)
	save(`{"allow_writes":false}`, 204)
	rejectCall(t, c, "pause_blocking", args{"scope": "global", "minutes": 5})
	save(`{"enabled":false}`, 204)
	if _, err := c.ListTools(t.Context(), nil); err == nil {
		t.Fatal("disable did not take effect")
	}
	if err := a.deps.Store.Users().EnrollTOTP(t.Context(), a.uid, "JBSWY3DPEHPK3PXP", 0); err != nil {
		t.Fatal(err)
	}
	save(`{"enabled":true}`, 400)
}

func TestMCPBlockingTargets(t *testing.T) {
	a := newAgentTest(t)
	_, token := a.token(t, "mcp:write")
	c := a.connect(t, token)
	clients := a.deps.Store.Clients()
	gid, err := clients.AddGroup(t.Context(), "family")
	if err != nil {
		t.Fatal(err)
	}
	cid, err := clients.AddClient(t.Context(), store.Client{Name: "tablet", Matcher: "192.0.2.10", GroupID: gid})
	if err != nil {
		t.Fatal(err)
	}
	for scope, id := range map[string]int64{"group": gid, "client": cid} {
		t.Run(scope, func(t *testing.T) {
			unknown := args{"scope": scope, "id": id + 1}
			rejectCall(t, c, "pause_blocking", args{"scope": scope, "id": id + 1, "minutes": 5})
			rejectCall(t, c, "get_blocking", unknown)
			rejectCall(t, c, "resume_blocking", unknown)
			target := args{"scope": scope, "id": id}
			invoke(t, c, "pause_blocking", args{"scope": scope, "id": id, "minutes": 5})
			if out := invoke(t, c, "get_blocking", target); !strings.Contains(out, `"scope":"`+scope+`"`) {
				t.Fatal(out)
			}
			invoke(t, c, "resume_blocking", target)
		})
	}
}

func TestMCPOnlyTokens(t *testing.T) {
	a := newAgentTest(t)
	h := a.Handler()
	for _, scope := range []string{"read", "write"} {
		_, rest := a.token(t, scope)
		if w := bearerReq(h, "POST", "/mcp", rest); w.Code != 401 {
			t.Errorf("REST %s at MCP: %d", scope, w.Code)
		}
		name := "mcp:" + scope
		body := fmt.Sprintf(`{"name":"agent","scope":%q}`, name)
		if scope == "write" {
			r := httptest.NewRequest("POST", "/api/v1/tokens", strings.NewReader(body))
			r.Header.Set("Authorization", "Bearer "+rest)
			resp := httptest.NewRecorder()
			h.ServeHTTP(resp, r)
			if resp.Code != 403 {
				t.Errorf("REST write minted MCP token: %d", resp.Code)
			}
		}
		w := doReq(t, h, "POST", "/api/v1/tokens", body, a.cookie)
		var created struct {
			ID    int64
			Token string
		}
		if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &created) != nil || created.Token == "" {
			t.Fatalf("mint %s: %d", name, w.Code)
		}
		list := doReq(t, h, "GET", "/api/v1/tokens", "", a.cookie)
		if !strings.Contains(list.Body.String(), `"scope":"`+name+`"`) {
			t.Errorf("missing %s in token list", name)
		}
		session := a.connect(t, created.Token)
		if scope == "read" {
			checkTools(t, session, 15, 0)
		} else {
			checkTools(t, session, 22, 7)
		}
		for _, op := range []struct{ method, path string }{{"GET", "/queries"}, {"GET", "/auth/me"}, {"GET", "/tokens"}, {"POST", "/tokens"}, {"POST", "/blocking/pause"}, {"PUT", "/settings/mcp"}} {
			if got := bearerReq(h, op.method, "/api/v1"+op.path, created.Token).Code; got != 401 {
				t.Errorf("%s at %s %s: %d", name, op.method, op.path, got)
			}
		}
		if got := doReq(t, h, "GET", "/api/v1/zones", "", &http.Cookie{Name: "dnsaur_session", Value: created.Token}).Code; got != 401 {
			t.Errorf("%s as cookie: %d", name, got)
		}
		if got := doReq(t, h, "DELETE", fmt.Sprintf("/api/v1/tokens/%d", created.ID), "", a.cookie).Code; got != 204 {
			t.Fatal(got)
		}
		if _, err := session.ListTools(t.Context(), nil); err == nil {
			t.Error("revoked MCP token accepted")
		}
	}
}

func TestMCPTokenCreationRequiresLiveSession(t *testing.T) {
	a := newAgentTest(t)
	h := a.Handler()
	body := &onFirstRead{strings.NewReader(`{"name":"agent","scope":"mcp:write"}`), func() {
		if w := doReq(t, h, "POST", "/api/v1/auth/logout", "", a.cookie); w.Code != 204 {
			t.Fatalf("logout: %d", w.Code)
		}
	}}
	r := httptest.NewRequest("POST", "/api/v1/tokens", body)
	r.AddCookie(a.cookie)
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusUnauthorized || strings.Contains(w.Body.String(), `"token":`) {
		t.Fatalf("create after logout: %d", w.Code)
	}
	cookie := login(t, a.Server, a.deps.Store)
	list := doReq(t, h, "GET", "/api/v1/tokens", "", cookie)
	if list.Code != 200 || strings.Contains(list.Body.String(), "agent") {
		t.Fatal("revoked session created a token")
	}
}
