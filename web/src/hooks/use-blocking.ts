import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";

// Poll often enough to reflect pauses made by other clients.
const POLL_MS = 30_000;

const GLOBAL_GROUP_ID = 0;

/** Supply at most one group or client ID. Zero or neither means a global pause. */
export interface BlockingScope {
  groupId?: number;
  clientId?: number;
}

function scopeParams({ groupId = GLOBAL_GROUP_ID, clientId = 0 }: BlockingScope) {
  return clientId ? `client_id=${clientId}` : `group_id=${groupId}`;
}

export const blockingKeys = {
  /** Every blocking status, for invalidating after a pause of any scope: a
   * global pause changes what a group row and a client row read too. */
  all: ["blocking"] as const,
  status: (groupId: number, clientId = 0) => ["blocking", groupId, clientId] as const,
};

export interface BlockingStatus {
  /** Unix ms; `0` means blocking is active (not paused). */
  paused_until: number;
  /** Only the control that owns the active scope can resume it. */
  scope?: "global" | "group" | "client";
}

export function useBlockingStatus(scope: BlockingScope = {}) {
  return useQuery({
    queryKey: blockingKeys.status(scope.groupId ?? GLOBAL_GROUP_ID, scope.clientId ?? 0),
    queryFn: () => api.get<BlockingStatus>(`/blocking?${scopeParams(scope)}`),
    refetchInterval: POLL_MS,
  });
}

export function usePauseBlocking() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      groupId = GLOBAL_GROUP_ID,
      clientId = 0,
      minutes,
    }: BlockingScope & { minutes: number }) =>
      api.post<void>("/blocking/pause", {
        group_id: clientId ? 0 : groupId,
        client_id: clientId,
        minutes,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: blockingKeys.all }),
  });
}

export function useResumeBlocking() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (scope: BlockingScope) => api.del<void>(`/blocking/pause?${scopeParams(scope)}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: blockingKeys.all }),
  });
}
