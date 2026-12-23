export const TSIG_ALGORITHMS = [
  "hmac-sha1.",
  "hmac-sha224.",
  "hmac-sha256.",
  "hmac-sha384.",
  "hmac-sha512.",
] as const;

export type TSIGAlgorithm = (typeof TSIG_ALGORITHMS)[number];

/** What a new key gets unless the admin says otherwise. */
export const DEFAULT_TSIG_ALGORITHM: TSIGAlgorithm = "hmac-sha256.";

/** The wire value as the design shows it: "hmac-sha256", not "hmac-sha256.". */
export function algorithmLabel(wire: string): string {
  return wire.endsWith(".") ? wire.slice(0, -1) : wire;
}

/**
 * Everything the select must be able to show for `current`, which is the known five
 * plus — if the stored value isn't one of them — the stored value itself.
 */
export function algorithmOptions(current: string | undefined): string[] {
  const known: string[] = [...TSIG_ALGORITHMS];
  if (current === undefined || current === "" || known.includes(current)) return known;
  return [...known, current];
}

export function canonicalKeyName(raw: string): string {
  const name = raw.trim().toLowerCase();
  if (name === "") return "";
  return name.endsWith(".") ? name : `${name}.`;
}

/** 32 bytes — the note under the create row's secret field says so. */
export const SECRET_BYTES = 32;

/** A fresh secret: 32 bytes of CSPRNG output, base64-encoded. */
export function generateSecret(): string {
  const bytes = new Uint8Array(SECRET_BYTES);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * Whether the browser can decode this the way the server will
 * (`base64.StdEncoding.DecodeString`, checked at write time because that is how the
 * secret is decoded again at sign time).
 */
export function isBase64(value: string): boolean {
  try {
    atob(value);
    return true;
  } catch {
    return false;
  }
}
