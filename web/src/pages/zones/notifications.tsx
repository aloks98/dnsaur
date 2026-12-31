import { useState } from "react";
import { Link } from "react-router";
import { ChevronRight, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { CopyButton } from "@/components/copy-button";
import type { SyncReplica, Zone } from "../../api/types";
import { PHONE, useMediaQuery } from "../../hooks/use-media-query";
import type { useZoneNotifies, ZoneNotify } from "../../hooks/use-zones";
import { relativeTime } from "../../lib/format";
import { isNotifyBehind, type ManualTarget, manualTargets } from "../../lib/notify";
import { TargetEditor } from "./target-editor";

interface Target {
  address: string;
  delivery?: ZoneNotify;
  replica?: SyncReplica;
  manual?: { index: number; key: string };
}

// Delivery history is keyed by host:port. A configured target can precede
// its first delivery row, and a row can outlive its configuration briefly.
function targetsFor(manual: ManualTarget[], replicas: SyncReplica[], deliveries: ZoneNotify[]) {
  const targets = new Map<string, Target>();
  for (const replica of replicas) {
    if (!replica.stale && replica.dns_addr) {
      targets.set(replica.dns_addr, { address: replica.dns_addr, replica });
    }
  }
  for (const [index, { address, key }] of manual.entries()) {
    targets.set(address, { ...targets.get(address), address, manual: { index, key } });
  }
  for (const delivery of deliveries) {
    const address = delivery.target;
    targets.set(address, { ...targets.get(address), address, delivery });
  }
  return Array.from(targets.values()).sort((a, b) =>
    a.address.localeCompare(b.address, "en", { numeric: true }),
  );
}

function notificationLabel(row: ZoneNotify) {
  switch (row.state) {
    case "current":
      return "Current";
    case "never":
      return "Never notified";
    case "retrying":
      return row.attempts ? `Retrying · try ${row.attempts}/${row.max_attempts}` : "Retrying";
    case "gave_up":
      return "Not acknowledged";
  }
}

function Status({ delivery, unavailable }: { delivery?: ZoneNotify; unavailable: boolean }) {
  if (!delivery)
    return <span className="text-muted-foreground">{unavailable ? "Unavailable" : "Pending"}</span>;
  const behind = isNotifyBehind(delivery.state);
  return (
    <span
      className={cn(
        "inline-flex items-center gap-2 font-medium",
        behind && "text-warning-foreground",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "size-[7px] shrink-0",
          behind
            ? "bg-warning"
            : delivery.state === "current"
              ? "bg-success"
              : "bg-muted-foreground",
        )}
      />
      {notificationLabel(delivery)}
    </span>
  );
}

function SyncLink() {
  return (
    <Link
      to="/settings#sync"
      className="inline-flex min-h-9 items-center gap-1 text-sm font-medium text-primary hover:underline"
    >
      Manage in Sync <ChevronRight size={14} aria-hidden />
    </Link>
  );
}

function TargetRow({
  target,
  phone,
  unavailable,
  onEdit,
}: {
  target: Target;
  phone: boolean;
  unavailable: boolean;
  onEdit?: (index: number) => void;
}) {
  const { address, replica, manual, delivery } = target;
  const acknowledged = delivery?.notified_at ? relativeTime(delivery.notified_at) : null;
  const lastSeen = replica && relativeTime(replica.last_seen);
  const status = <Status delivery={delivery} unavailable={unavailable} />;
  const label = (
    <div className="flex min-w-0 items-center gap-1">
      <span className="min-w-0 font-mono wrap-anywhere">{address}</span>
      <CopyButton label={`Copy target ${address}`} value={address} />
    </div>
  );
  const manualInfo = manual && (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2">
      <span className="text-muted-foreground">{replica ? "Sync + manual" : "Manual"}</span>
      {manual.key && <span className="font-mono text-sm wrap-anywhere">{manual.key}</span>}
      {onEdit && (
        <button
          type="button"
          aria-label={`Edit manual target ${address}`}
          className="min-h-10 px-1 font-medium text-primary hover:underline"
          onClick={() => onEdit(manual.index)}
        >
          Edit
        </button>
      )}
    </div>
  );
  const error = delivery?.last_error && (
    <p className="mt-1 text-sm wrap-anywhere text-warning-foreground">{delivery.last_error}</p>
  );
  const added = delivery?.created_at ? "Added " + relativeTime(delivery.created_at) : null;
  if (phone)
    return (
      <li data-testid="notify-target-row" className="min-h-[100px] border-b px-4 py-3 text-sm">
        <div className="flex min-h-8 flex-wrap items-center justify-between gap-x-2">
          {label}
          {status}
        </div>
        {(acknowledged || added) && (
          <p className="text-muted-foreground">
            {acknowledged
              ? `Serial ${delivery?.notified_serial} acknowledged ${acknowledged}`
              : added}
          </p>
        )}
        {lastSeen && <p className="text-muted-foreground">Last seen in Sync {lastSeen}</p>}
        {manualInfo}
        {error}
      </li>
    );
  return (
    <tr
      data-testid="notify-target-row"
      className="h-[54px] border-b text-sm [&>td]:py-2 [&>td]:pr-3"
    >
      <td className="pl-6">{label}</td>
      <td>
        {status}
        {error}
      </td>
      <td className="font-mono">{acknowledged ? delivery?.notified_serial : "—"}</td>
      <td>{acknowledged ?? added ?? "—"}</td>
      <td>
        {lastSeen && <span className="first-letter:uppercase block">{lastSeen}</span>}
        {manualInfo}
        {!lastSeen && !manual && "—"}
      </td>
    </tr>
  );
}

export function Notifications({
  zone,
  notifies,
  registered,
  syncUnavailable,
  readOnly,
}: {
  zone: Zone;
  notifies: ReturnType<typeof useZoneNotifies>;
  registered?: SyncReplica[];
  syncUnavailable: boolean;
  readOnly: boolean;
}) {
  const phone = useMediaQuery(PHONE);
  const [editing, setEditing] = useState<number | "add" | null>(null);
  const manual = manualTargets(zone.notify_to);
  const targets = targetsFor(manual, registered ?? [], notifies.data ?? []);
  const replicas = targets.filter((t) => t.replica);
  const count = replicas.length;
  const showSync = count > 0 || syncUnavailable;
  const open = editing !== null && !readOnly;
  const manualCount = manual.length + (manual.length === 1 ? " manual target" : " manual targets");
  function summaryText() {
    if (syncUnavailable) return "Couldn’t load Sync replicas.";
    if (!registered) return "Checking Sync replicas…";
    if (count === 1) return "1 replica is notified automatically.";
    if (count) return count + " replicas are notified automatically.";
    if (manual.length) return null;
    if (notifies.isPending) return "Loading notifications…";
    if (notifies.isError) return "Notification status unavailable.";
    return targets.length ? "Recent notification activity" : "No notification targets configured.";
  }
  const summary = summaryText();
  const rows = targets.map((target) => (
    <TargetRow
      key={target.address}
      target={target}
      phone={phone}
      unavailable={notifies.isError}
      onEdit={readOnly || open ? undefined : setEditing}
    />
  ));
  return (
    <section aria-label="Notifications">
      <div
        className={cn(
          "grid grid-cols-[1fr_auto] items-center gap-x-2 px-4 py-2 sm:px-6",
          open ? "min-h-[68px]" : "min-h-[94px] sm:grid-rows-2 sm:py-3",
        )}
      >
        <h2 className="text-lg font-bold tracking-tight max-[360px]:text-base">Notifications</h2>
        {!open && !readOnly && (
          <Button
            variant={phone ? "ghost" : "outline"}
            type="button"
            className="h-11 gap-2 text-primary max-[360px]:text-xs max-sm:px-0 sm:row-span-2 sm:h-10"
            onClick={() => setEditing("add")}
          >
            <Plus aria-hidden size={16} /> Add manual target
          </Button>
        )}
        {open ? (
          showSync && <SyncLink />
        ) : (
          <div className="col-span-2 flex flex-wrap items-center gap-x-3 text-sm text-muted-foreground sm:col-span-1 sm:col-start-1">
            {summary && <span className="max-sm:w-full">{summary}</span>}
            {showSync && <SyncLink />}
            {manual.length > 0 && (
              <span className="flex items-center gap-1">
                {manualCount}
                <CopyButton value={zone.notify_to} label="Copy notify targets" />
              </span>
            )}
          </div>
        )}
      </div>
      {open && (
        <TargetEditor
          zone={zone}
          manual={manual}
          editing={editing}
          replicas={replicas.map((t) => t.address)}
          onClose={() => setEditing(null)}
          replicaList={
            phone &&
            showSync && (
              <>
                <div className="px-4 pt-4 pb-3">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="font-bold">Sync replicas</h3>
                    <SyncLink />
                  </div>
                  <p className="text-sm text-muted-foreground">{summary}</p>
                </div>
                {replicas.map(({ address, delivery }) => (
                  <div
                    key={address}
                    className="flex min-h-[50px] flex-wrap items-center justify-between gap-2 border-b px-4 text-sm"
                  >
                    <span className="font-mono wrap-anywhere">{address}</span>
                    <Status delivery={delivery} unavailable={notifies.isError} />
                  </div>
                ))}
              </>
            )
          }
        />
      )}
      {notifies.isError && (
        <p role="alert" className="border-y px-4 py-3 text-sm text-warning-foreground sm:px-6">
          Couldn’t refresh notification status. Delivery details may be out of date.
        </p>
      )}
      {targets.length > 0 &&
        (phone ? (
          <ul className="border-t">{rows}</ul>
        ) : (
          <table className="w-full table-fixed text-left">
            <thead className="bg-card text-xs text-muted-foreground">
              <tr className="h-10 border-b [&>th]:pr-2 [&>th]:font-medium">
                <th className="w-[26%] pl-6">
                  {count && count === targets.length ? "Replica address" : "Target address"}
                </th>
                <th className="w-[16%]">Notification</th>
                <th className="w-[14%]">Last serial</th>
                <th className="w-[22%]">Last acknowledged</th>
                <th>
                  {!count
                    ? "Source"
                    : manual.length
                      ? "Source / Last seen in Sync"
                      : "Last seen in Sync"}
                </th>
              </tr>
            </thead>
            <tbody>{rows}</tbody>
          </table>
        ))}
    </section>
  );
}
