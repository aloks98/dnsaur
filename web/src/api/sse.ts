import type { QueryEntry } from "./types";

export type SseState = "open" | "reconnecting" | "closed" | "failed";

const TAIL_PATH = "/api/v1/queries/tail";
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
// EventSource hides HTTP status codes. Bound retries so an expired session cannot
// reconnect forever.
const MAX_CONSECUTIVE_FAILURES = 6;
// Count a stream as healthy only after it stays open long enough to rule out an
// immediate authentication failure.
const STABLE_OPEN_MS = 5_000;

/**
 * Subscribes to the live query-log tail: `GET /api/v1/queries/tail`, a
 * `text/event-stream` where each event is `data: <QueryEntry JSON>\n\n`.
 */
export function subscribeQueries(
  onEntry: (entry: QueryEntry) => void,
  onState: (state: SseState) => void,
): () => void {
  // Every browser dnsaur targets has EventSource; this guard only matters
  // for environments that don't (jsdom has no EventSource at all), so a
  // stray render doesn't throw — report "closed" and no-op.
  if (typeof EventSource === "undefined") {
    onState("closed");
    return () => {};
  }

  let source: EventSource | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let stableTimer: ReturnType<typeof setTimeout> | undefined;
  let backoffMs = INITIAL_BACKOFF_MS;
  let failures = 0;
  let unsubscribed = false;

  /** This connection did something a broken one can't. */
  function markHealthy() {
    backoffMs = INITIAL_BACKOFF_MS;
    failures = 0;
  }

  function cancelStableTimer() {
    if (stableTimer !== undefined) {
      clearTimeout(stableTimer);
      stableTimer = undefined;
    }
  }

  function connect() {
    source = new EventSource(TAIL_PATH);

    source.onopen = () => {
      cancelStableTimer();
      stableTimer = setTimeout(markHealthy, STABLE_OPEN_MS);
      onState("open");
    };

    source.onmessage = (event: MessageEvent<string>) => {
      markHealthy();
      try {
        onEntry(JSON.parse(event.data) as QueryEntry);
      } catch {
        // Malformed payload — drop it, keep the stream alive.
      }
    };

    source.onerror = () => {
      source?.close();
      source = null;
      cancelStableTimer();
      if (unsubscribed) return;
      failures += 1;
      if (failures >= MAX_CONSECUTIVE_FAILURES) {
        onState("failed");
        return;
      }
      onState("reconnecting");
      reconnectTimer = setTimeout(() => {
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
        connect();
      }, backoffMs);
    };
  }

  connect();

  return () => {
    unsubscribed = true;
    if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    cancelStableTimer();
    source?.close();
    onState("closed");
  };
}
