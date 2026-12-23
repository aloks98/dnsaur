/** Mirror the server's notify_to grammar for inline validation. */

import { canonicalDomainName, isValidACLKeyName, parseAddress } from "./acl";
import { splitHostPort } from "./hostport";

const NOTIFY_KEY_PREFIX = "key:";
/** notifyto.go's own default — `zones.DefaultPrimaryPort`, the port any
 * other DNS server is reached on, reused for a target that names none. */
const DEFAULT_NOTIFY_PORT = 53;
/** RFC 1035 §3.1's ceiling on one label, mirrored the same way acl.ts's own
 * `MAX_LABEL_LENGTH` does. */
const MAX_LABEL_LENGTH = 63;

/** One parsed target — mirrors Go's `NotifyTarget`. `port` always has the
 * default applied; `key` is `""` for an unsigned target, otherwise already
 * canonical (lowercase, trailing dot). */
type NotifyTarget = { host: string; port: number; key: string };

type NotifyToParseResult = { ok: true; targets: NotifyTarget[] } | { ok: false; error: string };

type TargetResult = { ok: true; target: NotifyTarget } | { ok: false; error: string };

/** Parses `s` into the targets a NOTIFY would be sent to. */
export function parseNotifyTo(s: string): NotifyToParseResult {
  const targets: NotifyTarget[] = [];
  for (const raw of s.split(",")) {
    const field = raw.trim();
    if (field === "") continue;
    const result = parseNotifyTarget(field);
    if (!result.ok) return result;
    targets.push(result.target);
  }
  return { ok: true, targets };
}

/**
 * Every canonical TSIG key name `s` names, in the order they appear — the TSIG keys
 * screen's usage count.
 */
export function notifyKeyNames(s: string): string[] {
  const result = parseNotifyTo(s);
  if (!result.ok) return [];
  const names: string[] = [];
  for (const target of result.targets) {
    if (target.key !== "") names.push(target.key);
  }
  return names;
}

function parseNotifyTarget(field: string): TargetResult {
  // The key is a suffix on the entry, so it comes off before the host is
  // looked at — otherwise a host:port split would see the whole string.
  let hostPart = field;
  let key = "";
  const spaceIndex = indexOfSpaceOrTab(field);
  if (spaceIndex >= 0) {
    hostPart = field.slice(0, spaceIndex).trim();
    const rest = field.slice(spaceIndex).trim();
    // Exactly one trailing token, and it must be the key.
    if (!rest.toLowerCase().startsWith(NOTIFY_KEY_PREFIX)) {
      return {
        ok: false,
        error: `notify target "${field}": expected \`key:<name>\` after the host`,
      };
    }
    const name = rest.slice(NOTIFY_KEY_PREFIX.length).trim();
    if (/[ \t]/.test(name)) {
      return {
        ok: false,
        error: `notify target "${field}": only one \`key:<name>\` is allowed, and it must be the last token`,
      };
    }
    if (!isValidACLKeyName(name)) {
      return { ok: false, error: `notify target "${field}": key name must be a domain name` };
    }
    key = canonicalDomainName(name);
  }

  // Catch a lone key before host:port parsing mistakes the key name for a port.
  if (hostPart.toLowerCase().startsWith(NOTIFY_KEY_PREFIX)) {
    return { ok: false, error: `notify target "${field}": needs a host before the key` };
  }

  // `net.SplitHostPort` never returns anything but a `*net.AddrError`, and
  // `parseNotifyTarget` catches every one of those the same way — the whole
  // field becomes the host, with no port. That includes the two legal
  // no-port shapes: a bare host with no colon, and a bare IPv6 literal.
  const split = splitHostPort(hostPart);
  const host = split ? split.host : hostPart;
  const portStr = split ? split.port : "";

  let port = DEFAULT_NOTIFY_PORT;
  if (portStr !== "") {
    if (!/^\d+$/.test(portStr) || Number(portStr) === 0 || Number(portStr) > 65535) {
      return { ok: false, error: `notify target "${field}": port must be between 1 and 65535` };
    }
    port = Number(portStr);
  }

  if (!isValidNotifyHost(host)) {
    return {
      ok: false,
      error: `notify target "${field}": host must be an IP address or a domain name`,
    };
  }
  return { ok: true, target: { host, port, key } };
}

function indexOfSpaceOrTab(s: string): number {
  for (let i = 0; i < s.length; i++) {
    if (s[i] === " " || s[i] === "\t") return i;
  }
  return -1;
}

function isValidNotifyHost(host: string): boolean {
  if (parseAddress(host) !== null) return true;
  if (host === "" || /[ \t\r\n/\\:]/.test(host)) return false;
  const trimmed = host.endsWith(".") ? host.slice(0, -1) : host;
  const labels = trimmed.split(".");
  return labels.every((label) => label !== "" && label.length <= MAX_LABEL_LENGTH);
}

// ── The roll-up ──────────────────────────────────────────────────────────

/** The four states `GET /zones/{id}/notifies` reports, derived server-side
 * (`notifyStateOf`, internal/api/notifies_handlers.go) — never left to the
 * client to infer from the raw columns, so two clients can never disagree
 * about it. */
type NotifyState = "never" | "current" | "retrying" | "gave_up";

/**
 * Whether a target's state counts as *behind* — the roll-up's own count, and the
 * same rule that decides which targets earn a row of their own before the caret is
 * opened.
 */
export function isNotifyBehind(state: NotifyState): boolean {
  return state === "retrying" || state === "gave_up";
}

interface NotifyRollup {
  /** "no targets" / "all 4 current" / "3 of 4 current, 1 never notified" /
   * "2 of 4 behind". */
  label: string;
  behind: number;
  total: number;
}

/** How many of `targets` have never been notified — the one fact that
 * splits a behind-free group into "all current" and "current, but not all
 * of it". Shared by `notifyRollup`'s own resting branch and
 * `notifyRestLabel` below, which describes the same kind of group (never
 * a behind target in it — those already have a row of their own). */
function neverNotifiedCount(targets: readonly { state: NotifyState }[]): number {
  return targets.filter((t) => t.state === "never").length;
}

/**
 * The zone detail page's whole answer to "is NOTIFY working here?" in one line — the
 * glance that stands in for four rows saying "current" four times.
 */
export function notifyRollup(targets: readonly { state: NotifyState }[]): NotifyRollup {
  const total = targets.length;
  if (total === 0) return { label: "no targets", behind: 0, total: 0 };
  const behind = targets.filter((t) => isNotifyBehind(t.state)).length;
  if (behind > 0) return { label: `${behind} of ${total} behind`, behind, total };
  const never = neverNotifiedCount(targets);
  const label =
    never === 0
      ? `all ${total} current`
      : `${total - never} of ${total} current, ${never} never notified`;
  return { label, behind: 0, total };
}

/**
 * "+N current" / "+N never notified" / "+N current, M never notified" — the row
 * list's own hint for whatever the caret hasn't opened yet.
 */
export function notifyRestLabel(targets: readonly { state: NotifyState }[]): string {
  const never = neverNotifiedCount(targets);
  const current = targets.length - never;
  if (never === 0) return `+ ${current} current`;
  if (current === 0) return `+ ${never} never notified`;
  return `+ ${current} current, ${never} never notified`;
}
