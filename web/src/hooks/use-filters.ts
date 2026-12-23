import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import type { List, Rule } from "../api/types";

export const filterKeys = {
  lists: ["filters", "lists"] as const,
  /** The common prefix of every groupLists(n) key. react-query matches
   * invalidations by key *prefix*, and `lists` (["filters","lists"]) is a
   * sibling of this, not a parent — so a mutation that changes which lists
   * exist has to invalidate this too, or the Groups & Clients tab's
   * per-group assignments keep showing a list that's already gone. */
  groups: ["filters", "groups"] as const,
  groupLists: (groupId: number) => ["filters", "groups", groupId, "lists"] as const,
  rules: (groupId: number) => ["filters", "rules", groupId] as const,
};

// Adding, toggling, or deleting a list changes both the lists table and
// every group's assigned-list set (deleting a list removes it from the
// groups it was assigned to, server-side), so both key trees are
// invalidated together.
function invalidateListsEverywhere(qc: ReturnType<typeof useQueryClient>) {
  void qc.invalidateQueries({ queryKey: filterKeys.lists });
  void qc.invalidateQueries({ queryKey: filterKeys.groups });
}

// Read by the dashboard's health strip (list count + most recent
// last_refreshed) and the Filtering page's Lists tab.
export function useLists() {
  return useQuery({
    queryKey: filterKeys.lists,
    queryFn: () => api.get<List[]>("/filters/lists"),
  });
}

/** `name` is optional — the server derives one from the URL when it's
 * omitted or blank, so a list always has a label the UI can print. */
export function useAddList() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { url: string; kind: "block" | "allow"; name?: string }) =>
      api.post<{ id: number }>("/filters/lists", v),
    onSuccess: () => invalidateListsEverywhere(qc),
  });
}

/** Renames a list. A blank name resets it to the URL-derived default rather
 * than clearing it. */
export function useRenameList() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, name }: { id: number; name: string }) =>
      api.patch<void>(`/filters/lists/${id}`, { name }),
    onSuccess: () => invalidateListsEverywhere(qc),
  });
}

export function useToggleList() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, enabled }: { id: number; enabled: boolean }) =>
      api.patch<void>(`/filters/lists/${id}`, { enabled }),
    onSuccess: () => invalidateListsEverywhere(qc),
  });
}

export function useDeleteList() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.del<void>(`/filters/lists/${id}`),
    onSuccess: () => invalidateListsEverywhere(qc),
  });
}

/** A 202 starts an asynchronous refresh. Allow time for list status to update. */
const REFRESH_SETTLE_MS = [1_000, 4_000, 12_000];

/**
 * POST /filters/refresh — fire-and-forget (202), so `onSuccess` fires long before
 * any list row actually changes.
 */
export function useRefreshFilters() {
  const qc = useQueryClient();
  // Cleared on unmount so a pending nudge can't outlive the page (or, in
  // tests, the render) that started it.
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(
    () => () => {
      for (const t of timers.current) clearTimeout(t);
      timers.current = [];
    },
    [],
  );

  return useMutation({
    mutationFn: () => api.post<{ status: string }>("/filters/refresh"),
    onSuccess: () => {
      for (const ms of REFRESH_SETTLE_MS) {
        timers.current.push(
          setTimeout(() => void qc.invalidateQueries({ queryKey: filterKeys.lists }), ms),
        );
      }
    },
  });
}

/** POST /filters/lists/{id}/refresh — one list, downloaded inside the request. */
export function useRefreshList() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.post<List>(`/filters/lists/${id}/refresh`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: filterKeys.lists }),
  });
}

// Rules for a single group.
export function useRules(groupId: number, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: filterKeys.rules(groupId),
    queryFn: () => api.get<Rule[]>(`/groups/${groupId}/rules`),
    enabled: options?.enabled ?? true,
  });
}

export function useAddRule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      groupId,
      ...body
    }: {
      groupId: number;
      action: "allow" | "block";
      pattern: string;
      is_regex?: boolean;
    }) => api.post<{ id: number }>(`/groups/${groupId}/rules`, body),
    onSuccess: (_data, { groupId }) =>
      qc.invalidateQueries({ queryKey: filterKeys.rules(groupId) }),
  });
}

export function useDeleteRule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: number; groupId: number }) => api.del<void>(`/filters/rules/${id}`),
    onSuccess: (_data, { groupId }) =>
      qc.invalidateQueries({ queryKey: filterKeys.rules(groupId) }),
  });
}

export function useAssignGroupLists() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ groupId, listIds }: { groupId: number; listIds: number[] }) =>
      api.put<void>(`/groups/${groupId}/lists`, { list_ids: listIds }),
    onSuccess: (_data, { groupId }) =>
      qc.invalidateQueries({ queryKey: filterKeys.groupLists(groupId) }),
  });
}
