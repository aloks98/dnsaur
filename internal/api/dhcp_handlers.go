package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"time"

	"github.com/aloks98/dnsaur/internal/dhcp"
	"github.com/aloks98/dnsaur/internal/store"
)

func (s *Server) dhcpRoutes() {
	s.route("GET /api/v1/dhcp/scopes", s.requireAuth(s.dhcpEnabled(s.handleDHCPScopes)))
	s.route("POST /api/v1/dhcp/scopes", s.requireAuth(s.managed(s.dhcpEnabled(s.handleDHCPScopeCreate))))
	s.route("PATCH /api/v1/dhcp/scopes/{id}", s.requireAuth(s.managed(s.dhcpEnabled(s.handleDHCPScopePatch))))
	s.route("DELETE /api/v1/dhcp/scopes/{id}", s.requireAuth(s.managed(s.dhcpEnabled(s.handleDHCPScopeDelete))))
	s.route("GET /api/v1/dhcp/classes", s.requireAuth(s.dhcpEnabled(s.handleDHCPClasses)))
	s.route("POST /api/v1/dhcp/classes", s.requireAuth(s.managed(s.dhcpEnabled(s.handleDHCPClassCreate))))
	s.route("GET /api/v1/dhcp/classes/{id}", s.requireAuth(s.dhcpEnabled(s.handleDHCPClass)))
	s.route("PATCH /api/v1/dhcp/classes/{id}", s.requireAuth(s.managed(s.dhcpEnabled(s.handleDHCPClassPatch))))
	s.route("DELETE /api/v1/dhcp/classes/{id}", s.requireAuth(s.managed(s.dhcpEnabled(s.handleDHCPClassDelete))))
	s.route("GET /api/v1/dhcp/reservations", s.requireAuth(s.dhcpEnabled(s.handleDHCPReservations)))
	s.route("POST /api/v1/dhcp/reservations", s.requireAuth(s.managed(s.dhcpEnabled(s.handleDHCPReservationCreate))))
	s.route("PATCH /api/v1/dhcp/reservations/{id}", s.requireAuth(s.managed(s.dhcpEnabled(s.handleDHCPReservationPatch))))
	s.route("DELETE /api/v1/dhcp/reservations/{id}", s.requireAuth(s.managed(s.dhcpEnabled(s.handleDHCPReservationDelete))))
	s.route("GET /api/v1/dhcp/leases", s.requireAuth(s.dhcpEnabled(s.handleDHCPLeases)))
	// Not managed: a lease belongs to the engine rather than to the
	// configuration, and HA propagates the release. A replica's
	// Release button stays live.
	s.route("DELETE /api/v1/dhcp/leases/{ip}", s.requireAuth(s.dhcpEnabled(s.handleDHCPLeaseDelete)))
	s.route("POST /api/v1/dhcp/leases/{ip}/reserve", s.requireAuth(s.managed(s.dhcpEnabled(s.handleDHCPLeaseReserve))))
	// The one /dhcp route that answers on a box with no engine: "is DHCP
	// running here" is exactly what it is for.
	s.route("GET /api/v1/dhcp/status", s.requireAuth(s.handleDHCPStatus))
	s.route("POST /api/v1/dhcp/apply", s.requireAuth(s.managed(s.dhcpEnabled(s.handleDHCPApply))))
}

// dhcpEnabled rejects DHCP operations when no Kea socket is configured. Status
// remains available.
func (s *Server) dhcpEnabled(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.deps.DHCP == nil {
			errJSON(w, http.StatusNotFound, "dhcp is not enabled")
			return
		}
		h(w, r)
	}
}

// dhcpApplyTimeout bounds the engine update after a configuration write.
const dhcpApplyTimeout = 10 * time.Second

// applyDHCP sends committed configuration to Kea. A rejected update leaves the
// previous engine configuration running.
func (s *Server) applyDHCP(r *http.Request) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), dhcpApplyTimeout)
	defer cancel()
	if err := s.deps.DHCP.Apply(ctx); err != nil {
		slog.Warn("applying the dhcp configuration after an api write failed", "err", err)
	}
}

// dhcpScopes reads every scope, which is what both the list and the overlap
// rule need: ValidateScope is a claim about a set of rows.
func (s *Server) dhcpScopes(w http.ResponseWriter, r *http.Request) ([]store.Scope, bool) {
	all, err := s.deps.Store.DHCP().Scopes(r.Context())
	if err != nil {
		storeErr(w, err)
		return nil, false
	}
	return all, true
}

// dhcpClasses reads every class: a pool's class_id has to name one, and a
// class's name is unique among them.
func (s *Server) dhcpClasses(w http.ResponseWriter, r *http.Request) ([]store.Class, bool) {
	all, err := s.deps.Store.DHCP().Classes(r.Context())
	if err != nil {
		storeErr(w, err)
		return nil, false
	}
	return all, true
}

func (s *Server) dhcpReservations(w http.ResponseWriter, r *http.Request) ([]store.Reservation, bool) {
	all, err := s.deps.Store.DHCP().Reservations(r.Context())
	if err != nil {
		storeErr(w, err)
		return nil, false
	}
	return all, true
}

func (s *Server) handleDHCPScopes(w http.ResponseWriter, r *http.Request) {
	all, ok := s.dhcpScopes(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, all)
}

func (s *Server) handleDHCPReservations(w http.ResponseWriter, r *http.Request) {
	all, ok := s.dhcpReservations(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, all)
}

// dhcpInvalid answers a validator's refusal.
func dhcpInvalid(w http.ResponseWriter, err error) {
	var unknown *store.UnknownClassError
	switch {
	case errors.Is(err, store.ErrDuplicate):
		errJSON(w, http.StatusConflict, err.Error())
	case errors.As(err, &unknown):
		errJSON(w, http.StatusUnprocessableEntity, unknown.Error())
	default:
		errJSON(w, http.StatusBadRequest, err.Error())
	}
}

// scopeWriteErr answers a failed AddScope or UpdateScope: a class deleted between
// the validation and the write is the validator's refusal, late.
func scopeWriteErr(w http.ResponseWriter, err error) {
	var unknown *store.UnknownClassError
	if errors.As(err, &unknown) {
		errJSON(w, http.StatusUnprocessableEntity, unknown.Error())
		return
	}
	storeErrDup(w, err, "a scope with that name already exists")
}

// bodyKeys is the top-level keys of a body, or nil for one that is not an
// object — which the strict decode after it then refuses.
func bodyKeys(raw []byte) map[string]json.RawMessage {
	var keys map[string]json.RawMessage
	_ = json.Unmarshal(raw, &keys)
	return keys
}

// dropLists nils every list the body names, so the merge replaces it whole.
// encoding/json decodes an array into the existing slice's elements in
// place: a body's one pool without class_id, laid over a stored pool that
// had one, would otherwise keep the class — the open range silently
// becoming the class's.
func dropLists(keys map[string]json.RawMessage, lists map[string]func()) {
	for k, clear := range lists {
		if _, ok := keys[k]; ok {
			clear()
		}
	}
}

// oldPoolKeys refuses round one's pool_start and pool_end by name.
func oldPoolKeys(w http.ResponseWriter, keys map[string]json.RawMessage) bool {
	_, start := keys["pool_start"]
	_, end := keys["pool_end"]
	if start || end {
		errJSON(w, http.StatusUnprocessableEntity, "pools replaces pool_start and pool_end")
		return true
	}
	return false
}

// scopeWire is store.Scope without its UnmarshalJSON.
type scopeWire store.Scope

// decodeScope rejects unknown fields using scopeWire before decoding into the
// store's Scope type.
func decodeScope(w http.ResponseWriter, r *http.Request) (store.Scope, bool) {
	raw, ok := readBody(w, r)
	if !ok || oldPoolKeys(w, bodyKeys(raw)) {
		return store.Scope{}, false
	}
	var strict scopeWire
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&strict); err != nil {
		errJSON(w, http.StatusBadRequest, "invalid json")
		return store.Scope{}, false
	}
	var sc store.Scope
	if err := json.Unmarshal(raw, &sc); err != nil {
		errJSON(w, http.StatusBadRequest, "invalid json")
		return store.Scope{}, false
	}
	return sc, true
}

// readBody is the body as bytes, for the two handlers that decode it twice.
// The same megabyte cap decode() applies.
func readBody(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		errJSON(w, http.StatusBadRequest, "invalid json")
		return nil, false
	}
	return raw, true
}

func (s *Server) handleDHCPScopeCreate(w http.ResponseWriter, r *http.Request) {
	sc, ok := decodeScope(w, r)
	if !ok {
		return
	}
	others, ok := s.dhcpScopes(w, r)
	if !ok {
		return
	}
	classes, ok := s.dhcpClasses(w, r)
	if !ok {
		return
	}
	sc.ID = 0
	if err := store.ValidateScope(sc, others, classes); err != nil {
		dhcpInvalid(w, err)
		return
	}
	now := time.Now().UnixMilli()
	sc.CreatedAt, sc.ModifiedAt = now, now
	saved, err := s.deps.Store.DHCP().AddScope(r.Context(), sc)
	if err != nil {
		scopeWriteErr(w, err)
		return
	}
	s.applyDHCP(r)
	created(w, resourceURL("dhcp/scopes", saved.ID), saved)
}

// patchScope merges the request body onto the scope as it is stored, so a body
// naming one field leaves the other eighteen alone.
func patchScope(w http.ResponseWriter, r *http.Request, cur store.Scope) (store.Scope, bool) {
	raw, ok := readBody(w, r)
	if !ok {
		return cur, false
	}
	keys := bodyKeys(raw)
	if oldPoolKeys(w, keys) {
		return cur, false
	}
	merged := scopeWire(cur)
	dropLists(keys, map[string]func(){
		"pools":         func() { merged.Pools = nil },
		"options":       func() { merged.Options = nil },
		"static_routes": func() { merged.StaticRoutes = nil },
	})
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&merged); err != nil {
		errJSON(w, http.StatusBadRequest, "invalid json")
		return cur, false
	}
	return store.Scope(merged), true
}

func (s *Server) handleDHCPScopePatch(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	cur, err := s.deps.Store.DHCP().Scope(r.Context(), id)
	if err != nil {
		storeErr(w, err)
		return
	}
	sc, ok := patchScope(w, r, cur)
	if !ok {
		return
	}
	// The URL names the row, not the body: an id in the body would move the
	// edit to another scope, and created_at is not the caller's to rewrite.
	sc.ID, sc.CreatedAt = cur.ID, cur.CreatedAt
	others, ok := s.dhcpScopes(w, r)
	if !ok {
		return
	}
	classes, ok := s.dhcpClasses(w, r)
	if !ok {
		return
	}
	if err := store.ValidateScope(sc, others, classes); err != nil {
		dhcpInvalid(w, err)
		return
	}
	// Renumbering a scope, or moving its gateway, can strand the reservations inside
	// it: each one was checked against the subnet this edit is replacing.
	if strings.TrimSpace(sc.CIDR) != cur.CIDR || strings.TrimSpace(sc.Gateway) != cur.Gateway {
		all, ok := s.dhcpReservations(w, r)
		if !ok {
			return
		}
		for _, res := range all {
			if res.ScopeID != id {
				continue
			}
			if err := store.ValidateReservation(res, sc, all); err != nil {
				errJSON(w, http.StatusBadRequest, "reservation "+res.IP+" ("+res.MAC+") would be stranded: "+err.Error())
				return
			}
		}
	}
	sc.ModifiedAt = time.Now().UnixMilli()
	if err := s.deps.Store.DHCP().UpdateScope(r.Context(), sc); err != nil {
		scopeWriteErr(w, err)
		return
	}
	s.applyDHCP(r)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleDHCPScopeDelete(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	if err := s.deps.Store.DHCP().DeleteScope(r.Context(), id); err != nil {
		storeErr(w, err)
		return
	}
	s.applyDHCP(r)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleDHCPClasses(w http.ResponseWriter, r *http.Request) {
	all, ok := s.dhcpClasses(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, all)
}

func (s *Server) handleDHCPClass(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	c, err := s.deps.Store.DHCP().Class(r.Context(), id)
	if err != nil {
		storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, c)
}

// A class body decodes strictly through decode: store.Class has no
// UnmarshalJSON of its own, so DisallowUnknownFields sees every key, the
// embedded options' included.
func (s *Server) handleDHCPClassCreate(w http.ResponseWriter, r *http.Request) {
	c, ok := decodeOr400[store.Class](w, r)
	if !ok {
		return
	}
	others, ok := s.dhcpClasses(w, r)
	if !ok {
		return
	}
	c.ID = 0
	if err := store.ValidateClass(c, others); err != nil {
		dhcpInvalid(w, err)
		return
	}
	now := time.Now().UnixMilli()
	c.CreatedAt, c.ModifiedAt = now, now
	id, err := s.deps.Store.DHCP().AddClass(r.Context(), c)
	if err != nil {
		storeErrDup(w, err, "a class with that name already exists")
		return
	}
	// Read back rather than echo the body: the store trims the name and
	// lower-cases mac: matchers, and the 201 is the row a GET would return.
	if c, err = s.deps.Store.DHCP().Class(r.Context(), id); err != nil {
		storeErr(w, err)
		return
	}
	s.applyDHCP(r)
	created(w, resourceURL("dhcp/classes", id), c)
}

// patchClass merges the body onto the stored class, strictly, with every
// list the body names replaced whole rather than element by element.
func patchClass(w http.ResponseWriter, r *http.Request, cur store.Class) (store.Class, bool) {
	raw, ok := readBody(w, r)
	if !ok {
		return cur, false
	}
	c := cur
	dropLists(bodyKeys(raw), map[string]func(){
		"matchers":      func() { c.Matchers = nil },
		"options":       func() { c.Options = nil },
		"static_routes": func() { c.StaticRoutes = nil },
	})
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&c); err != nil {
		errJSON(w, http.StatusBadRequest, "invalid json")
		return cur, false
	}
	return c, true
}

// handleDHCPClassPatch merges the body onto the stored class, as a scope's
// patch does; matchers, like every list, are replaced whole.
func (s *Server) handleDHCPClassPatch(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	cur, err := s.deps.Store.DHCP().Class(r.Context(), id)
	if err != nil {
		storeErr(w, err)
		return
	}
	c, ok := patchClass(w, r, cur)
	if !ok {
		return
	}
	c.ID, c.CreatedAt = cur.ID, cur.CreatedAt
	others, ok := s.dhcpClasses(w, r)
	if !ok {
		return
	}
	if err := store.ValidateClass(c, others); err != nil {
		dhcpInvalid(w, err)
		return
	}
	c.ModifiedAt = time.Now().UnixMilli()
	if err := s.deps.Store.DHCP().UpdateClass(r.Context(), c); err != nil {
		storeErrDup(w, err, "a class with that name already exists")
		return
	}
	s.applyDHCP(r)
	w.WriteHeader(http.StatusNoContent)
}

// handleDHCPClassDelete answers 409 in the store's own words while a pool
// names the class: deleting it would turn that pool into one serving
// anyone.
func (s *Server) handleDHCPClassDelete(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	if err := s.deps.Store.DHCP().DeleteClass(r.Context(), id); err != nil {
		if errors.Is(err, store.ErrClassInUse) {
			errJSON(w, http.StatusConflict, err.Error())
			return
		}
		storeErr(w, err)
		return
	}
	s.applyDHCP(r)
	w.WriteHeader(http.StatusNoContent)
}

// dhcpScopeFor reads the parent of a reservation.
func (s *Server) dhcpScopeFor(w http.ResponseWriter, r *http.Request, scopeID int64) (store.Scope, bool) {
	sc, err := s.deps.Store.DHCP().Scope(r.Context(), scopeID)
	if err != nil {
		storeErr(w, err)
		return store.Scope{}, false
	}
	return sc, true
}

func (s *Server) handleDHCPReservationCreate(w http.ResponseWriter, r *http.Request) {
	res, ok := decodeOr400[store.Reservation](w, r)
	if !ok {
		return
	}
	res.ID = 0
	sc, ok := s.dhcpScopeFor(w, r, res.ScopeID)
	if !ok {
		return
	}
	others, ok := s.dhcpReservations(w, r)
	if !ok {
		return
	}
	if err := store.ValidateReservation(res, sc, others); err != nil {
		dhcpInvalid(w, err)
		return
	}
	id, ok := s.addReservation(w, r, res)
	if !ok {
		return
	}
	res.ID = id
	s.applyDHCP(r)
	created(w, resourceURL("dhcp/reservations", id), res)
}

// addReservation stores one row, canonicalising nothing: the store does
// that (normaliseReservation), which is what makes the two unique indexes
// mean "this NIC" and "this address".
func (s *Server) addReservation(w http.ResponseWriter, r *http.Request, res store.Reservation) (int64, bool) {
	now := time.Now().UnixMilli()
	res.CreatedAt, res.ModifiedAt = now, now
	id, err := s.deps.Store.DHCP().AddReservation(r.Context(), res)
	if err != nil {
		storeErrDupRef(w, err, "that mac or address is already reserved in this scope", "scope_id names no scope")
		return 0, false
	}
	return id, true
}

func (s *Server) handleDHCPReservationPatch(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	all, ok := s.dhcpReservations(w, r)
	if !ok {
		return
	}
	i := slices.IndexFunc(all, func(res store.Reservation) bool { return res.ID == id })
	if i < 0 {
		errJSON(w, http.StatusNotFound, "not found")
		return
	}
	cur := all[i]
	res := cur
	if !decodeInto(w, r, &res) {
		return
	}
	// A reservation does not change scope: the store refuses to move
	// scope_id (UpdateReservation), and an address validated against one
	// subnet must not be carried into another.
	res.ID, res.ScopeID, res.CreatedAt = cur.ID, cur.ScopeID, cur.CreatedAt
	sc, ok := s.dhcpScopeFor(w, r, res.ScopeID)
	if !ok {
		return
	}
	if err := store.ValidateReservation(res, sc, all); err != nil {
		dhcpInvalid(w, err)
		return
	}
	res.ModifiedAt = time.Now().UnixMilli()
	if err := s.deps.Store.DHCP().UpdateReservation(r.Context(), res); err != nil {
		storeErrDup(w, err, "that mac or address is already reserved in this scope")
		return
	}
	s.applyDHCP(r)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleDHCPReservationDelete(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	if err := s.deps.Store.DHCP().DeleteReservation(r.Context(), id); err != nil {
		storeErr(w, err)
		return
	}
	s.applyDHCP(r)
	w.WriteHeader(http.StatusNoContent)
}

type leaseRow struct {
	ScopeID   int64  `json:"scope_id"`
	IP        string `json:"ip"`
	MAC       string `json:"mac"`
	Hostname  string `json:"hostname"`
	ExpiresAt int64  `json:"expires_at"`
	Reserved  bool   `json:"reserved"`
}

func (s *Server) handleDHCPLeases(w http.ResponseWriter, r *http.Request) {
	entries := s.deps.DHCP.Table().All()
	// By address, which is the order the page shows them in and the only
	// one that is stable across polls: the engine pages its lease database
	// in whatever order it holds it.
	slices.SortFunc(entries, func(a, b dhcp.LeaseEntry) int { return a.IP.Compare(b.IP) })
	rows := make([]leaseRow, 0, len(entries))
	for _, e := range entries {
		row := leaseRow{
			ScopeID: e.ScopeID, IP: e.IP.String(), MAC: e.MAC,
			Hostname: e.Hostname, Reserved: e.Reserved,
		}
		if !e.ExpiresAt.IsZero() {
			row.ExpiresAt = e.ExpiresAt.UnixMilli()
		}
		rows = append(rows, row)
	}
	writeJSON(w, http.StatusOK, rows)
}

// leaseAddr is the address in the URL of the two lease routes.
func leaseAddr(w http.ResponseWriter, r *http.Request) (netip.Addr, bool) {
	ip, err := netip.ParseAddr(r.PathValue("ip"))
	if err != nil {
		errJSON(w, http.StatusBadRequest, "not an ip address")
		return netip.Addr{}, false
	}
	return ip.Unmap(), true
}

func (s *Server) handleDHCPLeaseDelete(w http.ResponseWriter, r *http.Request) {
	ip, ok := leaseAddr(w, r)
	if !ok {
		return
	}
	err := s.deps.DHCP.Release(r.Context(), ip)
	var rejected *dhcp.RejectedError
	switch {
	case errors.Is(err, dhcp.ErrUnreachable):
		errJSON(w, http.StatusServiceUnavailable, "the dhcp engine is unreachable")
	case errors.As(err, &rejected):
		errJSON(w, http.StatusNotFound, rejected.Text)
	case err != nil:
		errJSON(w, http.StatusServiceUnavailable, err.Error())
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

func (s *Server) handleDHCPLeaseReserve(w http.ResponseWriter, r *http.Request) {
	ip, ok := leaseAddr(w, r)
	if !ok {
		return
	}
	e, held := s.deps.DHCP.Table().ByIP(ip)
	if !held {
		errJSON(w, http.StatusNotFound, "no lease holds that address")
		return
	}
	sc, ok := s.dhcpScopeFor(w, r, e.ScopeID)
	if !ok {
		return
	}
	others, ok := s.dhcpReservations(w, r)
	if !ok {
		return
	}
	res := store.Reservation{
		ScopeID: sc.ID, MAC: e.MAC, IP: e.IP.String(),
		// The client's own name, sanitised the way the DNS stage sanitises
		// it: what a reservation may hold is an RFC 1123 label, and a
		// device that called itself "Anna's iPad" would otherwise make this
		// button answer 400 with a complaint about a name nobody typed.
		Hostname: dhcp.SanitizeLabel(e.Hostname),
	}
	if err := store.ValidateReservation(res, sc, others); err != nil {
		dhcpInvalid(w, err)
		return
	}
	id, ok := s.addReservation(w, r, res)
	if !ok {
		return
	}
	res.ID = id
	s.applyDHCP(r)
	created(w, resourceURL("dhcp/reservations", id), res)
}

// dhcpStatusView reports only enabled=false when no DHCP engine is configured.
type dhcpStatusView struct {
	Enabled         bool             `json:"enabled"`
	Engine          string           `json:"engine,omitempty"`
	EngineVersion   string           `json:"engine_version,omitempty"`
	Message         string           `json:"message,omitempty"`
	TableAgeSeconds int64            `json:"table_age_seconds"`
	HA              *dhcpHAView      `json:"ha,omitempty"`
	Scopes          []dhcpScopeUsage `json:"scopes"`
}

// dhcpHAView is what status-get reports about the pair, and nil on a
// single box — which is a different fact from a pair that is not talking.
type dhcpHAView struct {
	Mode       string `json:"mode"`
	LocalState string `json:"local_state"`
	// Peer is what the partner calls itself, as the engine that is talking to it
	// reports the name — the "<peer>" in the Scopes page's "Engine 2.6.3 ·
	// hot-standby with <peer> · hot-standby".
	Peer                     string `json:"peer,omitempty"`
	RemoteState              string `json:"remote_state"`
	CommunicationInterrupted bool   `json:"communication_interrupted"`
	UnackedClients           int    `json:"unacked_clients"`
}

// dhcpScopeUsage is how full one scope's pool is. leased may exceed
// pool_size after a pool is shrunk: the engine keeps the leases it has
// already handed out until they expire.
type dhcpScopeUsage struct {
	ID       int64 `json:"id"`
	PoolSize int   `json:"pool_size"`
	Leased   int   `json:"leased"`
}

// dhcpStatus is the whole of what this instance knows about its engine, and
// the only DHCP answer a box with no engine gives.
func (s *Server) dhcpStatus() dhcpStatusView {
	out := dhcpStatusView{Scopes: []dhcpScopeUsage{}}
	if s.deps.DHCP == nil {
		return out
	}
	st := s.deps.DHCP.Status()
	out.Enabled = st.Enabled
	out.Engine, out.EngineVersion, out.Message = st.Engine, st.EngineVersion, st.Message
	out.TableAgeSeconds = st.TableAgeSeconds
	if st.HA != nil {
		out.HA = &dhcpHAView{
			Mode: st.HA.Mode, LocalState: st.HA.LocalState,
			Peer: st.HA.RemoteName, RemoteState: st.HA.RemoteState,
			CommunicationInterrupted: st.HA.CommunicationInterrupted,
			UnackedClients:           st.HA.UnackedClients,
		}
	}
	for _, u := range st.Scopes {
		out.Scopes = append(out.Scopes, dhcpScopeUsage{ID: u.ID, PoolSize: u.PoolSize, Leased: u.Leased})
	}
	return out
}

func (s *Server) handleDHCPStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.dhcpStatus())
}

// handleDHCPApply retries a rejected configuration after the operator fixes the
// engine.
func (s *Server) handleDHCPApply(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), dhcpApplyTimeout)
	defer cancel()
	if err := s.deps.DHCP.Apply(ctx); err != nil {
		slog.Warn("re-applying the dhcp configuration failed", "err", err)
	}
	writeJSON(w, http.StatusOK, s.dhcpStatus())
}
