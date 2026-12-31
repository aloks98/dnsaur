/** Keep encrypted upstream parsing consistent with internal/upstream/addr.go. */

import { joinHostPort, splitHostPortOptional } from "./hostport";

export type UpstreamScheme = "udp" | "tls" | "https";

export interface Upstream {
  scheme: UpstreamScheme;
  addr: string;
  verifyName: string;
  path: string;
  canonical: string;
}

export type UpstreamErrorCode =
  | "host_not_ip"
  | "missing_name"
  | "name_on_plain"
  | "mixed_schemes"
  | "bad_scheme"
  | "bad_addr"
  | "bad_url"
  | "empty";

interface UpstreamError {
  code: UpstreamErrorCode;
  entry: string;
  message: string;
}

type ParseResult = { ok: true; entries: Upstream[] } | { ok: false; error: UpstreamError };

// Default ports and path, applied when the entry omits them — mirrors
// addr.go's defaultPlainPort / defaultDoTPort / defaultDoHPort / defaultDoHPath.
const DEFAULT_PLAIN_PORT = "53";
const DEFAULT_DOT_PORT = "853";
const DEFAULT_DOH_PORT = "443";
const DEFAULT_DOH_PATH = "/dns-query";

function fail(entry: string, code: UpstreamErrorCode, message: string): UpstreamError {
  return { code, entry, message };
}

/** The bracket-free form of a host, whether or not it arrived bracketed. */
function bareHost(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

/** Match the Go parser's port range even when the URL parser accepts the input. */
function isValidPort(port: string): boolean {
  if (!/^\d+$/.test(port)) return false;
  const n = Number(port);
  return n >= 1 && n <= 65535;
}

/** Reject unbracketed IPv6 and ports outside 1–65535 before URL parsing. */
function checkEncryptedAuthority(raw: string): UpstreamError | null {
  let authority = rawAuthority(raw);
  const at = authority.lastIndexOf("@");
  if (at >= 0) authority = authority.slice(at + 1); // drop userinfo; bad_url handles it later
  // A single colon may separate the host and port.
  if ((authority.match(/:/g)?.length ?? 0) >= 2 && !authority.startsWith("[")) {
    return fail(
      raw,
      "bad_addr",
      `"${authority}" is an IPv6 address and needs brackets here: write [${authority}]`,
    );
  }
  const { port } = splitHostPortOptional(authority);
  if (port === "") return null; // no port stated: the scheme's default applies
  if (!isValidPort(port)) return fail(raw, "bad_addr", `"${port}" is not a port number`);
  return null;
}

function rawAuthority(raw: string): string {
  let authority = raw.slice(raw.indexOf("://") + 3);
  const cut = authority.search(/[/?#]/);
  if (cut >= 0) authority = authority.slice(0, cut);
  return authority;
}

/** Whether the raw authority carries userinfo at all — presence, not content. */
function hasUserinfo(raw: string): boolean {
  return rawAuthority(raw).includes("@");
}

function isIPv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  return parts.every(
    (p) => /^\d{1,3}$/.test(p) && Number(p) <= 255 && (p === "0" || !p.startsWith("0")),
  );
}

/**
 * Whether `host` (as returned by `URL.hostname`, brackets already stripped for IPv6)
 * is an IP literal.
 */
function isIPLiteral(host: string): boolean {
  if (isIPv4(host)) return true;
  if (!host.includes(":")) return false;
  try {
    const probe = new URL(`http://[${host}]`);
    // Check that the parsed hostname preserves the original brackets.
    return probe.hostname === `[${host}]`;
  } catch {
    return false;
  }
}

/**
 * Applies exactly the treatment the plain path always has: split, default the port
 * to 53, bracket a bare IPv6 literal so the appended port parses.
 */
function parsePlainEntry(raw: string, hostPort: string): ParseResult {
  const hashIdx = hostPort.indexOf("#");
  if (hashIdx >= 0) {
    const name = hostPort.slice(hashIdx + 1);
    return {
      ok: false,
      error: fail(
        raw,
        "name_on_plain",
        `"#${name}" only applies to tls:// and https:// upstreams, where it names the certificate to check`,
      ),
    };
  }
  let addr = hostPort;
  // Apply the default port only when the input fails Go's host and port split rules.
  const alreadyHasPort = (() => {
    if (addr.startsWith("[")) {
      const end = addr.indexOf("]");
      return end >= 0 && addr.slice(end + 1).startsWith(":") && addr.slice(end + 2).length > 0;
    }
    const i = addr.lastIndexOf(":");
    return i >= 0 && addr.slice(0, i).split(":").length === 1;
  })();
  if (!alreadyHasPort) {
    if (addr.includes(":") && !addr.startsWith("[")) {
      addr = `[${addr}]:${DEFAULT_PLAIN_PORT}`;
    } else {
      addr = `${addr}:${DEFAULT_PLAIN_PORT}`;
    }
  }
  return {
    ok: true,
    entries: [{ scheme: "udp", addr, verifyName: "", path: "", canonical: addr }],
  };
}

/** Return null for malformed percent escapes. */
function decodeFragment(u: URL): string | null {
  if (u.hash === "") return "";
  try {
    return decodeURIComponent(u.hash.slice(1));
  } catch {
    return null;
  }
}

function parseEncryptedEntry(
  raw: string,
  u: URL,
  scheme: "tls" | "https",
  defaultPort: string,
  defaultPath: string,
): ParseResult {
  // joinHostPort restores IPv6 brackets when formatting the address.
  const host = bareHost(u.hostname);
  const port = u.port;
  if (host === "") {
    return { ok: false, error: fail(raw, "bad_addr", "no address") };
  }
  // Require an IP address to avoid a DNS bootstrap loop.
  if (!isIPLiteral(host)) {
    return {
      ok: false,
      error: fail(
        raw,
        "host_not_ip",
        `"${host}" is a name, and an encrypted upstream needs an address here: write ${scheme}://<address>#${host}`,
      ),
    };
  }
  let effectivePort = port;
  if (effectivePort === "") {
    effectivePort = defaultPort;
  } else if (!isValidPort(effectivePort)) {
    return { ok: false, error: fail(raw, "bad_addr", `"${effectivePort}" is not a port number`) };
  }
  const verifyName = decodeFragment(u);
  if (verifyName === null) {
    return { ok: false, error: fail(raw, "bad_url", "not a valid URL: malformed percent-escape") };
  }
  if (verifyName === "") {
    return {
      ok: false,
      error: fail(
        raw,
        "missing_name",
        `missing "#name": an encrypted upstream needs the name its certificate must present, e.g. ${raw}#dns.example.net`,
      ),
    };
  }
  const addr = joinHostPort(host, effectivePort);
  let path = "";
  if (defaultPath !== "") {
    path = u.pathname;
    if (path === "" || path === "/") path = defaultPath;
  }
  const canonical = `${scheme}://${addr}${path}#${verifyName}`;
  return {
    ok: true,
    entries: [{ scheme, addr, verifyName, path, canonical }],
  };
}

function parseEntry(raw: string): ParseResult {
  // Keep bare addresses out of the URL parser so their colons cannot be mistaken for scheme
  // separators.
  if (!raw.includes("://")) {
    return parsePlainEntry(raw, raw);
  }

  // Check the port before URL parsing to preserve the server's validation error codes.
  const schemeToken = raw.slice(0, raw.indexOf("://")).toLowerCase();
  if (schemeToken === "tls" || schemeToken === "https") {
    const authorityErr = checkEncryptedAuthority(raw);
    if (authorityErr) return { ok: false, error: authorityErr };
  }

  // Userinfo is rejected by presence, not content, for every scheme — see
  // hasUserinfo.
  if (hasUserinfo(raw)) {
    return {
      ok: false,
      error: fail(raw, "bad_url", "a username or password has no meaning on a DNS upstream"),
    };
  }

  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    // Deliberately uncovered by any fixture case.
    return { ok: false, error: fail(raw, "bad_url", "not a valid URL") };
  }

  if (u.search !== "") {
    return {
      ok: false,
      error: fail(raw, "bad_url", "a query string has no meaning on a DNS upstream"),
    };
  }

  // URL lowercases the protocol and keeps the trailing ":".
  const scheme = u.protocol.slice(0, -1);
  switch (scheme) {
    case "udp": {
      const fragment = decodeFragment(u);
      if (fragment === null) {
        return {
          ok: false,
          error: fail(raw, "bad_url", "not a valid URL: malformed percent-escape"),
        };
      }
      if (fragment !== "") {
        return {
          ok: false,
          error: fail(
            raw,
            "name_on_plain",
            `"#${fragment}" only applies to tls:// and https:// upstreams, where it names the certificate to check`,
          ),
        };
      }
      const trimmedPath = u.pathname.replace(/^\/+|\/+$/g, "");
      if (trimmedPath !== "") {
        return {
          ok: false,
          error: fail(raw, "bad_url", "a path has no meaning on a plain DNS upstream"),
        };
      }
      return parsePlainEntry(raw, u.host);
    }
    case "tls":
      return parseEncryptedEntry(raw, u, "tls", DEFAULT_DOT_PORT, "");
    case "https":
      return parseEncryptedEntry(raw, u, "https", DEFAULT_DOH_PORT, DEFAULT_DOH_PATH);
    default:
      return {
        ok: false,
        error: fail(
          raw,
          "bad_scheme",
          `unknown transport "${scheme}": use udp://, tls:// or https:// (or no scheme for plain DNS)`,
        ),
      };
  }
}

/** Parses the comma-separated `upstreams` setting value. */
export function parseUpstreams(value: string): ParseResult {
  const rawEntries = value.split(",");
  const out: Upstream[] = [];
  for (const rawEntry of rawEntries) {
    const trimmed = rawEntry.trim();
    if (trimmed === "") continue;
    const result = parseEntry(trimmed);
    if (!result.ok) return result;
    out.push(...result.entries);
  }
  if (out.length === 0) {
    return { ok: false, error: fail("", "empty", "no upstreams configured") };
  }
  // Mixing transports would mean some queries are encrypted and some are
  // not, with nothing on screen or in the log saying which.
  for (const entry of out.slice(1)) {
    if (entry.scheme !== out[0].scheme) {
      return {
        ok: false,
        error: fail(
          "",
          "mixed_schemes",
          `every upstream must use the same transport, but the list mixes ${out[0].scheme} and ${entry.scheme}`,
        ),
      };
    }
  }
  return { ok: true, entries: out };
}

/**
 * The port an entry of this scheme uses when it does not state one — addr.go's
 * defaultPlainPort/defaultDoTPort/defaultDoHPort.
 */
export function defaultPortFor(scheme: UpstreamScheme): string {
  if (scheme === "tls") return DEFAULT_DOT_PORT;
  if (scheme === "https") return DEFAULT_DOH_PORT;
  return DEFAULT_PLAIN_PORT;
}

/** Format an encrypted upstream as scheme://addr[path]#name. */
export function buildUpstream(
  scheme: UpstreamScheme,
  addr: string,
  verifyName: string,
  path = "",
): string {
  if (scheme === "udp") return addr;
  const effectivePath =
    scheme === "https" ? (path === "" || path === "/" ? DEFAULT_DOH_PATH : path) : "";
  return `${scheme}://${addr}${effectivePath}#${verifyName}`;
}
