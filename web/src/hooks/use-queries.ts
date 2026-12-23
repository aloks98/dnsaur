import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import { subscribeQueries, type SseState } from "../api/sse";
import { authKeys } from "./use-auth";
import type { QueryEntry } from "../api/types";

/** Exported because the query log's footer states both numbers to the user
 * ("500 row buffer", "limit 100") and they must not drift from the ones the
 * hooks actually use. */
export const LIVE_TAIL_CAP = 500;
export const DEFAULT_SEARCH_LIMIT = 100;
export const LIVE_TAIL_SEED = 100;
// Incoming SSE rows are coalesced into one state update per frame-ish window.
const FLUSH_INTERVAL_MS = 100;

export interface QuerySearchFilter {
  from?: number;
  to?: number;
  client?: string;
  q?: string;
  decision?: string;
  type?: string;
  limit?: number;
  offset?: number;
}

export const queryKeys = {
  search: (filter: QuerySearchFilter) => ["queries", "search", filter] as const,
};

function buildSearchParams(filter: QuerySearchFilter): string {
  const params = new URLSearchParams();
  if (filter.from) params.set("from", String(filter.from));
  if (filter.to) params.set("to", String(filter.to));
  if (filter.client) params.set("client", filter.client);
  if (filter.q) params.set("q", filter.q);
  if (filter.decision) params.set("decision", filter.decision);
  if (filter.type) params.set("type", filter.type);
  params.set("limit", String(filter.limit ?? DEFAULT_SEARCH_LIMIT));
  if (filter.offset) params.set("offset", String(filter.offset));
  return params.toString();
}

/** Paged/filtered query-log search — `GET /queries?…`. */
export function useQuerySearch(filter: QuerySearchFilter, options?: { enabled?: boolean }) {
  const limit = filter.limit ?? DEFAULT_SEARCH_LIMIT;
  return useInfiniteQuery({
    queryKey: queryKeys.search(filter),
    queryFn: ({ pageParam }) =>
      api.get<QueryEntry[]>(`/queries?${buildSearchParams({ ...filter, offset: pageParam })}`),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) =>
      lastPage.length < limit ? undefined : allPages.reduce((n, page) => n + page.length, 0),
    enabled: options?.enabled ?? true,
  });
}

export interface LiveTailResult {
  entries: QueryEntry[];
  state: SseState;
  /** Reopens the stream after it has given up (`state === "failed"`). */
  reconnect: () => void;
}

/**
 * Match live and stored rows without IDs because the stream publishes before
 * database insertion.
 */
function queryIdentity(e: QueryEntry): string {
  return [
    e.at,
    e.client_ip,
    e.client_id,
    e.q_name,
    e.q_type,
    e.decision,
    e.rule_id,
    e.list_id,
    e.upstream,
    e.r_code,
    e.duration_ms,
  ].join("\u001f");
}

/** Stream recent queries via SSE into a bounded in-memory buffer. */
export function useLiveTail(enabled: boolean): LiveTailResult {
  const qc = useQueryClient();
  const [entries, setEntries] = useState<QueryEntry[]>([]);
  const [streamState, setStreamState] = useState<SseState>("reconnecting");
  // "closed" is a fact about `enabled`, not something to remember: with the tail
  // switched off there is no subscription for a state to be about.
  const [subscribed, setSubscribed] = useState(enabled);
  if (subscribed !== enabled) {
    setSubscribed(enabled);
    // Each subscription starts over, so the next one does not open on
    // however the last one ended.
    setStreamState("reconnecting");
  }
  const state: SseState = enabled ? streamState : "closed";
  // Bumped by reconnect() to re-run the effect (and so reopen the stream)
  // after the subscription has given up on a dead endpoint.
  const [attempt, setAttempt] = useState(0);

  const pending = useRef<QueryEntry[]>([]);
  const flushTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const flush = useCallback(() => {
    flushTimer.current = undefined;
    const batch = pending.current;
    if (batch.length === 0) return;
    pending.current = [];
    // Arrivals are chronological; the table is newest-first.
    batch.reverse();
    setEntries((prev) => batch.concat(prev).slice(0, LIVE_TAIL_CAP));
  }, []);

  /** Drop a page of history in under whatever the stream has already delivered. */
  const seed = useCallback(
    (rows: QueryEntry[]) => {
      if (flushTimer.current !== undefined) {
        clearTimeout(flushTimer.current);
        flushTimer.current = undefined;
      }
      flush();
      setEntries((prev) => {
        const already = new Set(prev.map(queryIdentity));
        const history = rows.filter((row) => !already.has(queryIdentity(row)));
        return history.length === 0 ? prev : prev.concat(history).slice(0, LIVE_TAIL_CAP);
      });
    },
    [flush],
  );

  const seedRequested = useRef(false);
  useEffect(() => {
    if (!enabled || seedRequested.current) return;
    seedRequested.current = true;
    // Deliberately not cancelled on cleanup.
    api.get<QueryEntry[]>(`/queries?limit=${LIVE_TAIL_SEED}`).then(seed, () => {
      // A failed seed is not worth a toast or an error state: the tail itself is
      // unaffected and the page still fills as queries arrive.
    });
  }, [enabled, seed]);

  /** A stream that has given up is the one state worth asking a question about. */
  const handleState = useCallback(
    (next: SseState) => {
      setStreamState(next);
      if (next === "failed") void qc.invalidateQueries({ queryKey: authKeys.me, exact: true });
    },
    [qc],
  );

  useEffect(() => {
    if (!enabled) return;
    const unsubscribe = subscribeQueries((entry) => {
      pending.current.push(entry);
      flushTimer.current ??= setTimeout(flush, FLUSH_INTERVAL_MS);
    }, handleState);

    return () => {
      unsubscribe();
      if (flushTimer.current !== undefined) {
        clearTimeout(flushTimer.current);
        flushTimer.current = undefined;
      }
      flush();
    };
  }, [enabled, attempt, flush, handleState]);

  const reconnect = useCallback(() => setAttempt((n) => n + 1), []);

  return useMemo(() => ({ entries, state, reconnect }), [entries, state, reconnect]);
}
