package api

import (
	"context"
	"encoding/json"
	"maps"
	"net/http"
	"slices"
)

const mcpSettingsKey = "instance.mcp"

func (s *Server) savedMCPConfig(ctx context.Context) (map[string]bool, error) {
	values := map[string]bool{"enabled": false, "allow_writes": false, "allow_logs": false, "allow_oauth": false}
	raw, ok, err := s.deps.Store.Settings().Get(ctx, mcpSettingsKey)
	if err != nil {
		return nil, err
	}
	if ok {
		var saved map[string]bool
		if err := json.Unmarshal([]byte(raw), &saved); err != nil {
			return nil, err
		}
		maps.Copy(values, saved)
	}
	return values, nil
}

func (s *Server) mcpConfig(ctx context.Context) (map[string]bool, error) {
	values, err := s.savedMCPConfig(ctx)
	if err != nil {
		return nil, err
	}
	maps.Copy(values, s.deps.MCPEnv)
	return values, nil
}

func (s *Server) mcpSettings(w http.ResponseWriter, r *http.Request) {
	values, err := s.mcpConfig(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	locked := slices.Sorted(maps.Keys(s.deps.MCPEnv))
	if locked == nil {
		locked = []string{}
	}
	_, ok := s.oidcRequest(r)
	var read, write, logs toolSet
	s.mcpReadTools(&read)
	s.mcpWriteTools(&write)
	s.mcpLogTools(&logs)
	writeJSON(w, 200, map[string]any{"values": values, "locked": locked,
		"oidc_ready": ok, "replica": s.peerURL() != "", "logging": s.logsAvailable(),
		"tools": map[string][]string{"read": read.names, "write": write.names, "logs": logs.names}})
}

func (s *Server) logsAvailable() bool {
	return s.deps.Logger != nil && (s.deps.Logger.Privacy() == "full" || s.deps.Logger.Privacy() == "anon")
}

func (s *Server) updateMCPSettings(w http.ResponseWriter, r *http.Request) {
	body, ok := decodeOr400[struct {
		localProof
		Values map[string]*bool `json:"values"`
	}](w, r)
	if !ok {
		return
	}
	if len(body.Values) == 0 {
		errJSON(w, 400, "no changes")
		return
	}
	for k, v := range body.Values {
		if _, locked := s.deps.MCPEnv[k]; locked || v == nil || (k != "enabled" && k != "allow_writes" && k != "allow_logs" && k != "allow_oauth") {
			errJSON(w, 400, "invalid or deployment-managed MCP setting")
			return
		}
	}
	if !s.confirmLocal(w, r, body.localProof) {
		return
	}
	s.localAuth.Lock()
	defer s.localAuth.Unlock()
	if !s.currentLocalSession(r) {
		errJSON(w, 401, "sign in again")
		return
	}
	values, err := s.savedMCPConfig(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	for key, v := range body.Values {
		values[key] = *v
	}
	raw, err := json.Marshal(values)
	if err == nil {
		err = s.deps.Store.Settings().SetInternal(r.Context(), mcpSettingsKey, string(raw))
	}
	if err != nil {
		storeErr(w, err)
		return
	}
	s.agentOAuth.invalidate()
	w.WriteHeader(204)
}
