package api

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"maps"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/aloks98/dnsaur/internal/qlog"
	"github.com/aloks98/dnsaur/internal/store"
)

type logSearch struct {
	mcpPage
	From   int64  `json:"from_ms,omitempty" jsonschema:"Inclusive start time in Unix milliseconds"`
	To     int64  `json:"to_ms,omitempty" jsonschema:"Inclusive end time in Unix milliseconds"`
	Domain string `json:"domain,omitempty" jsonschema:"Domain substring"`
	Client string `json:"client_ip,omitempty" jsonschema:"Exact client IP, available in full privacy mode only"`
	Type   string `json:"type,omitempty" jsonschema:"DNS record type such as A or AAAA"`
}

type querySearch struct {
	logSearch
	Decision string `json:"decision,omitempty" jsonschema:"Exact resolution decision, e.g. blocked, cached, forwarded or error"`
}

type slowSearch struct {
	logSearch
	Minimum int64 `json:"min_duration_ms" jsonschema:"Minimum latency in milliseconds, at least 1"`
}

func (s *Server) searchLogs(c context.Context, in logSearch, f store.QueryLogFilter) (any, error) {
	if err := in.validate(); err != nil {
		return nil, err
	}
	if in.From < 0 || in.To < 0 || (in.To != 0 && in.From > in.To) {
		return nil, errors.New("invalid time range")
	}
	if in.Client != "" {
		if s.deps.Logger.Privacy() != "full" {
			return nil, errors.New("client IP filters require full logging")
		}
		addr, err := netip.ParseAddr(in.Client)
		if err != nil {
			return nil, errors.New("invalid client IP")
		}
		f.ClientIP = addr.String()
	}
	f.FromMs, f.ToMs = in.From, in.To
	f.QNameContains, f.QType = strings.ToLower(in.Domain), strings.ToUpper(in.Type)
	f.Offset, f.Limit = in.Offset, in.Limit+1
	rows, err := s.deps.Store.QueryLog().Search(c, f)
	if err != nil {
		return nil, errors.New("query log search failed")
	}
	more := len(rows) > in.Limit
	if more {
		rows = rows[:in.Limit]
	}
	// Historical rows can predate an operator switching to anonymous mode.
	privacy := s.deps.Logger.Privacy()
	if privacy != "full" && privacy != "anon" {
		return nil, errors.New("logging disabled")
	}
	for i := range rows {
		rows[i].Upstream = mcpUpstream(rows[i].Upstream)
		if privacy == "anon" {
			rows[i].ClientIP = qlog.Anonymize(rows[i].ClientIP)
			rows[i].ClientID = 0
		}
	}
	return map[string]any{"items": rows, "offset": in.Offset, "has_more": more}, nil
}

// DoH paths can identify a private resolver profile.
func mcpUpstream(raw string) string {
	if raw == "" {
		return ""
	}
	if _, err := netip.ParseAddrPort(raw); err == nil {
		return raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "tls") {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

type statsWindow struct {
	Hours int `json:"hours,omitempty" jsonschema:"Trailing hours (default 24, max 8784)"`
}
type statsPage struct {
	statsWindow
	mcpPage
}
type domainPage struct {
	statsPage
	Blocked bool `json:"blocked,omitempty" jsonschema:"Rank blocked domains instead of resolved domains"`
}

func (w statsWindow) from() (int64, error) {
	if w.Hours < 0 || w.Hours > maxStatsHours {
		return 0, errors.New("hours must be between 1 and 8784")
	}
	if w.Hours == 0 {
		w.Hours = 24
	}
	return time.Now().Add(-time.Duration(w.Hours) * time.Hour).Unix(), nil
}

func (s *Server) topStats(c context.Context, p statsPage, metric string) (any, error) {
	from, err := p.from()
	if err != nil {
		return nil, err
	}
	counts, err := s.statsCounts(c, from, metric)
	if err != nil {
		return nil, errors.New("cannot load statistics")
	}
	type row struct {
		Key   string `json:"key"`
		Count int64  `json:"count"`
	}
	rows := make([]row, 0, len(counts))
	for k, n := range counts {
		rows = append(rows, row{k, n})
	}
	slices.SortFunc(rows, func(a, b row) int { return cmp.Or(cmp.Compare(b.Count, a.Count), strings.Compare(a.Key, b.Key)) })
	return pageOf(p.mcpPage, rows)
}

func (s *Server) mcpLogTools(srv *toolSet) {
	tool(srv, "search_query_logs", "Search stored DNS queries newest first. Times are Unix milliseconds.", true, func(c context.Context, in querySearch) (any, error) {
		return s.searchLogs(c, in.logSearch, store.QueryLogFilter{Decision: in.Decision})
	})
	tool(srv, "get_recent_queries", "List the newest DNS queries on this node.", true, func(c context.Context, p mcpPage) (any, error) {
		return s.searchLogs(c, logSearch{mcpPage: p}, store.QueryLogFilter{})
	})
	tool(srv, "get_blocked_queries", "Find blocked queries with matched patterns, list IDs and rule IDs.", true, func(c context.Context, in logSearch) (any, error) {
		return s.searchLogs(c, in, store.QueryLogFilter{Decision: "blocked"})
	})
	tool(srv, "get_failed_queries", "Find resolver errors and non-NOERROR responses including NXDOMAIN and SERVFAIL.", true, func(c context.Context, in logSearch) (any, error) {
		return s.searchLogs(c, in, store.QueryLogFilter{Failed: true})
	})
	tool(srv, "get_slow_queries", "Find queries at or above the specified latency.", true, func(c context.Context, in slowSearch) (any, error) {
		if in.Minimum < 1 {
			return nil, errors.New("min_duration_ms must be positive")
		}
		return s.searchLogs(c, in.logSearch, store.QueryLogFilter{MinDurationMs: in.Minimum})
	})
	tool(srv, "get_stats_overview", "Summarize DNS traffic from hourly counters. Dropped entries count since startup.", true, func(c context.Context, in statsWindow) (any, error) {
		if _, err := in.from(); err != nil {
			return nil, err
		}
		return s.mcpAPI(c, "GET", fmt.Sprintf("stats/overview?hours=%d", in.Hours), nil)
	})
	tool(srv, "get_stats_timeline", "Hourly DNS decision counts, oldest first. Bucket times are Unix seconds.", true, func(c context.Context, in statsPage) (any, error) {
		from, err := in.from()
		if err != nil {
			return nil, err
		}
		timeline, err := s.deps.Store.Stats().Timeline(c, from)
		if err != nil {
			return nil, errors.New("cannot load timeline")
		}
		rows := make([]map[string]any, 0, len(timeline))
		for _, b := range slices.Sorted(maps.Keys(timeline)) {
			rows = append(rows, map[string]any{"bucket": b, "decisions": timeline[b]})
		}
		return pageOf(in.mcpPage, rows)
	})
	tool(srv, "get_top_domains", "Rank resolved or blocked domains by query count.", true, func(c context.Context, in domainPage) (any, error) {
		metric := "domain"
		if in.Blocked {
			metric = "blocked_domain"
		}
		return s.topStats(c, in.statsPage, metric)
	})
	tool(srv, "get_top_clients", "Rank client addresses by query count. Anonymous mode groups addresses by network.", true, func(c context.Context, in statsPage) (any, error) {
		return s.topStats(c, in, "client")
	})
}
