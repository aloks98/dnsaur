package api

import (
	"context"
	"log/slog"
	"net/http"
	"slices"
	"strconv"

	"github.com/aloks98/dnsaur/internal/clients"
	"github.com/aloks98/dnsaur/internal/store"
)

func (s *Server) clientsRoutes() {
	s.route("GET /api/v1/groups", s.requireAuth(s.handleGroupsList))
	s.route("POST /api/v1/groups", s.requireAuth(s.managed(s.handleGroupCreate)))
	s.route("PATCH /api/v1/groups/{id}", s.requireAuth(s.managed(s.handleGroupPatch)))
	s.route("DELETE /api/v1/groups/{id}", s.requireAuth(s.managed(s.handleGroupDelete)))
	s.route("GET /api/v1/clients", s.requireAuth(s.handleClientsList))
	s.route("POST /api/v1/clients", s.requireAuth(s.managed(s.handleClientCreate)))
	s.route("PUT /api/v1/clients/{id}", s.requireAuth(s.managed(s.handleClientPut)))
	s.route("DELETE /api/v1/clients/{id}", s.requireAuth(s.managed(s.handleClientDelete)))
}

func pathID(r *http.Request) (int64, bool) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	return id, err == nil && id > 0
}

// reloadClients is called after successful mutations; failures are logged, never
// surfaced — the write already committed.
func (s *Server) reloadClients(r *http.Request) {
	if err := s.deps.Reloader.ReloadClients(context.WithoutCancel(r.Context())); err != nil {
		slog.Error("client reload after api write failed", "err", err)
	}
}

func (s *Server) handleGroupsList(w http.ResponseWriter, r *http.Request) {
	gs, err := s.deps.Store.Clients().Groups(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, gs)
}

type groupCreate struct {
	Name string `json:"name"`
	// Enabled is a pointer so "not sent" is distinguishable from "false".
	Enabled *bool `json:"enabled"`
	// ListIDs, when present, is the exact set to assign — including an empty array,
	// which means "no lists".
	ListIDs []int64 `json:"list_ids"`
}

func (s *Server) handleGroupCreate(w http.ResponseWriter, r *http.Request) {
	body, ok := decodeOr400[groupCreate](w, r)
	if !ok {
		return
	}
	if body.Name == "" {
		errJSON(w, http.StatusBadRequest, "name required")
		return
	}

	// The lists are resolved and checked *before* the group exists.
	lists, err := s.deps.Store.Filters().Lists(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	known := make(map[int64]bool, len(lists))
	for _, l := range lists {
		known[l.ID] = true
	}
	listIDs := body.ListIDs
	if listIDs == nil {
		for _, l := range lists {
			listIDs = append(listIDs, l.ID)
		}
	}
	for _, lid := range listIDs {
		if !known[lid] {
			errJSON(w, http.StatusBadRequest,
				"list_ids names list "+strconv.FormatInt(lid, 10)+", which does not exist")
			return
		}
	}

	id, err := s.deps.Store.Clients().AddGroup(r.Context(), body.Name)
	if err != nil {
		storeErrDup(w, err, "a group with that name already exists")
		return
	}
	// Apply group assignments after the insert supplies an ID.
	enabled := body.Enabled == nil || *body.Enabled
	if !enabled {
		if err := s.deps.Store.Clients().SetGroupEnabled(r.Context(), id, false); err != nil {
			storeErr(w, err)
			return
		}
	}
	if len(listIDs) > 0 {
		if err := s.deps.Store.Filters().ReplaceGroupLists(r.Context(), id, listIDs); err != nil {
			storeErr(w, err)
			return
		}
	}
	s.reloadClients(r)
	s.refreshFilters(r)
	created(w, resourceURL("groups", id), store.Group{ID: id, Name: body.Name, Enabled: enabled})
}

type groupPatch struct {
	Name    *string `json:"name"`
	Enabled *bool   `json:"enabled"`
}

func (s *Server) handleGroupPatch(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	body, ok := decodeOr400[groupPatch](w, r)
	if !ok {
		return
	}
	if body.Name != nil && *body.Name == "" {
		errJSON(w, http.StatusBadRequest, "name cannot be empty")
		return
	}
	if body.Name != nil {
		if err := s.deps.Store.Clients().RenameGroup(r.Context(), id, *body.Name); err != nil {
			storeErrDup(w, err, "a group with that name already exists")
			return
		}
	}
	if body.Enabled != nil {
		if err := s.deps.Store.Clients().SetGroupEnabled(r.Context(), id, *body.Enabled); err != nil {
			storeErr(w, err)
			return
		}
	}
	s.reloadClients(r)
	// A disabled group is one the refresher compiles no ruleset for, so
	// "enabled" only takes effect here.
	s.refreshFilters(r)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleGroupDelete(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	if err := s.deps.Store.Clients().DeleteGroup(r.Context(), id); err != nil {
		storeErr(w, err)
		return
	}
	s.reloadClients(r)
	// The ruleset the deleted group owned goes with it, rather than staying
	// in the engine under an id nothing resolves to any more.
	s.refreshFilters(r)
	w.WriteHeader(http.StatusNoContent)
}

// handleClientsList answers every client, optionally narrowed to one group's by
// ?group_id=.
func (s *Server) handleClientsList(w http.ResponseWriter, r *http.Request) {
	groupID, byGroup, err := qID(r, "group_id")
	if err != nil {
		errJSON(w, http.StatusBadRequest, err.Error())
		return
	}
	cs, err := s.deps.Store.Clients().Clients(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	if byGroup {
		cs = slices.DeleteFunc(cs, func(c store.Client) bool { return c.GroupID != groupID })
	}
	writeJSON(w, http.StatusOK, cs)
}

// badMatcher is what both write paths answer with.
const badMatcher = "matcher must be an IP or CIDR without an interface zone, or mac:<hardware address>, and group_id set"

// missingGroupMsg flags an invalid group_id in the request body (400).
const missingGroupMsg = "group_id does not name an existing group"

func (s *Server) handleClientCreate(w http.ResponseWriter, r *http.Request) {
	body, ok := decodeOr400[store.Client](w, r)
	if !ok {
		return
	}
	if body.GroupID <= 0 {
		errJSON(w, http.StatusBadRequest, badMatcher)
		return
	}
	m, ok := clients.NormalizeMatcher(body.Matcher)
	if !ok {
		errJSON(w, http.StatusBadRequest, badMatcher)
		return
	}
	body.Matcher = m
	id, err := s.deps.Store.Clients().AddClient(r.Context(), body)
	if err != nil {
		storeErrDupRef(w, err, "another client already matches "+body.Matcher, missingGroupMsg)
		return
	}
	s.reloadClients(r)
	body.ID = id
	created(w, resourceURL("clients", id), body)
}

func (s *Server) handleClientPut(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	body, ok := decodeOr400[store.Client](w, r)
	if !ok {
		return
	}
	if body.GroupID <= 0 {
		errJSON(w, http.StatusBadRequest, badMatcher)
		return
	}
	m, ok := clients.NormalizeMatcher(body.Matcher)
	if !ok {
		errJSON(w, http.StatusBadRequest, badMatcher)
		return
	}
	body.Matcher = m
	body.ID = id
	if err := s.deps.Store.Clients().UpdateClient(r.Context(), body); err != nil {
		storeErrDupRef(w, err, "another client already matches "+body.Matcher, missingGroupMsg)
		return
	}
	s.reloadClients(r)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleClientDelete(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	if err := s.deps.Store.Clients().DeleteClient(r.Context(), id); err != nil {
		storeErr(w, err)
		return
	}
	s.reloadClients(r)
	w.WriteHeader(http.StatusNoContent)
}
