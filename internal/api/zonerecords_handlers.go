package api

import (
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/aloks98/dnsaur/internal/store"
	"github.com/aloks98/dnsaur/internal/zones"
)

func (s *Server) zoneRecordsRoutes() {
	s.route("GET /api/v1/zones/{id}/records", s.requireAuth(s.handleZoneRecordsList))
	s.route("POST /api/v1/zones/{id}/records", s.requireAuth(s.managed(s.handleZoneRecordCreate)))
	s.route("PATCH /api/v1/zones/{id}/records", s.requireAuth(s.managed(s.handleZoneRecordsPatch)))
	s.route("PUT /api/v1/zones/{id}/records/{rid}", s.requireAuth(s.managed(s.handleZoneRecordUpdate)))
	s.route("DELETE /api/v1/zones/{id}/records/{rid}", s.requireAuth(s.managed(s.handleZoneRecordDelete)))
}

// pathRID reads the {rid} path segment used by the record-scoped routes,
// mirroring pathID's {id} handling (see clients_handlers.go).
func pathRID(r *http.Request) (int64, bool) {
	id, err := strconv.ParseInt(r.PathValue("rid"), 10, 64)
	return id, err == nil && id > 0
}

// zoneRecordWrite is the request body for both creating and replacing a
// zone record.
type zoneRecordWrite struct {
	Name  string `json:"name"`
	Type  string `json:"type"`
	TTL   uint32 `json:"ttl"`
	RData string `json:"rdata"`
	// Enabled is a pointer so "not sent" differs from "false" — mirrors
	// zoneCreate's pattern (see zones_handlers.go).
	Enabled *bool  `json:"enabled"`
	Comment string `json:"comment"`
}

// recordWriteRefusal returns the reason a zone's records are read-only, or an empty
// string for a writable zone.
func recordWriteRefusal(zone store.Zone) string {
	switch strings.ToLower(zone.Type) {
	case "internal":
		return "built-in zones cannot be changed"
	case "secondary":
		return "a secondary zone's records come from its primary; change them there"
	case "stub":
		// Fetched, never transferred.
		return "a stub zone's records are the NS set it fetches from its master; change them there"
	}
	return ""
}

// buildZoneRecord maps zone validation failures to HTTP status codes.
func buildZoneRecord(zone store.Zone, body zoneRecordWrite, existing []store.ZoneRecord, selfID int64, hasSelf bool) (store.ZoneRecord, int, string, bool) {
	rec, err := zones.BuildRecord(zone, zones.RecordWrite{
		Name:    body.Name,
		Type:    body.Type,
		TTL:     body.TTL,
		RData:   body.RData,
		Enabled: body.Enabled,
		Comment: body.Comment,
	}, existing, selfID, hasSelf)
	if err == nil {
		return rec, 0, "", true
	}
	code := http.StatusBadRequest
	var problem *zones.RecordProblem
	if errors.As(err, &problem) && problem.Conflict {
		code = http.StatusConflict
	}
	return store.ZoneRecord{}, code, err.Error(), false
}

// bumpZoneSerial increments the zone's SOA serial after a record mutation.
func (s *Server) bumpZoneSerial(r *http.Request, zoneID int64) {
	if err := s.deps.Store.Zones().BumpSerial(r.Context(), zoneID); err != nil {
		slog.Error("bumping zone serial after record write failed", "zone", zoneID, "err", err)
	}
}

// findRecord looks up a record by ID in the current zone.
func findRecord(existing []store.ZoneRecord, id int64) (store.ZoneRecord, bool) {
	for _, e := range existing {
		if e.ID == id {
			return e, true
		}
	}
	return store.ZoneRecord{}, false
}

func (s *Server) handleZoneRecordsList(w http.ResponseWriter, r *http.Request) {
	zid, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	if _, err := s.deps.Store.Zones().Zone(r.Context(), zid); err != nil {
		storeErr(w, err)
		return
	}
	recs, err := s.deps.Store.Zones().Records(r.Context(), zid)
	if err != nil {
		storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, recs)
}

func (s *Server) handleZoneRecordCreate(w http.ResponseWriter, r *http.Request) {
	zid, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	zone, err := s.deps.Store.Zones().Zone(r.Context(), zid)
	if err != nil {
		storeErr(w, err)
		return
	}
	if msg := recordWriteRefusal(zone); msg != "" {
		errJSON(w, http.StatusConflict, msg)
		return
	}
	body, ok := decodeOr400[zoneRecordWrite](w, r)
	if !ok {
		return
	}
	existing, err := s.deps.Store.Zones().Records(r.Context(), zid)
	if err != nil {
		storeErr(w, err)
		return
	}
	rec, code, msg, ok := buildZoneRecord(zone, body, existing, 0, false)
	if !ok {
		errJSON(w, code, msg)
		return
	}
	id, err := s.deps.Store.Zones().AddRecord(r.Context(), rec)
	if err != nil {
		storeErr(w, err)
		return
	}
	s.bumpZoneSerial(r, zid)
	// Before the reload, not after: the reload below then publishes the
	// forward record and its PTR together, in one snapshot rebuild, so the
	// reverse answer is live by the time this request is answered.
	s.syncPTR(r.Context(), nil, &rec, zone.Name)
	s.reloadZones(r)
	s.notifyZones()
	rec.ID = id
	created(w, resourceURL("zones/"+strconv.FormatInt(zid, 10)+"/records", id), rec)
}

// zoneRecordsPatch is a bulk edit of records that already exist: the rows to change,
// and the one property being changed on all of them.
type zoneRecordsPatch struct {
	IDs []int64 `json:"ids"`
	TTL uint32  `json:"ttl"`
}

// handleZoneRecordsPatch applies a bulk TTL change in one transaction with one
// serial bump and reload.
func (s *Server) handleZoneRecordsPatch(w http.ResponseWriter, r *http.Request) {
	zid, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	zone, err := s.deps.Store.Zones().Zone(r.Context(), zid)
	if err != nil {
		storeErr(w, err)
		return
	}
	if msg := recordWriteRefusal(zone); msg != "" {
		errJSON(w, http.StatusConflict, msg)
		return
	}
	body, ok := decodeOr400[zoneRecordsPatch](w, r)
	if !ok {
		return
	}
	if len(body.IDs) == 0 {
		errJSON(w, http.StatusBadRequest, "ids must name at least one record")
		return
	}
	existing, err := s.deps.Store.Zones().Records(r.Context(), zid)
	if err != nil {
		storeErr(w, err)
		return
	}

	// The set as it will be. Built first, so the RRSet check below sees every
	// row this request moves rather than each one against the old values.
	updated := slices.Clone(existing)
	wanted := make(map[int64]bool, len(body.IDs))
	for _, id := range body.IDs {
		if wanted[id] {
			continue
		}
		i := slices.IndexFunc(updated, func(rec store.ZoneRecord) bool { return rec.ID == id })
		if i < 0 {
			// The same answer the single-record routes give an id that is not
			// this zone's: the row addressed does not exist here.
			errJSON(w, http.StatusNotFound, "not found")
			return
		}
		wanted[id] = true
		updated[i].TTL = body.TTL
	}

	changed := make([]store.ZoneRecord, 0, len(wanted))
	for _, rec := range updated {
		if !wanted[rec.ID] {
			continue
		}
		if _, code, msg, ok := buildZoneRecord(zone, zoneRecordWrite{
			Name:    rec.Name,
			Type:    rec.Type,
			TTL:     rec.TTL,
			RData:   rec.RData,
			Enabled: &rec.Enabled,
			Comment: rec.Comment,
		}, updated, rec.ID, true); !ok {
			errJSON(w, code, msg)
			return
		}
		changed = append(changed, rec)
	}

	// One serial for the whole edit, computed here rather than through
	// BumpSerial, because ReplaceRecords writes the zone row in the same
	// transaction as the records — which is the point: records that committed
	// under a serial that did not move are contents no secondary will ever
	// come back for.
	zone.SOASerial++
	zone.ModifiedAt = time.Now().UnixMilli()
	if err := s.deps.Store.Zones().ReplaceRecords(r.Context(), zone, nil, changed, nil); err != nil {
		storeErr(w, err)
		return
	}
	s.reloadZones(r)
	s.notifyZones()
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleZoneRecordUpdate(w http.ResponseWriter, r *http.Request) {
	zid, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	rid, ok := pathRID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	zone, err := s.deps.Store.Zones().Zone(r.Context(), zid)
	if err != nil {
		storeErr(w, err)
		return
	}
	if msg := recordWriteRefusal(zone); msg != "" {
		errJSON(w, http.StatusConflict, msg)
		return
	}
	existing, err := s.deps.Store.Zones().Records(r.Context(), zid)
	if err != nil {
		storeErr(w, err)
		return
	}
	old, ok := findRecord(existing, rid)
	if !ok {
		errJSON(w, http.StatusNotFound, "not found")
		return
	}
	var body zoneRecordWrite
	// MCP edits preserve omitted metadata. REST PUT is a full replacement.
	if r.Method == http.MethodPatch {
		enabled := old.Enabled
		body.Enabled, body.Comment = &enabled, old.Comment
	}
	if !decodeInto(w, r, &body) {
		return
	}
	rec, code, msg, ok := buildZoneRecord(zone, body, existing, rid, true)
	if !ok {
		errJSON(w, code, msg)
		return
	}
	rec.ID = rid
	if err := s.deps.Store.Zones().UpdateRecord(r.Context(), rec); err != nil {
		storeErr(w, err)
		return
	}
	s.bumpZoneSerial(r, zid)
	// old carries the address the record used to have, which is the only
	// way to find the PTR this write has to move. See handleZoneRecordCreate
	// for why this runs before the reload.
	s.syncPTR(r.Context(), &old, &rec, zone.Name)
	s.reloadZones(r)
	s.notifyZones()
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleZoneRecordDelete(w http.ResponseWriter, r *http.Request) {
	zid, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	rid, ok := pathRID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	zone, err := s.deps.Store.Zones().Zone(r.Context(), zid)
	if err != nil {
		storeErr(w, err)
		return
	}
	if msg := recordWriteRefusal(zone); msg != "" {
		errJSON(w, http.StatusConflict, msg)
		return
	}
	existing, err := s.deps.Store.Zones().Records(r.Context(), zid)
	if err != nil {
		storeErr(w, err)
		return
	}
	old, ok := findRecord(existing, rid)
	if !ok {
		errJSON(w, http.StatusNotFound, "not found")
		return
	}
	if err := s.deps.Store.Zones().DeleteRecord(r.Context(), rid); err != nil {
		storeErr(w, err)
		return
	}
	s.bumpZoneSerial(r, zid)
	// The record is gone, so its PTR goes with it — old is the only copy of
	// the address left. See handleZoneRecordCreate for why this runs before
	// the reload.
	s.syncPTR(r.Context(), &old, nil, zone.Name)
	s.reloadZones(r)
	s.notifyZones()
	w.WriteHeader(http.StatusNoContent)
}
