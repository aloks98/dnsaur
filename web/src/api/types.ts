export interface MeResponse {
  role?: "read" | "admin";
  auth_method?: "local" | "oidc";
  id: number;
  username: string;
  display_name?: string;
  totp_enabled: boolean;
}

export interface SetupState {
  setup_required: boolean;
  oidc_enabled?: boolean;
  local_enabled?: boolean;
  passkey_enabled?: boolean;
}

export interface HealthStatus {
  status: string;
  version: string;
}

export interface ProtocolStatus {
  enabled: boolean;
  listening: boolean;
  addr: string;
  error?: string;
}

/** DoT and DoH's ProtocolStatus side by side — they fail independently, so
 * this is never collapsed to one boolean. */
export interface ServingStatus {
  dot: ProtocolStatus;
  doh: ProtocolStatus;
}

/** The loaded certificate's expiry, as GET /resolver/status reports it. */
export interface CertificateStatus {
  not_after: string;
  expiring_soon: boolean;
}

export interface SyncReplica {
  instance_id: string;
  /** Where this replica answers DNS (host:port) — the address an AXFR
   * arrives from and a NOTIFY goes to. */
  dns_addr: string;
  version_applied: number;
  /** Unix ms. */
  last_seen: number;
  stale: boolean;
  /** Whether that box runs a DHCP engine of its own, as its last version
   * probe reported. The main will not name a replica without one as the
   * hot-standby partner: it would answer no lease on the segment while the
   * primary waited out `max-response-delay` for it. */
  dhcp: boolean;
}

/**
 * GET /sync/status, and the same object GET /resolver/status carries as `sync` (Go:
 * api.SyncStatus).
 */
export interface SyncStatus {
  role: "main" | "replica";
  /** Replica half. Omitted (`undefined`) rather than falsy when this is a
   * main — the same `omitempty` shape as ProtocolStatus.error. */
  peer_url?: string;
  peer_version?: number;
  applied_version?: number;
  applied_at?: number;
  last_pull_at?: number;
  /** Both halves. On a replica it is why the last pull failed; on a main it
   * is `sync.replicas` unreadable, which is a main that admits no transfer
   * and notifies nobody however many replicas the band lists. */
  last_error?: string;
  /** The peer is reached over plain `http://`, so the bundle — every TSIG
   * secret on the box included — travels in the clear. */
  plain_http?: boolean;
  /** Main half: the name of the TSIG key replicas sign their transfers
   * with. The main creates it on the first pairing and nobody picks it. */
  sync_key?: string;
  replicas?: SyncReplica[];
}

/**
 * POST /sync/pairing-code (Go: api's pairingCode) — the one-time code the operator
 * carries to the box that is to become a replica.
 */
export interface PairingCode {
  /** Eight glyphs from an unambiguous alphabet, grouped `XXXX-XXXX` by the
   * server — shown exactly as it arrives. */
  code: string;
  /** Unix ms. */
  expires_at: number;
}

/**
 * GET /resolver/status — state of the running resolver that is not a setting, and so
 * deliberately not part of the flat GET /settings map.
 */
export interface ResolverStatus {
  encryption_downgraded: boolean;
  reason: string;
  serving: ServingStatus;
  certificate?: CertificateStatus;
  /** The sync subsystem's whole visible state, carried here so every screen
   * can ask "am I a replica" without a second round trip. Optional: a
   * dnsaur older than config sync answers without it, and so does every
   * fixture written before it existed. Absent reads as a main. */
  sync?: SyncStatus;
  dhcp?: DHCPStatus;
}

export interface Group {
  id: number;
  name: string;
  enabled: boolean;
}

export interface Client {
  id: number;
  name: string;
  matcher: string;
  group_id: number;
}

/**
 * Outcome of a filter list's most recent refresh attempt (Go: store.ListStatus*).
 */
export type ListStatus = "pending" | "ok" | "stale" | "failed" | "empty";

export interface List {
  id: number;
  url: string;
  /**
   * Readable label — what the UI shows instead of the raw URL in tables, assignment
   * menus, toasts and confirmations.
   */
  name: string;
  kind: "block" | "allow";
  enabled: boolean;
  /** Unix ms of the last *successful* fetch-and-parse; `0` = never. */
  last_refreshed: number;
  /** Unique domains currently compiled and enforcing. */
  entry_count: number;
  last_status: ListStatus;
  /** Short human reason; `""` when `last_status` is `pending` or `ok`. */
  last_error: string;
  /** Unix ms of the last attempt, successful or not; `0` = never tried. */
  last_attempt: number;
  /**
   * Unix ms of the moment the periodic download runs next; `0` when no cadence is
   * running.
   */
  next_refresh_at?: number;
}

export interface Rule {
  id: number;
  group_id: number;
  action: "allow" | "block";
  pattern: string;
  is_regex: boolean;
}

/**
 * An authoritative DNS zone (Go: store.Zone) — a claim of authority over a suffix,
 * not an override on top of an upstream forwarder.
 */
export interface Zone {
  id: number;
  /** Apex, lowercase, no trailing dot, e.g. "example.com". */
  name: string;
  /** primary | secondary | stub | forwarder | internal; defaults to primary. */
  type: "primary" | "secondary" | "stub" | "forwarder" | "internal";
  enabled: boolean;
  soa_ns: string;
  soa_mbox: string;
  soa_serial: number;
  soa_refresh: number;
  soa_retry: number;
  soa_expire: number;
  /** Negative-cache TTL (RFC 2308) for NXDOMAINs this zone hands out — not a floor on positive answers. */
  soa_minimum: number;
  /** SOA header TTL, separate from soa_minimum. */
  soa_ttl: number;
  /**
   * Where a secondary transfers this zone from, or a stub fetches its NS set from:
   * comma-separated `host[:port]`, port 53 by default.
   */
  primaries: string;
  /** The key a secondary signs its transfer with, or a stub its SOA/NS
   * queries with; 0 is unsigned. Must be 0 on every other type. */
  tsig_key_id: number;
  expires_at: number;
  /** Unix ms of the last transfer or stub fetch that **succeeded**;
   * secondary and stub only, 0 = never. */
  refreshed_at: number;
  last_error: string;
  /** Unix ms of that attempt, successful or not; 0 = never attempted. */
  last_attempt: number;
  /**
   * Who may pull this zone: a comma-separated list of address, CIDR, or key:<tsig
   * name>, in FormatACL's canonical spelling.
   */
  allow_transfer: string;
  /**
   * The outbound twin of last_attempt: unix ms of the last inbound transfer
   * request this zone answered, served or refused; 0 = never asked.
   */
  last_xfr_at: number;
  /** The address that asked, no port. Only meaningful beside last_xfr_at. */
  last_xfr_peer: string;
  /** Why that request was refused, verbatim; "" when it was served — the
   * outbound twin of last_error. */
  last_xfr_error: string;
  /**
   * Who this zone tells when it changes (DNS NOTIFY, RFC 1996): a comma-separated
   * list of host[:port] (port always explicit on read), each with an optional
   * key:<tsig name> suffix to sign that target's NOTIFY.
   */
  notify_to: string;
  /**
   * Where a forwarder zone sends the queries it claims: comma-separated
   * `host[:port]`, port always explicit on read.
   */
  forward_to: string;
  next_attempt_at: number;
  /** Consecutive failed attempts in the running server process; 0 after a
   * success, and 0 for a zone that process has never scheduled. See
   * `next_attempt_at`. */
  failures: number;
  created_at: number;
  modified_at: number;
}

/** One resource record within a zone (Go: store.ZoneRecord), named relative to the zone's apex. */
export interface ZoneRecord {
  id: number;
  zone_id: number;
  /** Owner name relative to the zone apex: "@" for the apex itself, "bifrost", "*", "*.nexus". */
  name: string;
  /** DNS RR type, e.g. A, AAAA, CNAME, MX, TXT, CAA, NS. */
  type: string;
  ttl: number;
  rdata: string;
  enabled: boolean;
  comment: string;
}

export interface QueryEntry {
  id: number;
  at: number;
  instance_id: string;
  client_ip: string;
  client_id: number;
  q_name: string;
  q_type: string;
  decision: string;
  rule_id: number;
  list_id: number;
  upstream: string;
  r_code: string;
  duration_ms: number;
  /** The rule pattern or list entry that fired; "" unless the row was blocked. */
  matched: string;
  hostname?: string;
}

export interface StatsOverview {
  total: number;
  blocked: number;
  cached: number;
  forwarded: number;
  clients: number;
}

export interface TimelineBucket {
  bucket: number;
  decisions: Record<string, number>;
}

export interface TopEntry {
  key: string;
  count: number;
}

export const API_TOKEN_SCOPES = ["read", "write", "mcp:read", "mcp:write"] as const;

export interface ApiToken {
  id: number;
  user_id: number;
  /** `"api"` on everything `GET /tokens` returns — session rows are filtered
   * out server-side (internal/api/tokens_handlers.go). Mirrored because
   * store.AuthToken sends it and this file is that struct's counterpart. */
  kind: string;
  name: string;
  scope: (typeof API_TOKEN_SCOPES)[number];
  created_at: number;
  /** Unix ms, `0` for never — the default, and what every token created
   * before `POST /tokens` took an `expires_at` carries. Unlike a session's,
   * this one never slides: it is a date the token's owner chose. */
  expires_at: number;
  last_used: number;
}

/** A TSIG key (RFC 8945): the shared secret that authenticates a zone transfer. */
export interface TSIGKey {
  id: number;
  /** Canonical owner name: lowercase, fully qualified — "xfer.e412.in." */
  name: string;
  /** miekg/dns's own constant, **with** the trailing dot: "hmac-sha256.". */
  algorithm: string;
  /** base64, exactly as the peer's config wants it. */
  secret: string;
  created_at: number;
}

export type Settings = Record<string, string>;

/**
 * POST /backup's answer: the file the server wrote, on the server's own filesystem.
 */
export interface BackupResult {
  path: string;
  bytes: number;
}

/** One entry of option 121. Both halves are required; the router must be
 * inside the scope's cidr, which the server checks. */
export interface DHCPStaticRoute {
  destination: string;
  router: string;
}

/** An option with no field of its own, as raw hex. The server refuses a
 * code it already emits by name, so one code never has two answers. */
export interface DHCPGenericOption {
  code: number;
  hex: string;
}

export interface DHCPScope {
  id: number;
  name: string;
  /** An IPv4 prefix in masked form. */
  cidr: string;
  /** In order, and replaced whole on every write. At least one unless
   * `reservations_only`. */
  pools: DHCPPool[];
  gateway: string;
  dns_servers: string;
  domain: string;
  lease_seconds: number;
  enabled: boolean;
  domain_search: string;
  ntp_servers: string;
  static_routes: DHCPStaticRoute[];
  next_server: string;
  server_hostname: string;
  boot_file: string;
  options: DHCPGenericOption[];
  match_client_id: boolean;
  reservations_only: boolean;
  created_at: number;
  modified_at: number;
}

export interface DHCPPool {
  id: number;
  scope_id: number;
  start: string;
  end: string;
  class_id: number;
}

export interface DHCPClass {
  id: number;
  name: string;
  matchers: string[];
  dns_servers: string;
  domain: string;
  domain_search: string;
  ntp_servers: string;
  static_routes: DHCPStaticRoute[];
  next_server: string;
  server_hostname: string;
  boot_file: string;
  options: DHCPGenericOption[];
  created_at: number;
  modified_at: number;
}

/** A fixed address for one MAC inside one scope. */
export interface DHCPReservation {
  id: number;
  scope_id: number;
  /** Canonical lowercase `aa:bb:cc:dd:ee:ff`; the server takes any
   * notation `net.ParseMAC` accepts and stores it in this one. */
  mac: string;
  ip: string;
  /** One RFC 1123 label — the suffix comes from the scope — or empty. */
  hostname: string;
  comment: string;
  created_at: number;
  modified_at: number;
}

/** Lease rows come from the last poll of the local Kea engine. */
export interface DHCPLease {
  scope_id: number;
  ip: string;
  mac: string;
  /** The client's own name, or the reservation's when the client sent
   * none. `""` for a device that offered nothing usable. */
  hostname: string;
  /** Unix ms, and **0 for a reservation nothing has leased yet** — the one
   * field that tells such a row from a live lease. */
  expires_at: number;
  reserved: boolean;
}

/** What `status-get` reports about the pair. Absent on a single box, which
 * is a different fact from a pair that is not talking. */
export interface DHCPHAStatus {
  mode: string;
  local_state: string;
  /** What the partner calls itself, as the engine talking to it reports the
   * name. **Absent on an engine whose `status-get` does not carry it**, which
   * the status line has to handle anyway for a box with no partner. */
  peer?: string;
  remote_state: string;
  communication_interrupted: boolean;
  unacked_clients: number;
}

/** How full one scope's pools are, summed across them. `leased` may exceed
 * `pool_size` after a pool is shrunk: the engine keeps what it has already handed out. */
export interface DHCPScopeUsage {
  id: number;
  pool_size: number;
  leased: number;
}

/** GET /dhcp/status, and the same object GET /resolver/status carries as `dhcp`. */
export interface DHCPStatus {
  enabled: boolean;
  engine?: "ok" | "unreachable" | "config rejected";
  /** What `version-get` reported, e.g. "2.6.3". */
  engine_version?: string;
  /** The engine's own words: its refusal of the last `config-set`, or why
   * it could not be reached. Cleared by the next render it accepts. */
  message?: string;
  /** How stale the lease table is. An engine that stops answering keeps
   * the table it last gave — still the truth about the segment. */
  table_age_seconds: number;
  ha?: DHCPHAStatus;
  scopes: DHCPScopeUsage[];
}
