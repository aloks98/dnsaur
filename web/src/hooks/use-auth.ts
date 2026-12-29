import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "../api/client";
import type { MeResponse, SetupState } from "../api/types";

export const authKeys = {
  me: ["auth", "me"] as const,
  setup: ["setup"] as const,
};

/** `me`/`setup` drive the auth gate itself — everything else is session data. */
export function isSessionData(queryKey: readonly unknown[]): boolean {
  return queryKey[0] !== authKeys.me[0] && queryKey[0] !== authKeys.setup[0];
}

/** A 401 — the only failure that actually means "this session is not signed in". */
export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

// One retry, soon. A server being restarted answers (or refuses) for a
// second or two, which is long enough to lose the race against a page load
// and short enough that waiting once costs nothing.
const ME_RETRY_DELAY_MS = 500;

/** The signed-in user, plus everything the UI derives from them. */
export interface Me extends MeResponse {
  displayName: string;
  /** Two-letter avatar initials. */
  initials: string;
}

/** Initials shown before `me` has resolved (or once it has failed). */
export const UNKNOWN_INITIALS = "?";

// Module scope, not an inline arrow: query-core re-runs `select` whenever
// its identity changes, so a stable reference keeps this to one call per
// fetch instead of one per render.
function withDerived(me: MeResponse): Me {
  const displayName = me.auth_method === "oidc" ? me.display_name || "SSO account" : me.username;
  const initials = Array.from(displayName).slice(0, 2).join("").toUpperCase();
  return { ...me, displayName, initials };
}

export function useMe() {
  return useQuery({
    queryKey: authKeys.me,
    queryFn: () => api.get<MeResponse>("/auth/me"),
    // Avatar initials belong to the account, not to whichever component
    // happens to draw an avatar — derived once here so every call site
    // (sidebar footer today, anything else later) agrees on them.
    select: withDerived,
    // A 401 is an answer and is never retried; anything else is the server failing
    // to answer, and retrying once keeps a restart from reading as a dead session.
    retry: (failureCount, error) => failureCount < 1 && !isUnauthorized(error),
    retryDelay: ME_RETRY_DELAY_MS,
    refetchOnWindowFocus: (query) => query.state.status === "success",
  });
}

/** Avatar initials for the signed-in user, or `?` while `me` is unresolved. */
export function useMeInitials(): string {
  return useMe().data?.initials ?? UNKNOWN_INITIALS;
}

export function useSetupState() {
  return useQuery({
    queryKey: authKeys.setup,
    queryFn: () => api.get<SetupState>("/setup"),
    retry: false,
  });
}

export function useLogin() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { username: string; password: string; totp_code?: string }) =>
      api.post("/auth/login", v),
    // Clear the previous session's cached data before revalidating the current user.
    onSuccess: () => {
      qc.removeQueries({ predicate: (query) => isSessionData(query.queryKey) });
      return qc.invalidateQueries({ queryKey: authKeys.me });
    },
  });
}

export function isAlreadyLoggedOut(error: unknown): boolean {
  return isUnauthorized(error);
}

function leaveForLoginScreen() {
  window.location.assign("/");
}

export function useLogout() {
  return useMutation({
    mutationFn: () => api.post("/auth/logout"),
    onSuccess: leaveForLoginScreen,
    onError: (error) => {
      if (isAlreadyLoggedOut(error)) leaveForLoginScreen();
    },
  });
}

/** POST /auth/password. */
export function useChangePassword() {
  return useMutation({
    gcTime: 0,
    mutationFn: (v: { current_password: string; new_password: string }) =>
      api.post<void>("/auth/password", v),
  });
}

/** DELETE /auth/sessions — "log out everywhere". Every session but this
 * one; API tokens are revoked by name instead, from the tokens list. */
export function useRevokeSessions() {
  return useMutation({
    mutationFn: () => api.del<void>("/auth/sessions"),
  });
}

export function useSetup() {
  // Deliberately no onSuccess invalidation: POST /setup only creates the admin
  // account, it does not establish a session.
  return useMutation({
    mutationFn: (v: { username: string; password: string }) => api.post("/setup", v),
  });
}

// Sign in after setup creates the first account.
export function useSetupSignIn() {
  return useMutation({
    mutationFn: (v: { username: string; password: string }) => api.post("/auth/login", v),
  });
}

export function useReadOnly() {
  return useMe().data?.role === "read";
}
