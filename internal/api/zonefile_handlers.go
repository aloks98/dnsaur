package api

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strings"
	"time"

	"github.com/aloks98/dnsaur/internal/store"
	"github.com/aloks98/dnsaur/internal/zones"
)

// zoneFileMaxBytes caps an import request body.
const zoneFileMaxBytes = 1 << 20

func (s *Server) zoneFileRoutes() {
	s.route("GET /api/v1/zones/{id}/file", s.requireAuth(s.handleZoneFileExport))
	s.route("POST /api/v1/zones/{id}/file", s.requireAuth(s.managed(s.handleZoneFileImport)))
}

// handleZoneFileExport renders the zone as a BIND master file.
func (s *Server) handleZoneFileExport(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	zone, err := s.deps.Store.Zones().Zone(r.Context(), id)
	if err != nil {
		storeErr(w, err)
		return
	}
	recs, err := s.deps.Store.Zones().Records(r.Context(), id)
	if err != nil {
		storeErr(w, err)
		return
	}
	body := zones.Render(zone, recs)

	w.Header().Set("Content-Type", "text/dns; charset=utf-8")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment",
		map[string]string{"filename": zone.Name + ".zone"}))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(body))
}

// zoneFileImport is the request body for POST /zones/{id}/file.
type zoneFileImport struct {
	Content string `json:"content"`
	DryRun  *bool  `json:"dry_run"`
}

// zoneFileImportResult describes the proposed or applied import and any validation
// errors.
type zoneFileImportResult struct {
	// The three-way diff, spelled out field by field rather than embedding
	// zones.RecordDiff, so the wire shape this endpoint answers with stays a
	// property of this file and cannot be changed from another package.
	Add    []store.ZoneRecord   `json:"add"`
	Change []zones.RecordChange `json:"change"`
	Delete []store.ZoneRecord   `json:"delete"`
	Errors []string             `json:"errors"`
	// Error preserves the API's standard error field alongside individual import
	// problems.
	Error string `json:"error,omitempty"`
}

// errZoneFileRejected is the summary that accompanies a rejected import.
const errZoneFileRejected = "the zone file was rejected; nothing was written. See errors for every problem found."

func newZoneFileImportResult() zoneFileImportResult {
	return zoneFileImportResult{
		Add:    []store.ZoneRecord{},
		Change: []zones.RecordChange{},
		Delete: []store.ZoneRecord{},
		Errors: []string{},
	}
}

// importRecordError names the record a validation failure is about.
func importRecordError(pr zones.ParsedRecord, msg string) string {
	if pr.Line > 0 {
		return fmt.Sprintf("line %d: %s", pr.Line, msg)
	}
	return fmt.Sprintf("%s %s %s: %s", pr.Name, pr.Type, pr.RData, msg)
}

// readZoneFileImport decodes an import request body, distinguishing a body that is
// too large from one that is malformed, and returns the status and message to answer
// with when it is neither.
func readZoneFileImport(r *http.Request) (zoneFileImport, int, string) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, zoneFileMaxBytes+1))
	if err != nil {
		return zoneFileImport{}, http.StatusBadRequest, "invalid json"
	}
	if len(raw) > zoneFileMaxBytes {
		// 413 rather than another 400: "too large" and "malformed" are
		// different problems with different fixes, and a client that can
		// only tell them apart by matching on message text cannot really
		// tell them apart.
		return zoneFileImport{}, http.StatusRequestEntityTooLarge, fmt.Sprintf("request body too large: the limit is %d bytes", zoneFileMaxBytes)
	}

	var body zoneFileImport
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&body); err != nil {
		return zoneFileImport{}, http.StatusBadRequest, "invalid json"
	}
	return body, 0, ""
}

// handleZoneFileImport validates the entire master file before replacing any
// records. A dry run returns the proposed changes.
func (s *Server) handleZoneFileImport(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	zone, err := s.deps.Store.Zones().Zone(r.Context(), id)
	if err != nil {
		storeErr(w, err)
		return
	}
	// An import is the largest write there is, so the zones whose contents are
	// authored elsewhere refuse it exactly as they refuse a single record — see
	// recordWriteRefusal (zonerecords_handlers.go).
	if msg := recordWriteRefusal(zone); msg != "" {
		errJSON(w, http.StatusConflict, msg)
		return
	}
	body, code, msg := readZoneFileImport(r)
	if code != 0 {
		errJSON(w, code, msg)
		return
	}
	// Before anything is parsed, so a caller that forgot the field is told
	// so rather than handed a diff it might read as a completed import.
	if body.DryRun == nil {
		errJSON(w, http.StatusBadRequest, "dry_run is required: true returns the diff, false replaces the zone")
		return
	}

	result := newZoneFileImportResult()

	pz, parseErrs := zones.Parse(body.Content, zone.Name)
	if len(parseErrs) > 0 {
		result.Errors = parseErrs
		result.Error = errZoneFileRejected
		writeJSON(w, http.StatusUnprocessableEntity, result)
		return
	}

	// zones.Parse guarantees a non-nil SOA whenever it returns no errors
	// (see ParsedZone), so the file's SOA is available unchecked from here.
	built := make([]store.ZoneRecord, 0, len(pz.Records))
	for _, pr := range pz.Records {
		rec, _, msg, ok := buildZoneRecord(zone, zoneRecordWrite{
			Name:  pr.Name,
			Type:  pr.Type,
			TTL:   pr.TTL,
			RData: pr.RData,
		}, built, 0, false)
		if !ok {
			result.Errors = append(result.Errors, importRecordError(pr, msg))
			continue
		}
		// Only records that passed accumulate.
		built = append(built, rec)
	}
	if len(result.Errors) > 0 {
		result.Error = errZoneFileRejected
		writeJSON(w, http.StatusUnprocessableEntity, result)
		return
	}

	existing, err := s.deps.Store.Zones().Records(r.Context(), id)
	if err != nil {
		storeErr(w, err)
		return
	}
	result = diffZoneRecords(zone.Name, existing, built, result)

	if *body.DryRun {
		writeJSON(w, http.StatusOK, result)
		return
	}

	if err := s.applyZoneFile(r, zone, pz, result); err != nil {
		s.reloadZones(r)
		s.notifyZones()
		storeErr(w, err)
		return
	}
	s.reloadZones(r)
	s.notifyZones()
	writeJSON(w, http.StatusOK, result)
}

// diffZoneRecords fills result's add/change/delete lists with what turning existing
// into want would do.
func diffZoneRecords(zoneName string, existing, want []store.ZoneRecord, result zoneFileImportResult) zoneFileImportResult {
	diff := zones.DiffRecords(zoneName, existing, want)
	result.Add, result.Change, result.Delete = diff.Add, diff.Change, diff.Delete
	return result
}

// applyZoneFile commits the SOA and record diff together. Delete old rows before
// inserting replacements to avoid transient conflicts.
func (s *Server) applyZoneFile(r *http.Request, zone store.Zone, pz zones.ParsedZone, diff zoneFileImportResult) error {
	// The write half of an import must not be abandoned because the client
	// hung up mid-request — same reasoning as reloadZones (zones_handlers.go),
	// and more pressing here, since stopping part-way through leaves the zone
	// neither the file nor what it was.
	ctx := context.WithoutCancel(r.Context())

	// The two halves of the diff in the form ReplaceRecords takes them:
	// deletes by row id, changes as their "to" side only.
	rd := zones.RecordDiff{Add: diff.Add, Change: diff.Change, Delete: diff.Delete}

	// The file's SOA becomes the zone's (RFC 1034 §3.6.1) — its NS, mbox, timers and
	// its own TTL — with one exception.
	zone.SOANS = strings.TrimSuffix(pz.SOA.Ns, ".")
	zone.SOAMbox = strings.TrimSuffix(pz.SOA.Mbox, ".")
	zone.SOARefresh = pz.SOA.Refresh
	zone.SOARetry = pz.SOA.Retry
	zone.SOAExpire = pz.SOA.Expire
	zone.SOAMinimum = pz.SOA.Minttl
	// Guaranteed non-zero by zones.Parse (soaTTLProblem): a zero here would
	// make every NXDOMAIN this zone hands out uncacheable — see
	// defaultSOATTL in zones_handlers.go.
	zone.SOATTL = pz.SOA.Hdr.Ttl
	zone.SOASerial = max(pz.SOA.Serial, zone.SOASerial) + 1
	zone.ModifiedAt = time.Now().UnixMilli()

	return s.deps.Store.Zones().ReplaceRecords(ctx, zone, rd.DeleteIDs(), rd.Updates(), rd.Add)
}
