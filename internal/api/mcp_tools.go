package api

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/aloks98/dnsaur/internal/store"
)

type mcpPage struct {
	Offset int `json:"offset,omitempty" jsonschema:"Number of matching rows to skip (default 0)"`
	Limit  int `json:"limit,omitempty" jsonschema:"Rows per page (default 50, maximum 100)"`
}

func (p *mcpPage) validate() error {
	if p.Offset < 0 || p.Limit < 0 || p.Limit > 100 {
		return errors.New("offset must be non-negative and limit at most 100")
	}
	if p.Limit == 0 {
		p.Limit = 50
	}
	return nil
}

func pageOf[T any](p mcpPage, rows []T) (any, error) {
	if err := p.validate(); err != nil {
		return nil, err
	}
	start := min(len(rows), p.Offset)
	end := min(len(rows), start+p.Limit)
	return map[string]any{"items": append([]T{}, rows[start:end]...), "total": len(rows), "offset": p.Offset}, nil
}

type mcpRecordList struct {
	mcpPage
	ZoneID int64  `json:"zone_id"`
	Name   string `json:"name,omitempty" jsonschema:"Exact relative owner name, e.g. www or @ for the apex"`
	Type   string `json:"type,omitempty" jsonschema:"DNS record type, e.g. A or AAAA"`
}

type mcpRuleList struct {
	mcpPage
	GroupID int64 `json:"group_id"`
}

type blockingTarget struct {
	Scope string `json:"scope" jsonschema:"One of global, group or client"`
	ID    int64  `json:"id,omitempty" jsonschema:"Required positive group or client ID for non-global scopes"`
}

func (t blockingTarget) target() (pauseReq, string, error) {
	switch {
	case t.Scope == "global" && t.ID == 0:
		return pauseReq{}, "", nil
	case t.Scope == "group" && t.ID > 0:
		return pauseReq{GroupID: t.ID}, fmt.Sprintf("?group_id=%d", t.ID), nil
	case t.Scope == "client" && t.ID > 0:
		return pauseReq{ClientID: t.ID}, fmt.Sprintf("?client_id=%d", t.ID), nil
	}
	return pauseReq{}, "", errors.New("use global without an ID, or group or client with a positive ID")
}

func (s *Server) mcpReadTools(srv *toolSet) {
	tool(srv, "get_status", "Check dnsaur version, DNS readiness, encrypted listeners and HA role.", true, func(c context.Context, _ struct{}) (any, error) {
		status := map[string]any{"version": s.deps.Version, "role": s.syncStatus().Role, "ready": false}
		if rs := s.deps.ResolverStatus; rs != nil {
			status["ready"] = rs.DNSListening() && s.deps.Store.Ping(c) == nil
			dot, doh := rs.Serving()
			status["dot_listening"] = dot.Listening
			status["doh_listening"] = doh.Listening
			status["upstream_downgraded"], _ = rs.UpstreamDowngrade()
		}
		return status, nil
	})
	tool(srv, "list_zones", "List DNS zone IDs, names, types and enabled state.", true, func(c context.Context, p mcpPage) (any, error) {
		zones, err := s.deps.Store.Zones().Zones(c)
		if err != nil {
			return nil, errors.New("cannot list zones")
		}
		rows := make([]map[string]any, 0, len(zones))
		for _, z := range zones {
			rows = append(rows, map[string]any{"id": z.ID, "name": z.Name, "type": z.Type, "enabled": z.Enabled, "serial": z.SOASerial})
		}
		return pageOf(p, rows)
	})
	tool(srv, "list_records", "List DNS records for one zone. Optionally filter by name and type.", true, func(c context.Context, in mcpRecordList) (any, error) {
		zones := s.deps.Store.Zones()
		if _, err := zones.Zone(c, in.ZoneID); err != nil {
			return nil, errors.New("cannot find zone")
		}
		rows, err := zones.Records(c, in.ZoneID)
		if err != nil {
			return nil, errors.New("cannot list records")
		}
		rows = slices.DeleteFunc(rows, func(r store.ZoneRecord) bool {
			return (in.Name != "" && !strings.EqualFold(in.Name, r.Name)) || (in.Type != "" && !strings.EqualFold(in.Type, r.Type))
		})
		return pageOf(in.mcpPage, rows)
	})
	tool(srv, "list_groups", "List filtering group IDs, names and enabled state.", true, func(c context.Context, p mcpPage) (any, error) {
		groups, err := s.deps.Store.Clients().Groups(c)
		if err != nil {
			return nil, errors.New("cannot list groups")
		}
		return pageOf(p, groups)
	})
	tool(srv, "list_rules", "List allow and block rules for one filtering group.", true, func(c context.Context, in mcpRuleList) (any, error) {
		groups, err := s.deps.Store.Clients().Groups(c)
		if err != nil || !slices.ContainsFunc(groups, func(g store.Group) bool { return g.ID == in.GroupID }) {
			return nil, errors.New("cannot find group")
		}
		rows, err := s.deps.Store.Filters().Rules(c, in.GroupID)
		if err != nil {
			return nil, errors.New("cannot list rules")
		}
		return pageOf(in.mcpPage, rows)
	})
	tool(srv, "get_blocking", "Get effective blocking pause. paused_until is Unix milliseconds, zero if active blocking.", true, func(c context.Context, in blockingTarget) (any, error) {
		_, query, err := in.target()
		if err != nil {
			return nil, err
		}
		return s.mcpAPI(c, "GET", "blocking"+query, nil)
	})
}

type mcpRecord struct {
	ZoneID int64 `json:"zone_id"`
	mcpRecordFields
}

type mcpRecordFields struct {
	Name    string  `json:"name" jsonschema:"Relative owner name, e.g. www or @ for the apex"`
	Type    string  `json:"type" jsonschema:"Record type, e.g. A, AAAA, CNAME or TXT"`
	TTL     uint32  `json:"ttl" jsonschema:"Time to live in seconds"`
	RData   string  `json:"rdata" jsonschema:"DNS presentation-format record data only"`
	Enabled *bool   `json:"enabled,omitempty" jsonschema:"Defaults to true on creation, unchanged on update"`
	Comment *string `json:"comment,omitempty" jsonschema:"Omit to preserve on update, send an empty string to clear"`
}

type mcpReplaceRecord struct {
	mcpRecord
	RecordID int64 `json:"record_id"`
}

type mcpDeleteRecord struct {
	ZoneID   int64 `json:"zone_id"`
	RecordID int64 `json:"record_id"`
}

type mcpRule struct {
	GroupID int64  `json:"group_id"`
	Action  string `json:"action" jsonschema:"allow or block"`
	Pattern string `json:"pattern" jsonschema:"Domain, wildcard domain or regular expression"`
	IsRegex bool   `json:"is_regex,omitempty"`
}

type mcpDeleteRule struct {
	RuleID int64 `json:"rule_id"`
}
type mcpPause struct {
	blockingTarget
	Minutes int `json:"minutes" jsonschema:"Duration in minutes from 1 to 1440"`
}

func (s *Server) mcpWriteTools(srv *toolSet) {
	tool(srv, "create_record", "Create one DNS record in a writable zone.", false, func(c context.Context, in mcpRecord) (any, error) {
		return s.mcpAPI(c, "POST", fmt.Sprintf("zones/%d/records", in.ZoneID), in.mcpRecordFields)
	})
	tool(srv, "update_record", "Update one DNS record. Omitted enabled and comment fields keep their existing values.", false, func(c context.Context, in mcpReplaceRecord) (any, error) {
		return s.mcpAPI(c, "PATCH", fmt.Sprintf("zones/%d/records/%d", in.ZoneID, in.RecordID), in.mcpRecordFields)
	})
	tool(srv, "delete_record", "Delete a single DNS record identified by zone and record ID.", false, func(c context.Context, in mcpDeleteRecord) (any, error) {
		return s.mcpAPI(c, "DELETE", fmt.Sprintf("zones/%d/records/%d", in.ZoneID, in.RecordID), nil)
	})
	tool(srv, "create_rule", "Add an allow or block rule to one filtering group.", false, func(c context.Context, in mcpRule) (any, error) {
		return s.mcpAPI(c, "POST", fmt.Sprintf("groups/%d/rules", in.GroupID), ruleCreate{Action: in.Action, Pattern: in.Pattern, IsRegex: in.IsRegex})
	})
	tool(srv, "delete_rule", "Remove one filtering rule by ID.", false, func(c context.Context, in mcpDeleteRule) (any, error) {
		return s.mcpAPI(c, "DELETE", fmt.Sprintf("filters/rules/%d", in.RuleID), nil)
	})
	tool(srv, "pause_blocking", "Temporarily pause blocking globally or for one group or client.", false, func(c context.Context, in mcpPause) (any, error) {
		body, _, err := in.target()
		if err != nil {
			return nil, err
		}
		body.Minutes = in.Minutes
		return s.mcpAPI(c, "POST", "blocking/pause", body)
	})
	tool(srv, "resume_blocking", "Clear the pause for exactly one scope. Inherited pauses can still apply.", false, func(c context.Context, in blockingTarget) (any, error) {
		_, query, err := in.target()
		if err != nil {
			return nil, err
		}
		return s.mcpAPI(c, "DELETE", "blocking/pause"+query, nil)
	})
}
