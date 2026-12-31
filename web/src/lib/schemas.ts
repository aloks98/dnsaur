import { z } from "zod";

/**
 * Form validation shared across pages, as zod schemas wired into react-hook-form
 * through `zodResolver` (see any page's `useForm` call).
 */

/** Trim before validation to match the server's treatment of whitespace-only values. */
export function requiredText(message: string) {
  return z.string().trim().min(1, message);
}

/** Reject leading zeros in IPv4 octets to match Go's netip.ParseAddr. */
export function isValidIPv4(value: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (!match) return false;
  return match.slice(1).every((octet) => {
    if (octet.length > 1 && octet.startsWith("0")) return false;
    const n = Number(octet);
    return n >= 0 && n <= 255;
  });
}

/** Use the browser's IPv6 host parser for early feedback. The server validates with
 * netip. */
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

export const totpCodeSchema = z.string().length(6, "Enter the 6-digit code");
