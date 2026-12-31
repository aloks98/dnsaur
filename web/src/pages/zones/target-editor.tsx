import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { toast } from "sonner";
import { ApiError } from "../../api/client";
import type { Zone } from "../../api/types";
import { PHONE, useMediaQuery } from "../../hooks/use-media-query";
import { useTSIGKeys } from "../../hooks/use-tsig-keys";
import { useUpdateZone } from "../../hooks/use-zones";
import { joinHostPort } from "../../lib/hostport";
import { type ManualTarget, parseNotifyTo } from "../../lib/notify";
import { fieldStyle, selectStyle, ZoneEditorDialog } from "./editor";

export function TargetEditor({
  zone,
  manual,
  editing,
  replicas,
  replicaList,
  onClose,
}: {
  zone: Zone;
  manual: ManualTarget[];
  editing: number | "add";
  replicas: string[];
  replicaList: ReactNode;
  onClose: () => void;
}) {
  const phone = useMediaQuery(PHONE);
  const update = useUpdateZone();
  const keys = useTSIGKeys();
  const original = editing === "add" ? undefined : manual[editing];
  const title = original ? "Edit manual target" : "Add manual target";
  const [address, setAddress] = useState(original?.address ?? "");
  const [key, setKey] = useState(original?.key ?? "");
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState(false);
  const pending = update.isPending;
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!phone) input.current?.focus();
  }, [phone]);

  function save(entries: string[]) {
    update.mutate(
      { id: zone.id, notify_to: entries.join(", ") },
      {
        onSuccess: () => {
          toast.success(removing ? "Manual target removed" : "Manual target saved");
          onClose();
        },
        onError: (err) =>
          toast.error(err instanceof ApiError ? err.message : "Couldn’t save notification targets"),
      },
    );
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || removing) return;
    const value = address.trim();
    if (!value) return setError("Enter a DNS address.");
    if (value.includes(",") || /\s/.test(value))
      return setError("Enter one address. Choose a signing key separately.");
    const parsed = parseNotifyTo(value);
    if (!parsed.ok) return setError(parsed.error);
    const { host, port } = parsed.targets[0];
    const target = joinHostPort(host, String(port));
    if (replicas.includes(target)) return setError("Sync already notifies this replica.");
    if (manual.some((m, i) => i !== editing && m.address === target))
      return setError("This address is already a manual target.");
    const entries = manual.map((m) => m.raw);
    entries[editing === "add" ? entries.length : editing] = key ? value + " key:" + key : value;
    save(entries);
  }

  const actions = (
    <>
      <Button
        variant={phone ? "outline" : "ghost"}
        type="button"
        className="h-11 text-primary sm:w-24"
        disabled={pending}
        onClick={onClose}
      >
        Cancel
      </Button>
      <Button type="submit" className="h-11 sm:w-[142px]" disabled={pending || removing}>
        {pending ? "Saving…" : original ? "Save changes" : "Add target"}
      </Button>
    </>
  );
  const form = (
    <form
      aria-label={title}
      noValidate
      onSubmit={submit}
      className="flex min-h-0 flex-1 flex-col sm:border-b sm:bg-card"
    >
      {phone && (
        <div className="flex min-h-[68px] shrink-0 items-center gap-2 border-b px-2">
          <Button
            aria-label="Back to transfers"
            variant="ghost"
            type="button"
            size="icon"
            className="size-11 text-primary"
            disabled={pending}
            onClick={onClose}
          >
            <ArrowLeft />
          </Button>
          <DialogTitle className="text-xl font-bold tracking-tight">{title}</DialogTitle>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto sm:overflow-visible">
        <div className="border-b px-4 py-5 sm:border-0 sm:px-6 sm:pb-6">
          {!phone && (
            <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-1">
              <h3 className="font-bold">{title}</h3>
              {replicas.length > 0 && (
                <span className="text-sm text-muted-foreground">
                  {replicas.length === 1
                    ? "The replica below is already notified through Sync."
                    : `The ${replicas.length} replicas below are already notified through Sync.`}
                </span>
              )}
            </div>
          )}
          <div className="grid items-start gap-4 sm:grid-cols-[1.22fr_1fr] lg:grid-cols-[minmax(0,1.22fr)_minmax(0,1fr)_auto]">
            <div className="grid min-w-0 gap-1">
              <label className="text-sm font-medium" htmlFor="notify-address">
                DNS address
              </label>
              <Input
                id="notify-address"
                ref={input}
                onKeyDown={(event) => {
                  if (!phone && event.key === "Escape" && !pending) onClose();
                }}
                autoComplete="off"
                spellCheck={false}
                className={cn(fieldStyle, "h-11 font-mono sm:h-11")}
                value={address}
                onChange={(e) => {
                  setAddress(e.target.value);
                  setError("");
                }}
                aria-invalid={!!error}
                aria-describedby="notify-help"
                disabled={pending || removing}
              />
              <p
                id="notify-help"
                role={error ? "alert" : undefined}
                className={cn(
                  "mt-1 text-sm wrap-anywhere text-muted-foreground",
                  error && "text-destructive-foreground",
                )}
              >
                {error || "Use an IP address or host name. Default port 53."}
              </p>
            </div>
            <div className="grid min-w-0 gap-1">
              <div className="flex justify-between gap-2 text-sm">
                <label className="font-medium" htmlFor="notify-key">
                  TSIG key
                </label>
                <span className="text-muted-foreground">Optional</span>
              </div>
              <NativeSelect
                id="notify-key"
                className={cn(selectStyle, "h-11 sm:h-11")}
                value={key}
                onChange={(e) => setKey(e.target.value)}
                disabled={pending || removing || keys.isPending}
              >
                <NativeSelectOption value="">None</NativeSelectOption>
                {keys.data?.map((k) => (
                  <NativeSelectOption key={k.id} value={k.name}>
                    {k.name}
                  </NativeSelectOption>
                ))}
                {key && !keys.data?.some((k) => k.name === key) && (
                  <NativeSelectOption value={key}>{key}</NativeSelectOption>
                )}
              </NativeSelect>
              {keys.isError && (
                <p role="alert" className="text-sm text-warning-foreground">
                  Couldn’t load TSIG keys.
                </p>
              )}
            </div>
            {!phone && (
              <div className="flex justify-end gap-4 sm:col-span-2 lg:col-span-1 lg:pt-6">
                {actions}
              </div>
            )}
          </div>
          {original && (
            <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
              {removing && (
                <>
                  <span className="wrap-anywhere">Stop notifying {original.address} manually?</span>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={pending}
                    onClick={() => setRemoving(false)}
                  >
                    Keep target
                  </Button>
                </>
              )}
              <Button
                type="button"
                variant="ghost"
                className="text-destructive"
                disabled={pending}
                onClick={() =>
                  removing
                    ? save(manual.filter((_, i) => i !== editing).map((m) => m.raw))
                    : setRemoving(true)
                }
              >
                {removing ? "Confirm removal" : "Remove target"}
              </Button>
            </div>
          )}
        </div>
        {phone && replicaList}
      </div>
      {phone && (
        <div className="shrink-0 border-t bg-card px-4 py-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
          <div className="mb-3 truncate text-sm">{zone.name}</div>
          <div className="grid grid-cols-[1fr_2fr] gap-3">{actions}</div>
        </div>
      )}
    </form>
  );
  return phone ? (
    <ZoneEditorDialog pending={pending} onClose={onClose}>
      {form}
    </ZoneEditorDialog>
  ) : (
    form
  );
}
