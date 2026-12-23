-- +goose Up
-- Replicate scopes and reservations. Kea stores and synchronizes leases.

CREATE TABLE dhcp_scopes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- The operator's label for the subnet, and what the UI lists it by.
  name TEXT NOT NULL UNIQUE,
  -- IPv4 CIDR, e.g. '192.168.1.0/24'. No two *enabled* scopes may overlap;
  -- that rule is store.ValidateScope's, not the schema's, because it is a
  -- claim about a set of rows rather than about one.
  cidr TEXT NOT NULL,
  -- The dynamic range Kea hands out, inside cidr and excluding the network
  -- and broadcast addresses. A reservation may sit inside or outside it —
  -- Kea keeps reserved addresses out of dynamic allocation either way.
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
  -- 0 falls back to the dhcp.lease_seconds setting, for the same reason
  -- domain does. A non-zero value is at least 300.
  lease_seconds INTEGER NOT NULL DEFAULT 0,
  -- A disabled scope is not rendered into the engine's config, and is
  -- exempt from the overlap rule: it hands out nothing to collide with.
  enabled INTEGER NOT NULL DEFAULT 1,
  -- Option 119: comma-separated suffixes a client appends to a bare name,
  -- or empty for no search list.
  domain_search TEXT NOT NULL DEFAULT '',
  -- Option 42: comma-separated IPv4 time servers, or empty.
  ntp_servers TEXT NOT NULL DEFAULT '',
  -- Option 121, as JSON: [{"destination":"10.10.0.0/16","router":"10.0.0.1"}].
  -- JSON rather than a child table because the list is written whole by one
  -- form, read whole by the renderer, and never joined against or counted.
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
  -- Canonical lowercase 'aa:bb:cc:dd:ee:ff' (store.CanonicalMAC). Stored
  -- canonically so the unique index below actually means "this NIC",
  -- rather than meaning "this spelling of this NIC".
  mac TEXT NOT NULL,
  -- Inside the scope's cidr and not its gateway; validated in Go, since the
  -- check needs the parent row.
  ip TEXT NOT NULL,
  -- RFC 1123 label, or empty. Unique per scope when set — a rule
  -- store.ValidateReservation enforces rather than the schema, because two
  -- empty hostnames are not a collision.
  hostname TEXT NOT NULL DEFAULT '',
  comment TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  modified_at INTEGER NOT NULL,
  UNIQUE (scope_id, mac),
  UNIQUE (scope_id, ip)
);
