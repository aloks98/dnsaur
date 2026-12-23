// Package confsync holds the pure logic a replica's pull loop runs on a
// bundle before it ever reaches the store: turning the main's zones into the
// replica's own, and refusing a bundle whose references don't hold
// together before ImportBundle spends a transaction on it.
package confsync

import (
	"fmt"
	"strings"

	"github.com/aloks98/dnsaur/internal/store"
)

// DeriveZones copies zone definitions for a replica, converting primary zones to
// secondaries that use primaryDNS and syncKey.
func DeriveZones(zones []store.Zone, primaryDNS string, syncKey int64) []store.Zone {
	out := make([]store.Zone, 0, len(zones))
	for _, z := range zones {
		switch strings.ToLower(z.Type) {
		case "internal":
			continue
		case "primary":
			z.Type = "secondary"
			z.Primaries = primaryDNS
			z.TSIGKeyID = syncKey
		}
		out = append(out, z)
	}
	return out
}

// Validate checks the bundle format and references before import.
func Validate(b store.Bundle) error {
	if err := store.CheckBundleFormat(b.Format); err != nil {
		return err
	}

	groupIDs := make(map[int64]bool, len(b.Groups))
	for _, g := range b.Groups {
		groupIDs[g.ID] = true
	}
	keyIDs := make(map[int64]bool, len(b.TSIGKeys))
	for _, k := range b.TSIGKeys {
		keyIDs[k.ID] = true
	}

	for _, c := range b.Clients {
		if !groupIDs[c.GroupID] {
			return fmt.Errorf("client %d: group %d not found", c.ID, c.GroupID)
		}
	}
	for _, r := range b.Rules {
		if !groupIDs[r.GroupID] {
			return fmt.Errorf("rule %d: group %d not found", r.ID, r.GroupID)
		}
	}
	for _, l := range b.Lists {
		for _, gid := range l.Groups {
			if !groupIDs[gid] {
				return fmt.Errorf("list %d: group %d not found", l.ID, gid)
			}
		}
	}
	for _, z := range b.Zones {
		if strings.ToLower(z.Type) == "internal" {
			return fmt.Errorf("zone %d %q: type internal never travels in a bundle", z.ID, z.Name)
		}
		if z.TSIGKeyID != 0 && !keyIDs[z.TSIGKeyID] {
			return fmt.Errorf("zone %d: tsig key %d not found", z.ID, z.TSIGKeyID)
		}
	}
	for key := range b.Settings {
		if store.LocalSettingKey(key) {
			return fmt.Errorf("settings: local key %q may not be synced", key)
		}
	}
	// b.SyncKey is deliberately not checked against the key table.
	return nil
}
