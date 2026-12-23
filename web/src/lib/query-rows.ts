import type { QueryEntry } from "../api/types";

/** Shared rendering rules for a query-log row. */

/** A stable key per row — deliberately NOT `entry.id`. */
const LIVE_ROW_KEYS = new WeakMap<QueryEntry, string>();
let liveRowSeq = 0;

export function rowKey(entry: QueryEntry): string {
  if (entry.id > 0) return `q${entry.id}`;
  let key = LIVE_ROW_KEYS.get(entry);
  if (key === undefined) {
    liveRowSeq += 1;
    key = `live${liveRowSeq}`;
    LIVE_ROW_KEYS.set(entry, key);
  }
  return key;
}

/**
 * `duration_ms` is `time.Duration.Milliseconds()` — truncated whole milliseconds
 * (internal/qlog/qlog.go).
 */
export function durationLabel(ms: number): string {
  return ms > 0 ? String(ms) : "<1";
}

/** The group a rule is written into when nothing else names one. */
export const DEFAULT_GROUP_ID = 1;

/**
 * Per-decision tint, shared by the dashboard's live feed and the query log's table.
 */
const DECISION_TONE: Record<string, string> = {
  blocked: "text-destructive",
  // A failed resolve is a broken query, not a policy decision — but on a
  // one-line readout it needs the same "look at me" weight as a block.
  error: "text-destructive",
  stale: "text-warn",
  cached: "text-muted-foreground",
  forwarded: "text-foreground",
  authoritative: "text-primary",
};

export function decisionTone(decision: string): string {
  return DECISION_TONE[decision] ?? "text-muted-foreground";
}

/** `at` is unix ms; both screens print the wall clock and nothing else —
 * the date is the window's job, not a row's. */
export function clockTime(atMs: number): string {
  return new Date(atMs).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/**
 * `client_id` (or an exact-IP matcher) → the client's name, for whichever column is
 * showing a hostname.
 */
export function namesByKey<T extends { name: string }, K>(
  clients: readonly T[] | undefined,
  key: (client: T) => K,
): Map<K, string> {
  const byKey = new Map<K, string>();
  for (const client of clients ?? []) {
    if (client.name !== "") byKey.set(key(client), client.name);
  }
  return byKey;
}
