import { useState } from "react";
import { Check, ChevronRight, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import {
  Button,
  cn,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "@e412/rnui-react";
import { ApiError } from "../../api/client";
import type { DHCPLease } from "../../api/types";
import {
  useLeases,
  useLeasePollMs,
  useDHCPStatus,
  useReleaseLease,
  useReserveLease,
  useScopes,
} from "../../hooks/use-dhcp";
import { useSharedReadOnly } from "../../hooks/use-sync";
import { useReadOnly } from "../../hooks/use-auth";
import { formatDuration } from "../../lib/format";
import { systemDialog } from "../../components/system-ui";
import { PHONE, useMediaQuery } from "../../hooks/use-media-query";
import { address, columns, row, ListBody, ListHeader, PhoneRow, useFilters } from "./ui";

const GRID =
  "sm:grid-cols-[1.2fr_150px_1fr_1fr_96px_44px] lg:grid-cols-[1.15fr_1.15fr_1.42fr_1fr_1fr_1.1fr_44px]";

export function expiresIn(expiresAt: number, now = Date.now()) {
  return expiresAt === 0 ? "No lease" : formatDuration(expiresAt - now);
}

function LeaseFreshness({ failed }: { failed: boolean }) {
  const status = useDHCPStatus();
  const poll = useLeasePollMs();
  const age = status.data?.table_age_seconds;
  if (failed || status.isPending) return null;
  if (status.isError || age === undefined)
    return <span className="text-sm text-muted-foreground sm:ml-auto">Last update unknown</span>;
  const offline = status.data?.engine === "unreachable";
  if (offline || age * 1000 > poll * 2)
    return (
      <output className="flex items-center gap-2 text-sm sm:ml-auto">
        <TriangleAlert size={18} className="shrink-0 text-warning" />
        <div>
          <p className="font-medium">
            {offline ? "Kea is unreachable" : "Lease updates are delayed"}
          </p>
          <span className="text-muted-foreground">
            Showing leases from {age < 60 ? age + "s" : formatDuration(age * 1000)} ago
          </span>
        </div>
      </output>
    );
  return (
    <span className="flex items-center gap-2 text-sm font-medium sm:ml-auto">
      <span className="size-2 bg-success" />
      Updated {age}s ago
    </span>
  );
}

export function DHCPLeases() {
  const leases = useLeases();
  const scopes = useScopes();
  const managed = useSharedReadOnly();
  const viewer = useReadOnly();
  const phone = useMediaQuery(PHONE);
  const reserve = useReserveLease();
  const release = useReleaseLease();
  const { controls, scope, matches, filtered } = useFilters(scopes.data ?? []);
  const names = new Map(scopes.data?.map((s) => [s.id, s.name]));
  const rows = (leases.data ?? []).filter(
    (l) => (!scope || scope === l.scope_id) && matches(l.ip, l.hostname, l.mac),
  );
  const [selection, setSelection] = useState<DHCPLease | null>(null);
  const [confirm, setConfirm] = useState(false);
  // Re-check identity after each poll. An IP can move to another device while the dialog is open.
  const selected = leases.data?.find(
    (l) => l.ip === selection?.ip && l.mac === selection.mac && l.scope_id === selection.scope_id,
  );
  function close() {
    setSelection(null);
    setConfirm(false);
  }
  const pending = reserve.isPending || release.isPending;
  const scopeName = (lease: DHCPLease) =>
    names.get(lease.scope_id) ?? (scopes.data ? "Deleted scope" : "—");
  const canReserve = (lease: DHCPLease) => !managed && !lease.reserved && names.has(lease.scope_id);
  const canRelease = selected && !viewer && selected.expires_at !== 0;
  function reserveAddress(lease: DHCPLease) {
    if (!canReserve(lease) || pending) return;
    reserve.mutate(lease.ip, {
      onSuccess: () => {
        toast.success("Address reserved");
        close();
      },
      onError: (err) => toast.error(err instanceof ApiError ? err.message : "Couldn't reserve"),
    });
  }
  function releaseLease() {
    if (!canRelease || pending) return;
    release.mutate(selected.ip, {
      onSuccess: () => {
        toast.success("Lease released");
        close();
      },
      onError: (err) => toast.error(err instanceof ApiError ? err.message : "Couldn't release"),
    });
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ListHeader managed={managed} status={<LeaseFreshness failed={leases.isError} />}>
        {controls}
      </ListHeader>
      <ListBody query={leases} noun="leases" empty={!rows.length} filtered={filtered}>
        <div className={cn(columns, GRID, "max-lg:gap-2 max-lg:px-4")}>
          <span>
            Hostname<span className="lg:hidden"> / IP</span>
          </span>
          <span className="hidden lg:block">Address</span>
          <span>MAC address</span>
          <span>Scope</span>
          <span>Expires in</span>
          <span>Reservation</span>
        </div>
        {rows.map((l) => {
          const name = l.hostname || "No hostname";
          const expires = (
            <span className={l.expires_at ? "font-mono" : "text-muted-foreground"}>
              {expiresIn(l.expires_at)}
            </span>
          );
          const open = () => setSelection(l);
          if (phone)
            return (
              <PhoneRow key={l.ip} onClick={open}>
                <span className="flex items-center justify-between gap-3">
                  <span className="grid gap-1.5">
                    <span
                      className={cn(
                        "text-base font-semibold",
                        !l.hostname && "text-muted-foreground",
                      )}
                    >
                      {name}
                    </span>
                    <span className="flex flex-wrap gap-x-2 text-muted-foreground">
                      <span className={address}>{l.ip}</span>
                      {scopeName(l)}
                    </span>
                  </span>
                  <span className="grid shrink-0 gap-1 text-right">
                    {expires}
                    {l.reserved && (
                      <span className="text-[13px] text-muted-foreground">Reserved</span>
                    )}
                  </span>
                </span>
              </PhoneRow>
            );
          return (
            <div
              key={l.ip}
              data-testid="lease-row"
              className={cn(
                row,
                GRID,
                "relative min-h-12 py-0 hover:bg-accent max-lg:pt-2 max-lg:gap-2 max-lg:px-4",
                selected === l && "bg-accent",
              )}
            >
              <span
                className={cn("text-[15px] font-medium", !l.hostname && "text-muted-foreground")}
              >
                {name}
              </span>
              <span className="font-mono max-lg:col-start-1 max-lg:row-start-2 max-lg:pb-2 max-lg:text-[13px]">
                {l.ip}
              </span>
              <span className={cn(address, "text-muted-foreground max-lg:row-span-2")}>
                {l.mac}
              </span>
              <span className="max-lg:row-span-2">{scopeName(l)}</span>
              <span className="max-lg:row-span-2">{expires}</span>
              <span className="max-lg:row-span-2">
                {l.reserved ? (
                  <span className="flex items-center gap-1.5">
                    <Check size={15} className="text-success" />
                    Reserved
                  </span>
                ) : (
                  <Button
                    variant="ghost"
                    className="relative z-10 min-h-11 px-1 text-sm"
                    disabled={!canReserve(l) || pending}
                    onClick={() => reserveAddress(l)}
                  >
                    Reserve
                  </Button>
                )}
              </span>
              <button
                className="flex size-11 items-center justify-center text-muted-foreground after:absolute after:inset-0 max-lg:row-span-2"
                onClick={open}
                aria-label={"Lease details for " + l.ip}
              >
                <ChevronRight size={18} />
              </button>
            </div>
          );
        })}
      </ListBody>
      {selection && (
        <Dialog
          open
          onOpenChange={(next) => {
            if (!next && !pending) close();
          }}
        >
          <DialogContent
            className={cn(
              systemDialog,
              "gap-0 p-0 sm:p-0 max-sm:top-auto max-sm:bottom-0 max-sm:max-w-full max-sm:translate-y-0",
            )}
          >
            <DialogTitle className="border-b px-4.5 py-5">
              {!selected
                ? "Lease changed"
                : confirm
                  ? "Release this lease?"
                  : selected.hostname || "No hostname"}
            </DialogTitle>
            {!selected ? (
              <DialogDescription className="p-5">
                This device no longer holds that address. Check the updated list.
              </DialogDescription>
            ) : confirm ? (
              <div className="grid gap-5 p-5">
                <DialogDescription className="wrap-anywhere">
                  This ends the current lease for {selected.hostname || selected.mac} at{" "}
                  {selected.ip}.{" "}
                  {selected.reserved && "The address stays reserved for this device."}
                </DialogDescription>
                <div className="flex flex-wrap justify-end gap-3">
                  <Button variant="outline" disabled={pending} onClick={() => setConfirm(false)}>
                    Cancel
                  </Button>
                  <Button
                    variant="destructive"
                    disabled={!canRelease || pending}
                    onClick={releaseLease}
                  >
                    {release.isPending ? "Releasing…" : "Release lease"}
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <DialogDescription className="sr-only">Lease details</DialogDescription>
                <dl>
                  {[
                    ["IP address", selected.ip],
                    ["MAC address", selected.mac],
                    ["Scope", scopeName(selected)],
                    ["Expires in", expiresIn(selected.expires_at)],
                  ].map(([key, value]) => (
                    <div
                      key={key}
                      className="flex min-h-13 items-center justify-between gap-3 border-b px-4.5 text-sm"
                    >
                      <dt className="shrink-0 text-muted-foreground">{key}</dt>
                      <dd
                        className={cn(
                          "text-right font-medium wrap-anywhere",
                          key !== "Scope" && "font-mono",
                        )}
                      >
                        {value}
                      </dd>
                    </div>
                  ))}
                </dl>
                <div className="grid gap-4 p-5 empty:hidden">
                  {selected.reserved ? (
                    <span className="flex items-center gap-2 text-sm">
                      <Check size={16} />
                      Reserved
                    </span>
                  ) : (
                    canReserve(selected) && (
                      <Button disabled={pending} onClick={() => reserveAddress(selected)}>
                        Reserve address
                      </Button>
                    )
                  )}
                  {canRelease && (
                    <Button
                      variant="ghost"
                      className="text-destructive-foreground"
                      disabled={pending}
                      onClick={() => setConfirm(true)}
                    >
                      Release lease…
                    </Button>
                  )}
                </div>
              </>
            )}
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
