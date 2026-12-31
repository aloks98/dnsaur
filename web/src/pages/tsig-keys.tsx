import { useEffect, useMemo, useRef, useState } from "react";
import {
  Clipboard,
  Copy,
  Ellipsis,
  Eye,
  EyeOff,
  KeyRound,
  Pencil,
  Plus,
  RotateCw,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useForm, useWatch, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Empty, EmptyMedia, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldLabel, FieldError } from "@/components/ui/field";
import { controlProps } from "@/lib/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError } from "../api/client";
import type { TSIGKey } from "../api/types";
import {
  useCreateTSIGKey,
  useDeleteTSIGKey,
  useTSIGKeys,
  useUpdateTSIGKey,
} from "../hooks/use-tsig-keys";
import { useZones } from "../hooks/use-zones";
import { useSharedReadOnly } from "../hooks/use-sync";
import { ManagedNotice } from "../components/managed-notice";
import { StaleDataAlert } from "../components/stale-data-alert";
import { aclKeyNames } from "../lib/acl";
import { dnsNameSchema } from "../lib/dns-name";
import { notifyKeyNames } from "../lib/notify";
import {
  algorithmLabel,
  algorithmOptions,
  canonicalKeyName,
  DEFAULT_TSIG_ALGORITHM,
  generateSecret,
  isBase64,
} from "../lib/tsig";

import { PHONE, useMediaQuery } from "../hooks/use-media-query";
import { SystemHeader, systemDialog, dialogActions } from "../components/system-ui";
const GRID =
  "grid grid-cols-[minmax(0,2.2fr)_1.2fr_1fr_minmax(175px,1.45fr)_44px] items-center gap-3 px-5 lg:px-8";
const keyFormSchema = z.object({
  // The same check the zones list's name field makes, and for the same
  // reason: both are `dns.CanonicalName` on the other side — see
  // lib/dns-name.ts.
  name: dnsNameSchema("Enter a domain name, e.g. xfer.example.com"),
  // Allow stored algorithms unknown to this build so users can still rename the key.
  algorithm: z.string().min(1),
  secret: z
    .string()
    .trim()
    .min(1, "Enter a secret")
    .refine(isBase64, "Secret must be base64, e.g. the value the peer was given"),
});

type KeyFormValues = z.infer<typeof keyFormSchema>;

function usage(count: number | undefined) {
  if (count === undefined) return "Unknown";
  if (count === 0) return "Unused";
  return count + " " + (count === 1 ? "zone" : "zones");
}

async function copySecret(secret: string) {
  try {
    await navigator.clipboard.writeText(secret);
    toast.success("Secret copied");
  } catch {
    toast.error("Couldn't copy the secret. Show it and copy it manually.");
  }
}

function KeyEditor({
  item,
  usedBy,
  onClose,
}: {
  item?: TSIGKey;
  usedBy?: number;
  onClose: (id?: number) => void;
}) {
  const create = useCreateTSIGKey();
  const update = useUpdateTSIGKey();
  const pending = create.isPending || update.isPending;
  const locked = !!item && usedBy !== 0;
  const [initialSecret] = useState(() => item?.secret ?? generateSecret());
  const [generated, setGenerated] = useState(!item);
  const [visible, setVisible] = useState(false);
  const form = useForm<KeyFormValues>({
    resolver: zodResolver(keyFormSchema),
    defaultValues: {
      name: item?.name ?? "",
      algorithm: item?.algorithm ?? DEFAULT_TSIG_ALGORITHM,
      secret: initialSecret,
    },
  });
  const name = useWatch({ control: form.control, name: "name" });
  const canonical = canonicalKeyName(name);
  const { setFocus } = form;
  const editorRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    setFocus(locked ? "algorithm" : "name");
  }, [locked, setFocus]);

  useEffect(() => {
    function escape(event: KeyboardEvent) {
      if (
        event.key === "Escape" &&
        !pending &&
        !event.defaultPrevented &&
        event.target instanceof Node &&
        editorRef.current?.contains(event.target)
      )
        onClose();
    }
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [pending, onClose]);
  function replaceSecret(generate: boolean) {
    setVisible(false);
    setGenerated(generate);
    form.setValue("secret", generate ? generateSecret() : "", { shouldDirty: true });
    form.clearErrors("secret");
    if (!generate) form.setFocus("secret");
  }
  async function submit(values: KeyFormValues) {
    try {
      if (item) {
        await update.mutateAsync({
          ...values,
          id: item.id,
          name: locked ? item.name : values.name,
        });
        toast.success("Key saved");
        onClose(item.id);
      } else {
        const result = await create.mutateAsync(values);
        toast.success("Key added");
        onClose(result.id);
      }
    } catch (e) {
      if (item && e instanceof ApiError && e.status === 409)
        form.setError("name", { message: e.message });
      else
        toast.error(
          e instanceof ApiError
            ? e.message
            : item
              ? "Couldn't save the key"
              : "Couldn't add the key",
        );
    }
  }
  return (
    <form
      ref={editorRef}
      className="flex min-h-0 flex-1 flex-col sm:bg-accent/50 sm:px-5 sm:py-5 lg:px-8"
      onSubmit={form.handleSubmit(submit)}
      noValidate
    >
      <div className="flex items-center justify-between max-sm:min-h-16 max-sm:border-b max-sm:px-4">
        <h2 className="text-xl font-bold tracking-tight">{item ? "Edit" : "New"} TSIG key</h2>
        <Button
          variant="ghost"
          type="button"
          size="icon"
          className="w-11 sm:hidden"
          disabled={pending}
          aria-label="Close"
          onClick={() => onClose()}
        >
          <X />
        </Button>
      </div>
      <div className="max-sm:min-h-0 max-sm:flex-1 max-sm:overflow-y-auto max-sm:px-4 max-sm:pb-6">
        <fieldset
          disabled={pending}
          className="grid min-w-0 grid-cols-1 items-start gap-5 pt-5 sm:grid-cols-2 lg:grid-cols-[1.4fr_1fr_2.2fr]"
        >
          <Controller
            control={form.control}
            name="name"
            render={({ field, fieldState }) => (
              <Field data-invalid={fieldState.invalid}>
                <FieldLabel htmlFor={field.name}>Key name</FieldLabel>

                <Input
                  {...field}
                  {...controlProps(field.name, fieldState)}
                  disabled={locked}
                  className="font-mono"
                  spellCheck={false}
                  autoComplete="off"
                  placeholder="xfer.example.org"
                />

                {fieldState.error && (
                  <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
                )}
                {!fieldState.error && (
                  <p className="text-sm wrap-anywhere text-muted-foreground">
                    {locked
                      ? usedBy === undefined
                        ? "Usage unavailable. The name is locked."
                        : "Used by " + usage(usedBy) + ". The name is locked."
                      : canonical && canonical !== name
                        ? "Saved as " + canonical
                        : "Saved in lowercase with a trailing dot."}
                  </p>
                )}
              </Field>
            )}
          />
          <Controller
            control={form.control}
            name="algorithm"
            render={({ field, fieldState }) => (
              <Field data-invalid={fieldState.invalid}>
                <FieldLabel htmlFor={field.name}>Algorithm</FieldLabel>

                <NativeSelect
                  {...field}
                  {...controlProps(field.name, fieldState)}
                  className="font-mono"
                >
                  {algorithmOptions(item?.algorithm).map((a) => (
                    <NativeSelectOption value={a} key={a}>
                      {algorithmLabel(a)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </Field>
            )}
          />
          <Controller
            control={form.control}
            name="secret"
            render={({ field, fieldState }) => (
              <Field
                data-invalid={fieldState.invalid}
                className="min-w-0 sm:col-span-full lg:col-span-1"
              >
                <FieldLabel htmlFor={field.name}>Secret</FieldLabel>
                <div className="flex min-w-0 items-center gap-1">
                  <div className="relative min-w-0 flex-1">
                    <Input
                      {...field}
                      {...controlProps(field.name, fieldState)}
                      type={visible ? "text" : "password"}
                      autoComplete="new-password"
                      className="pr-11 font-mono"
                      spellCheck={false}
                      placeholder="Base64 secret from the other server"
                      onChange={(e) => {
                        setGenerated(false);
                        field.onChange(e);
                      }}
                    />

                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="absolute top-0 right-0 w-11"
                      aria-label={visible ? "Hide secret" : "Show secret"}
                      onClick={() => setVisible(!visible)}
                    >
                      {visible ? <EyeOff /> : <Eye />}
                    </Button>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="w-11"
                    disabled={!field.value}
                    aria-label="Copy secret"
                    onClick={() => void copySecret(field.value)}
                  >
                    <Copy />
                  </Button>
                </div>
                {fieldState.error && (
                  <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
                )}
                {!fieldState.error && (
                  <p className="text-sm text-muted-foreground">
                    {generated
                      ? "Generated automatically · 32 bytes"
                      : item && field.value === item.secret
                        ? "Existing secret"
                        : "Use the secret from the other DNS server."}
                  </p>
                )}
                <div className="flex flex-wrap gap-1 pt-1">
                  <Button type="button" variant="outline" onClick={() => replaceSecret(true)}>
                    <RotateCw />
                    {generated ? "Regenerate" : "Generate"}
                  </Button>
                  <Button type="button" variant="ghost" onClick={() => replaceSecret(false)}>
                    <Clipboard />
                    {item ? "Replace secret" : "Paste existing secret"}
                  </Button>
                </div>
              </Field>
            )}
          />
        </fieldset>
        <p className="mt-6 text-sm text-muted-foreground sm:hidden">
          {item
            ? "Changing the secret also requires updating the peer."
            : "Use the same name, algorithm and secret on the other DNS server."}
        </p>
      </div>
      <div className="flex items-center gap-3 max-sm:border-t max-sm:bg-card max-sm:px-4 max-sm:py-3 sm:mt-3">
        <p className="mr-auto hidden text-sm text-muted-foreground sm:block">
          {item
            ? "Changing the secret also requires updating the peer."
            : "Use the same name, algorithm and secret on the other DNS server."}
        </p>
        <Button
          type="button"
          variant="outline"
          className="min-w-24"
          disabled={pending}
          onClick={() => onClose()}
        >
          Cancel
        </Button>
        <Button type="submit" className="min-w-35 max-sm:grow" disabled={pending}>
          {pending ? "Saving…" : item ? "Save changes" : "Create key"}
        </Button>
      </div>
    </form>
  );
}

function SecretActions({
  item,
  shown,
  toggle,
  phone = false,
}: {
  item: TSIGKey;
  shown: boolean;
  toggle: () => void;
  phone?: boolean;
}) {
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        aria-label={(shown ? "Hide" : "Show") + " the secret for " + item.name}
        onClick={toggle}
      >
        {shown ? <EyeOff /> : <Eye />}
        {shown ? "Hide" : "Show"}
        {phone ? " secret" : ""}
      </Button>
      {shown && <code className="block px-4 py-3 text-sm break-all select-all">{item.secret}</code>}
      <Button
        type="button"
        variant="ghost"
        aria-label={"Copy the secret for " + item.name}
        onClick={() => void copySecret(item.secret)}
      >
        <Copy />
        Copy{phone ? " secret" : ""}
      </Button>
    </>
  );
}

type Task = { mode: "new" } | { mode: "details" | "edit" | "delete"; id: number };
/** "No keys" / "1 key" / "4 keys" — the header's left-hand readout. */
function countLabel(count: number): string {
  if (count === 0) return "No keys";
  return `${count} ${count === 1 ? "key" : "keys"}`;
}

/** TSIG keys — the shared secrets that authenticate zone transfers (RFC 8945). */
export function TSIGKeys() {
  const keys = useTSIGKeys();
  const zones = useZones();
  const deleteKey = useDeleteTSIGKey();
  // Keys travel in the bundle, secrets included, so on a replica they are the main's
  // to author.
  const sharedReadOnly = useSharedReadOnly();

  /**
   * Count key usage across secondary transfers, transfer ACLs and NOTIFY targets
   * before enabling deletion.
   */
  const usageByKeyID = useMemo(() => {
    const idByName = new Map<string, number>();
    for (const k of keys.data ?? []) idByName.set(k.name, k.id);

    const counts = new Map<number, number>();
    for (const zone of zones.data ?? []) {
      const ids = new Set<number>();
      if (zone.tsig_key_id !== 0) ids.add(zone.tsig_key_id);
      for (const name of [...aclKeyNames(zone.allow_transfer), ...notifyKeyNames(zone.notify_to)]) {
        const id = idByName.get(name);
        if (id !== undefined) ids.add(id);
      }
      for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }, [zones.data, keys.data]);
  const phone = useMediaQuery(PHONE);
  const scroller = useRef<HTMLDivElement>(null);
  const [task, setTask] = useState<Task | null>(null);
  const [revealed, setRevealed] = useState<number | null>(null);
  const [saved, setSaved] = useState<number>();
  const selected =
    task && task.mode !== "new" ? keys.data?.find((k) => k.id === task.id) : undefined;
  const usageReady = zones.isSuccess;
  const usedBy = (id: number) => (usageReady ? (usageByKeyID.get(id) ?? 0) : undefined);
  const count = selected && usedBy(selected.id);
  const editing =
    !sharedReadOnly && (task?.mode === "new" || (task?.mode === "edit" && !!selected));

  function open(next: Task | null) {
    setTask(next);
    setRevealed(null);
    if (next?.mode === "new" || next?.mode === "edit") scroller.current?.scrollTo?.(0, 0);
  }
  function confirmDelete(item: TSIGKey) {
    if (sharedReadOnly || usedBy(item.id) !== 0) return;
    deleteKey.mutate(item.id, {
      onSuccess: () => {
        toast.success("Key deleted");
        open(null);
      },
      onError: (err) => {
        if (err instanceof ApiError && err.status === 409) {
          toast.error(item.name + " is in use by a zone. Remove it from them first.");
          void zones.refetch();
        } else toast.error("Couldn't delete " + item.name);
      },
    });
  }
  const editor = editing && (
    <KeyEditor
      key={selected?.id ?? "new"}
      item={selected}
      usedBy={count}
      onClose={(id) => {
        setSaved(id);
        open(null);
      }}
    />
  );
  const newKey = (
    <Button
      type="button"
      className="h-11 px-5"
      disabled={sharedReadOnly}
      onClick={() => open({ mode: "new" })}
    >
      <Plus />
      New key
    </Button>
  );
  const toggle = (item: TSIGKey) => setRevealed(revealed === item.id ? null : item.id);
  const fullscreen = phone && editing;
  return (
    <>
      {!fullscreen && <SystemHeader action={sharedReadOnly ? <ManagedNotice /> : newKey} />}
      <div
        className={cn(
          "system-form min-h-0 flex-1 overflow-y-auto text-base",
          fullscreen && "flex flex-col",
        )}
        ref={scroller}
      >
        {editing
          ? editor
          : !phone && (
              <div className="flex min-h-22 items-center gap-3 px-5 lg:px-8">
                <h1 className="text-2xl font-bold tracking-tight">TSIG keys</h1>
                <span className="mr-auto text-sm text-muted-foreground">
                  {keys.data && countLabel(keys.data.length)}
                </span>
                {sharedReadOnly && <ManagedNotice />}
                {newKey}
              </div>
            )}
        {!fullscreen && (
          <>
            {keys.isError && keys.data && (
              <StaleDataAlert
                what="TSIG keys"
                onRetry={() => void keys.refetch()}
                isRetrying={keys.isFetching}
              />
            )}
            {keys.isPending ? (
              <Skeleton className="m-5 h-14" />
            ) : !keys.data ? (
              <Alert variant="destructive">
                <TriangleAlert />
                <AlertTitle>Couldn't load TSIG keys</AlertTitle>
                <AlertDescription>Try refreshing the page.</AlertDescription>
              </Alert>
            ) : !keys.data.length ? (
              !editing && (
                <Empty>
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <KeyRound />
                    </EmptyMedia>
                    <EmptyTitle>No TSIG keys yet.</EmptyTitle>
                  </EmptyHeader>
                </Empty>
              )
            ) : (
              <>
                {!phone && (
                  <div
                    className={cn(
                      GRID,
                      "min-h-10 border-y bg-card text-xs font-medium text-muted-foreground",
                    )}
                  >
                    <span>Key name</span>
                    <span>Algorithm</span>
                    <span>Used by</span>
                    <span>Secret</span>
                  </div>
                )}
                {keys.data.map((item) =>
                  editing && selected?.id === item.id ? null : (
                    <div
                      key={item.id}
                      data-testid="tsig-key-row"
                      className={cn(
                        "border-b",
                        !phone
                          ? GRID + " min-h-16.5 py-2"
                          : "grid min-h-22 grid-cols-[minmax(0,1fr)_44px] items-center px-4 py-4",
                        saved === item.id && "bg-accent",
                      )}
                    >
                      <span className="font-mono font-medium wrap-anywhere">{item.name}</span>
                      <span className="text-sm wrap-anywhere text-muted-foreground sm:font-mono">
                        {algorithmLabel(item.algorithm)}
                        {phone && " · " + usage(usedBy(item.id))}
                      </span>
                      {!phone && (
                        <>
                          <span className="text-sm">{usage(usedBy(item.id))}</span>
                          <div className="flex flex-wrap items-center text-muted-foreground">
                            <SecretActions
                              item={item}
                              shown={revealed === item.id}
                              toggle={() => toggle(item)}
                            />
                          </div>
                        </>
                      )}
                      <Button
                        className="w-11 max-sm:col-start-2 max-sm:row-span-2 max-sm:row-start-1"
                        variant="ghost"
                        size="icon"
                        aria-label={"Actions for " + item.name}
                        disabled={editing}
                        onClick={() => open({ mode: "details", id: item.id })}
                      >
                        <Ellipsis />
                      </Button>
                    </div>
                  ),
                )}
              </>
            )}
          </>
        )}
      </div>
      {selected && !editing && (
        <Dialog
          open
          onOpenChange={(next) => {
            if (!next && !deleteKey.isPending) open(null);
          }}
        >
          <DialogContent className={systemDialog}>
            {task?.mode === "delete" && count === 0 && !sharedReadOnly ? (
              <>
                <DialogTitle>Delete TSIG key?</DialogTitle>
                <p className="wrap-anywhere">
                  Delete {selected.name}? No zones on this server use this key.
                </p>
                <div className={dialogActions}>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={deleteKey.isPending}
                    onClick={() => open(null)}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    className="bg-destructive text-destructive-solid-foreground hover:bg-destructive/90"
                    disabled={deleteKey.isPending}
                    onClick={() => confirmDelete(selected)}
                  >
                    {deleteKey.isPending ? "Deleting…" : "Delete key"}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <DialogTitle>{selected.name}</DialogTitle>
                <dl className="grid grid-cols-2 gap-3 text-sm [&>dt]:text-muted-foreground [&>dd]:text-right">
                  <dt>Algorithm</dt>
                  <dd>{algorithmLabel(selected.algorithm)}</dd>
                  <dt>Used by</dt>
                  <dd>{usage(count)}</dd>
                </dl>
                <div className="-mx-5 -mb-5 flex flex-col divide-y border-t sm:-mx-6 sm:-mb-6 [&>button]:min-h-13 [&>button]:justify-start [&>button]:gap-3 [&>button]:px-5">
                  {phone && (
                    <SecretActions
                      phone
                      item={selected}
                      shown={revealed === selected.id}
                      toggle={() => toggle(selected)}
                    />
                  )}
                  {!sharedReadOnly && (
                    <>
                      <Button
                        variant="ghost"
                        onClick={() => open({ mode: "edit", id: selected.id })}
                      >
                        <Pencil />
                        Edit key
                      </Button>
                      {count === 0 ? (
                        <Button
                          variant="ghost"
                          className="text-destructive-foreground"
                          onClick={() => open({ mode: "delete", id: selected.id })}
                        >
                          <Trash2 />
                          Delete key
                        </Button>
                      ) : count === undefined ? (
                        <div className="grid gap-2 p-5">
                          <strong>Usage unavailable</strong>
                          <p>Check which zones use this key before renaming or deleting it.</p>
                          <Button
                            variant="outline"
                            disabled={zones.isFetching}
                            onClick={() => void zones.refetch()}
                          >
                            {zones.isFetching ? "Checking…" : "Check again"}
                          </Button>
                        </div>
                      ) : (
                        <p className="p-5 text-sm text-muted-foreground">
                          Used by {usage(count)}. Remove this key from{" "}
                          {count === 1 ? "the zone" : "these zones"} before renaming or deleting it.
                        </p>
                      )}
                    </>
                  )}
                </div>
              </>
            )}
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
