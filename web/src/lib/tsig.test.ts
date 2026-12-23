import { afterEach, expect, test, vi } from "vitest";
import { generateSecret, SECRET_BYTES } from "./tsig";

afterEach(() => vi.restoreAllMocks());

/** The one property of a generated secret that nothing else can observe. */
test("the generated secret is base64 of bytes drawn from the CSPRNG", () => {
  const draw = vi.spyOn(crypto, "getRandomValues");

  const secret = generateSecret();

  expect(draw).toHaveBeenCalledTimes(1);
  const filled = draw.mock.calls[0]![0] as Uint8Array;
  expect(filled).toBeInstanceOf(Uint8Array);
  expect(filled).toHaveLength(SECRET_BYTES);
  // getRandomValues fills in place, so `filled` now holds the very bytes the
  // secret must encode.
  expect(secret).toBe(btoa(String.fromCharCode(...filled)));
});

test("a generated secret is 32 bytes, base64", () => {
  expect(generateSecret()).toMatch(/^[A-Za-z0-9+/]{43}=$/);
  expect(atob(generateSecret())).toHaveLength(SECRET_BYTES);
});

test("two secrets are not the same secret", () => {
  expect(generateSecret()).not.toBe(generateSecret());
});
