import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import { authKeys } from "./use-auth";

export interface TotpStartResult {
  secret: string;
  otpauth_url: string;
  /** The enrollment QR as a base64 PNG, drawn by the server (pquerna/otp
   * already has the encoder) so the bundle carries no QR library. */
  qr_png: string;
}

export function useTotpStart() {
  return useMutation({
    mutationFn: () => api.post<TotpStartResult>("/auth/totp/start"),
    gcTime: 0,
  });
}

export function useTotpConfirm() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { current_password: string; secret: string; code: string }) =>
      api.post<void>("/auth/totp/confirm", v),
    onSuccess: () => qc.invalidateQueries({ queryKey: authKeys.me }),
    gcTime: 0,
  });
}

export function useTotpDisable() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { current_password: string; code: string }) =>
      api.post<void>("/auth/totp/disable", v),
    onSuccess: () => qc.invalidateQueries({ queryKey: authKeys.me }),
    gcTime: 0,
  });
}
