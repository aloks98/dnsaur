-- +goose Up
-- Replicate scopes and reservations. Kea stores and synchronizes leases.

CREATE TABLE dhcp_scopes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- The operator's label for the subnet, and what the UI lists it by.
  name TEXT NOT NULL UNIQUE,
  -- ValidateScope checks enabled IPv4 scopes for overlap across rows.
  cidr TEXT NOT NULL,
  -- Exclude network and broadcast addresses. Kea respects reservations inside or
  -- outside the dynamic pool.
  pool_start TEXT NOT NULL,
  pool_end TEXT NOT NULL,
  -- Router option; empty means the scope hands out no router at all, which
  -- is a legal configuration for an isolated segment.
  gateway TEXT NOT NULL DEFAULT '',
  -- Comma-separated addresses, or empty for the automatic answer of section
  -- 5.3 (this box, and its peer when one is paired).
  dns_servers TEXT NOT NULL DEFAULT '',
  -- Domain suffix handed to clients; empty falls back to the dhcp.domain
  -- setting, so the common case is configured once rather than per scope.
  domain TEXT NOT NULL DEFAULT '',
  -- Zero inherits dhcp.lease_seconds. Explicit values must be at least 300.
  lease_seconds INTEGER NOT NULL DEFAULT 0,
  -- A disabled scope is not rendered into the engine's config, and is
  -- exempt from the overlap rule: it hands out nothing to collide with.
  enabled INTEGER NOT NULL DEFAULT 1,
  -- Option 119: comma-separated suffixes a client appends to a bare name,
  -- or empty for no search list.
  domain_search TEXT NOT NULL DEFAULT '',
  -- Option 42: comma-separated IPv4 time servers, or empty.
  ntp_servers TEXT NOT NULL DEFAULT '',
  -- Option 121 routes are read and replaced together, so store the list as JSON.
  static_routes TEXT NOT NULL DEFAULT '[]',
  -- PXE: the boot server's address (siaddr), its name (sname, option 66) and
  -- the file to fetch (file, option 67). Each optional on its own.
  next_server TEXT NOT NULL DEFAULT '',
  server_hostname TEXT NOT NULL DEFAULT '',
  boot_file TEXT NOT NULL DEFAULT '',
  -- Custom DHCP options carry a numeric code and hex data.
  options TEXT NOT NULL DEFAULT '[]',
  -- False makes Kea key a lease on the hardware address alone and ignore
  -- option 61, which is what cloned VMs sharing a client id need.
  match_client_id INTEGER NOT NULL DEFAULT 1,
  -- True renders the subnet with no pool at all: only reserved devices get
  -- an address from it.
  reservations_only INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  modified_at INTEGER NOT NULL
);

CREATE TABLE dhcp_reservations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Require explicit reservation removal before deleting the scope.
  scope_id INTEGER NOT NULL REFERENCES dhcp_scopes(id),
  -- Canonical lowercase MAC addresses let the unique index identify a NIC across
  -- spellings.
  mac TEXT NOT NULL,
  -- Inside the scope's cidr and not its gateway; validated in Go, since the
  -- check needs the parent row.
  ip TEXT NOT NULL,
  -- ValidateReservation enforces per-scope uniqueness only for nonempty RFC 1123
  -- labels.
  hostname TEXT NOT NULL DEFAULT '',
  comment TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  modified_at INTEGER NOT NULL,
  UNIQUE (scope_id, mac),
  UNIQUE (scope_id, ip)
);
