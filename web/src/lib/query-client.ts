import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { ApiError } from "../api/client";
import { authKeys, isSessionData } from "../hooks/use-auth";

function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

/**
 * Global recovery from a session that dies *mid-session* — logged out in another
 * tab, token revoked, server restarted against a fresh DB.
 */
function makeUnauthorizedHandler() {
  let client: QueryClient | null = null;
  let revalidating = false;

  function onError(error: unknown): void {
    const qc = client;
    if (qc === null || revalidating || !isUnauthorized(error)) return;
    if (qc.getQueryState(authKeys.me)?.status !== "success") return;

    revalidating = true;
    void qc.invalidateQueries({ queryKey: authKeys.me, exact: true }).finally(() => {
      revalidating = false;
      if (qc.getQueryState(authKeys.me)?.status !== "error") return;
      qc.removeQueries({ predicate: (query) => isSessionData(query.queryKey) });
    });
  }

  return {
    onError,
    attach(next: QueryClient) {
      client = next;
    },
  };
}

export function makeQueryClient(): QueryClient {
  const unauthorized = makeUnauthorizedHandler();
  const client = new QueryClient({
    queryCache: new QueryCache({ onError: unauthorized.onError }),
    mutationCache: new MutationCache({ onError: unauthorized.onError }),
    defaultOptions: {
      queries: {
        retry: 1,
        staleTime: 10_000,
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });
  unauthorized.attach(client);
  return client;
}
