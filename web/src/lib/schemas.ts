import { z } from "zod";

/**
 * Form validation shared across pages, as zod schemas wired into react-hook-form
 * through `zodResolver` (see any page's `useForm` call).
 */

/** A trimmed, non-empty string — the shape of every "just don't leave this
 * blank" field (names, patterns, URLs), each supplying its own message
 * since a specific one ("Name is required") beats a generic one. Trimming
 * is part of the schema rather than the submit handler because the server
 * trims too, so " x " and "x" must be judged — and sent — identically. */
export function requiredText(message: string) {
  return z.string().trim().min(1, message);
}

/** Mirrors Go's net/netip dotted-quad parse: exactly four 1-3 digit
 * octets, 0-255, with no leading zeros (Go rejects "192.168.001.1", which
 * a plain Number() coercion would have accepted). */
export function isValidIPv4(value: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (!match) return false;
  return match.slice(1).every((octet) => {
    if (octet.length > 1 && octet.startsWith("0")) return false;
    const n = Number(octet);
    return n >= 0 && n <= 255;
  });
}

/**
 * IPv6, validated by handing the address to the WHATWG URL host parser — a pragmatic
 * stand-in for a real IPv6 parser (Go's net/netip on the server) that's good enough
 * to catch typos before the round trip.
 */
export function isValidIPv6(value: string, { allowZone = false } = {}): boolean {
  let address = value;
  if (allowZone) {
    const zoneIndex = value.indexOf("%");
    if (zoneIndex !== -1) {
      if (value.slice(zoneIndex + 1) === "") return false;
      address = value.slice(0, zoneIndex);
    }
  }
  if (!address.includes(":")) return false;
  try {
    new URL(`http://[${address}]`);
    return true;
  } catch {
    return false;
  }
}

/** The six digits from an InputOTP — one message for "too short" and
 * "too long" alike, since the control caps input at six anyway. Shared by
 * the login challenge and the account page's enable/disable dialogs. */
export const totpCodeSchema = z.string().length(6, "Enter the 6-digit code");
