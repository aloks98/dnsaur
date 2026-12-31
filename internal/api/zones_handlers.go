package api

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/aloks98/dnsaur/internal/store"
	"github.com/aloks98/dnsaur/internal/zones"
	"github.com/miekg/dns"
)

func (s *Server) zonesRoutes() {
	s.route("GET /api/v1/zones", s.requireAuth(s.handleZonesList))
	s.route("POST /api/v1/zones", s.requireAuth(s.managed(s.handleZoneCreate)))
	s.route("GET /api/v1/zones/{id}", s.requireAuth(s.handleZoneGet))
	s.route("PATCH /api/v1/zones/{id}", s.requireAuth(s.managed(s.handleZonePatch)))
	s.route("DELETE /api/v1/zones/{id}", s.requireAuth(s.managed(s.handleZoneDelete)))
	s.route("POST /api/v1/zones/{id}/refresh", s.requireAuth(s.handleZoneRefresh))
	s.route("POST /api/v1/zones/{id}/clone", s.requireAuth(s.managed(s.handleZoneClone)))
}

// reloadZones is called after successful zone mutations; failures are logged, never
// surfaced — the write already committed.
func (s *Server) reloadZones(r *http.Request) {
	if err := s.deps.Reloader.ReloadZones(context.WithoutCancel(r.Context())); err != nil {
		slog.Error("zone reload after api write failed", "err", err)
	}
}

// notifyZones wakes the outbound NOTIFY pass after a zone mutation that may
// have moved a serial. See Notifier.Wake.
func (s *Server) notifyZones() {
	s.deps.Reloader.NotifyZones()
}

// apexNSTTL is the TTL given to the apex NS record every new zone is seeded with
// (RFC 2181 §10.1, see handleZoneCreate).
const apexNSTTL = 3600

// The refusals for the two SOA domain-name fields.
const (
	soaNSMsg   = "soa_ns must be a valid domain name"
	soaMboxMsg = `soa_mbox must be a valid domain name (a dot in the local part is written \.)`
)

// defaultSOATTL is the SOA record's own TTL, independent of the MINIMUM field.
const defaultSOATTL uint32 = 900

// The four zone types this API can create.
const (
	zoneTypePrimary   = "primary"
	zoneTypeSecondary = "secondary"
	zoneTypeForwarder = "forwarder"
	zoneTypeStub      = "stub"
)

// pullsFromAMaster covers secondary AXFRs and stub SOA/NS queries.
func pullsFromAMaster(zoneType string) bool {
	return strings.EqualFold(zoneType, zoneTypeSecondary) || strings.EqualFold(zoneType, zoneTypeStub)
}

func (s *Server) checkZoneTransferConfig(ctx context.Context, zoneType, primaries string, tsigKeyID int64, allowTransfer, notifyTo, forwardTo string) (int, string) {
	// primaries/tsig_key_id describe where a zone pulls from: a secondary by AXFR, a
	// stub by ordinary SOA/NS query.
	pullsAZone := pullsFromAMaster(zoneType)
	if pullsAZone {
		// Resolve primary hostnames at transfer time.
		if err := zones.ValidatePrimaries(primaries); err != nil {
			return http.StatusBadRequest, "primaries: " + err.Error()
		}
	} else {
		// primaries and tsig_key_id describe a transfer, and a zone that never
		// transfers has none.
		if primaries != "" {
			return http.StatusBadRequest, "primaries applies to secondary and stub zones only"
		}
		if tsigKeyID != 0 {
			return http.StatusBadRequest, "tsig_key_id applies to secondary and stub zones only"
		}
	}

	if forwardTo != "" {
		// A forwarder is the only type that sends queries somewhere of its own
		// choosing.
		if zoneType != zoneTypeForwarder {
			return http.StatusBadRequest, "forward_to applies to forwarder zones only"
		}
		if err := zones.ValidateForwardTo(forwardTo); err != nil {
			return http.StatusBadRequest, err.Error()
		}
	}

	if tsigKeyID != 0 {
		// Validate TSIG references here because migration 0009 omits the foreign
		// key.
		if _, found, err := s.deps.Store.TSIGKeys().Get(ctx, tsigKeyID); err != nil {
			return http.StatusServiceUnavailable, "storage unavailable"
		} else if !found {
			return http.StatusBadRequest, "tsig_key_id does not name an existing TSIG key"
		}
	}
	if allowTransfer != "" {
		if zoneType != zoneTypePrimary && zoneType != zoneTypeSecondary {
			return http.StatusBadRequest, "allow_transfer applies to primary and secondary zones only"
		}
		if err := zones.ValidateACL(allowTransfer); err != nil {
			return http.StatusBadRequest, err.Error()
		}
		// Reject unknown keys because such ACL entries could never match.
		for _, name := range zones.ACLKeys(allowTransfer) {
			if _, found, err := s.deps.Store.TSIGKeys().ByName(ctx, name); err != nil {
				return http.StatusServiceUnavailable, "storage unavailable"
			} else if !found {
				return http.StatusBadRequest, "allow_transfer names TSIG key " + name + ", which does not exist"
			}
		}
	}
	if notifyTo != "" {
		if zoneType != zoneTypePrimary && zoneType != zoneTypeSecondary {
			return http.StatusBadRequest, "notify_to applies to primary and secondary zones only"
		}
		if err := zones.ValidateNotifyTo(notifyTo); err != nil {
			return http.StatusBadRequest, err.Error()
		}
		// An unknown signing key would silently leave NOTIFY unsigned.
		for _, name := range zones.NotifyToKeys(notifyTo) {
			if _, found, err := s.deps.Store.TSIGKeys().ByName(ctx, name); err != nil {
				return http.StatusServiceUnavailable, "storage unavailable"
			} else if !found {
				return http.StatusBadRequest, "notify_to names TSIG key " + name + ", which does not exist"
			}
		}
	}
	return 0, ""
}

// canonicalAllowTransfer parses and normalizes the transfer ACL.
func canonicalAllowTransfer(input string) (string, error) {
	if input == "" {
		return "", nil
	}
	parsed, err := zones.ParseACL(input)
	if err != nil {
		return "", err
	}
	return zones.FormatACL(parsed), nil
}

// canonicalNotifyTo normalises key references for the SQL check in
// tsigKeyStore.Delete.
func canonicalNotifyTo(input string) (string, error) {
	if input == "" {
		return "", nil
	}
	ts, err := zones.ParseNotifyTo(input)
	if err != nil {
		return "", err
	}
	return zones.FormatNotifyTo(ts), nil
}

// canonicalForwardTo stores targets in the format the routing table expects.
func canonicalForwardTo(input string) (string, error) {
	if input == "" {
		return "", nil
	}
	ts, err := zones.ParseForwardTo(input)
	if err != nil {
		return "", err
	}
	return zones.FormatForwardTo(ts), nil
}

// validDomainLabels checks label syntax after trimming the trailing dot.
// dns.IsDomainName alone permits characters the API rejects.
func validDomainLabels(name string, escapeDot bool) bool {
	if name == "" {
		return false
	}
	labelLen := 0
	for i := 0; i < len(name); i++ {
		switch c := name[i]; {
		case c == '\\' && escapeDot:
			if i+1 >= len(name) || name[i+1] != '.' {
				return false
			}
			i++
			labelLen++
		case c == '.':
			// An empty label — "e412..in", or a leading dot.
			if labelLen == 0 {
				return false
			}
			labelLen = 0
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9', c == '-', c == '_':
			labelLen++
		default:
			return false
		}
	}
	// Callers already removed the root dot, so any remaining empty label is
	// invalid.
	return labelLen > 0
}

// normalizeZoneName lowercases the name, strips a trailing dot and validates each
// label.
func normalizeZoneName(raw string) (string, bool) {
	name := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(raw), "."))
	if !validDomainLabels(name, false) {
		return "", false
	}
	if _, ok := dns.IsDomainName(name); !ok {
		return "", false
	}
	return name, true
}

// normalizeSOAName validates one of the SOA's two domain-name fields and returns it
// in the form the rest of the codebase stores: trimmed, with no trailing dot.
func normalizeSOAName(raw string, escapeDot bool) (string, bool) {
	name := strings.TrimSuffix(strings.TrimSpace(raw), ".")
	if !validDomainLabels(name, escapeDot) {
		return "", false
	}
	if _, ok := dns.IsDomainName(name); !ok {
		return "", false
	}
	return name, true
}

const zoneTypeInternal = "internal"

// listableZoneTypes is what ?type= accepts.
var listableZoneTypes = map[string]bool{
	zoneTypePrimary:   true,
	zoneTypeSecondary: true,
	zoneTypeForwarder: true,
	zoneTypeStub:      true,
	zoneTypeInternal:  true,
}

// handleZonesList answers every zone, optionally narrowed by ?type= and ?enabled=.
func (s *Server) handleZonesList(w http.ResponseWriter, r *http.Request) {
	zoneType := r.URL.Query().Get("type")
	if zoneType != "" && !listableZoneTypes[zoneType] {
		errJSON(w, http.StatusBadRequest,
			"type must be primary, secondary, forwarder, stub or internal")
		return
	}
	enabled, byEnabled, err := qBool(r, "enabled")
	if err != nil {
		errJSON(w, http.StatusBadRequest, err.Error())
		return
	}
	zs, err := s.deps.Store.Zones().Zones(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	zs = slices.DeleteFunc(zs, func(z store.Zone) bool {
		return (zoneType != "" && z.Type != zoneType) || (byEnabled && z.Enabled != enabled)
	})
	out := make([]zoneResponse, len(zs))
	for i, z := range zs {
		out[i] = s.zoneResponse(z)
	}
	writeJSON(w, http.StatusOK, out)
}

// zoneResponse adds the scheduler's backoff and consecutive failures to the stored
// zone.
type zoneResponse struct {
	store.Zone
	// NextAttemptAt is the retry time in Unix milliseconds, or zero
	// when no backoff is pending.
	NextAttemptAt int64 `json:"next_attempt_at"`
	// Failures counts consecutive failed attempts *in this process*; a
	// success resets it to 0.
	Failures int `json:"failures"`
}

// zoneResponse pairs a zone with the scheduler's view of it.
func (s *Server) zoneResponse(z store.Zone) zoneResponse {
	out := zoneResponse{Zone: z}
	if s.deps.ZoneRefresher == nil {
		return out
	}
	st, ok := s.deps.ZoneRefresher.Status(z.ID)
	if !ok {
		return out
	}
	out.Failures = st.Failures
	if !st.NotBefore.IsZero() {
		out.NextAttemptAt = st.NotBefore.UnixMilli()
	}
	return out
}

func (s *Server) handleZoneGet(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	z, err := s.deps.Store.Zones().Zone(r.Context(), id)
	if err != nil {
		storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s.zoneResponse(z))
}

// zoneCreate mirrors groupCreate's pointer-for-optional pattern (see
// clients_handlers.go).
type zoneCreate struct {
	Name string `json:"name"`
	// Type omitted means primary. primary, secondary, forwarder and stub are
	// the four this API creates — see zoneTypePrimary.
	Type string `json:"type"`
	// Primaries is where a secondary or stub pulls from: a comma-separated list of
	// host[:port], port defaulting to 53.
	Primaries string `json:"primaries"`
	// TSIGKeyID selects an existing signing key for secondary or stub requests.
	// Zero means unsigned.
	TSIGKeyID int64 `json:"tsig_key_id"`
	// AllowTransfer is who may pull this zone by AXFR: a comma-separated list of
	// address, CIDR, or key:<tsig name> — see zones.ParseACL for the format.
	AllowTransfer string `json:"allow_transfer"`
	// NotifyTo is who this zone tells when it changes.
	NotifyTo string `json:"notify_to"`
	// ForwardTo is where a forwarder zone sends the queries it claims: a
	// comma-separated list of host[:port].
	ForwardTo string `json:"forward_to"`
	// Enabled is a pointer so "not sent" differs from "false".
	Enabled *bool `json:"enabled"`
	// SOA fields, all optional: omitted means the generated default, so a
	// zone can be created from a name alone.
	SOANS      string `json:"soa_ns"`
	SOAMbox    string `json:"soa_mbox"`
	SOARefresh uint32 `json:"soa_refresh"`
	SOARetry   uint32 `json:"soa_retry"`
	SOAExpire  uint32 `json:"soa_expire"`
	SOAMinimum uint32 `json:"soa_minimum"`
}

func (s *Server) handleZoneCreate(w http.ResponseWriter, r *http.Request) {
	body, ok := decodeOr400[zoneCreate](w, r)
	if !ok {
		return
	}
	name, ok := normalizeZoneName(body.Name)
	if !ok {
		errJSON(w, http.StatusBadRequest, "name must be a valid domain name")
		return
	}

	zoneType := body.Type
	if zoneType == "" {
		zoneType = zoneTypePrimary
	} else if zoneType != zoneTypePrimary && zoneType != zoneTypeSecondary && zoneType != zoneTypeForwarder && zoneType != zoneTypeStub {
		errJSON(w, http.StatusBadRequest, "only primary, secondary, forwarder and stub zones are supported")
		return
	}
	if code, msg := s.checkZoneTransferConfig(r.Context(), zoneType, body.Primaries, body.TSIGKeyID, body.AllowTransfer, body.NotifyTo, body.ForwardTo); code != 0 {
		errJSON(w, code, msg)
		return
	}
	allowTransfer, err := canonicalAllowTransfer(body.AllowTransfer)
	if err != nil {
		errJSON(w, http.StatusBadRequest, err.Error())
		return
	}
	notifyTo, err := canonicalNotifyTo(body.NotifyTo)
	if err != nil {
		errJSON(w, http.StatusBadRequest, err.Error())
		return
	}
	forwardTo, err := canonicalForwardTo(body.ForwardTo)
	if err != nil {
		errJSON(w, http.StatusBadRequest, err.Error())
		return
	}
	enabled := true
	if body.Enabled != nil {
		enabled = *body.Enabled
	}

	soaNS := "ns." + name
	if body.SOANS != "" {
		var ok bool
		if soaNS, ok = normalizeSOAName(body.SOANS, false); !ok {
			errJSON(w, http.StatusBadRequest, soaNSMsg)
			return
		}
	}
	soaMbox := "hostadmin." + name
	if body.SOAMbox != "" {
		var ok bool
		if soaMbox, ok = normalizeSOAName(body.SOAMbox, true); !ok {
			errJSON(w, http.StatusBadRequest, soaMboxMsg)
			return
		}
	}
	soaRefresh := body.SOARefresh
	if soaRefresh == 0 {
		soaRefresh = 900
	}
	soaRetry := body.SOARetry
	if soaRetry == 0 {
		soaRetry = 300
	}
	soaExpire := body.SOAExpire
	if soaExpire == 0 {
		soaExpire = 604800
	}
	soaMinimum := body.SOAMinimum
	if soaMinimum == 0 {
		soaMinimum = 900
	}

	now := time.Now().UnixMilli()
	zone := store.Zone{
		Name:       name,
		Type:       zoneType,
		Enabled:    enabled,
		SOANS:      soaNS,
		SOAMbox:    soaMbox,
		SOASerial:  1,
		SOARefresh: soaRefresh,
		SOARetry:   soaRetry,
		SOAExpire:  soaExpire,
		SOAMinimum: soaMinimum,
		// Fixed, not client-settable — see defaultSOATTL.
		SOATTL: defaultSOATTL,
		// Empty and 0 unless the type calls for them, both already checked
		// by checkZoneTransferConfig above.
		Primaries: body.Primaries,
		TSIGKeyID: body.TSIGKeyID,
		// The canonical spelling, not body.AllowTransfer — see
		// canonicalAllowTransfer.
		AllowTransfer: allowTransfer,
		// The canonical spelling, not body.NotifyTo — see canonicalNotifyTo.
		NotifyTo: notifyTo,
		// The canonical spelling, not body.ForwardTo — see canonicalForwardTo.
		ForwardTo:  forwardTo,
		CreatedAt:  now,
		ModifiedAt: now,
	}

	// Seed apex NS records at creation so exports and transfers are valid (RFC 2181
	// §10.1).
	var apexNS store.ZoneRecord
	if zoneType == zoneTypePrimary {
		rec, code, msg, ok := buildZoneRecord(zone, zoneRecordWrite{
			Name:  "@",
			Type:  "NS",
			TTL:   apexNSTTL,
			RData: dns.Fqdn(soaNS),
		}, nil, 0, false)
		if !ok {
			errJSON(w, code, msg)
			return
		}
		apexNS = rec
	}

	id, err := s.deps.Store.Zones().AddZone(r.Context(), zone)
	if err != nil {
		storeErrDup(w, err, "a zone with that name already exists")
		return
	}

	if zoneType == zoneTypePrimary {
		apexNS.ZoneID = id
		// The zone already committed, so log any failure without reporting creation
		// as failed.
		if _, err := s.deps.Store.Zones().AddRecord(r.Context(), apexNS); err != nil {
			slog.Error("creating apex NS record for new zone failed", "zone", id, "err", err)
		}
	}

	s.reloadZones(r)
	s.notifyZones()
	zone.ID = id
	created(w, resourceURL("zones", id), zone)
}

// zoneClone supplies the new apex.
type zoneClone struct {
	Name string `json:"name"`
}

// handleZoneClone copies configuration and records without carrying over the source
// zone's transfer history.
func (s *Server) handleZoneClone(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	src, err := s.deps.Store.Zones().Zone(r.Context(), id)
	if err != nil {
		storeErr(w, err)
		return
	}
	if strings.EqualFold(src.Type, "internal") {
		errJSON(w, http.StatusConflict, "built-in zones cannot be cloned")
		return
	}
	body, ok := decodeOr400[zoneClone](w, r)
	if !ok {
		return
	}
	name, ok := normalizeZoneName(body.Name)
	if !ok {
		errJSON(w, http.StatusBadRequest, "name must be a valid domain name")
		return
	}

	recs, err := s.deps.Store.Zones().Records(r.Context(), id)
	if err != nil {
		storeErr(w, err)
		return
	}

	now := time.Now().UnixMilli()
	zone := src
	zone.ID = 0
	zone.Name = name
	zone.SOASerial = 1
	zone.ExpiresAt, zone.RefreshedAt, zone.LastAttempt, zone.LastError = 0, 0, 0, ""
	zone.LastXfrAt, zone.LastXfrPeer, zone.LastXfrError = 0, "", ""
	zone.CreatedAt, zone.ModifiedAt = now, now

	newID, err := s.deps.Store.Zones().AddZone(r.Context(), zone)
	if err != nil {
		storeErrDup(w, err, "a zone with that name already exists")
		return
	}
	zone.ID = newID

	if len(recs) > 0 {
		for i := range recs {
			recs[i].ID = 0
			recs[i].ZoneID = newID
		}
		// Copy all records in one transaction to avoid publishing a partial zone.
		if err := s.deps.Store.Zones().ReplaceRecords(r.Context(), zone, nil, nil, recs); err != nil {
			// The zone row already committed, so this cannot be undone into "nothing
			// happened".
			slog.Error("copying records into a cloned zone failed",
				"source", id, "clone", newID, "err", err)
		}
	}

	s.reloadZones(r)
	s.notifyZones()
	created(w, resourceURL("zones", newID), zone)
}

type zonePatch struct {
	Name    *string `json:"name"`
	Type    *string `json:"type"`
	Enabled *bool   `json:"enabled"`

	SOANS      *string `json:"soa_ns"`
	SOAMbox    *string `json:"soa_mbox"`
	SOARefresh *uint32 `json:"soa_refresh"`
	SOARetry   *uint32 `json:"soa_retry"`
	SOAExpire  *uint32 `json:"soa_expire"`
	SOAMinimum *uint32 `json:"soa_minimum"`

	// Validate transfers against the new zone type so a switch to secondary can
	// supply primaries in the same request.
	Primaries *string `json:"primaries"`
	TSIGKeyID *int64  `json:"tsig_key_id"`
	// AllowTransfer, unlike Primaries and TSIGKeyID, applies to both
	// primary and secondary zones — see zoneCreate.AllowTransfer.
	AllowTransfer *string `json:"allow_transfer"`
	// NotifyTo, like AllowTransfer, applies to both primary and secondary zones —
	// see zoneCreate.NotifyTo.
	NotifyTo *string `json:"notify_to"`
	// ForwardTo, like Primaries, is a pointer so absent (leave alone) and "" (clear
	// it — the zone names no upstreams) are different.
	ForwardTo *string `json:"forward_to"`
}

// mergeZonePatch applies body to z and validates the result, returning the zone as
// it should be stored or the status and message to refuse with.
func (s *Server) mergeZonePatch(ctx context.Context, z store.Zone, body zonePatch) (store.Zone, int, string) {
	if body.Name != nil {
		name, ok := normalizeZoneName(*body.Name)
		if !ok {
			return z, http.StatusBadRequest, "name must be a valid domain name"
		}
		z.Name = name
	}
	if body.Type != nil {
		z.Type = *body.Type
	}
	if body.Enabled != nil {
		z.Enabled = *body.Enabled
	}
	if body.SOANS != nil {
		soaNS, ok := normalizeSOAName(*body.SOANS, false)
		if !ok {
			return z, http.StatusBadRequest, soaNSMsg
		}
		z.SOANS = soaNS
	}
	if body.SOAMbox != nil {
		soaMbox, ok := normalizeSOAName(*body.SOAMbox, true)
		if !ok {
			return z, http.StatusBadRequest, soaMboxMsg
		}
		z.SOAMbox = soaMbox
	}
	if body.SOARefresh != nil {
		z.SOARefresh = *body.SOARefresh
	}
	if body.SOARetry != nil {
		z.SOARetry = *body.SOARetry
	}
	if body.SOAExpire != nil {
		z.SOAExpire = *body.SOAExpire
	}
	if body.SOAMinimum != nil {
		z.SOAMinimum = *body.SOAMinimum
	}
	if body.Primaries != nil {
		z.Primaries = *body.Primaries
	}
	if body.TSIGKeyID != nil {
		z.TSIGKeyID = *body.TSIGKeyID
	}
	if body.AllowTransfer != nil {
		z.AllowTransfer = *body.AllowTransfer
	}
	if body.NotifyTo != nil {
		z.NotifyTo = *body.NotifyTo
	}
	if body.ForwardTo != nil {
		z.ForwardTo = *body.ForwardTo
	}
	if code, msg := s.checkZoneTransferConfig(ctx, z.Type, z.Primaries, z.TSIGKeyID, z.AllowTransfer, z.NotifyTo, z.ForwardTo); code != 0 {
		return z, code, msg
	}
	// The canonical spelling, not whatever was sent — see canonicalAllowTransfer.
	allowTransfer, err := canonicalAllowTransfer(z.AllowTransfer)
	if err != nil {
		return z, http.StatusBadRequest, err.Error()
	}
	z.AllowTransfer = allowTransfer
	notifyTo, err := canonicalNotifyTo(z.NotifyTo)
	if err != nil {
		return z, http.StatusBadRequest, err.Error()
	}
	z.NotifyTo = notifyTo
	forwardTo, err := canonicalForwardTo(z.ForwardTo)
	if err != nil {
		return z, http.StatusBadRequest, err.Error()
	}
	z.ForwardTo = forwardTo
	return z, 0, ""
}

// zonePatchAttempts is how many times handleZonePatch will read, merge and write
// before giving up with a 409.
const zonePatchAttempts = 2

func (s *Server) handleZonePatch(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	body, ok := decodeOr400[zonePatch](w, r)
	if !ok {
		return
	}
	if body.Type != nil && *body.Type != zoneTypePrimary && *body.Type != zoneTypeSecondary && *body.Type != zoneTypeForwarder && *body.Type != zoneTypeStub {
		errJSON(w, http.StatusBadRequest, "only primary, secondary, forwarder and stub zones are supported")
		return
	}

	// Guard the read-modify-write with modified_at to avoid losing concurrent
	// changes.
	for attempt := 0; attempt < zonePatchAttempts; attempt++ {
		before, err := s.deps.Store.Zones().Zone(r.Context(), id)
		if err != nil {
			storeErr(w, err)
			return
		}
		// Built-in zones are read-only (RFC 6303).
		if before.Type == "internal" {
			errJSON(w, http.StatusConflict, "built-in zones cannot be changed")
			return
		}
		z, code, msg := s.mergeZonePatch(r.Context(), before, body)
		if code != 0 {
			errJSON(w, code, msg)
			return
		}
		// Advance modified_at even when two writes land in the same millisecond.
		z.ModifiedAt = time.Now().UnixMilli()
		if z.ModifiedAt <= before.ModifiedAt {
			z.ModifiedAt = before.ModifiedAt + 1
		}

		err = s.deps.Store.Zones().UpdateZoneIfUnchanged(r.Context(), z, before.ModifiedAt)
		if errors.Is(err, store.ErrStale) {
			continue
		}
		if err != nil {
			storeErrDup(w, err, "a zone with that name already exists")
			return
		}
		// Publish the zone change and its PTRs in one snapshot.
		s.syncZonePTRsAfterPatch(r.Context(), before, z)
		s.reloadZones(r)
		s.notifyZones()
		w.WriteHeader(http.StatusNoContent)
		return
	}
	errJSON(w, http.StatusConflict, "zone changed since it was read")
}

func (s *Server) handleZoneDelete(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	z, err := s.deps.Store.Zones().Zone(r.Context(), id)
	if err != nil {
		storeErr(w, err)
		return
	}
	// A built-in zone is seeded infrastructure (RFC 6303), not user content —
	// see internal/store/builtins.go. Reads are fine; writes are not.
	if z.Type == "internal" {
		errJSON(w, http.StatusConflict, "built-in zones cannot be changed")
		return
	}
	// Capture addresses before deletion so retireZonePTRs can remove their reverse
	// records.
	recs, err := s.deps.Store.Zones().Records(r.Context(), id)
	if err != nil {
		storeErr(w, err)
		return
	}
	// zone_records rows for this zone go with it — ON DELETE CASCADE in the
	// 0004 migration (zoneStore.DeleteZone), not application logic here.
	if err := s.deps.Store.Zones().DeleteZone(r.Context(), id); err != nil {
		storeErr(w, err)
		return
	}
	// The cascade stops at this zone's own rows.
	s.retireZonePTRs(r.Context(), recs, z.Name)
	s.reloadZones(r)
	s.notifyZones()
	w.WriteHeader(http.StatusNoContent)
}

// zoneRefreshResult is what a completed manual transfer reports back.
type zoneRefreshResult struct {
	Primary     string `json:"primary"`
	Serial      uint32 `json:"serial"`
	Records     int    `json:"records"`
	RefreshedAt int64  `json:"refreshed_at"`
	ExpiresAt   int64  `json:"expires_at"`
}

// handleZoneRefresh pulls one zone from its master now, whatever its schedule says,
// and answers only once that has finished.
func (s *Server) handleZoneRefresh(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	// Nil in a server built without the scheduler (every test server that has no
	// business opening TCP connections to a primary).
	if s.deps.ZoneRefresher == nil {
		errJSON(w, http.StatusServiceUnavailable, "zone transfers are not running")
		return
	}
	z, err := s.deps.Store.Zones().Zone(r.Context(), id)
	if err != nil {
		storeErr(w, err)
		return
	}
	// Only a zone with a master has anywhere to refresh from.
	if !pullsFromAMaster(z.Type) {
		errJSON(w, http.StatusBadRequest, "only secondary and stub zones pull from a master")
		return
	}
	res, err := s.deps.ZoneRefresher.Refresh(r.Context(), id)
	if err != nil {
		// The error is passed through verbatim.
		errJSON(w, http.StatusBadGateway, err.Error())
		return
	}
	// WithReload already publishes the new snapshot after a successful transfer.
	writeJSON(w, http.StatusOK, zoneRefreshResult{
		Primary:     res.Primary.String(),
		Serial:      res.Serial,
		Records:     res.Records,
		RefreshedAt: res.RefreshedAt,
		ExpiresAt:   res.ExpiresAt,
	})
}
