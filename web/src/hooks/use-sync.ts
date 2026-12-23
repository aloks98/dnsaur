import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useReadOnly } from "./use-auth";
import { api } from "../api/client";
import type { PairingCode, SyncStatus } from "../api/types";
import { settingsKeys, syncKeys, useResolverStatus } from "./use-settings";

// Config sync — two dnsaur instances serving one network, one of which takes its
// configuration from the other.

/** Same cadence as the blocking-pause poll (use-blocking.ts): a replica
 * checks its peer every `sync.interval_seconds` (30 by default), so asking
 * more often than that would only re-read the same numbers. */
const POLL_MS = 30_000;

/**
 * GET /sync/status — the only place the main half (the sync key, the registered
 * replicas) is readable, and the Settings Sync band is its only reader.
 */
export function useSyncStatus() {
  return useQuery({
    queryKey: syncKeys.status,
    queryFn: () => api.get<SyncStatus>("/sync/status"),
    refetchInterval: POLL_MS,
  });
}

/**
 * The peer this instance takes its configuration from, `""` when it takes it from
 * nobody.
 */
export function useManagedBy(): string {
  const status = useResolverStatus();
  const sync = status.data?.sync;
  return sync?.role === "replica" ? (sync.peer_url ?? "") : "";
}

export function useSharedReadOnly() {
  const viewer = useReadOnly();
  return useManagedBy() !== "" || viewer;
}

/** POST /sync/pairing-code — "Add replica" on a main. */
export function usePairingCode() {
  return useMutation({ mutationFn: () => api.post<PairingCode>("/sync/pairing-code") });
}

export function useFollow() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { peer_url: string; code: string }) => api.post<void>("/sync/follow", v),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: syncKeys.status });
      void qc.invalidateQueries({ queryKey: settingsKeys.all });
      void qc.invalidateQueries({ queryKey: settingsKeys.resolverStatus });
    },
  });
}

/**
 * DELETE /sync/replicas/{instance_id} — the operator's action, since a replica that
 * stopped pulling is shown as stale and never removed automatically.
 */
export function useForgetReplica() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (instanceId: string) =>
      api.del<void>(`/sync/replicas/${encodeURIComponent(instanceId)}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: syncKeys.status });
      void qc.invalidateQueries({ queryKey: settingsKeys.resolverStatus });
    },
  });
}

/**
 * Promotion: clear `sync.peer_url` and `sync.token` together, which is the one write
 * that turns a replica back into a main.
 */
export function useStopFollowing() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.put<void>("/settings", { "sync.peer_url": "", "sync.token": "" }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: syncKeys.status });
      void qc.invalidateQueries({ queryKey: settingsKeys.all });
      void qc.invalidateQueries({ queryKey: settingsKeys.resolverStatus });
    },
  });
}
