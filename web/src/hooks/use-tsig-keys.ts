import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import type { TSIGKey } from "../api/types";

export const tsigKeyKeys = {
  all: ["tsigKeys"] as const,
};

export interface TSIGKeyWrite {
  /** Sent as typed — the server canonicalises it. */
  name: string;
  /** The wire value, trailing dot included (see lib/tsig.ts). */
  algorithm: string;
  /** base64. */
  secret: string;
}

export function useTSIGKeys() {
  return useQuery({
    queryKey: tsigKeyKeys.all,
    queryFn: () => api.get<TSIGKey[]>("/tsig-keys"),
  });
}

export function useCreateTSIGKey() {
  const qc = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: (v: TSIGKeyWrite) => api.post<{ id: number }>("/tsig-keys", v),
    onSuccess: () => qc.invalidateQueries({ queryKey: tsigKeyKeys.all }),
  });
}

export function useUpdateTSIGKey() {
  const qc = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: ({ id, ...v }: TSIGKeyWrite & { id: number }) =>
      api.put<void>(`/tsig-keys/${id}`, v),
    onSuccess: () => qc.invalidateQueries({ queryKey: tsigKeyKeys.all }),
  });
}

export function useDeleteTSIGKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.del<void>(`/tsig-keys/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: tsigKeyKeys.all }),
  });
}
