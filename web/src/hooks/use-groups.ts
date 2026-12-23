import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import type { Group, List } from "../api/types";
import { filterKeys, useAssignGroupLists } from "./use-filters";

// Groups-domain hooks — group CRUD (name, enabled) and reading each group's assigned
// lists.
export const groupKeys = {
  all: ["groups"] as const,
};

export function useGroups() {
  return useQuery({
    queryKey: groupKeys.all,
    queryFn: () => api.get<Group[]>("/groups"),
  });
}

export function useAddGroup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { name: string; enabled?: boolean; list_ids?: number[] }) =>
      api.post<{ id: number }>("/groups", v),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: groupKeys.all });
      // The new group may have taken list assignments with it, so the
      // per-group list queries the Groups tab reads are now stale too.
      void qc.invalidateQueries({ queryKey: filterKeys.groups });
    },
  });
}

export function useRenameGroup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, name }: { id: number; name: string }) =>
      api.patch<void>(`/groups/${id}`, { name }),
    onSuccess: () => qc.invalidateQueries({ queryKey: groupKeys.all }),
  });
}

export function useToggleGroup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, enabled }: { id: number; enabled: boolean }) =>
      api.patch<void>(`/groups/${id}`, { enabled }),
    onSuccess: () => qc.invalidateQueries({ queryKey: groupKeys.all }),
  });
}

export function useDeleteGroup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.del<void>(`/groups/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: groupKeys.all }),
  });
}

// Lists currently assigned to one group — the read side of
// use-filters.ts's useAssignGroupLists (PUT /groups/{id}/lists), which owns
// the write and the shared cache key.
export function useGroupLists(groupId: number) {
  return useQuery({
    queryKey: filterKeys.groupLists(groupId),
    queryFn: () => api.get<List[]>(`/groups/${groupId}/lists`),
  });
}

export { useAssignGroupLists as useSetGroupLists };
