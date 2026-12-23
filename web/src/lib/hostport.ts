/**
 * One `host:port` grammar for the whole dashboard — a TypeScript reading of Go's
 * `net.SplitHostPort`/`net.JoinHostPort`, which is what the server side of every
 * field that uses this eventually runs.
 */

interface HostPort {
  host: string;
  /** "" only from `splitHostPortOptional`, and only when none was stated. */
  port: string;
}

/** The shared parse. */
function parse(hostport: string): (HostPort & { hadPort: boolean }) | null {
  if (hostport.startsWith("[")) {
    const end = hostport.indexOf("]");
    if (end < 0) return null;
    if (hostport.slice(1).includes("[")) return null;
    if (hostport.slice(end + 1).includes("]")) return null;
    const host = hostport.slice(1, end);
    const rest = hostport.slice(end + 1);
    if (rest === "") return { host, port: "", hadPort: false };
    if (!rest.startsWith(":")) return null;
    const port = rest.slice(1);
    if (port.includes(":")) return null; // too many colons
    return { host, port, hadPort: true };
  }
  if (hostport.includes("[") || hostport.includes("]")) return null;
  const lastColon = hostport.lastIndexOf(":");
  if (lastColon < 0) return { host: hostport, port: "", hadPort: false };
  const host = hostport.slice(0, lastColon);
  // More than one colon with no brackets: a bare IPv6 literal (or genuinely
  // too many colons). Either way the last colon is not a port separator.
  if (host.includes(":")) return null;
  return { host, port: hostport.slice(lastColon + 1), hadPort: true };
}

/**
 * Split `host:port`, exactly as `net.SplitHostPort` does — `null` for every input it
 * returns an `*net.AddrError` for, a missing port included.
 */
export function splitHostPort(hostport: string): HostPort | null {
  const parsed = parse(hostport);
  return parsed && parsed.hadPort ? { host: parsed.host, port: parsed.port } : null;
}

export function splitHostPortOptional(hostport: string): HostPort {
  const parsed = parse(hostport);
  return parsed ? { host: parsed.host, port: parsed.port } : { host: hostport, port: "" };
}

export function joinHostPort(host: string, port: string): string {
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}
