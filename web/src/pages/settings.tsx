import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useBlocker, useLocation } from "react-router";
import {
  Database,
  Link2,
  ListChecks,
  Lock,
  Router,
  ScrollText,
  Server,
  ShieldBan,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { useForm, useWatch, type Control } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertTitle,
  Badge,
  Button,
  cn,
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  Input,
  Skeleton,
} from "@e412/rnui-react";
import { ApiError } from "../api/client";
import type { Settings } from "../api/types";
import { useBackup, useSettings, useUpdateSetting } from "../hooks/use-settings";
import { useDHCPEnabled } from "../hooks/use-dhcp";
import { MCPSettings } from "../components/mcp-settings";
import { PasskeySettings } from "../components/passkeys";
import { useMe, useReadOnly } from "../hooks/use-auth";
import { useManagedBy } from "../hooks/use-sync";
import { OIDCDialog } from "../components/oidc-settings";
import { ManagedNotice } from "../components/managed-notice";
import { ProtocolsField } from "../components/protocols-field";
import { QueryExclusionsField } from "../components/query-exclusions-field";
import { StaleDataAlert } from "../components/stale-data-alert";
import { SyncDescription, SyncField } from "../components/sync-field";
import { UpstreamsField } from "../components/upstreams-field";
import { WARNING_STRIP_TINT } from "../components/warning-strip";
import { formatBytes } from "../lib/format";
import { splitHostPort } from "../lib/hostport";
import { rhfName } from "../lib/rhf-name";
import { parseUpstreams } from "../lib/upstreams";

interface SelectOption {
  value: string;
  /** The stored value, shown verbatim — these are the strings the API,
   * the config file and the docs all use. */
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
    title: "Upstreams",
    description: "Where queries go when not answered locally.",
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
        label: "Upstream strategy",
        options: [
          { value: "race", label: "race", hint: "All at once, first good answer." },
          { value: "fastest", label: "fastest", hint: "By measured latency." },
          { value: "failover", label: "failover", hint: "In the order listed." },
        ],
        schema: oneOfSchema(["failover", "fastest", "race"]),
      },
    ],
  },
  {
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
            label: "null-ip",
            sample: "0.0.0.0",
            hint: "Unroutable address.",
          },
          {
            value: "nxdomain",
            label: "nxdomain",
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
    title: "Query Logging",
    description: "What gets recorded per query, and how long it and its statistics are kept.",
    icon: ScrollText,
    fields: [
      {
        key: "qlog.privacy",
        kind: "select",
        label: "Query log privacy",
        options: [
          {
            value: "full",
            label: "full",
            sample: "192.168.11.104",
            hint: "Client IP as seen.",
          },
          { value: "anon", label: "anon", sample: "192.168.11.0", hint: "Last octet masked." },
          { value: "none", label: "none", sample: "—", hint: "Nothing logged. History stays." },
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
    title: "Lists",
    description: "How often subscribed block/allow lists are re-fetched.",
    icon: ListChecks,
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
    title: "Protocols",
    description: "Encrypted DNS served to clients.",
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
    title: "Sync",
    description: <SyncDescription />,
    icon: Link2,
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

/** A one-of choice as a list of rows, not a select. */
function SettingRadioList({
  field,
  value,
  onChange,
}: {
  field: SettingField & { kind: "select" };
  value: string;
  onChange: (next: string) => void;
}) {
  // aria-label rather than an sr-only <legend>: the visible FormLabel above
  // already carries this text, and a legend would put a second copy of it in
  // both the DOM and the accessibility tree.
  return (
    <fieldset aria-label={field.label} className="flex flex-col border border-border">
      {field.options.map((option) => (
        <label
          key={option.value}
          className="grid cursor-pointer grid-cols-[14px_1fr] items-start gap-2.5 border-b border-border-muted p-2.5 last:border-b-0 has-[:checked]:bg-accent"
        >
          <input
            type="radio"
            name={rhfName(field.key)}
            value={option.value}
            checked={value === option.value}
            onChange={() => onChange(option.value)}
            className="peer sr-only"
          />
          <span
            aria-hidden
            className="mt-0.5 size-3 border border-border peer-checked:border-primary peer-checked:bg-primary peer-checked:shadow-[inset_0_0_0_2px_var(--background)] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring"
          />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="flex items-baseline gap-2">
              <span className="font-mono text-xs peer-checked:font-semibold">{option.label}</span>
              {option.sample && (
                <span className="font-mono text-xs text-muted-foreground">{option.sample}</span>
              )}
            </span>
            {option.hint && (
              <span className="text-xs text-pretty text-muted-foreground">{option.hint}</span>
            )}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

function SettingRow({
  field,
  control,
}: {
  field: SettingField;
  control: Control<SettingsFormValues>;
}) {
  const name = rhfName(field.key);

  return (
    <FormField
      control={control}
      name={name}
      render={({ field: rhfField, fieldState }) => {
        return (
          <FormItem
            className={cn(
              "min-w-0",
              field.key === "qlog.privacy" && "sm:row-span-2",
              field.kind === "exclusions" && "col-span-full",
            )}
          >
            <div className="flex items-baseline gap-2">
              <FormLabel>{field.label}</FormLabel>
              <span className="font-mono text-xs text-muted-foreground">{field.key}</span>
              {/* What is unsaved, at the one field it's on — the same fact
                  SaveBar states for the form as a whole. */}
              {fieldState.isDirty && <span aria-hidden className="ml-auto size-1.5 bg-warning" />}
            </div>

            {/* The Protocols group renders its own controls. */}
            {field.kind === "select" ? (
              <SettingRadioList field={field} value={rhfField.value} onChange={rhfField.onChange} />
            ) : field.kind === "upstreams" ? (
              <UpstreamsField value={rhfField.value} onChange={rhfField.onChange} />
            ) : field.kind === "exclusions" ? (
              <QueryExclusionsField value={rhfField.value} onChange={rhfField.onChange} />
            ) : field.kind === "opaque" ? null : (
              <FormControl>
                <Input
                  {...rhfField}
                  inputMode={field.kind === "int" ? "numeric" : undefined}
                  placeholder={field.kind === "text" ? field.placeholder : undefined}
                  autoComplete="off"
                  className={cn(
                    field.kind === "text" && "font-mono",
                    field.kind === "int" && "w-32",
                  )}
                />
              </FormControl>
            )}

            {fieldState.error ? (
              <FormMessage />
            ) : "description" in field && field.description ? (
              <FormDescription>{field.description}</FormDescription>
            ) : null}
          </FormItem>
        );
      }}
    />
  );
}

// --- skeleton --------------------------------------------------------------

function SettingsSkeleton() {
  return (
    <div className="flex flex-col" aria-hidden="true">
      {Array.from({ length: 4 }).map((_, i) => (
        <div key={i} className="grid grid-cols-[288px_1fr] border-b border-border">
          <div className="flex flex-col gap-2 border-r border-border p-5">
            <Skeleton className="h-5 w-32" />
            <Skeleton className="h-4 w-28" />
          </div>
          <div className="flex flex-col gap-3 p-5">
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-2/3" />
          </div>
        </div>
      ))}
    </div>
  );
}

// --- save bar --------------------------------------------------------------

function SaveBar({
  hotCount,
  restartCount,
  isSubmitting,
  managed,
  onDiscard,
}: {
  hotCount: number;
  restartCount: number;
  isSubmitting: boolean;
  /** This box follows a main, so some of the bands below are read-only. */
  managed: boolean;
  onDiscard: () => void;
}) {
  const total = hotCount + restartCount;
  const dirty = total > 0;

  // Says only which of the two it is. The sections are already badged, so
  // the mixed case does not need to re-explain the split.
  let detail = "";
  if (restartCount > 0 && hotCount > 0) {
    detail = "Some need a restart.";
  } else if (restartCount > 0) {
    detail = "Needs a restart.";
  } else if (hotCount > 0) {
    detail = "Applies on save.";
  }

  return (
    <div
      className={cn(
        "flex shrink-0 items-center gap-3.5 border-b border-border px-5 py-2.5",
        dirty && WARNING_STRIP_TINT,
      )}
    >
      <output className="flex min-w-0 items-baseline gap-2.5">
        <span
          className={cn(
            "font-mono text-xs font-semibold tracking-widest whitespace-nowrap uppercase",
            dirty ? "text-warning-foreground" : "text-muted-foreground",
          )}
        >
          {dirty ? `${total} unsaved ${total === 1 ? "change" : "changes"}` : "All changes saved"}
        </span>
        <span className="text-sm text-muted-foreground">{detail}</span>
      </output>
      <div className="ml-auto flex items-center gap-3">
        {/* Beside the controls it qualifies, as on every other synced
            screen — here the disabled thing is whole bands rather than one
            button, and this bar is what saves the ones that are left. */}
        {managed && <ManagedNotice />}
        <Button type="button" size="sm" variant="ghost" disabled={!dirty} onClick={onDiscard}>
          Discard
        </Button>
        <Button type="submit" size="sm" disabled={!dirty || isSubmitting}>
          {isSubmitting ? "Saving…" : "Save changes"}
        </Button>
      </div>
    </div>
  );
}

// --- form ------------------------------------------------------------------

function SettingsForm({ settings }: { settings: Settings }) {
  const viewer = useReadOnly();
  const local = useMe().data?.auth_method !== "oidc";
  const [mcpOpen, setMCPOpen] = useState(false);
  const [passkeysOpen, setPasskeysOpen] = useState(false);
  const [oidcOpen, setOIDCOpen] = useState(false);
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
  const hotCount = changedFields.length - restartCount;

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

  /**
   * Land on the band a fragment names — the top bar's replica chip links to
   * `/settings#sync`.
   */
  useEffect(() => {
    if (hash === "") return;
    document.getElementById(hash.slice(1))?.scrollIntoView();
  }, [hash]);

  /**
   * Nothing here is saved until Save is pressed, and every other screen in
   * this app writes as you go — so leaving is the one action that can lose
   * work, and it used to do it silently.
   */
  const blocker = useBlocker(changedFields.length > 0);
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

  return (
    <Form {...form}>
      <form
        className="flex h-full min-h-0 flex-col"
        onSubmit={(e) => void form.handleSubmit(onSubmit)(e)}
        noValidate
      >
        <SaveBar
          hotCount={hotCount}
          restartCount={restartCount}
          isSubmitting={form.formState.isSubmitting}
          managed={managedBy !== ""}
          onDiscard={() => form.reset(baselineRef.current)}
        />

        {/* Keep visually hidden form controls positioned inside this scroll region. */}
        <div className="relative min-h-0 flex-1 overflow-y-auto">
          <fieldset disabled={viewer} className="contents">
            {SETTING_GROUPS.filter((group) => !group.needsDHCP || dhcpEnabled).map((group) => {
              const restart = groupNeedsRestart(group);
              // A synced key on a replica belongs to the main, so the row is shown
              // with its value and none of its controls.
              const body = group.render
                ? group.render(form.control)
                : group.fields.map((field) =>
                    managedBy !== "" && !isLocalKey(field.key) ? (
                      <fieldset key={field.key} disabled className="contents">
                        <SettingRow field={field} control={form.control} />
                      </fieldset>
                    ) : (
                      <SettingRow key={field.key} field={field} control={form.control} />
                    ),
                  );
              return (
                <section
                  key={group.title}
                  // The top bar's replica chip links to /settings#sync; every
                  // band gets one by the same rule rather than Sync alone
                  // getting a special case.
                  id={group.title.toLowerCase().replace(/\s+/g, "-")}
                  className={cn(
                    "grid grid-cols-[288px_1fr] border-b border-border",
                    restart && "bg-warning/4",
                  )}
                >
                  <div
                    className={cn(
                      "flex flex-col items-start gap-2 border-r border-border p-5",
                      restart && "shadow-[inset_3px_0_0_var(--warning)]",
                    )}
                  >
                    <h2 className="font-heading text-base font-semibold">{group.title}</h2>
                    {restart && <Badge variant="warning-light">Needs a restart</Badge>}
                    <p className="text-xs text-pretty text-muted-foreground">{group.description}</p>
                  </div>
                  <div
                    className={cn(
                      group.render
                        ? "flex flex-col gap-3 px-5 py-4"
                        : cn(
                            "grid items-start gap-5 p-5",
                            group.fields.filter((field) => field.kind !== "exclusions").length >= 4
                              ? "sm:grid-cols-4"
                              : group.fields.length > 1
                                ? "sm:grid-cols-2"
                                : "max-w-sm",
                          ),
                    )}
                  >
                    {body}
                  </div>
                </section>
              );
            })}
          </fieldset>
          {!viewer && (
            <>
              <section id="oidc" className="grid grid-cols-[288px_1fr] border-b border-border">
                <div className="flex flex-col gap-2 border-r border-border p-5">
                  <h2 className="font-heading text-base font-semibold">Single sign-on</h2>
                  <p className="text-xs text-pretty text-muted-foreground">
                    Configure OpenID Connect for this instance. Local login remains available.
                  </p>
                </div>
                <div className="flex items-center px-5 py-4">
                  <Button type="button" variant="outline" onClick={() => setOIDCOpen(true)}>
                    Configure OIDC
                  </Button>
                </div>
              </section>
              {local && (
                <section
                  id="passkeys"
                  className="grid grid-cols-[288px_1fr] border-b border-border"
                >
                  <div className="flex flex-col gap-2 border-r border-border p-5">
                    <h2 className="font-heading text-base font-semibold">Passkeys</h2>
                    <p className="text-xs text-pretty text-muted-foreground">
                      Allow passwordless sign-in for the local administrator.
                    </p>
                  </div>
                  <div className="flex items-center px-5 py-4">
                    <Button type="button" variant="outline" onClick={() => setPasskeysOpen(true)}>
                      Configure passkeys
                    </Button>
                  </div>
                </section>
              )}
              {local && (
                <section id="mcp" className="grid border-b border-border sm:grid-cols-[288px_1fr]">
                  <div className="flex flex-col gap-2 border-r border-border p-5">
                    <h2 className="font-heading text-base font-semibold">MCP server</h2>
                    <p className="text-xs text-pretty text-muted-foreground">
                      Connect AI agents with OAuth or an MCP token.
                    </p>
                  </div>
                  <div className="flex items-center px-5 py-4">
                    <Button type="button" variant="outline" onClick={() => setMCPOpen(true)}>
                      Configure MCP
                    </Button>
                  </div>
                </section>
              )}
              <BackupBand />
            </>
          )}
        </div>
      </form>

      {mcpOpen && local && <MCPSettings close={() => setMCPOpen(false)} />}
      {passkeysOpen && local && <PasskeySettings close={() => setPasskeysOpen(false)} />}
      {oidcOpen && <OIDCDialog close={() => setOIDCOpen(false)} />}

      {/* The question, and only the question — what would be lost is on the
          bar above, and the two buttons are the two answers. */}
      <AlertDialog
        open={blocker.state === "blocked"}
        onOpenChange={(open) => {
          if (!open) blocker.reset?.();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Leave without saving?</AlertDialogTitle>
            <AlertDialogDescription>
              {changedFields.length} {changedFields.length === 1 ? "change" : "changes"} will be
              discarded.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => blocker.reset?.()}>Stay</AlertDialogCancel>
            <AlertDialogAction onClick={() => blocker.proceed?.()}>Leave</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Form>
  );
}

function BackupBand() {
  const backup = useBackup();

  return (
    <section className="grid grid-cols-[288px_1fr] border-b border-border">
      <div className="flex flex-col items-start gap-2 border-r border-border p-5">
        <h2 className="font-heading text-base font-semibold">Backup</h2>
        <p className="text-xs text-pretty text-muted-foreground">
          Creates a manual SQLite backup in the data directory.
        </p>
      </div>
      <div className="flex flex-col items-start gap-3 px-5 py-4">
        {/* type="button": this sits inside the settings form, and a bare
            button in a form submits it. */}
        <Button
          type="button"
          variant="outline"
          disabled={backup.isPending}
          onClick={() => backup.mutate()}
        >
          {backup.isPending ? "Backing up…" : "Back up now"}
        </Button>
        {backup.data && (
          <p className="text-xs text-muted-foreground">
            <span className="font-mono break-all text-foreground">{backup.data.path}</span> ·{" "}
            {formatBytes(backup.data.bytes)}
          </p>
        )}
        {backup.error && (
          <p className="text-xs text-destructive">
            {backup.error instanceof ApiError
              ? backup.error.message
              : "Couldn't write the backup — try again"}
          </p>
        )}
      </div>
    </section>
  );
}

// --- page ------------------------------------------------------------------

/**
 * Settings — the 27 keys in internal/api/settings_handlers.go's
 * editableSettings, saved together rather than one at a time.
 */
export function SettingsPage() {
  const settings = useSettings();

  if (settings.isPending) return <SettingsSkeleton />;

  if (settings.data === undefined) {
    return (
      <div className="p-5">
        <Alert variant="destructive">
          <TriangleAlert />
          <AlertTitle>Couldn&apos;t load settings</AlertTitle>
          <AlertDescription>Try refreshing the page.</AlertDescription>
        </Alert>
      </div>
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
      <div className="min-h-0 flex-1">
        <SettingsForm settings={settings.data} />
      </div>
    </div>
  );
}
