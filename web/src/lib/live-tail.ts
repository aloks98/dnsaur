import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { SseState } from "../api/sse";

/**
 * Share pause state between the top bar and query stream. Pausing preserves visible
 * rows and resuming adds only new arrivals.
 */
type Listener = () => void;

/** The status the chrome renders and the page owns. */
interface TailStatus {
  paused: boolean;
  filtered: boolean;
  streamState: SseState;
  reconnect: () => void;
  clearFilters?: () => void;
}

const listeners = new Set<Listener>();
let status: TailStatus = {
  paused: false,
  filtered: false,
  streamState: "closed",
  reconnect: () => {},
};
let paused = false;

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): boolean {
  return paused;
}

function emit(): void {
  listeners.forEach((listener) => listener());
}

/** Read the status without a component. */
export function getLiveTailStatus(): TailStatus {
  return status;
}

// The four writers below are the store's primitives, and the hooks are the only
// production callers.

/** Set the flag from outside React. The hook's setter is the normal way in. */
export function setLiveTailPaused(next: boolean): void {
  if (next === paused) return;
  paused = next;
  status = { ...status, paused: next };
  emit();
}

/** Publish the half of the status only the page can know. */
export function setLiveTailReport(next: Omit<TailStatus, "paused">): void {
  if (
    next.filtered === status.filtered &&
    next.streamState === status.streamState &&
    next.reconnect === status.reconnect &&
    next.clearFilters === status.clearFilters
  ) {
    return;
  }
  status = { ...next, paused };
  emit();
}

/**
 * Reset to defaults when the query log unmounts, so the chrome on another screen
 * never reports a stream that is no longer running.
 */
export function resetLiveTailReport(): void {
  setLiveTailPaused(false);
  setLiveTailReport({ filtered: false, streamState: "closed", reconnect: () => {} });
}

/** Everything row 2 needs to render one readout and one toggle. */
export function useLiveTailStatus(): TailStatus & { setPaused: (next: boolean) => void } {
  const value = useSyncExternalStore(subscribe, getLiveTailStatus);
  const setPaused = useCallback((next: boolean) => setLiveTailPaused(next), []);
  return { ...value, setPaused };
}

/**
 * The page side: publish its half of the status for as long as it is
 * mounted, and clear it on the way out.
 */
export function usePublishLiveTailStatus(report: Omit<TailStatus, "paused">): void {
  const { filtered, streamState, reconnect, clearFilters } = report;
  useEffect(() => {
    setLiveTailReport({ filtered, streamState, reconnect, clearFilters });
  }, [filtered, streamState, reconnect, clearFilters]);
  useEffect(() => resetLiveTailReport, []);
}

export function useLiveTailPaused(): {
  paused: boolean;
  setPaused: (next: boolean) => void;
} {
  const value = useSyncExternalStore(subscribe, getSnapshot);
  const setPaused = useCallback((next: boolean) => setLiveTailPaused(next), []);
  return { paused: value, setPaused };
}
