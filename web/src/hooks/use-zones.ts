import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "../api/client";
import { downloadBlob, filenameFromDisposition } from "../lib/download";
import { REFRESH_TICK_MS } from "../lib/zones";
import type { Zone, ZoneRecord } from "../api/types";

export const zoneKeys = {
  all: ["zones"] as const,
  detail: (id: number) => ["zones", id] as const,
};

// Record mutations invalidate both records and zone metadata explicitly.
export const zoneRecordKeys = {
  all: ["zoneRecords"] as const,
  list: (zoneId: number) => ["zoneRecords", zoneId] as const,
};

// Refresh delivery state separately when a zone changes.
export const zoneNotifyKeys = {
  list: (zoneId: number) => ["zoneNotifies", zoneId] as const,
};

// Match the server's refresh cadence.
const TRANSFER_POLL_MS = REFRESH_TICK_MS;

/**
 * Poll zones that refresh from a master because their records can change without a
 * dashboard write.
 */
function watchesTransfers(zones: Zone | Zone[] | undefined): boolean {
  if (zones === undefined) return false;
  const pullsFromAMaster = (zone: Zone) => zone.type === "secondary" || zone.type === "stub";
  return Array.isArray(zones) ? zones.some(pullsFromAMaster) : pullsFromAMaster(zones);
}

interface ZoneCreateInput {
  name: string;
  type?: Zone["type"];
  enabled?: boolean;
  /**
   * Where a secondary pulls the zone from, or a stub fetches its NS set from:
   * comma-separated `host[:port]`, port 53 by default.
   */
  primaries?: string;
  /**
   * The key a secondary signs its transfer requests with, or a stub its SOA/NS
   * queries with.
   */
  tsig_key_id?: number;
  /**
   * Where a forwarder sends the queries it claims: comma-separated `host[:port]`,
   * port 53 by default.
   */
  forward_to?: string;
  /**
   * Who may pull this zone by AXFR: a comma-separated list of address, CIDR, or
   * key:<tsig name> — see lib/acl.ts for the format.
   */
  allow_transfer?: string;
  /**
   * Who this zone tells when it changes (DNS NOTIFY, RFC 1996): a comma-separated
   * list of host[:port] with an optional key:<tsig name> suffix — see lib/notify.ts
   * for the format.
   */
  notify_to?: string;
  soa_ns?: string;
  soa_mbox?: string;
  soa_refresh?: number;
  soa_retry?: number;
  soa_expire?: number;
  soa_minimum?: number;
}

export type ZoneUpdateInput = Partial<ZoneCreateInput>;

interface ZoneRecordInput {
  name?: string;
  type: string;
  ttl?: number;
  rdata: string;
  enabled?: boolean;
  comment?: string;
}

/** Every zone, re-read while any of them is a secondary. */
export function useZones() {
  return useQuery({
    queryKey: zoneKeys.all,
    queryFn: () => api.get<Zone[]>("/zones"),
    refetchInterval: (query) => (watchesTransfers(query.state.data) ? TRANSFER_POLL_MS : false),
    refetchOnWindowFocus: (query) => watchesTransfers(query.state.data),
  });
}

/** One zone, on the same terms as useZones — here the question is simply
 * whether this zone is the secondary. */
export function useZone(id: number) {
  return useQuery({
    queryKey: zoneKeys.detail(id),
    queryFn: () => api.get<Zone>(`/zones/${id}`),
    refetchInterval: (query) => (watchesTransfers(query.state.data) ? TRANSFER_POLL_MS : false),
    refetchOnWindowFocus: (query) => watchesTransfers(query.state.data),
  });
}

export function useCreateZone() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: ZoneCreateInput) => api.post<{ id: number }>("/zones", v),
    onSuccess: () => qc.invalidateQueries({ queryKey: zoneKeys.all }),
  });
}

export function useUpdateZone() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...v }: ZoneUpdateInput & { id: number }) =>
      api.patch<void>(`/zones/${id}`, v),
    onSuccess: (_data, { id }) => {
      void qc.invalidateQueries({ queryKey: zoneKeys.all });
      void qc.invalidateQueries({ queryKey: zoneKeys.detail(id) });
      // Zone edits can change the serial and pending notifications.
      void qc.invalidateQueries({ queryKey: zoneNotifyKeys.list(id) });
    },
  });
}

/** Copy a zone under a new name — POST /zones/{id}/clone. */
export function useCloneZone() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, name }: { id: number; name: string }) =>
      api.post<Zone>(`/zones/${id}/clone`, { name }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: zoneKeys.all });
      void qc.invalidateQueries({ queryKey: zoneRecordKeys.all });
    },
  });
}

export function useDeleteZone() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.del<void>(`/zones/${id}`),
    // Records too, and every zone's: deleting a zone drops its own records
    // (which no longer have a page to be stale on) but also retires the PTRs
    // they owned from a reverse zone that is still there — see
    // invalidateZoneAndRecords.
    onSuccess: (_data, id) => {
      void qc.invalidateQueries({ queryKey: zoneKeys.all });
      void qc.invalidateQueries({ queryKey: zoneKeys.detail(id) });
      void qc.invalidateQueries({ queryKey: zoneRecordKeys.all });
    },
  });
}

/** A zone's records. */
export function useZoneRecords(zoneId: number, { enabled = true }: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: zoneRecordKeys.list(zoneId),
    queryFn: () => api.get<ZoneRecord[]>(`/zones/${zoneId}/records`),
    // The zones list asks for a count per row and there is no record_count
    // on GET /zones to read it from, so it holds this back until the row is
    // actually on screen — see RecordsCell (pages/zones/list.tsx). The detail
    // page, which is the records, never passes it.
    enabled,
  });
}

export interface ZoneNotify {
  /** host:port, as written in the zone's notify_to (port always explicit).
   * Carries no key; it is the row identity. */
  target: string;
  state: "never" | "current" | "retrying" | "gave_up";
  /** The last serial this target acknowledged; meaningless (0) until
   * notified_at is non-zero. */
  notified_serial: number;
  /** Unix ms of the last round that landed; 0 = never delivered. */
  notified_at: number;
  /** How many times the current round has been tried. Reset to 0 by a
   * delivery that lands, and by the zone's serial moving on — a budget spent
   * against an older serial is not this round's. */
  attempts: number;
  /** The round budget attempts is compared against — sent alongside
   * attempts so "try 3/5" never hardcodes the denominator. */
  max_attempts: number;
  /** The most recent failure, in the sender's own words; "" when the last
   * attempt delivered or none has been tried. */
  last_error: string;
  /** Unix ms this target was first seen. Never moves after; it is what
   * dates a target whose state is still `never`. */
  created_at: number;
}

/** Monitor delivery per NOTIFY target. */
export function useZoneNotifies(
  zoneId: number,
  { enabled = true, watchEmpty = false }: { enabled?: boolean; watchEmpty?: boolean } = {},
) {
  return useQuery({
    enabled,
    queryKey: zoneNotifyKeys.list(zoneId),
    queryFn: () => api.get<ZoneNotify[]>(`/zones/${zoneId}/notifies`),
    // A new target may not yet have a delivery row on the first read.
    refetchInterval: (query) =>
      watchEmpty || (query.state.data?.length ?? 0) > 0 ? TRANSFER_POLL_MS : false,
    refetchOnWindowFocus: (query) => (query.state.data?.length ?? 0) > 0,
  });
}

/**
 * Refetches a zone's records when its last transfer moved — the single rule that
 * keeps a record list current under a secondary without polling it.
 */
export function useRecordsFollowTransfers(zones: Zone | Zone[] | undefined): void {
  const qc = useQueryClient();
  const seen = useRef<Map<number, number>>(new Map());

  useEffect(() => {
    if (zones === undefined) return;
    const previous = seen.current;
    const next = new Map<number, number>();
    for (const zone of Array.isArray(zones) ? zones : [zones]) {
      next.set(zone.id, zone.refreshed_at);
      const before = previous.get(zone.id);
      if (before !== undefined && before !== zone.refreshed_at) {
        void qc.invalidateQueries({ queryKey: zoneRecordKeys.list(zone.id) });
      }
    }
    seen.current = next;
  }, [zones, qc]);
}

/**
 * Record changes also advance the zone serial. Invalidate the record and zone
 * queries together.
 */
function invalidateZoneAndRecords(qc: ReturnType<typeof useQueryClient>, zoneId: number) {
  void qc.invalidateQueries({ queryKey: zoneRecordKeys.all });
  void qc.invalidateQueries({ queryKey: zoneKeys.all });
  void qc.invalidateQueries({ queryKey: zoneKeys.detail(zoneId) });
}

export interface ZoneRefreshResult {
  /** The primary that answered, as `host:port`. */
  primary: string;
  serial: number;
  records: number;
  refreshed_at: number;
  expires_at: number;
}

/** Transfers a secondary now, whatever its SOA schedule says. */
export function useRefreshZone() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.post<ZoneRefreshResult>(`/zones/${id}/refresh`, {}),
    // The zone queries only, and not the records — which is the point of
    // useRecordsFollowTransfers.
    onSettled: (_data, _err, id) => {
      void qc.invalidateQueries({ queryKey: zoneKeys.all });
      void qc.invalidateQueries({ queryKey: zoneKeys.detail(id) });
    },
  });
}

export function useCreateZoneRecord() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ zoneId, ...v }: ZoneRecordInput & { zoneId: number }) =>
      api.post<{ id: number }>(`/zones/${zoneId}/records`, v),
    onSuccess: (_data, { zoneId }) => invalidateZoneAndRecords(qc, zoneId),
  });
}

/** A write addressed to a record the server no longer has. */
function refetchIfGone(qc: ReturnType<typeof useQueryClient>, err: unknown, zoneId: number): void {
  if (err instanceof ApiError && err.status === 404) invalidateZoneAndRecords(qc, zoneId);
}

export function useUpdateZoneRecord() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ zoneId, id, ...v }: ZoneRecordInput & { zoneId: number; id: number }) =>
      api.put<void>(`/zones/${zoneId}/records/${id}`, v),
    onSuccess: (_data, { zoneId }) => invalidateZoneAndRecords(qc, zoneId),
    onError: (err, { zoneId }) => refetchIfGone(qc, err, zoneId),
  });
}

export function useSetZoneRecordsTTL() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ zoneId, ids, ttl }: { zoneId: number; ids: number[]; ttl: number }) =>
      api.patch<void>(`/zones/${zoneId}/records`, { ids, ttl }),
    onSuccess: (_data, { zoneId }) => invalidateZoneAndRecords(qc, zoneId),
    onError: (err, { zoneId }) => refetchIfGone(qc, err, zoneId),
  });
}

export function useDeleteZoneRecord() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ zoneId, id }: { zoneId: number; id: number }) =>
      api.del<void>(`/zones/${zoneId}/records/${id}`),
    onSuccess: (_data, { zoneId }) => invalidateZoneAndRecords(qc, zoneId),
    onError: (err, { zoneId }) => refetchIfGone(qc, err, zoneId),
  });
}

export interface ZoneRecordChange {
  from: ZoneRecord;
  to: ZoneRecord;
}

/** The three-way diff between a zone as it stands and the file that would
 * replace it — the answer to both the dry run and the commit. `errors` is
 * empty on success; on a rejection it carries one message per problem and
 * the three lists are empty. */
export interface ZoneFileDiff {
  add: ZoneRecord[];
  change: ZoneRecordChange[];
  delete: ZoneRecord[];
  errors: string[];
  /** One-line summary, present only on a rejection. */
  error?: string;
}

/** Downloads a zone as a BIND master file. */
export function useExportZoneFile() {
  return useMutation({
    mutationFn: async ({ id, name }: { id: number; name: string }) => {
      const { blob, disposition } = await api.file(`/zones/${id}/file`);
      downloadBlob(blob, filenameFromDisposition(disposition, `${name}.zone`));
    },
  });
}

/**
 * Replaces a zone's contents with a master file — or, with `dryRun`, reports what
 * that would do and touches nothing.
 */
export function useImportZoneFile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, content, dryRun }: { id: number; content: string; dryRun: boolean }) =>
      api.post<ZoneFileDiff>(`/zones/${id}/file`, { content, dry_run: dryRun }),
    onSuccess: (_data, { id, dryRun }) => {
      if (!dryRun) invalidateZoneAndRecords(qc, id);
    },
  });
}

/** Every problem the server named when it refused a zone file. */
export function zoneFileErrors(err: unknown): string[] {
  if (!(err instanceof ApiError)) return ["Couldn't read the zone file."];
  try {
    const parsed = JSON.parse(err.body ?? "") as { errors?: unknown };
    if (Array.isArray(parsed.errors)) {
      const messages = parsed.errors.filter((e): e is string => typeof e === "string");
      if (messages.length > 0) return messages;
    }
  } catch {
    /* not the JSON envelope — fall through to the summary below */
  }
  return [err.message];
}
