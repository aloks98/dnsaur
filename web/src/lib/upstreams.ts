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

/** Digits only, 1-65535 — the same rule addr.go's checkEncryptedPort and
 * parseEncryptedEntry apply by hand, independent of the URL parser. */
function isValidPort(port: string): boolean {
  if (!/^\d+$/.test(port)) return false;
  const n = Number(port);
  return n >= 1 && n <= 65535;
}

/**
 * Validates the authority of a tls:// or https:// entry by hand, independent of the
 * URL parser: an unbracketed IPv6 literal first, then the port — literal digits, in
 * range 1-65535.
 */
function checkEncryptedAuthority(raw: string): UpstreamError | null {
  let authority = rawAuthority(raw);
  const at = authority.lastIndexOf("@");
  if (at >= 0) authority = authority.slice(at + 1); // drop userinfo; bad_url handles it later
  // Two or more colons with no bracket in front of them: an IPv6 literal
  // written bare. One colon is host:port, which is the ordinary case.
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

/**
 * The authority component of a `scheme://...` entry, before path, query or
 * fragment — what `checkEncryptedPort` extracts to find the port and
 * `hasUserinfo` extracts to find a bare "@".
 */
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
    // A malformed bracketed host falls back to some other hostname reading
    // in a WHATWG parser rather than throwing, so confirm the brackets
    // round-tripped instead of trusting that construction alone succeeded.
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
  // Mirror net.SplitHostPort's success test: a bracketed IPv6 literal with a
  // port, or a bare host:port, already splits; anything else gets the
  // default port appended (bracketing first if it is a bare IPv6 literal).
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

/**
 * Handles tls:// and https://, which share every rule that makes an
 * encrypted upstream different: the host must be an address, and the
 * certificate name must be stated. Mirrors addr.go's parseEncryptedEntry.
 */
/**
 * The fragment of `u`, percent-decoded — or `null` when the fragment holds a
 * malformed escape such as `%zz`.
 */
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
  // Normalized to bracket-free here (see bareHost); the canonical form
  // puts the brackets back via joinHostPort.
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
  // u.hash includes the leading "#". decodeFragment does the percent-decode
  // and reports a malformed escape as null rather than throwing.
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
  // A bare entry (no "://") takes the plain path: new URL("1.1.1.1:53")
  // reads "1.1.1.1" as the protocol, exactly as Go's url.Parse does, so the
  // URL constructor must not see this input at all.
  if (!raw.includes("://")) {
    return parsePlainEntry(raw, raw);
  }

  // The port has to be validated before the URL constructor ever sees the
  // entry — see the module comment on why this module never lets the URL
  // parser decide a code the fixture pins. Only tls:// and https:// get
  // this check; see parsePlainEntry for the bare/udp:// path.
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
