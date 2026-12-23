import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import type { BackupResult, ResolverStatus, Settings } from "../api/types";
import { somethingIsWrong } from "../lib/serving";

export const settingsKeys = {
  all: ["settings"] as const,
  resolverStatus: ["resolver", "status"] as const,
  /**
   * Track settings writes separately so the next status poll can reconcile listener
   * state.
   */
  serveSettleUntil: ["serve-settle-until"] as const,
};

/** GET /sync/status' key, declared here rather than in use-sync.ts beside
 * the hooks that read it: useUpdateSetting below has to invalidate it, and
 * use-sync.ts already needs `settingsKeys` and `useResolverStatus` from
 * here — so keeping it there made the two modules import each other. The
 * dependency runs one way, use-sync → use-settings. */
export const syncKeys = {
  status: ["sync", "status"] as const,
};

const SERVE_SETTLE_MS = 5_000;
const SERVE_SETTLE_POLL_MS = 1_000;

/** How often the status is polled while something is actually wrong. */
const TROUBLE_POLL_MS = 5_000;

export function useSettings({ enabled = true } = {}) {
  return useQuery({
    queryKey: settingsKeys.all,
    queryFn: () => api.get<Settings>("/settings"),
    enabled,
  });
}

// Cache settings and lists.refresh_hours require a restart. Other settings take
// effect live.
export function useResolverStatus() {
  const qc = useQueryClient();
  return useQuery({
    queryKey: settingsKeys.resolverStatus,
    queryFn: () => api.get<ResolverStatus>("/resolver/status"),
    refetchInterval: (query) => {
      const settleUntil = qc.getQueryData<number>(settingsKeys.serveSettleUntil) ?? 0;
      if (Date.now() < settleUntil) return SERVE_SETTLE_POLL_MS;
      return somethingIsWrong(query.state.data) ? TROUBLE_POLL_MS : false;
    },
  });
}

// POST /backup — writes a copy of the database on the server and answers with the
// file it wrote.
export function useBackup() {
  return useMutation({ mutationFn: () => api.post<BackupResult>("/backup") });
}

export function useUpdateSetting() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { key: string; value: string }) => api.put<void>("/settings", v),
    onSuccess: (_data, variables) => {
      void qc.invalidateQueries({ queryKey: settingsKeys.all });
      // A saved `serve.*` key opens the settle window before the refetch
      // below, so the refetch that lands first already knows to keep
      // asking — the reconcile it is racing has not necessarily run yet.
      if (variables.key.startsWith("serve.")) {
        qc.setQueryData(settingsKeys.serveSettleUntil, Date.now() + SERVE_SETTLE_MS);
      }
      // A saved `upstreams` may have just ended (or begun) a downgrade.
      void qc.invalidateQueries({ queryKey: settingsKeys.resolverStatus });
      // A saved `sync.*` key moves what GET /sync/status answers, and that is not a
      // setting, so the invalidation above does not reach it.
      void qc.invalidateQueries({ queryKey: syncKeys.status });
    },
  });
}
