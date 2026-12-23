import type { Zone } from "../api/types";
import { formatDuration } from "./format";

/**
 * The scheduler's floor under every interval taken from an SOA — mirrors
 * `minInterval` in internal/zones/refresh.go.
 */
export const MIN_REFRESH_INTERVAL_MS = 60_000;

export const REFRESH_TICK_MS = 30_000;

/** The interval the scheduler will actually use for this zone, clamped. */
export function refreshIntervalMs(zone: Zone): number {
  return Math.max(zone.soa_refresh * 1000, MIN_REFRESH_INTERVAL_MS);
}

/** The retry interval a failing zone is re-attempted on, clamped the same way. */
export function retryIntervalMs(zone: Zone): number {
  return Math.max(zone.soa_retry * 1000, MIN_REFRESH_INTERVAL_MS);
}

/** When the ordinary schedule next comes round for this zone. */
export function nextRefreshAt(zone: Zone): number {
  return zone.refreshed_at + refreshIntervalMs(zone);
}

export function lastTransferError(zone: Zone): { message: string; at: number } | null {
  if (zone.last_error === "") return null;
  // The two columns are written together in one statement, so ordinarily an error
  // and the success stamp cannot disagree.
  if (zone.last_attempt < zone.refreshed_at) return null;
  return { message: zone.last_error, at: zone.last_attempt };
}

/**
 * Show the innermost transfer error first and retain the full message for details.
 */
export function transferErrorLead(message: string): string {
  const cut = message.lastIndexOf(": ");
  if (cut === -1) return message;
  const head = message.slice(0, cut).trim();
  const tail = message.slice(cut + 2).trim();
  // Both halves have to be real for the cut to be worth making: a message that
  // ends in ": " has no failure after it, and one that starts with it has no
  // context in front of it to set aside.
  if (head === "" || tail === "") return message;
  return tail;
}

/**
 * Check for missing or expired data before reporting refresh errors. These two
 * states prevent a secondary from answering.
 */
export type TransferState = "never" | "expired" | "failing" | "overdue" | "fresh";

/** A secondary stops serving at SOA expiry even when a prior transfer succeeded. */
export function transferState(zone: Zone, now: number = Date.now()): TransferState {
  if (zone.refreshed_at === 0) return "never";
  if (zone.expires_at !== 0 && now >= zone.expires_at) return "expired";
  if (lastTransferError(zone) !== null) return "failing";
  // A tick of slack: the scheduler asks which zones are due every 30s, so a zone a
  // moment past its deadline is waiting, not failing.
  if (now >= nextRefreshAt(zone) + REFRESH_TICK_MS) return "overdue";
  return "fresh";
}

export function pullsFromAMaster(type: Zone["type"]): boolean {
  return type === "secondary" || type === "stub";
}

/**
 * Apply SOA expiry only to secondaries. Stubs retain their last usable nameserver
 * set.
 */
export function pullState(zone: Zone, now: number = Date.now()): TransferState {
  if (zone.type === "secondary") return transferState(zone, now);
  if (zone.refreshed_at === 0) return "never";
  return lastTransferError(zone) !== null ? "failing" : "fresh";
}

/**
 * The scheduler's own account of a zone between attempts: when the next one falls
 * due, and how many have failed in a row.
 */
export function schedulerNote(zone: Zone, now: number = Date.now()): string {
  const parts: string[] = [];
  if (zone.next_attempt_at > now) {
    parts.push(`next attempt in ${formatDuration(zone.next_attempt_at - now)}`);
  }
  if (zone.failures > 0) {
    parts.push(`${zone.failures} failed attempt${zone.failures === 1 ? "" : "s"}`);
  }
  return parts.join(" · ");
}

/**
 * Whether this zone can answer from the records it holds — the client-side twin of
 * Zone.Serving (internal/zones/answer.go).
 */
export function isServing(zone: Zone, now: number = Date.now()): boolean {
  // A stub is deliberately not in here beside the secondary, even though one that
  // has never fetched routes nothing and SERVFAILs its whole suffix.
  if (zone.type !== "secondary") return true;
  const state = transferState(zone, now);
  return state !== "never" && state !== "expired";
}

/** The upstreams a forwarder zone names, one per entry. */
export function forwardTargets(forwardTo: string): string[] {
  return forwardTo
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}
