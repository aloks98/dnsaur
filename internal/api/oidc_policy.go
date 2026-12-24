package api

import (
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/aloks98/dnsaur/internal/auth"
	"github.com/coreos/go-oidc/v3/oidc"
)

func (c oidcConfig) policy() string {
	raw, _ := json.Marshal(c)
	return auth.HashToken(string(raw))
}

func (c oidcConfig) scopes(supported []string) []string {
	return c.loginScopes(supported == nil || slices.Contains(supported, "profile"))
}

func (c oidcConfig) loginScopes(includeProfile bool) []string {
	out := []string{oidc.ScopeOpenID}
	if includeProfile {
		out = append(out, "profile")
	}
	if c["allowed_emails"] != "" || c["admin_emails"] != "" {
		out = append(out, "email")
	}
	for _, scope := range strings.Fields(strings.ReplaceAll(c["scopes"], ",", " ")) {
		if !slices.Contains(out, scope) {
			out = append(out, scope)
		}
	}
	return out
}

func (c oidcConfig) list(key string) []string {
	var out []string
	for item := range strings.SplitSeq(c[key], ",") {
		if v := strings.TrimSpace(item); v != "" {
			out = append(out, v)
		}
	}
	return out
}

func (c oidcConfig) hasRules(prefix string) bool {
	return len(c.list(prefix+"groups"))+len(c.list(prefix+"emails"))+len(c.list(prefix+"subjects")) > 0
}

type oidcIdentity struct {
	subject, email, displayName string
	groups                      []string
	authTime                    int64
}

func (i oidcIdentity) recent(now time.Time) bool {
	age := now.Sub(time.Unix(i.authTime, 0))
	return i.authTime > 0 && age >= 0 && age < 10*time.Minute
}

func (c oidcConfig) identity(id *oidc.IDToken) oidcIdentity {
	var claims struct {
		Email    string `json:"email"`
		Verified bool   `json:"email_verified"`
		AuthTime int64  `json:"auth_time"`
	}
	var raw map[string]json.RawMessage
	if id.Claims(&claims) != nil || id.Claims(&raw) != nil {
		return oidcIdentity{}
	}
	key := strings.TrimSpace(c["groups_claim"])
	if key == "" {
		key = "groups"
	}
	var groups []string
	if data, ok := raw[key]; ok && json.Unmarshal(data, &groups) != nil {
		return oidcIdentity{}
	}
	if !claims.Verified {
		claims.Email = ""
	}
	identity := oidcIdentity{subject: id.Subject, email: claims.Email, groups: groups, authTime: claims.AuthTime}
	// Optional profile fields never participate in account or role matching.
	for _, key := range []string{"preferred_username", "name", "email"} {
		if key == "email" && !claims.Verified {
			continue
		}
		var value string
		if json.Unmarshal(raw[key], &value) != nil {
			continue
		}
		value = strings.TrimSpace(value)
		if value != "" && value != id.Subject && len(value) <= 256 && !strings.ContainsRune(value, 0) {
			identity.displayName = value
			break
		}
	}
	return identity
}

func (c oidcConfig) role(i oidcIdentity) string {
	if i.subject == "" {
		return ""
	}
	matches := func(prefix string) bool {
		if slices.Contains(c.list(prefix+"subjects"), i.subject) {
			return true
		}
		if i.email != "" && slices.ContainsFunc(c.list(prefix+"emails"), func(email string) bool { return strings.EqualFold(email, i.email) }) {
			return true
		}
		for _, group := range c.list(prefix + "groups") {
			if slices.Contains(i.groups, group) {
				return true
			}
		}
		return false
	}
	allowed := matches("allowed_")
	if !allowed && c.hasRules("allowed_") {
		return ""
	}
	if matches("admin_") {
		return "admin"
	}
	if allowed {
		return "read"
	}
	return ""
}
