import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import type { ApiToken } from "../api/types";

export const tokenKeys = {
  all: ["tokens"] as const,
};

interface CreateTokenInput {
  name: string;
  scope: ApiToken["scope"];
  /** Unix ms the token stops working. */
  expires_at?: number;
}

interface CreateTokenResult {
  id: number;
  token: string;
}

export function useTokens() {
  return useQuery({
    queryKey: tokenKeys.all,
    queryFn: () => api.get<ApiToken[]>("/tokens"),
  });
}

export function useCreateToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: CreateTokenInput) => api.post<CreateTokenResult>("/tokens", v),
    onSuccess: () => qc.invalidateQueries({ queryKey: tokenKeys.all }),
    // Discard the plaintext token as soon as the mutation has no observers.
    gcTime: 0,
  });
}

export function useRevokeToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.del<void>(`/tokens/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: tokenKeys.all }),
  });
}
