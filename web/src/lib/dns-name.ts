import { z } from "zod";

/** A name the server will canonicalise rather than refuse. */
export function dnsNameSchema(message: string) {
  return z
    .string()
    .trim()
    .refine((value) => {
      const name = value.replace(/\.$/, "");
      if (name === "" || /[ \t\r\n/\\]/.test(name)) return false;
      return !name.split(".").some((label) => label === "");
    }, message);
}
