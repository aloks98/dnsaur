import { z } from "zod";

/** Keep MAC normalization consistent with the server's client matcher. */
const COLON = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i;
const HYPHEN = /^[0-9a-f]{2}(-[0-9a-f]{2}){5}$/i;
/** Cisco's `aabb.ccdd.eeff`. */
const DOTTED = /^[0-9a-f]{4}(\.[0-9a-f]{4}){2}$/i;

export function isValidMAC(value: string): boolean {
  const mac = value.trim();
  return COLON.test(mac) || HYPHEN.test(mac) || DOTTED.test(mac);
}

/** The one spelling the server stores, from any of the three it accepts. */
export function canonicalMAC(value: string): string {
  const mac = value.trim();
  if (!isValidMAC(mac)) return mac;
  const hex = mac.replace(/[:.-]/g, "").toLowerCase();
  return (hex.match(/../g) ?? []).join(":");
}

/** The message is one for all three notations on purpose: naming which one
 * was nearly right would be longer than showing the shape that works. */
export const macSchema = z
  .string()
  .refine(isValidMAC, "Enter a hardware address, e.g. aa:bb:cc:dd:ee:ff");
