import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useBlocker, useLocation, useNavigate } from "react-router";
import {
  Archive,
  CircleCheck,
  CircleAlert,
  ArrowLeft,
  ChevronRight,
  Fingerprint,
  Puzzle,
  ShieldCheck,
  Database,
  RefreshCw,
  List,
  Lock,
  Router,
  ListFilter,
  Server,
  ShieldBan,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { useForm, useWatch, type Control, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Field, FieldLabel, FieldError, FieldDescription } from "@/components/ui/field";
import { controlProps } from "@/lib/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError } from "../api/client";
import type { Settings } from "../api/types";
import { useBackup, useSettings, useUpdateSetting } from "../hooks/use-settings";
import { useDHCPEnabled } from "../hooks/use-dhcp";
import { MCPSettings } from "../components/mcp-settings";
import { PasskeySettings } from "../components/passkeys";
import { useMe, useReadOnly } from "../hooks/use-auth";
import { useManagedBy } from "../hooks/use-sync";
import { ConfirmDestructiveDialog } from "./dialogs";
import { CopyValue } from "../components/settings-editor";
import { OIDCDialog } from "../components/oidc-settings";
import { ManagedNotice } from "../components/managed-notice";
import { ProtocolsField } from "../components/protocols-field";
import { QueryExclusionsField } from "../components/query-exclusions-field";
import { StaleDataAlert } from "../components/stale-data-alert";
import { SyncDescription, SyncField } from "../components/sync-field";
import { UpstreamsField } from "../components/upstreams-field";
import { SystemHeader, settingsRow, dialogActions, systemDialog } from "../components/system-ui";
import { PHONE, useMediaQuery } from "../hooks/use-media-query";
import { formatBytes } from "../lib/format";
import { splitHostPort } from "../lib/hostport";
import { rhfName } from "../lib/rhf-name";
import { parseUpstreams } from "../lib/upstreams";

interface SelectOption {
  value: string;
  label: string;
  /** What the choice produces, when that is short enough to show: the
   * answer a blocking mode returns, the client IP a privacy level records. */
  sample?: string;
  /** One line on what the option does. */
  hint?: string;
}

interface BaseField {
  key: string;
  label: string;
  /** cache.* and lists.refresh_hours are read once at startup — see
   * docs/configuration.md's "restart required" note — everything else
   * hot-reloads live. */
  restartRequired?: boolean;
  /** Every field's value is a string on the wire and in the form, so each
   * schema is string-in/string-out — it only ever trims and judges. */
  schema: z.ZodType<string, string>;
}

/** The static one-liner under a field. */
interface DescribedField extends BaseField {
  description?: string;
}

interface TextField extends DescribedField {
  kind: "text";
  placeholder?: string;
}

interface IntField extends DescribedField {
  kind: "int";
}

interface SelectField extends DescribedField {
  kind: "select";
  options: SelectOption[];
}

interface StructuredField extends BaseField {
  kind: "upstreams" | "exclusions";
}

interface OpaqueField extends BaseField {
  kind: "opaque";
}

type SettingField = TextField | IntField | SelectField | StructuredField | OpaqueField;

interface SettingGroup {
  id: string;
  category: "DNS" | "Network";
  title: string;
  /** A node rather than a string so a band whose line depends on server
   * state can supply a component — see the Sync group's SyncDescription. */
  description: ReactNode;
  icon: LucideIcon;
  fields: SettingField[];
  /** When set, this group's right column renders this instead of the
   * generic per-field grid below — see OpaqueField's doc comment. `fields`
   * still supplies the schemas and defaults the generic form machinery
   * needs; this governs presentation only. */
  render?: (control: Control<SettingsFormValues>) => ReactNode;
  /** The band is only shown on a box that runs a DHCP engine. */
  needsDHCP?: boolean;
}

const upstreamsSchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    const result = parseUpstreams(value);
    if (!result.ok) ctx.addIssue({ code: "custom", message: result.error.message });
  });

/** Mirrors editableSettings' oneOf(...) checks (upstream.strategy,
 * blocking.mode, qlog.privacy): membership in a fixed, exact-match set.
 * Not z.enum(): the message has to name the accepted values in the
 * server's own order, and the form's value type stays a plain string. */
function oneOfSchema(values: readonly string[]) {
  return z
    .string()
    .trim()
    .refine((value) => values.includes(value), "Pick one of the options.");
}

const nonNegIntSchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message });
    if (!value) return fail("Required.");
    if (!/^[+-]?\d+$/.test(value)) return fail("Numbers only — no units or separators.");
    const n = Number(value);
    if (n < 0) return fail("Can't be negative.");
    if (!Number.isSafeInteger(n)) return fail("Too large.");
  });

/** nonNegIntSchema with a floor the server also enforces. */
function minIntSchema(min: number) {
  return z
    .string()
    .trim()
    .superRefine((value, ctx) => {
      const fail = (message: string) => ctx.addIssue({ code: "custom", message });
      if (!value) return fail("Required.");
      if (!/^[+-]?\d+$/.test(value)) return fail("Numbers only — no units or separators.");
      const n = Number(value);
      if (n < min) return fail(`Must be ${min} or more.`);
      if (!Number.isSafeInteger(n)) return fail("Too large.");
    });
}

const positiveIntSchema = minIntSchema(1);

/** Mirrors editableSettings' portNumber for dhcp.ha_port: not an address
 * this box binds but the port in both peers' HA URLs, which Kea's own hook
 * opens. The message is the server's own. */
const portNumberSchema = z
  .string()
  .trim()
  .refine((v) => /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 65535, {
    message: "Must be a port number, 1-65535.",
  });

/**
 * Mirrors editableSettings' domainSuffixOrEmpty for dhcp.domain: empty — leases get
 * no names at all — or a dotted suffix like `home.lan`.
 */
const domainSuffixOrEmptySchema = z
  .string()
  .trim()
  .refine((v) => v === "" || /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(v), {
    message: "Must be a domain suffix like home.lan, with no trailing dot.",
  });

/**
 * Mirrors editableSettings' interfaceList for serve.dhcp_interfaces: empty — Kea
 * binds every interface — or comma-separated names (`eth0`, `eth0.10`).
 */
const interfaceListSchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    if (value === "") return;
    for (const part of value.split(",")) {
      const name = part.trim();
      if (name === "") {
        ctx.addIssue({
          code: "custom",
          message: "An entry is empty \u2014 separate interface names with one comma.",
        });
        return;
      }
      if (/[ \t/]/.test(name)) {
        ctx.addIssue({ code: "custom", message: `\u201c${name}\u201d is not an interface name.` });
        return;
      }
    }
  });

/**
 * Mirrors editableSettings' `boolean`: exactly "true" or "false", not anything
 * strconv.ParseBool would also accept.
 */
const booleanSchema = z
  .string()
  .trim()
  .refine((v) => v === "true" || v === "false", "Must be true or false.");

/** Mirrors editableSettings' `listenAddr`: a host:port address (host may
 * be empty, meaning all interfaces), port numeric 1-65535. Bracketed host
 * for IPv6 (`[::]:853`), the same shape net.SplitHostPort accepts. */
const listenAddrSchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    const match = /^(\[[^[\]]*]|[^[\]:]*):(\d+)$/.exec(value);
    if (!match) {
      ctx.addIssue({ code: "custom", message: "Must be a host:port address." });
      return;
    }
    const port = Number(match[2]);
    if (port < 1 || port > 65535) {
      ctx.addIssue({ code: "custom", message: "Port must be 1-65535." });
    }
  });

/**
 * Mirrors editableSettings' `absPathOrEmpty` for serve.tls.cert/key: empty (no
 * certificate configured yet) or an absolute path.
 */
const absPathOrEmptySchema = z
  .string()
  .trim()
  .refine((v) => v === "" || v.startsWith("/"), "Must be an absolute path.");

const peerURLSchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message });
    if (value === "") return;
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return fail("Must be an absolute http or https URL.");
    }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.host) {
      return fail("Must be an absolute http or https URL.");
    }
    if (
      (parsed.pathname !== "" && parsed.pathname !== "/") ||
      parsed.search ||
      parsed.hash ||
      parsed.username ||
      parsed.password
    ) {
      fail("Must be a scheme and host only, with no path, query or credentials.");
    }
  });

const hostPortOrEmptySchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message });
    if (value === "") return;
    const parsed = splitHostPort(value);
    if (!parsed) return fail("Must be a host:port address.");
    if (!parsed.host) return fail("Must name a host, not just a port.");
    const port = Number(parsed.port);
    if (!/^\d+$/.test(parsed.port) || port < 1 || port > 65535) {
      fail("Port must be 1-65535.");
    }
  });

/** Mirrors editableSettings' anyString for sync.token: it is a credential
 * minted on the main, and this box has no grammar to judge it by. Empty is
 * how a replica clears it — and how every load starts, since GET /settings
 * never returns it. */
const tokenSchema = z.string();

// Fallback display defaults, matching docs/configuration.md's table —
// used only if the server's GET /settings response is unexpectedly
// missing a key (in practice every key is seeded on first run).
const SETTING_DEFAULTS: Record<string, string> = {
  upstreams: "1.1.1.1:53,1.0.0.1:53,9.9.9.9:53",
  "upstream.strategy": "race",
  "blocking.mode": "null-ip",
  "blocking.ttl": "30",
  "cache.min_ttl": "0",
  "cache.max_ttl": "86400",
  "cache.max_entries": "10000",
  "cache.serve_stale_for": "86400",
  "lists.refresh_hours": "24",
  "qlog.retention_days": "90",
  "qlog.privacy": "full",
  "qlog.exclusions": "[]",
  "stats.retention_days": "365",
  "serve.dot.enabled": "false",
  "serve.dot.listen": ":853",
  "serve.doh.enabled": "false",
  "serve.doh.listen": ":443",
  "serve.tls.cert": "",
  "serve.tls.key": "",
  "sync.peer_url": "",
  "sync.token": "",
  "sync.interval_seconds": "30",
  "sync.primary_dns": "",
  "dhcp.domain": "",
  "dhcp.lease_seconds": "3600",
  "dhcp.lease_poll_seconds": "10",
  "dhcp.ha_port": "8000",
  "serve.dhcp_interfaces": "",
};

/**
 * Editable keys `GET /settings` deliberately never answers with — one today, and it
 * is a credential (docs/api.md's Settings entry: a read must not be a way to copy
 * the pull token out).
 */
const WRITE_ONLY_KEYS = new Set(["sync.token"]);

// Exhaustiveness: this must list the editable keys in
// internal/api/settings_handlers.go's editableSettings — no fewer (an
// editable setting the admin can't reach) and no more (a PUT the server
// would 400 with "setting not editable").
const SETTING_GROUPS: SettingGroup[] = [
  {
    id: "upstreams",
    category: "DNS",
    title: "Upstreams",
    description: "Send queries here when dnsaur can’t answer locally.",
    icon: Server,
    fields: [
      {
        // No `description`: this kind cannot carry one (see DescribedField).
        // upstreams-field.tsx renders its own hint, which tracks the
        // transport currently selected — a static string here could not,
        // since this config object is built once rather than per-render.
        key: "upstreams",
        kind: "upstreams",
        label: "Resolvers",
        schema: upstreamsSchema,
      },
      {
        key: "upstream.strategy",
        kind: "select",
        label: "Strategy",
        description: "For failover, list resolvers in the order you want to try them.",
        options: [
          {
            value: "race",
            label: "Race",
            hint: "Ask all resolvers at once. Use the first valid answer.",
          },
          { value: "fastest", label: "Fastest", hint: "Choose a resolver by measured latency." },
          { value: "failover", label: "Failover", hint: "Try each resolver in order." },
        ],
        schema: oneOfSchema(["failover", "fastest", "race"]),
      },
    ],
  },
  {
    id: "blocking",
    category: "DNS",
    title: "Blocking",
    description: "How dnsaur responds when a query matches a block list or rule.",
    icon: ShieldBan,
    fields: [
      {
        key: "blocking.mode",
        kind: "select",
        label: "Blocking mode",
        options: [
          {
            value: "null-ip",
            label: "Null IP",
            sample: "0.0.0.0",
            hint: "Unroutable address.",
          },
          {
            value: "nxdomain",
            label: "NXDOMAIN",
            sample: "NXDOMAIN",
            hint: "Name doesn't exist.",
          },
        ],
        schema: oneOfSchema(["null-ip", "nxdomain"]),
      },
      {
        key: "blocking.ttl",
        kind: "int",
        label: "Blocked response TTL (seconds)",
        description: "How long resolvers may cache a blocked answer.",
        schema: nonNegIntSchema,
      },
    ],
  },
  {
    id: "cache",
    category: "DNS",
    title: "Cache",
    description: "In-memory response cache sizing. Read once at startup.",
    icon: Database,
    fields: [
      {
        key: "cache.min_ttl",
        kind: "int",
        label: "Minimum cache TTL (seconds)",
        restartRequired: true,
        schema: nonNegIntSchema,
      },
      {
        key: "cache.max_ttl",
        kind: "int",
        label: "Maximum cache TTL (seconds)",
        restartRequired: true,
        schema: nonNegIntSchema,
      },
      {
        key: "cache.max_entries",
        kind: "int",
        label: "Maximum cache entries",
        restartRequired: true,
        schema: nonNegIntSchema,
      },
      {
        key: "cache.serve_stale_for",
        kind: "int",
        label: "Serve stale for (seconds)",
        description: "How long a stale entry may still be served if upstream is unreachable.",
        restartRequired: true,
        schema: nonNegIntSchema,
      },
    ],
  },
  {
    id: "query-logging",
    category: "DNS",
    title: "Query logging",
    description: "Choose what to record and how long to keep it.",
    icon: ListFilter,
    fields: [
      {
        key: "qlog.privacy",
        kind: "select",
        label: "Client IP addresses",
        description: "Control how much client information appears in the query log.",
        options: [
          {
            value: "full",
            label: "Log full addresses",
            sample: "192.168.11.104",
            hint: "Each query includes the original client IP.",
          },
          {
            value: "anon",
            label: "Anonymize addresses",
            sample: "192.168.11.0",
            hint: "Last octet masked.",
          },
          {
            value: "none",
            label: "Disable query logging",
            sample: "—",
            hint: "Nothing logged. History stays.",
          },
        ],
        schema: oneOfSchema(["full", "anon", "none"]),
      },
      {
        key: "qlog.retention_days",
        kind: "int",
        label: "Retention (days)",
        schema: nonNegIntSchema,
      },
      {
        key: "stats.retention_days",
        kind: "int",
        // Named apart from the query log's "Retention (days)" above it:
        // two fields on one card, and an admin setting one of them has to
        // be able to tell which number they are looking at.
        label: "Statistics retention (days)",
        schema: positiveIntSchema,
      },
      {
        key: "qlog.exclusions",
        kind: "exclusions",
        label: "Query log exclusions",
        schema: z.string(),
      },
    ],
  },
  {
    id: "lists",
    category: "DNS",
    title: "Lists",
    description: "How often subscribed block/allow lists are re-fetched.",
    icon: List,
    fields: [
      {
        key: "lists.refresh_hours",
        kind: "int",
        label: "Refresh interval (hours)",
        restartRequired: true,
        schema: positiveIntSchema,
      },
    ],
  },
  {
    id: "protocols",
    category: "Network",
    title: "Protocols",
    description: "Both listeners use the same TLS certificate.",
    icon: Lock,
    fields: [
      {
        key: "serve.dot.enabled",
        kind: "opaque",
        label: "DNS-over-TLS enabled",
        schema: booleanSchema,
      },
      {
        key: "serve.dot.listen",
        kind: "opaque",
        label: "DNS-over-TLS listen address",
        schema: listenAddrSchema,
      },
      {
        key: "serve.doh.enabled",
        kind: "opaque",
        label: "DNS-over-HTTPS enabled",
        schema: booleanSchema,
      },
      {
        key: "serve.doh.listen",
        kind: "opaque",
        label: "DNS-over-HTTPS listen address",
        schema: listenAddrSchema,
      },
      {
        key: "serve.tls.cert",
        kind: "opaque",
        label: "TLS certificate path",
        schema: absPathOrEmptySchema,
      },
      {
        key: "serve.tls.key",
        kind: "opaque",
        label: "TLS private key path",
        schema: absPathOrEmptySchema,
      },
    ],
    render: (control) => <ProtocolsField control={control} />,
  },
  {
    id: "sync",
    category: "Network",
    title: "Sync",
    description: <SyncDescription />,
    icon: RefreshCw,
    fields: [
      {
        key: "sync.peer_url",
        kind: "opaque",
        label: "Peer URL",
        schema: peerURLSchema,
      },
      {
        key: "sync.token",
        kind: "opaque",
        label: "Token",
        schema: tokenSchema,
      },
      {
        key: "sync.interval_seconds",
        kind: "opaque",
        label: "Pull interval (seconds)",
        schema: minIntSchema(5),
      },
      {
        key: "sync.primary_dns",
        kind: "opaque",
        label: "Primary DNS address",
        schema: hostPortOrEmptySchema,
      },
    ],
    render: (control) => <SyncField control={control} />,
  },
  {
    id: "dhcp",
    category: "Network",
    title: "DHCP",
    description: "Default DHCP settings. Scopes can override the lease time and domain.",
    icon: Router,
    needsDHCP: true,
    fields: [
      {
        key: "dhcp.domain",
        kind: "text",
        label: "Lease DNS suffix",
        // The one setting that decides whether leases resolve at all, so
        // the line says what empty means rather than describing the format.
        description: "Empty means leases get no names.",
        placeholder: "home.lan",
        schema: domainSuffixOrEmptySchema,
      },
      {
        key: "dhcp.lease_seconds",
        kind: "int",
        label: "Lease time (seconds)",
        description: "Used unless overridden by a scope.",
        schema: minIntSchema(300),
      },
      {
        key: "dhcp.lease_poll_seconds",
        kind: "int",
        label: "Lease poll interval (seconds)",
        description: "How often the lease table is read from the engine.",
        schema: minIntSchema(2),
      },
      {
        key: "dhcp.ha_port",
        kind: "int",
        label: "HA port",
        // Not a port dnsaur binds: Kea's HA hook opens its own listener on
        // it, and it is the port in both peers' URLs.
        description: "Where the two engines of a pair reach each other.",
        schema: portNumberSchema,
      },
      {
        key: "serve.dhcp_interfaces",
        kind: "text",
        label: "DHCP interfaces",
        description: "Leave blank to listen on all interfaces.",
        placeholder: "eth0, eth0.10",
        schema: interfaceListSchema,
      },
    ],
  },
];

const ALL_FIELDS: SettingField[] = SETTING_GROUPS.flatMap((group) => group.fields);

/**
 * Match settingsPhases in the API. Disable dependent listeners before changing
 * credentials and enable them last.
 */
const SAVE_PHASES: ((change: { apiKey: string; value: string }) => boolean)[] = [
  // 1. Disables first — a protocol being turned off, and a peer being
  //    cleared. Nothing below can be refused for a protocol that is already
  //    off, or for a peer that is already gone.
  ({ apiKey, value }) =>
    (isProtocolEnabledKey(apiKey) && value !== "true") || isClearingPeer(apiKey, value),
  // 2, 3. The certificate pair, one then the other, so the second request
  //    is the one that sees a complete pair and actually runs
  //    tls.LoadX509KeyPair.
  ({ apiKey }) => apiKey === "serve.tls.cert",
  ({ apiKey }) => apiKey === "serve.tls.key",
  // 4. sync.token, the credential sync.peer_url is judged against — the
  //    same reason the certificate comes before the enable that needs it.
  ({ apiKey }) => apiKey === "sync.token",
  // 5. Everything else — listen addresses, sync.peer_url being *set*, and
  //    every setting outside those groups. Independent of each other and of
  //    the credentials.
  ({ apiKey, value }) =>
    !isProtocolEnabledKey(apiKey) && !isStagedFirst(apiKey) && !isClearingPeer(apiKey, value),
  // 6. Turning protocols on, last, against a certificate that is now
  //    stored and a listen address that is now current.
  ({ apiKey, value }) => isProtocolEnabledKey(apiKey) && value === "true",
];

function isProtocolEnabledKey(apiKey: string): boolean {
  return apiKey === "serve.dot.enabled" || apiKey === "serve.doh.enabled";
}

/** The credentials a later phase's key is judged against. */
function isStagedFirst(apiKey: string): boolean {
  return apiKey === "serve.tls.cert" || apiKey === "serve.tls.key" || apiKey === "sync.token";
}

/** Stopping following a main — the promotion. */
function isClearingPeer(apiKey: string, value: string): boolean {
  return apiKey === "sync.peer_url" && value === "";
}

type SettingsFormValues = Record<string, string>;

function buildDefaults(settings: Settings): SettingsFormValues {
  const values: SettingsFormValues = {};
  for (const field of ALL_FIELDS) {
    values[rhfName(field.key)] = settings[field.key] ?? SETTING_DEFAULTS[field.key] ?? "";
  }
  return values;
}

const SETTINGS_SCHEMA = z.object(
  Object.fromEntries(ALL_FIELDS.map((field) => [rhfName(field.key), field.schema])),
);

/** Whether a whole section waits for a restart. */
function groupNeedsRestart(group: SettingGroup): boolean {
  return group.fields.length > 0 && group.fields.every((f) => f.restartRequired);
}

/**
 * The keys that describe *this box* rather than the configuration it shares — the
 * TypeScript mirror of store.LocalSettingKey (internal/store/bundle.go's
 * localPrefixes).
 */
const LOCAL_SETTING_PREFIXES = ["instance.", "serve.", "sync."];

function isLocalKey(key: string): boolean {
  return LOCAL_SETTING_PREFIXES.some((p) => key.startsWith(p));
}

function SettingRow({
  field,
  control,
  compact = false,
}: {
  field: SettingField;
  control: Control<SettingsFormValues>;
  compact?: boolean;
}) {
  return (
    <Controller
      control={control}
      name={rhfName(field.key)}
      render={({ field: input, fieldState }) => {
        if (field.kind === "upstreams" || field.kind === "exclusions") {
          return (
            <Field data-invalid={fieldState.invalid} className="contents">
              {field.kind === "upstreams" ? (
                <UpstreamsField value={input.value} onChange={input.onChange} />
              ) : (
                <QueryExclusionsField value={input.value} onChange={input.onChange} />
              )}
              {fieldState.error && (
                <FieldError id={input.name + "-error"} errors={[fieldState.error]} />
              )}
            </Field>
          );
        }
        const option =
          field.kind === "select" ? field.options.find((o) => o.value === input.value) : undefined;
        const description = "description" in field ? field.description : undefined;
        return (
          <Field data-invalid={fieldState.invalid} className={compact ? "min-w-0" : settingsRow}>
            <div className={compact ? "" : "lg:pt-2"}>
              <FieldLabel
                htmlFor={input.name}
                className={cn("text-base", !compact && "lg:font-bold")}
              >
                {compact
                  ? field.key === "qlog.retention_days"
                    ? "Query log"
                    : "Statistics"
                  : field.label}
              </FieldLabel>
              {description && (
                <FieldDescription
                  id={input.name + "-hint"}
                  className={cn("mt-1 text-sm", field.kind === "select" && "hidden lg:block")}
                >
                  {description}
                </FieldDescription>
              )}
            </div>
            <div className="grid min-w-0 gap-2">
              {field.kind === "select" ? (
                <NativeSelect {...input} {...controlProps(input.name, fieldState, !!description)}>
                  {field.options.map((o) => (
                    <NativeSelectOption key={o.value} value={o.value}>
                      {o.label}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              ) : (
                <div className="relative">
                  <Input
                    {...input}
                    {...controlProps(input.name, fieldState, !!description)}
                    aria-label={field.label}
                    inputMode={field.kind === "int" ? "numeric" : undefined}
                    placeholder={field.kind === "text" ? field.placeholder : undefined}
                    autoComplete="off"
                    className={cn("font-mono", compact && "pr-14")}
                  />

                  {compact && (
                    <span className="pointer-events-none absolute top-3 right-3 text-sm text-muted-foreground">
                      days
                    </span>
                  )}
                </div>
              )}
              {option?.hint && (
                <p className="text-sm text-muted-foreground">
                  {option.hint}
                  {field.key === "blocking.mode" && option.sample && " " + option.sample}
                </p>
              )}
              {fieldState.error && (
                <FieldError id={input.name + "-error"} errors={[fieldState.error]} />
              )}
            </div>
          </Field>
        );
      }}
    />
  );
}

function SettingsFields({
  group,
  control,
  managed,
}: {
  group: SettingGroup;
  control: Control<SettingsFormValues>;
  managed: boolean;
}) {
  if (group.render) return group.render(control);
  const retention = group.fields.filter((f) => f.key.endsWith(".retention_days"));
  return group.fields.map((field) => {
    const disabled = managed && !isLocalKey(field.key);
    if (retention.includes(field)) {
      if (field !== retention[0]) return null;
      return (
        <fieldset disabled={disabled} className={settingsRow} key={field.key}>
          <div className="hidden pt-2 lg:block">
            <h3 className="text-base font-bold">Retention</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              Keep detailed logs and aggregate statistics for different periods.
            </p>
          </div>
          <div className="grid grid-cols-2 items-start gap-3 sm:gap-5">
            {retention.map((f) => (
              <SettingRow key={f.key} field={f} control={control} compact />
            ))}
          </div>
        </fieldset>
      );
    }
    return (
      <fieldset key={field.key} className="contents" disabled={disabled}>
        <SettingRow field={field} control={control} />
      </fieldset>
    );
  });
}

const maintenance = [
  { id: "oidc", title: "Single sign-on", icon: ShieldCheck },
  { id: "passkeys", title: "Passkeys", icon: Fingerprint, local: true },
  { id: "mcp", title: "MCP server", icon: Puzzle, local: true },
  { id: "backup", title: "Backup", icon: Archive },
];

function summary(id: string, values: Partial<SettingsFormValues>) {
  const get = (key: string) => values[rhfName(key)] ?? "";
  switch (id) {
    case "upstreams": {
      const n = get("upstreams").split(",").filter(Boolean).length;
      return n + (n === 1 ? " resolver" : " resolvers");
    }
    case "blocking":
      return get("blocking.mode") === "null-ip" ? "Null IP" : get("blocking.mode").toUpperCase();
    case "cache":
      return Number(get("cache.max_entries")).toLocaleString() + " entries";
    case "query-logging":
      return ({ anon: "Anonymized", full: "Full IPs", none: "Off" } as Record<string, string>)[
        get("qlog.privacy")
      ];
    case "lists":
      return "Every " + get("lists.refresh_hours") + " h";
    case "protocols":
      return (
        [
          get("serve.dot.enabled") === "true" && "TLS",
          get("serve.doh.enabled") === "true" && "HTTPS",
        ]
          .filter(Boolean)
          .join(" + ") || "Off"
      );
    case "sync":
      return get("sync.peer_url") ? "Replica" : "Main";
  }
}

function SaveBar({
  total,
  restartCount,
  busy,
  discard,
}: {
  total: number;
  restartCount: number;
  busy: boolean;
  discard: () => void;
}) {
  if (!total) return null;
  return (
    <div className="flex shrink-0 flex-col gap-3 border-t bg-card px-4 py-3 sm:min-h-20 sm:flex-row sm:items-center sm:justify-between sm:px-6 lg:px-12">
      <output className="flex flex-wrap items-baseline gap-x-3 text-sm">
        <span className="font-medium">
          {total} unsaved {total === 1 ? "change" : "changes"}
        </span>
        <span className={cn("text-muted-foreground", !restartCount && "max-sm:hidden")}>
          {restartCount
            ? restartCount === total
              ? "Needs a restart"
              : "Some need a restart"
            : "Applies on save"}
        </span>
      </output>
      <div className="flex shrink-0 gap-3">
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          className="grow sm:border-none! sm:bg-transparent!"
          onClick={discard}
        >
          Discard
        </Button>
        <Button type="submit" className="grow-2 px-5" disabled={busy}>
          {busy ? "Saving…" : "Save changes"}
        </Button>
      </div>
    </div>
  );
}

function SettingsForm({ settings }: { settings: Settings }) {
  const viewer = useReadOnly();
  const me = useMe().data;
  const local = me && me.auth_method !== "oidc";
  const updateSetting = useUpdateSetting();
  const managedBy = useManagedBy();
  // Off the status the shell already holds, so the band's absence costs no
  // request of its own — the same read the nav's DHCP section is gated on.
  const dhcpEnabled = useDHCPEnabled();
  const { hash } = useLocation();
  // The baseline — what the server last confirmed, per field — is state, because
  // render compares against it: the changed count, the per-field dots and the leave
  // guard are all derived from it.
  const [baseline, setBaseline] = useState(() => buildDefaults(settings));
  const baselineRef = useRef(baseline);
  const moveBaseline = useCallback((next: SettingsFormValues) => {
    baselineRef.current = next;
    setBaseline(next);
  }, []);
  const form = useForm<SettingsFormValues>({
    resolver: zodResolver(SETTINGS_SCHEMA),
    // Read once, on the first render: react-hook-form keeps its own copy of
    // the defaults from here on, and the resets below are what move it.
    defaultValues: baseline,
  });

  // Watched rather than read from formState.dirtyFields: RHF marks a field dirty
  // against its *default*, which the save below deliberately moves per-field on
  // partial success.
  const values = useWatch({ control: form.control });
  const changedFields = ALL_FIELDS.filter(
    (f) => (values[rhfName(f.key)] ?? "").trim() !== (baseline[rhfName(f.key)] ?? ""),
  );
  const restartCount = changedFields.filter((f) => f.restartRequired).length;
  const navigate = useNavigate();
  const phone = useMediaQuery(PHONE);
  const [notice, setNotice] = useState<{ failed: string[]; restart: boolean } | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const groups = SETTING_GROUPS.filter((g) => !g.needsDHCP || dhcpEnabled);
  const actions = maintenance.filter((a) => me && !viewer && (!a.local || local));
  const requested = hash.slice(1);
  const [dialog, setDialog] = useState<string>();
  const action = actions.find((a) => a.id === (dialog ?? requested));
  const active = groups.find((g) => g.id === requested) ?? (phone ? undefined : groups[0]);
  const showIndex = phone && !active;
  const select = (id: string, replace = false) =>
    void navigate({ hash: id }, { replace, preventScrollReset: true });
  const closeAction = () => {
    if (dialog) setDialog(undefined);
    else select("", true);
  };
  const submitting = form.formState.isSubmitting;
  // Keep every control mounted so switching sections preserves uncommitted
  // resolver rows, the Sync draft and validation state.
  useEffect(() => {
    if (panel.current) panel.current.scrollTop = 0;
  }, [active?.id]);

  function showProblem(names: string[]) {
    const group = groups.find((g) => g.fields.some((f) => names.includes(rhfName(f.key))));
    if (!group) return;
    if (group !== active) select(group.id, true);
    requestAnimationFrame(() => {
      const invalid = panel.current?.querySelector<HTMLElement>(
        "section:not([hidden]) :is([aria-invalid=true], [role=alert])",
      );
      invalid?.scrollIntoView({ block: "center" });
      invalid?.focus();
    });
  }
  /** Take what the server now says for every field nobody is editing. */
  useEffect(() => {
    const fromServer = buildDefaults(settings);
    const moved: SettingsFormValues = { ...baselineRef.current };
    let any = false;
    for (const field of ALL_FIELDS) {
      const name = rhfName(field.key);
      const now = fromServer[name] ?? "";
      if ((moved[name] ?? "") === now) continue;
      if ((form.getValues(name) ?? "").trim() !== (moved[name] ?? "")) continue;
      moved[name] = now;
      any = true;
      form.resetField(name, { defaultValue: now });
    }
    if (any) moveBaseline(moved);
  }, [settings, form, moveBaseline]);

  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      changedFields.length > 0 && currentLocation.pathname !== nextLocation.pathname,
  );
  useEffect(() => {
    // A save (or a Discard) empties the form while the question is on
    // screen; the answer is then no longer anyone's to give.
    if (blocker.state === "blocked" && changedFields.length === 0) blocker.reset();
  }, [blocker, changedFields.length]);

  async function onSubmit(submitted: SettingsFormValues) {
    const base = baselineRef.current;
    // Compare only known keys because the form library also expands dotted names
    // into nested objects.
    const changed = ALL_FIELDS.map((field) => {
      const name = rhfName(field.key);
      const value = (submitted[name] ?? "").trim();
      return { apiKey: field.key, name, value };
    }).filter(({ name, value }) => value !== (base[name] ?? ""));
    if (changed.length === 0) return;

    const settled: PromiseSettledResult<void>[] = [];
    const pending = new Set(changed.map((_, i) => i));
    const runPhase = async (indices: number[]) => {
      if (indices.length === 0) return;
      const results = await Promise.allSettled(
        indices.map((i) =>
          updateSetting.mutateAsync({ key: changed[i].apiKey, value: changed[i].value }),
        ),
      );
      indices.forEach((changeIndex, resultIndex) => {
        settled[changeIndex] = results[resultIndex];
        pending.delete(changeIndex);
      });
    };
    for (const belongsToPhase of SAVE_PHASES) {
      await runPhase([...pending].filter((i) => belongsToPhase(changed[i])));
    }
    // SAVE_PHASES covers every key today.
    await runPhase([...pending]);

    const nextBaseline = { ...base };
    const failedKeys: string[] = [];
    settled.forEach((result, i) => {
      const { apiKey, name, value } = changed[i];
      if (result.status === "fulfilled") {
        // A write-only key goes back to empty rather than to what was typed: the box
        // is how the operator supplies a *new* value, and empty is how they say
        // "leave the stored one alone".
        nextBaseline[name] = WRITE_ONLY_KEYS.has(apiKey) ? "" : value;
      } else {
        failedKeys.push(apiKey);
      }
    });
    moveBaseline(nextBaseline);
    form.reset(nextBaseline, { keepValues: true });

    // Clear write-only inputs after a successful save so the blank baseline does not
    // create a false dirty state.
    settled.forEach((result, i) => {
      const { apiKey, name } = changed[i];
      if (result.status !== "fulfilled" || !WRITE_ONLY_KEYS.has(apiKey)) return;
      form.resetField(name, { defaultValue: "" });
    });

    settled.forEach((result, i) => {
      if (result.status !== "rejected") return;
      const { apiKey, name } = changed[i];
      if (apiKey !== "serve.tls.cert" && apiKey !== "serve.tls.key" && apiKey !== "qlog.exclusions")
        return;
      const reason = result.reason;
      form.setError(name, {
        type: "server",
        message:
          reason instanceof ApiError
            ? reason.message
            : apiKey === "qlog.exclusions"
              ? "Couldn't save exclusions — try again."
              : "Couldn't verify the certificate — try again.",
      });
    });

    const savedCount = changed.length - failedKeys.length;
    const restart = ALL_FIELDS.some(
      (f) =>
        f.restartRequired && changed.some((c) => c.apiKey === f.key) && !failedKeys.includes(f.key),
    );
    if (savedCount && (failedKeys.length || restart)) setNotice({ failed: failedKeys, restart });
    if (failedKeys.length) showProblem(failedKeys.map(rhfName));
    if (failedKeys.length === 0) {
      toast.success(`${savedCount} setting${savedCount === 1 ? "" : "s"} updated`);
    } else if (savedCount > 0) {
      toast.error(`Saved ${savedCount}, but couldn't save ${failedKeys.join(", ")} — try again`);
    } else {
      const firstFailure = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
      const reason = firstFailure?.reason;
      toast.error(
        reason instanceof ApiError ? reason.message : "Couldn't save settings — try again",
      );
    }
  }
  const save = (event?: React.FormEvent) =>
    form.handleSubmit(onSubmit, (errors) => showProblem(Object.keys(errors)))(event);
  const dirty = (id: string) =>
    groups.find((g) => g.id === id)?.fields.some((f) => changedFields.includes(f));
  return (
    <>
      {showIndex && <SystemHeader />}
      {phone && active && (
        <div className="flex min-h-16 shrink-0 items-center gap-2 border-b px-2">
          <button
            type="button"
            aria-label="Back to settings"
            className="grid size-11 place-items-center text-primary"
            onClick={() => select("", true)}
          >
            <ArrowLeft size={19} />
          </button>
          <h1 className="text-xl font-bold tracking-tight">{active.title}</h1>
        </div>
      )}
      <div className="flex min-h-0 flex-1 max-sm:flex-col">
        {(!phone || showIndex) && (
          <nav
            aria-label="Settings sections"
            className="min-h-0 flex-1 overflow-y-auto pb-6 sm:w-51 sm:flex-none sm:border-r sm:bg-card sm:px-3 lg:w-64"
          >
            {(["DNS", "Network", "Access & maintenance"] as const).map((category) => {
              const items =
                category === "Access & maintenance"
                  ? actions
                  : groups.filter((g) => g.category === category);
              if (!items.length) return null;
              return (
                <div key={category}>
                  <h2 className="px-4 pt-4 pb-2 text-xs font-bold text-muted-foreground sm:px-3 sm:pt-7">
                    {category}
                  </h2>
                  {items.map(({ id, title, icon: Icon }) => {
                    const current = active?.id === id && !action;
                    return (
                      <button
                        key={id}
                        type="button"
                        aria-current={current ? "page" : undefined}
                        aria-label={title}
                        className={cn(
                          "flex min-h-13 w-full items-center gap-3 px-4 text-left text-sm font-medium hover:bg-accent max-sm:border-b sm:min-h-10.5 sm:px-3",
                          current && "bg-foreground/3 font-bold text-primary",
                        )}
                        onClick={() =>
                          category === "Access & maintenance" ? setDialog(id) : select(id, !phone)
                        }
                      >
                        <Icon
                          aria-hidden
                          size={16}
                          className={cn("shrink-0", !current && "text-muted-foreground")}
                        />
                        <span className="mr-auto">{title}</span>
                        {dirty(id) && (
                          <span className="size-2 shrink-0 bg-warning" title="Unsaved changes" />
                        )}
                        {phone && (
                          <span className="text-right text-sm font-normal wrap-anywhere text-muted-foreground">
                            {summary(id, values)}
                          </span>
                        )}
                        {(phone || current) && <ChevronRight size={15} className="shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </nav>
        )}
        <form
          className={cn(
            "system-form flex min-h-0 min-w-0 flex-1 flex-col text-base",
            showIndex && "flex-none",
          )}
          onSubmit={save}
          noValidate
        >
          <div
            className={cn(
              "relative min-h-0 flex-1 overflow-y-auto",
              showIndex ? "hidden" : "px-4 py-6 sm:px-6 sm:py-8 lg:px-12",
            )}
            ref={panel}
          >
            <fieldset disabled={viewer || submitting} className="contents">
              {groups.map((group) => (
                <section
                  key={group.id}
                  id={group.id}
                  hidden={active !== group}
                  className="mx-auto max-w-6xl"
                >
                  {group === active && (
                    <>
                      {!phone && (
                        <div className="mb-6">
                          <h1 className="text-2xl font-bold tracking-tight">{group.title}</h1>
                          <p className="mt-1 text-muted-foreground">{group.description}</p>
                        </div>
                      )}
                      {phone && group.id === "protocols" && (
                        <p className="mb-4 text-sm text-muted-foreground">{group.description}</p>
                      )}
                      {(viewer || managedBy || groupNeedsRestart(group)) && (
                        <div className="mb-4 flex flex-wrap items-center gap-3">
                          {(viewer ||
                            (managedBy && group.fields.some((f) => !isLocalKey(f.key)))) && (
                            <ManagedNotice />
                          )}
                          {groupNeedsRestart(group) && (
                            <Badge variant="warning-light">Needs a restart</Badge>
                          )}
                        </div>
                      )}
                    </>
                  )}
                  <div className="grid grid-cols-1 gap-7 lg:gap-9">
                    <SettingsFields group={group} control={form.control} managed={!!managedBy} />
                  </div>
                </section>
              ))}
            </fieldset>
          </div>
          <SaveBar
            total={changedFields.length}
            restartCount={restartCount}
            busy={submitting}
            discard={() => form.reset(baselineRef.current)}
          />
        </form>
      </div>
      {action?.id === "mcp" && <MCPSettings close={closeAction} />}
      {action?.id === "passkeys" && <PasskeySettings close={closeAction} />}
      {action?.id === "oidc" && <OIDCDialog close={closeAction} />}
      {action?.id === "backup" && <BackupDialog close={closeAction} />}
      {notice && (
        <Dialog
          open
          onOpenChange={(next) => {
            if (!next) setNotice(null);
          }}
        >
          <DialogContent className={systemDialog}>
            <DialogTitle>
              {notice.failed.length
                ? notice.failed.length +
                  (notice.failed.length === 1
                    ? " change still needs attention"
                    : " changes still need attention")
                : "Settings saved"}
            </DialogTitle>
            {notice.failed.length > 0 && (
              <p>
                The other changes were saved. Your draft still contains the failed changes to{" "}
                {notice.failed
                  .map((k) => ALL_FIELDS.find((f) => f.key === k)?.label ?? k)
                  .join(", ")}
                .
              </p>
            )}
            {notice.restart && (
              <p>
                Restart dnsaur to apply the saved changes that require a restart. Until then, the
                current values stay in effect.
              </p>
            )}
            <div className={dialogActions}>
              {notice.failed.length ? (
                <>
                  <Button variant="outline" onClick={() => setNotice(null)}>
                    Back
                  </Button>
                  <Button
                    onClick={() => {
                      setNotice(null);
                      void save();
                    }}
                  >
                    Retry save
                  </Button>
                </>
              ) : (
                <Button onClick={() => setNotice(null)}>Done</Button>
              )}
            </div>
          </DialogContent>
        </Dialog>
      )}
      <ConfirmDestructiveDialog
        open={blocker.state === "blocked"}
        onOpenChange={(open) => {
          if (!open) blocker.reset?.();
        }}
        title="Discard unsaved changes?"
        description={
          <>
            Leaving Settings will discard{" "}
            {changedFields.length === 1 ? "your change to" : "your changes to"}{" "}
            {changedFields.map((f) => f.label).join(", ")}.
          </>
        }
        confirmLabel="Discard and leave"
        cancelLabel="Keep editing"
        isPending={submitting}
        pendingLabel="Saving…"
        onConfirm={() => blocker.proceed?.()}
      />
    </>
  );
}

function BackupDialog({ close }: { close: () => void }) {
  const backup = useBackup();
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !backup.isPending) close();
      }}
    >
      <DialogContent className={systemDialog}>
        <DialogTitle className="flex items-center gap-2">
          {backup.data ? (
            <>
              <CircleCheck className="text-success" size={20} />
              Backup created
            </>
          ) : backup.error ? (
            <>
              <CircleAlert className="text-destructive" size={20} />
              Backup failed
            </>
          ) : (
            "Create backup?"
          )}
        </DialogTitle>
        {backup.data ? (
          <div className="grid min-w-0 gap-1 text-sm">
            <output className="text-muted-foreground">Saved on this server</output>
            <div className="flex min-w-0 items-center justify-between gap-2">
              <code className="min-w-0 text-sm wrap-anywhere select-all">{backup.data.path}</code>
              <CopyValue value={backup.data.path} label="Copy backup path" />
            </div>
            <span className="text-muted-foreground">{formatBytes(backup.data.bytes)}</span>
          </div>
        ) : backup.error ? (
          <p role="alert" className="text-sm wrap-anywhere">
            {backup.error instanceof ApiError
              ? backup.error.message
              : "Couldn’t write the backup. Check the server’s data directory and try again."}
          </p>
        ) : (
          <p className="text-sm">
            Save a copy of the SQLite database in the server’s data directory.
          </p>
        )}
        <div className={dialogActions}>
          {backup.data ? (
            <Button onClick={close} className="min-w-24">
              Done
            </Button>
          ) : (
            <>
              <Button type="button" variant="outline" disabled={backup.isPending} onClick={close}>
                Cancel
              </Button>
              <Button type="button" disabled={backup.isPending} onClick={() => backup.mutate()}>
                {backup.isPending ? "Backing up…" : backup.error ? "Try again" : "Back up now"}
              </Button>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function SettingsPage() {
  const settings = useSettings();

  if (settings.isPending)
    return (
      <>
        <SystemHeader />
        <Skeleton className="m-5 h-24" />
      </>
    );

  if (settings.data === undefined) {
    return (
      <>
        <SystemHeader />
        <div className="p-5">
          <Alert variant="destructive">
            <TriangleAlert />
            <AlertTitle>Couldn&apos;t load settings</AlertTitle>
            <AlertDescription>Try refreshing the page.</AlertDescription>
          </Alert>
        </div>
      </>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {settings.isError && (
        <div className="shrink-0 border-b border-border p-3">
          <StaleDataAlert
            what="settings"
            onRetry={() => void settings.refetch()}
            isRetrying={settings.isFetching}
          />
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col">
        <SettingsForm settings={settings.data} />
      </div>
    </div>
  );
}
