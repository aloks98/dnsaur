import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import type {
  DHCPClass,
  DHCPLease,
  DHCPPool,
  DHCPReservation,
  DHCPScope,
  DHCPStatus,
  ResolverStatus,
} from "../api/types";
import { settingsKeys, useResolverStatus, useSettings } from "./use-settings";

export const dhcpKeys = {
  status: ["dhcp", "status"] as const,
  scopes: ["dhcp", "scopes"] as const,
  classes: ["dhcp", "classes"] as const,
  reservations: ["dhcp", "reservations"] as const,
  leases: ["dhcp", "leases"] as const,
};

/** The poll both live reads run at, from `dhcp.lease_poll_seconds`. */
const DEFAULT_POLL_SECONDS = 10;
const MIN_POLL_SECONDS = 2;

export function useLeasePollMs(enabled = true): number {
  const settings = useSettings({ enabled });
  const raw = Number(settings.data?.["dhcp.lease_poll_seconds"]);
  const seconds = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_POLL_SECONDS;
  return Math.max(seconds, MIN_POLL_SECONDS) * 1000;
}

/** GET /dhcp/status — the engine's state, polled on the lease cadence. */
export function useDHCPStatus() {
  const pollMs = useLeasePollMs();
  return useQuery({
    queryKey: dhcpKeys.status,
    queryFn: () => api.get<DHCPStatus>("/dhcp/status"),
    refetchInterval: pollMs,
  });
}

/**
 * Whether this box has an engine at all, off the status the shell already holds — so
 * the nav and the command palette can drop the whole DHCP section without a request
 * of their own.
 */
export function useDHCPEnabled(): boolean {
  return useResolverStatus().data?.dhcp?.enabled ?? false;
}

export function useScopes() {
  return useQuery({
    queryKey: dhcpKeys.scopes,
    queryFn: () => api.get<DHCPScope[]>("/dhcp/scopes"),
  });
}

export function useClasses() {
  return useQuery({
    queryKey: dhcpKeys.classes,
    queryFn: () => api.get<DHCPClass[]>("/dhcp/classes"),
  });
}

export function useReservations() {
  return useQuery({
    queryKey: dhcpKeys.reservations,
    queryFn: () => api.get<DHCPReservation[]>("/dhcp/reservations"),
  });
}

/**
 * GET /dhcp/leases — the table as of the last poll, on the same cadence the
 * server refreshes it.
 */
export function useLeases() {
  const pollMs = useLeasePollMs();
  return useQuery({
    queryKey: dhcpKeys.leases,
    queryFn: () => api.get<DHCPLease[]>("/dhcp/leases"),
    refetchInterval: pollMs,
  });
}

/** Resolve names from current leases, including clients matched by MAC. */
export function useLeaseHostnames(): Map<string, string> {
  const enabled = useDHCPEnabled();
  // The interval too: reading it is a `GET /settings`, and a screen that is
  // not about DHCP has no business making one on a box that has none.
  const pollMs = useLeasePollMs(enabled);
  const { data } = useQuery({
    queryKey: dhcpKeys.leases,
    queryFn: () => api.get<DHCPLease[]>("/dhcp/leases"),
    refetchInterval: pollMs,
    enabled,
  });
  const byKey = new Map<string, string>();
  for (const lease of data ?? []) {
    if (lease.hostname === "") continue;
    byKey.set(lease.ip, lease.hostname);
    byKey.set(`mac:${lease.mac}`, lease.hostname);
  }
  return byKey;
}

function invalidateDHCP(qc: QueryClient, ...keys: readonly (readonly string[])[]): void {
  for (const key of keys) void qc.invalidateQueries({ queryKey: key });
  void qc.invalidateQueries({ queryKey: dhcpKeys.status });
  void qc.invalidateQueries({ queryKey: settingsKeys.resolverStatus });
}

/** The scope fields a form owns. `id` and the timestamps are the server's,
 * and a PATCH is a merge — every key omitted keeps the value it has. */
export type ScopeInput = Partial<
  Omit<DHCPScope, "id" | "created_at" | "modified_at" | "pools"> & {
    /** Ids are the server's: a write replaces the list whole. */
    pools: PoolInput[];
  }
>;

export type PoolInput = Pick<DHCPPool, "start" | "end" | "class_id">;

export function useCreateScope() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: ScopeInput) => api.post<DHCPScope>("/dhcp/scopes", v),
    onSuccess: () => invalidateDHCP(qc, dhcpKeys.scopes),
  });
}

export function useUpdateScope() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: ScopeInput & { id: number }) =>
      api.patch<void>(`/dhcp/scopes/${id}`, body),
    onSuccess: () => invalidateDHCP(qc, dhcpKeys.scopes),
  });
}

export function useDeleteScope() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.del<void>(`/dhcp/scopes/${id}`),
    onSuccess: () => invalidateDHCP(qc, dhcpKeys.scopes, dhcpKeys.reservations, dhcpKeys.leases),
  });
}

/** The class fields a form owns; a PATCH replaces lists whole. */
export type ClassInput = Partial<Omit<DHCPClass, "id" | "created_at" | "modified_at">>;

export function useCreateClass() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: ClassInput) => api.post<DHCPClass>("/dhcp/classes", v),
    onSuccess: () => invalidateDHCP(qc, dhcpKeys.classes),
  });
}

export function useUpdateClass() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: ClassInput & { id: number }) =>
      api.patch<void>(`/dhcp/classes/${id}`, body),
    onSuccess: () => invalidateDHCP(qc, dhcpKeys.classes),
  });
}

/** `409` while any pool names the class, in the store's words. */
export function useDeleteClass() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.del<void>(`/dhcp/classes/${id}`),
    onSuccess: () => invalidateDHCP(qc, dhcpKeys.classes),
  });
}

export type ReservationInput = Pick<
  DHCPReservation,
  "scope_id" | "mac" | "ip" | "hostname" | "comment"
>;

/** A reservation gives a device a name and an address before its first
 * lease, so it appears in the lease table too (`expires_at: 0`). */
export function useCreateReservation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: ReservationInput) => api.post<DHCPReservation>("/dhcp/reservations", v),
    onSuccess: () => invalidateDHCP(qc, dhcpKeys.reservations, dhcpKeys.leases),
  });
}

export function useUpdateReservation() {
  const qc = useQueryClient();
  return useMutation({
    // `scope_id` is fixed once created — the server refuses a PATCH that
    // moves one — so it is not in the editable half.
    mutationFn: ({ id, ...body }: Omit<ReservationInput, "scope_id"> & { id: number }) =>
      api.patch<void>(`/dhcp/reservations/${id}`, body),
    onSuccess: () => invalidateDHCP(qc, dhcpKeys.reservations, dhcpKeys.leases),
  });
}

export function useDeleteReservation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.del<void>(`/dhcp/reservations/${id}`),
    onSuccess: () => invalidateDHCP(qc, dhcpKeys.reservations, dhcpKeys.leases),
  });
}

/** Replicas can release leases because Kea synchronizes lease state directly. */
export function useReleaseLease() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ip: string) => api.del<void>(`/dhcp/leases/${encodeURIComponent(ip)}`),
    onSuccess: () => invalidateDHCP(qc, dhcpKeys.leases),
  });
}

/** POST /dhcp/leases/{ip}/reserve — no body: the row is already on screen,
 * and the server builds the reservation from its own table entry. */
export function useReserveLease() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ip: string) =>
      api.post<DHCPReservation>(`/dhcp/leases/${encodeURIComponent(ip)}/reserve`),
    onSuccess: () => invalidateDHCP(qc, dhcpKeys.reservations, dhcpKeys.leases),
  });
}

/** POST /dhcp/apply — "Apply again". */
export function useApplyDHCP() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<DHCPStatus>("/dhcp/apply"),
    onSuccess: (status) => {
      qc.setQueryData(dhcpKeys.status, status);
      qc.setQueryData<ResolverStatus>(settingsKeys.resolverStatus, (prev) =>
        prev === undefined ? prev : { ...prev, dhcp: status },
      );
      void qc.invalidateQueries({ queryKey: dhcpKeys.leases });
    },
  });
}
