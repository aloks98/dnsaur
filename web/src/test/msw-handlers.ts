import { http, HttpResponse } from "msw";
import type {
  Client,
  DHCPClass,
  DHCPLease,
  DHCPReservation,
  DHCPScope,
  DHCPStatus,
  Group,
  HealthStatus,
  List,
  MeResponse,
  QueryEntry,
  ResolverStatus,
  Rule,
  SetupState,
  Settings,
  StatsOverview,
  SyncStatus,
  TimelineBucket,
  TopEntry,
  TSIGKey,
  Zone,
  ZoneRecord,
} from "../api/types";
import type { BlockingStatus } from "../hooks/use-blocking";

// Default "happy path" fixture for /stats/timeline — a handful of hourly buckets
// ending now, each with a plausible decision mix.
export const HOUR_SEC = 3600;

export function hourStart(hoursAgo = 0): number {
  return Math.floor(Date.now() / 1000 / HOUR_SEC) * HOUR_SEC - hoursAgo * HOUR_SEC;
}

function defaultTimeline(): TimelineBucket[] {
  return [4, 3, 2, 1, 0].map((hoursAgo) => ({
    bucket: hourStart(hoursAgo),
    decisions: { authoritative: 120, blocked: 30, cached: 90, forwarded: 40, stale: 5 },
  }));
}

/**
 * Blocking-pause status, scoped exactly like the real handler
 * (internal/api/settings_handlers.go reads `group_id` or `client_id` and asks the
 * engine for *that* scope's pause, against the global one).
 */
export function blockingHandler(
  pausedUntilByGroup: Record<number, number> = {},
  pausedUntilByClient: Record<number, number> = {},
) {
  return http.get("/api/v1/blocking", ({ request }) => {
    const q = new URL(request.url).searchParams;
    const clientId = Number(q.get("client_id") ?? 0);
    const groupId = Number(q.get("group_id") ?? 0);
    const own = clientId
      ? (pausedUntilByClient[clientId] ?? 0)
      : (pausedUntilByGroup[groupId] ?? 0);
    const global = pausedUntilByGroup[0] ?? 0;
    const status: BlockingStatus =
      own > global
        ? { paused_until: own, scope: clientId ? "client" : "group" }
        : { paused_until: global, ...(global > 0 && { scope: "global" as const }) };
    return HttpResponse.json(status);
  });
}

function defaultZones(): Zone[] {
  return [
    {
      id: 1,
      name: "example.com",
      type: "primary",
      enabled: true,
      soa_ns: "ns.example.com",
      soa_mbox: "hostadmin.example.com",
      soa_serial: 3,
      soa_refresh: 900,
      soa_retry: 300,
      soa_expire: 604800,
      soa_minimum: 900,
      soa_ttl: 900,
      primaries: "",
      tsig_key_id: 0,
      expires_at: 0,
      refreshed_at: 0,
      last_error: "",
      last_attempt: 0,
      allow_transfer: "",
      last_xfr_at: 0,
      last_xfr_peer: "",
      last_xfr_error: "",
      notify_to: "",
      forward_to: "",
      next_attempt_at: 0,
      failures: 0,
      created_at: Date.now() - 30 * 24 * 60 * 60 * 1000,
      modified_at: Date.now() - 15 * 60 * 1000,
    },
  ];
}

function defaultZoneRecords(zoneId: number): ZoneRecord[] {
  return [
    {
      id: 1,
      zone_id: zoneId,
      name: "@",
      type: "NS",
      ttl: 900,
      rdata: "ns.example.com.",
      enabled: true,
      comment: "",
    },
    {
      id: 2,
      zone_id: zoneId,
      name: "bifrost",
      type: "A",
      ttl: 900,
      rdata: "192.168.150.28",
      enabled: true,
      comment: "",
    },
    {
      id: 3,
      zone_id: zoneId,
      name: "*.nexus",
      type: "CNAME",
      ttl: 900,
      rdata: "bifrost.example.com.",
      enabled: true,
      comment: "wildcard for the nexus subdomain",
    },
  ];
}

/** Mirror the API's fully qualified algorithm name and base64 secret. */
function defaultTSIGKeys(): TSIGKey[] {
  return [
    {
      id: 1,
      name: "xfer.example.com.",
      algorithm: "hmac-sha256.",
      secret: "Sh5ZuulpjcmcJuN6VwMQCVEhTJyUmlPTSHexvePtaWo=",
      created_at: Date.now() - 7 * 24 * 60 * 60 * 1000,
    },
  ];
}

export function replicaHandlers(peer: string) {
  const sync: SyncStatus = { role: "replica", peer_url: peer };
  const status: ResolverStatus = {
    encryption_downgraded: false,
    reason: "",
    serving: {
      dot: { enabled: false, listening: false, addr: "" },
      doh: { enabled: false, listening: false, addr: "" },
    },
    sync,
  };
  return [
    http.get("/api/v1/resolver/status", () => HttpResponse.json(status)),
    http.get("/api/v1/sync/status", () => HttpResponse.json(sync)),
  ];
}

// --- DHCP ------------------------------------------------------------------

export function dhcpScope(overrides: Partial<DHCPScope> = {}): DHCPScope {
  return {
    id: 1,
    name: "Main LAN",
    cidr: "192.168.150.0/24",
    pools: [{ id: 1, scope_id: 1, start: "192.168.150.100", end: "192.168.150.199", class_id: 0 }],
    gateway: "192.168.150.1",
    dns_servers: "",
    domain: "lan.e412.in",
    lease_seconds: 0,
    enabled: true,
    domain_search: "",
    ntp_servers: "",
    static_routes: [],
    next_server: "",
    server_hostname: "",
    boot_file: "",
    options: [],
    match_client_id: true,
    reservations_only: false,
    created_at: Date.now() - 30 * 24 * 60 * 60 * 1000,
    modified_at: Date.now() - 15 * 60 * 1000,
    ...overrides,
  };
}

/** A class with one matcher and every option at "the scope's". */
export function dhcpClass(overrides: Partial<DHCPClass> = {}): DHCPClass {
  return {
    id: 1,
    name: "iot",
    matchers: ["mac:a4:cf:12"],
    dns_servers: "",
    domain: "",
    domain_search: "",
    ntp_servers: "",
    static_routes: [],
    next_server: "",
    server_hostname: "",
    boot_file: "",
    options: [],
    created_at: Date.now() - 24 * 60 * 60 * 1000,
    modified_at: Date.now() - 24 * 60 * 60 * 1000,
    ...overrides,
  };
}

export function dhcpReservation(overrides: Partial<DHCPReservation> = {}): DHCPReservation {
  return {
    id: 1,
    scope_id: 1,
    mac: "a4:83:e7:12:9f:c0",
    ip: "192.168.150.10",
    hostname: "alok-mbp",
    comment: "",
    created_at: Date.now() - 24 * 60 * 60 * 1000,
    modified_at: Date.now() - 24 * 60 * 60 * 1000,
    ...overrides,
  };
}

export function dhcpLease(overrides: Partial<DHCPLease> = {}): DHCPLease {
  return {
    scope_id: 1,
    ip: "192.168.150.104",
    mac: "a4:83:e7:12:9f:c0",
    hostname: "alok-mbp",
    expires_at: Date.now() + 19 * 60 * 60 * 1000,
    reserved: false,
    ...overrides,
  };
}

/** A healthy single-box engine: nothing wrong, no partner, one scope whose
 * pool is a little over half used. */
export function dhcpStatus(overrides: Partial<DHCPStatus> = {}): DHCPStatus {
  return {
    enabled: true,
    engine: "ok",
    engine_version: "2.6.3",
    message: "",
    table_age_seconds: 3,
    scopes: [{ id: 1, pool_size: 100, leased: 61 }],
    ...overrides,
  };
}

/**
 * Every DHCP route, on a box that **has** an engine — the opposite of the global
 * default below, which answers `{enabled: false}` so that no pre-existing test grows
 * a DHCP section it never asked for.
 */
export function dhcpHandlers({
  status = dhcpStatus(),
  scopes = [dhcpScope()],
  classes = [dhcpClass()],
  reservations = [dhcpReservation()],
  leases = [dhcpLease()],
  sync = { role: "main" } as SyncStatus,
}: {
  status?: DHCPStatus;
  scopes?: DHCPScope[];
  classes?: DHCPClass[];
  reservations?: DHCPReservation[];
  leases?: DHCPLease[];
  sync?: SyncStatus;
} = {}) {
  const resolver: ResolverStatus = {
    encryption_downgraded: false,
    reason: "",
    serving: {
      dot: { enabled: false, listening: false, addr: "" },
      doh: { enabled: false, listening: false, addr: "" },
    },
    sync,
    dhcp: status,
  };
  return [
    http.get("/api/v1/resolver/status", () => HttpResponse.json(resolver)),
    http.get("/api/v1/dhcp/status", () => HttpResponse.json(status)),
    http.get("/api/v1/dhcp/scopes", () => HttpResponse.json(scopes)),
    http.get("/api/v1/dhcp/classes", () => HttpResponse.json(classes)),
    http.get("/api/v1/dhcp/reservations", () => HttpResponse.json(reservations)),
    http.get("/api/v1/dhcp/leases", () => HttpResponse.json(leases)),
  ];
}

export const handlers = [
  http.get("/api/v1/auth/passkeys", () => HttpResponse.json([])),
  http.get("/api/v1/settings/passkeys", () => HttpResponse.json({ values: {}, locked: [] })),
  http.get("/api/v1/auth/me", () => {
    const me: MeResponse = { id: 1, username: "admin", totp_enabled: false };
    return HttpResponse.json(me);
  }),

  http.get("/api/v1/setup", () => {
    const setupState: SetupState = { setup_required: false };
    return HttpResponse.json(setupState);
  }),

  http.get("/api/v1/settings", () => {
    const settings: Settings = {};
    return HttpResponse.json(settings);
  }),

  // Nothing wrong by default — the settings page asks on every render, and a test
  // that wants a warning overrides this via server.use().
  http.get("/api/v1/resolver/status", () => {
    const status: ResolverStatus = {
      encryption_downgraded: false,
      reason: "",
      serving: {
        dot: { enabled: false, listening: false, addr: "" },
        doh: { enabled: false, listening: false, addr: "" },
      },
      // A main with no replicas — what an instance with no sync configured reads as
      // (docs/api.md, Sync).
      sync: { role: "main" },
    };
    return HttpResponse.json(status);
  }),

  // GET /sync/status carries the same object.
  http.get("/api/v1/sync/status", () => {
    const status: SyncStatus = { role: "main" };
    return HttpResponse.json(status);
  }),

  http.delete("/api/v1/sync/replicas/:instanceId", () => new HttpResponse(null, { status: 204 })),

  http.get("/api/v1/health", () => {
    const health: HealthStatus = { status: "ok", version: "dev" };
    return HttpResponse.json(health);
  }),

  http.get("/api/v1/stats/overview", () => {
    const overview: StatsOverview = {
      total: 1000,
      blocked: 250,
      cached: 400,
      forwarded: 250,
      clients: 12,
    };
    return HttpResponse.json(overview);
  }),

  http.get("/api/v1/stats/timeline", () => HttpResponse.json(defaultTimeline())),

  http.get("/api/v1/stats/top", ({ request }) => {
    const metric = new URL(request.url).searchParams.get("metric");
    const byMetric: Record<string, TopEntry[]> = {
      domain: [
        { key: "example.com", count: 320 },
        { key: "api.github.com", count: 210 },
        { key: "cdn.example.net", count: 150 },
      ],
      blocked_domain: [
        { key: "ads.tracker.example", count: 140 },
        { key: "telemetry.example.io", count: 88 },
      ],
      client: [
        { key: "192.168.1.10", count: 480 },
        { key: "192.168.1.24", count: 310 },
      ],
    };
    return HttpResponse.json(byMetric[metric ?? ""] ?? []);
  }),

  http.get("/api/v1/filters/lists", () => {
    const lists: List[] = [
      {
        id: 1,
        url: "https://example.com/hosts",
        name: "example.com hosts",
        kind: "block",
        enabled: true,
        last_refreshed: Date.now() - 15 * 60 * 1000,
        entry_count: 85000,
        last_status: "ok",
        last_error: "",
        last_attempt: Date.now() - 15 * 60 * 1000,
      },
    ];
    return HttpResponse.json(lists);
  }),

  http.get("/api/v1/groups/:id/rules", () => {
    const rules: Rule[] = [];
    return HttpResponse.json(rules);
  }),

  http.get("/api/v1/queries", () => {
    const entries: QueryEntry[] = [];
    return HttpResponse.json(entries);
  }),

  // Groups and clients.
  http.get("/api/v1/groups", () => {
    const groups: Group[] = [{ id: 1, name: "default", enabled: true }];
    return HttpResponse.json(groups);
  }),

  http.get("/api/v1/clients", () => {
    const clients: Client[] = [{ id: 1, name: "Laptop", matcher: "192.168.1.10", group_id: 1 }];
    return HttpResponse.json(clients);
  }),

  http.get("/api/v1/zones", () => HttpResponse.json(defaultZones())),

  http.get("/api/v1/zones/:id", ({ params }) => {
    const zone = defaultZones().find((z) => z.id === Number(params.id));
    if (!zone) return HttpResponse.json({ error: "not found" }, { status: 404 });
    return HttpResponse.json(zone);
  }),

  http.get("/api/v1/zones/:id/records", ({ params }) => {
    const id = Number(params.id);
    if (!defaultZones().some((z) => z.id === id)) {
      return HttpResponse.json({ error: "not found" }, { status: 404 });
    }
    return HttpResponse.json(defaultZoneRecords(id));
  }),

  http.get("/api/v1/zones/:id/notifies", ({ params }) => {
    const id = Number(params.id);
    if (!defaultZones().some((z) => z.id === id)) {
      return HttpResponse.json({ error: "not found" }, { status: 404 });
    }
    return HttpResponse.json([]);
  }),

  http.get("/api/v1/tsig-keys", () => HttpResponse.json(defaultTSIGKeys())),

  // DHCP off by default — the `kea_socket` bootstrap key empty, which is what most
  // instances are and the only DHCP answer such a box gives.
  http.get("/api/v1/dhcp/status", () => {
    const status: DHCPStatus = { enabled: false, table_age_seconds: 0, scopes: [] };
    return HttpResponse.json(status);
  }),

  blockingHandler(),
];
