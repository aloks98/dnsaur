package api

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"slices"
	"strconv"
	"time"

	"github.com/aloks98/dnsaur/internal/qlog"
	"github.com/aloks98/dnsaur/internal/store"
)

func (s *Server) queriesRoutes() {
	s.route("GET /api/v1/queries", s.requireAuth(s.handleQueriesSearch))
	s.route("GET /api/v1/queries/tail", s.requireAuth(s.handleQueriesTail))
	s.route("GET /api/v1/stats/overview", s.requireAuth(s.handleStatsOverview))
	s.route("GET /api/v1/stats/timeline", s.requireAuth(s.handleStatsTimeline))
	s.route("GET /api/v1/stats/top", s.requireAuth(s.handleStatsTop))
}

func qInt(r *http.Request, key string) int64 {
	v, _ := strconv.ParseInt(r.URL.Query().Get(key), 10, 64)
	return v
}

// qBool reads a list filter's boolean query parameter.
func qBool(r *http.Request, key string) (value, present bool, err error) {
	switch raw := r.URL.Query().Get(key); raw {
	case "":
		return false, false, nil
	case "true":
		return true, true, nil
	case "false":
		return false, true, nil
	default:
		return false, false, fmt.Errorf("%s must be true or false", key)
	}
}

// qID reads a list filter's row-id query parameter, under the same rule pathID
// applies to an id in the path: it has to parse and be positive.
func qID(r *http.Request, key string) (id int64, present bool, err error) {
	raw := r.URL.Query().Get(key)
	if raw == "" {
		return 0, false, nil
	}
	id, perr := strconv.ParseInt(raw, 10, 64)
	if perr != nil || id <= 0 {
		return 0, false, fmt.Errorf("%s must be a positive id", key)
	}
	return id, true, nil
}

func (s *Server) handleQueriesSearch(w http.ResponseWriter, r *http.Request) {
	f := store.QueryLogFilter{
		FromMs: qInt(r, "from"), ToMs: qInt(r, "to"),
		ClientIP: r.URL.Query().Get("client"), QNameContains: r.URL.Query().Get("q"),
		Decision: r.URL.Query().Get("decision"), QType: r.URL.Query().Get("type"),
		Limit: int(qInt(r, "limit")), Offset: int(qInt(r, "offset")),
	}
	if f.Offset < 0 {
		// Postgres errors on a negative OFFSET (a spurious 503 for what's
		// really a bad-but-harmless query param); clamp instead of failing.
		f.Offset = 0
	}
	entries, err := s.deps.Store.QueryLog().Search(r.Context(), f)
	if err != nil {
		storeErr(w, err)
		return
	}
	rows := make([]queryRow, 0, len(entries))
	for _, e := range entries {
		rows = append(rows, s.withHostname(e))
	}
	writeJSON(w, http.StatusOK, rows)
}

// queryRow is a stored query-log row plus what the lease table knows about the
// address in it.
type queryRow struct {
	store.QueryLogEntry
	Hostname string `json:"hostname,omitempty"`
}

func (s *Server) withHostname(e store.QueryLogEntry) queryRow {
	row := queryRow{QueryLogEntry: e}
	if s.deps.LeaseHostname == nil {
		return row
	}
	// Skip hostname joins in anonymous mode. A masked address may belong to a
	// different device.
	if s.deps.Logger != nil && s.deps.Logger.Privacy() == "anon" {
		return row
	}
	ip, err := netip.ParseAddr(e.ClientIP)
	if err != nil {
		return row
	}
	if name, ok := s.deps.LeaseHostname(ip); ok {
		row.Hostname = name
	}
	return row
}

// sseHeartbeat is how often an idle tail writes a comment frame.
const sseHeartbeat = 20 * time.Second

func (s *Server) handleQueriesTail(w http.ResponseWriter, r *http.Request) {
	if s.deps.Logger == nil {
		errJSON(w, http.StatusServiceUnavailable, "query log disabled")
		return
	}
	fl, ok := w.(http.Flusher)
	if !ok {
		errJSON(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	revoked := s.deps.Store.Revocations()
	if !s.revalidate(r) {
		errJSON(w, 401, "sign in again")
		return
	}
	ch, cancel := s.deps.Logger.Subscribe()
	defer cancel()
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	// Flush an SSE comment so buffering proxies open the stream immediately.
	_, _ = io.WriteString(w, ": connected\n\n")
	fl.Flush()
	// SSE comment frames keep idle connections alive without dispatching an event.
	ping := time.NewTicker(s.tailHeartbeat)
	defer ping.Stop()
	// Close at the original deadline even if the stream stays busy.
	expiry := tokenFrom(r).ExpiresAt
	var deadline <-chan time.Time
	if expiry > 0 {
		timer := time.NewTimer(time.UnixMilli(expiry).Sub(s.deps.Auth.Now()))
		defer timer.Stop()
		deadline = timer.C
	}
	for {
		select {
		case <-r.Context().Done():
			return
		case <-revoked:
			revoked = s.deps.Store.Revocations()
			if !s.revalidate(r) {
				return
			}
		case <-deadline:
			return
		case <-ping.C:
			if !s.revalidate(r) {
				return
			}
			if _, err := io.WriteString(w, ": ping\n\n"); err != nil {
				return
			}
			fl.Flush()
		case e, open := <-ch:
			if !open || (expiry > 0 && s.deps.Auth.Now().UnixMilli() >= expiry) {
				return
			}
			select {
			case <-revoked:
				revoked = s.deps.Store.Revocations()
				if !s.revalidate(r) {
					return
				}
			default:
			}
			b, err := json.Marshal(s.withHostname(e))
			if err != nil {
				continue
			}
			if _, err := fmt.Fprintf(w, "data: %s\n\n", b); err != nil {
				return
			}
			fl.Flush()
		}
	}
}

// maxStatsHours bounds the ?hours= window on the stats endpoints: a leap year, which
// is the longest span any of them can usefully answer for.
const maxStatsHours = 24 * 366

func hoursFromSec(r *http.Request) int64 {
	hours := qInt(r, "hours")
	if hours <= 0 {
		hours = 24
	}
	if hours > maxStatsHours {
		hours = maxStatsHours
	}
	return time.Now().Add(-time.Duration(hours) * time.Hour).Unix()
}

// Merge historical addresses before counting or ranking anonymous clients.
func (s *Server) statsCounts(ctx context.Context, from int64, metric string) (map[string]int64, error) {
	counts, err := s.deps.Store.Stats().Counter(ctx, from, metric)
	if err != nil || metric != "client" || s.deps.Logger == nil || s.deps.Logger.Privacy() == "full" {
		return counts, err
	}
	masked := map[string]int64{}
	for ip, n := range counts {
		masked[qlog.Anonymize(ip)] += n
	}
	return masked, nil
}

func (s *Server) handleStatsOverview(w http.ResponseWriter, r *http.Request) {
	from := hoursFromSec(r)
	decisions, err := s.deps.Store.Stats().Counter(r.Context(), from, "decision")
	if err != nil {
		storeErr(w, err)
		return
	}
	clients, err := s.statsCounts(r.Context(), from, "client")
	if err != nil {
		storeErr(w, err)
		return
	}
	var total int64
	for _, n := range decisions {
		total += n
	}
	// Entries the query-log buffer discarded because it was full, since this process
	// started.
	var dropped int64
	if s.deps.Logger != nil {
		dropped = s.deps.Logger.Dropped()
	}
	writeJSON(w, http.StatusOK, map[string]int64{
		"total":     total,
		"blocked":   decisions["blocked"],
		"cached":    decisions["cached"] + decisions["stale"],
		"forwarded": decisions["forwarded"],
		"clients":   int64(len(clients)),
		"dropped":   dropped,
	})
}

func (s *Server) handleStatsTimeline(w http.ResponseWriter, r *http.Request) {
	tl, err := s.deps.Store.Stats().Timeline(r.Context(), hoursFromSec(r))
	if err != nil {
		storeErr(w, err)
		return
	}
	type bucket struct {
		Bucket    int64            `json:"bucket"`
		Decisions map[string]int64 `json:"decisions"`
	}
	out := make([]bucket, 0, len(tl))
	for b, d := range tl {
		out = append(out, bucket{Bucket: b, Decisions: d})
	}
	slices.SortFunc(out, func(a, b bucket) int { return cmp.Compare(a.Bucket, b.Bucket) })
	writeJSON(w, http.StatusOK, out)
}

var topMetrics = map[string]bool{"domain": true, "blocked_domain": true, "client": true}

func (s *Server) handleStatsTop(w http.ResponseWriter, r *http.Request) {
	metric := r.URL.Query().Get("metric")
	if !topMetrics[metric] {
		errJSON(w, http.StatusBadRequest, "metric must be domain, blocked_domain or client")
		return
	}
	n := qInt(r, "n")
	if n <= 0 {
		n = 10
	}
	if n > 100 {
		n = 100
	}
	counts, err := s.statsCounts(r.Context(), hoursFromSec(r), metric)
	if err != nil {
		storeErr(w, err)
		return
	}
	type kv struct {
		Key   string `json:"key"`
		Count int64  `json:"count"`
	}
	out := make([]kv, 0, len(counts))
	for k, v := range counts {
		out = append(out, kv{k, v})
	}
	slices.SortFunc(out, func(a, b kv) int { return cmp.Compare(b.Count, a.Count) })
	if int64(len(out)) > n {
		out = out[:n]
	}
	writeJSON(w, http.StatusOK, out)
}
