package api

import (
	"encoding/base64"
	"net/http"
	"strings"
	"time"

	"github.com/aloks98/dnsaur/internal/store"
	"github.com/miekg/dns"
)

func (s *Server) tsigKeysRoutes() {
	s.route("GET /api/v1/tsig-keys", s.requireAuth(s.handleTSIGKeysList))
	s.route("POST /api/v1/tsig-keys", s.requireAuth(s.managed(s.handleTSIGKeyCreate)))
	s.route("GET /api/v1/tsig-keys/{id}", s.requireAuth(s.handleTSIGKeyGet))
	s.route("PUT /api/v1/tsig-keys/{id}", s.requireAuth(s.managed(s.handleTSIGKeyUpdate)))
	s.route("DELETE /api/v1/tsig-keys/{id}", s.requireAuth(s.managed(s.handleTSIGKeyDelete)))
}

// tsigAlgorithms lists the algorithms miekg/dns can both sign and verify.
var tsigAlgorithms = map[string]bool{
	dns.HmacSHA1:   true,
	dns.HmacSHA224: true,
	dns.HmacSHA256: true,
	dns.HmacSHA384: true,
	dns.HmacSHA512: true,
}

// normalizeTSIGName canonicalizes the key's DNS owner name before storage.
func normalizeTSIGName(raw string) (string, bool) {
	name := strings.TrimSuffix(strings.TrimSpace(raw), ".")
	if !validDomainLabels(name, false) {
		return "", false
	}
	if _, ok := dns.IsDomainName(name); !ok {
		return "", false
	}
	return dns.CanonicalName(name), true
}

// tsigKeyWrite is the request body shared by create (POST) and replace
// (PUT): a TSIG key has no field that is optional or server-generated apart
// from id and created_at, so there is no separate partial-patch shape.
type tsigKeyWrite struct {
	Name      string `json:"name"`
	Algorithm string `json:"algorithm"`
	// Secret is base64, exactly as it would be pasted into a peer's config (BIND's
	// key{} clause, Technitium's zone transfer settings).
	Secret string `json:"secret"`
}

// validateTSIGKeyWrite normalises and validates body, shared by create and
// update. On success it returns the canonical name ready to store.
func validateTSIGKeyWrite(body tsigKeyWrite) (name string, code int, msg string, ok bool) {
	name, ok = normalizeTSIGName(body.Name)
	if !ok {
		return "", http.StatusBadRequest, "name must be a valid domain name", false
	}
	if !tsigAlgorithms[body.Algorithm] {
		return "", http.StatusBadRequest,
			"algorithm must be one of hmac-sha1., hmac-sha224., hmac-sha256., hmac-sha384., hmac-sha512.", false
	}
	if _, err := base64.StdEncoding.DecodeString(body.Secret); err != nil {
		return "", http.StatusBadRequest, "secret must be base64-encoded", false
	}
	return name, 0, "", true
}

// tsigKeyView is a TSIG key as a read answers with it.
type tsigKeyView struct {
	store.TSIGKey
	SecretRedacted bool `json:"secret_redacted"`
}

// tsigKeyFor renders one key for the caller behind r.
func tsigKeyFor(r *http.Request, k store.TSIGKey) tsigKeyView {
	if tokenFrom(r).Scope != "read" {
		return tsigKeyView{TSIGKey: k}
	}
	k.Secret = ""
	return tsigKeyView{TSIGKey: k, SecretRedacted: true}
}

func (s *Server) handleTSIGKeysList(w http.ResponseWriter, r *http.Request) {
	keys, err := s.deps.Store.TSIGKeys().List(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	out := make([]tsigKeyView, 0, len(keys))
	for _, k := range keys {
		out = append(out, tsigKeyFor(r, k))
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleTSIGKeyGet(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	k, found, err := s.deps.Store.TSIGKeys().Get(r.Context(), id)
	if err != nil {
		storeErr(w, err)
		return
	}
	if !found {
		errJSON(w, http.StatusNotFound, "not found")
		return
	}
	writeJSON(w, http.StatusOK, tsigKeyFor(r, k))
}

func (s *Server) handleTSIGKeyCreate(w http.ResponseWriter, r *http.Request) {
	body, ok := decodeOr400[tsigKeyWrite](w, r)
	if !ok {
		return
	}
	name, code, msg, ok := validateTSIGKeyWrite(body)
	if !ok {
		errJSON(w, code, msg)
		return
	}
	key := store.TSIGKey{
		Name:      name,
		Algorithm: body.Algorithm,
		Secret:    body.Secret,
		CreatedAt: time.Now().UnixMilli(),
	}
	id, err := s.deps.Store.TSIGKeys().Create(r.Context(), key)
	if err != nil {
		storeErrDup(w, err, "a TSIG key with that name already exists")
		return
	}
	key.ID = id
	created(w, resourceURL("tsig-keys", id), tsigKeyFor(r, key))
}

func (s *Server) handleTSIGKeyUpdate(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	body, ok := decodeOr400[tsigKeyWrite](w, r)
	if !ok {
		return
	}
	name, code, msg, ok := validateTSIGKeyWrite(body)
	if !ok {
		errJSON(w, code, msg)
		return
	}
	err := s.deps.Store.TSIGKeys().Update(r.Context(), store.TSIGKey{
		ID:        id,
		Name:      name,
		Algorithm: body.Algorithm,
		Secret:    body.Secret,
	})
	if err != nil {
		storeErrDup(w, err, "a TSIG key with that name already exists")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleTSIGKeyDelete(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	if err := s.deps.Store.TSIGKeys().Delete(r.Context(), id); err != nil {
		storeErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
