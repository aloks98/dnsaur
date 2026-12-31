import { useReadOnly } from "../../hooks/use-auth";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { ArrowDownToLine, ChevronRight, Ellipsis, Lock, Plus, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { useForm, useWatch, type Control, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Field, FieldLabel, FieldError, FieldDescription } from "@/components/ui/field";
import { controlProps } from "@/lib/field";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ApiError } from "../../api/client";
import type { Zone } from "../../api/types";
import {
  useCreateZone,
  useCloneZone,
  useDeleteZone,
  useRecordsFollowTransfers,
  useRefreshZone,
  useUpdateZone,
  useZoneNotifies,
  useZoneRecords,
  useZones,
} from "../../hooks/use-zones";
import { useTSIGKeys } from "../../hooks/use-tsig-keys";
import { useSharedReadOnly } from "../../hooks/use-sync";
import { ManagedNotice } from "../../components/managed-notice";
import { StaleDataAlert } from "../../components/stale-data-alert";
import { notifyRollup } from "../../lib/notify";
import { relativeTime } from "../../lib/format";
import { dnsNameSchema } from "../../lib/dns-name";
import { RenameDialog } from "../dialogs";
import { lastTransferError, pullsFromAMaster, pullState, transferErrorLead } from "../../lib/zones";
import { PhoneMenu } from "../../components/top-nav";
import { PHONE, useMediaQuery } from "../../hooks/use-media-query";
import { ZoneEditor, fieldStyle, selectStyle } from "./editor";
import { ZoneFilters, useZoneFilters } from "./filters";

/**
 * The types the create row's select offers, which is exactly the set the API accepts
 * (handleZoneCreate in internal/api/zones_handlers.go — anything else is a 400).
 */
const CREATABLE_TYPES = [
  "primary",
  "secondary",
  "stub",
  "forwarder",
] as const satisfies readonly Zone["type"][];

/** The clone dialog's one field. */
const cloneSchema = z.object({
  name: dnsNameSchema("Enter a domain name, e.g. example.com"),
});

const addZoneSchema = z
  .object({
    // Both ends of this check are the server's `dns.CanonicalName` — see
    // lib/dns-name.ts.
    name: dnsNameSchema("Enter a domain name, e.g. example.com"),
    type: z.enum(CREATABLE_TYPES),
    /** Comma-separated `host[:port]`. */
    primaries: z.string(),
    /**
     * Where a forwarder sends the queries it claims — a separate key from
     * `primaries` above, because they are separate columns and the server 400s each
     * on the type the other belongs to.
     */
    forward_to: z.string(),
    /** The chosen key's **id**, as the select's string value; "" is no key. */
    tsig_key_id: z.string(),
  })
  .superRefine((values, ctx) => {
    // Without a primary, the zone would answer SERVFAIL for its entire suffix.
    if (pullsFromAMaster(values.type) && values.primaries.trim() === "") {
      ctx.addIssue({
        code: "custom",
        message: "Where to pull from, e.g. 192.168.150.1",
        path: ["primaries"],
      });
    }
  });
// Exported so list.test.tsx can build a standalone `useForm<AddZoneValues>`
// harness for the type-dependent create-row cells below.
export type AddZoneValues = z.infer<typeof addZoneSchema>;
const ADD_ZONE_DEFAULTS: AddZoneValues = {
  name: "",
  type: "primary",
  primaries: "",
  forward_to: "",
  tsig_key_id: "",
};

const GRID =
  "grid grid-cols-[minmax(0,1fr)_minmax(105px,36%)_34px] items-center gap-x-2 px-4 sm:grid-cols-[minmax(0,1fr)_100px_160px_72px_44px] sm:gap-x-4 sm:px-6 lg:grid-cols-[minmax(0,1fr)_11%_16%_10%_13%_13%_44px]";

function daysAgo(epochMs: number): string {
  const days = Math.max(0, Math.floor((Date.now() - epochMs) / 86_400_000));
  return `${days} ${days === 1 ? "day" : "days"}`;
}

/** Include transfer status for zones that pull data from a master. */
function zoneStatus(zone: Zone): { dot: string; text: string; label: string } {
  const muted = { dot: "bg-muted-foreground", text: "text-muted-foreground" };
  const bad = { dot: "bg-destructive", text: "font-semibold text-destructive-foreground" };
  const warn = { dot: "bg-warning", text: "font-semibold text-warning-foreground" };

  if (!zone.enabled) return { ...muted, label: "Disabled" };
  if (!pullsFromAMaster(zone.type)) return { dot: "bg-success", text: "", label: "Enabled" };

  // A stub fetches an NS set by two ordinary queries; it does not transfer,
  // and it never expires. Every noun below switches on this.
  const fetches = zone.type === "stub";

  switch (pullState(zone)) {
    // Both states cause SERVFAIL. The tooltip explains why. Only secondaries can expire.
    case "never":
    case "expired":
      return { ...bad, label: "Not answering" };
    // Not "Serving, transfer failing": the tooltip ends in "Still serving the
    // copy from 31h ago.", which says the serving half better than a clause in
    // a status cell can — including *what* is being served and how old it is.
    case "failing":
      return { ...warn, label: fetches ? "Fetch failing" : "Transfer failing" };
    // Overdue keeps its "Serving," because its own sentence does not say it:
    // nothing has transferred, and that sentence is about the schedule rather
    // than about what is being answered. A secondary's alone, like `expired`.
    case "overdue":
      return { ...warn, label: "Serving, transfer overdue" };
    default:
      // Not "Enabled": for a copy, when it was last confirmed current is
      // strictly more than the fact that it is switched on.
      return {
        dot: "bg-success",
        text: "",
        label: `${fetches ? "Fetched" : "Refreshed"} ${relativeTime(zone.refreshed_at)}`,
      };
  }
}

/** Enabled routes can still have unreachable upstreams. */
const FORWARDER_STATUS_TIP = "Upstream health isn’t tracked.";

/**
 * The warning under a pulled zone that is not in good standing, or null when it is —
 * for either type that pulls, with every noun switched on which.
 */
/**
 * The pull action's label, which follows the type and nothing else: a stub *fetches*
 * an NS set, a secondary *transfers* a copy.
 */
function pullVerbFor(zone: Zone): { retry: string; retrying: string } {
  const fetches = zone.type === "stub";
  return {
    retry: fetches ? "Fetch now" : "Retry transfer",
    retrying: fetches ? "Fetching…" : "Transferring…",
  };
}

function pullWarning(zone: Zone): {
  label: string;
  tone: "bad" | "warn";
  when: string;
  cause: { lead: string; full: string } | null;
  note: string;
  retry: string;
  retrying: string;
} | null {
  if (!pullsFromAMaster(zone.type) || !zone.enabled) return null;
  const fetches = zone.type === "stub";
  const failure = lastTransferError(zone);
  const base = {
    // The attempt slot. `0` is not a date, and dating a failure that never
    // happened is worse than saying there has not been one.
    when: zone.last_attempt === 0 ? "never attempted" : relativeTime(zone.last_attempt),
    cause: failure ? { lead: transferErrorLead(failure.message), full: failure.message } : null,
    ...pullVerbFor(zone),
  };
  // The same age the row shows, in a sentence — so the tooltip never dates an
  // attempt the row does not.
  const tried = zone.last_attempt === 0 ? "" : `Tried ${relativeTime(zone.last_attempt)}. `;

  switch (pullState(zone)) {
    case "never":
      return {
        ...base,
        label: fetches ? "Never fetched" : "Never transferred",
        tone: "bad",
        // The apex, not the primaries: what is being said is which names go
        // unanswered, and the zone's own name is the whole set of them.
        note: `${tried}Answering nothing under ${zone.name}.`,
      };
    case "expired":
      // Secondary-only by construction — see pullState.
      return {
        ...base,
        label: "Expired",
        tone: "bad",
        note: `${tried}No transfer for ${daysAgo(zone.refreshed_at)}, past the SOA expiry. Answering nothing.`,
      };
    case "failing":
      return {
        ...base,
        label: fetches ? "Last fetch" : "Last transfer",
        tone: "warn",
        note: `${tried}Still ${
          fetches ? "routing on the NS set" : "serving the copy"
        } from ${relativeTime(zone.refreshed_at)}.`,
      };
    case "overdue":
      // Secondary-only, and the one state with nothing recorded against it
      // (see lib/zones.ts) — so there is no cause, by definition.
      return {
        ...base,
        label: "Overdue",
        tone: "warn",
        cause: null,
        note: `Nothing has transferred from ${zone.primaries || "unknown"} since ${relativeTime(zone.refreshed_at)}, past the refresh the SOA asks for.`,
      };
    default:
      return null;
  }
}

/** Only poll configured notification targets while the row is visible. */
function useRowVisibility() {
  const row = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const el = row.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return { row, visible };
}

function NotificationStatus({ zoneId }: { zoneId: number }) {
  const targets = useZoneNotifies(zoneId);
  const { behind } = notifyRollup(targets.data ?? []);
  if (!behind) return null;
  return (
    <Link
      to={`/zones/${zoneId}?tab=transfers`}
      className="relative mt-1 flex w-fit items-center gap-2 text-sm font-medium hover:underline"
    >
      <TriangleAlert aria-hidden size={14} className="shrink-0 text-warning-foreground" />
      {behind} {behind === 1 ? "notification" : "notifications"} behind
    </Link>
  );
}

function RecordsCell({ zoneId, onScreen }: { zoneId: number; onScreen: boolean }) {
  const records = useZoneRecords(zoneId, { enabled: onScreen });
  return (
    <span className="sm:font-mono sm:text-sm">
      {records.data ? records.data.length.toLocaleString() : "—"}
      {records.data && (
        <span className="sm:hidden"> {records.data.length === 1 ? "record" : "records"}</span>
      )}
    </span>
  );
}

/** Use the destination field appropriate to the selected zone type. */
export function UpstreamField({
  type,
  control,
}: {
  type: Zone["type"];
  control: Control<AddZoneValues>;
}) {
  const forwarder = type === "forwarder";
  if (!forwarder && !pullsFromAMaster(type)) return null;
  return (
    <Controller
      control={control}
      name={forwarder ? "forward_to" : "primaries"}
      render={({ field, fieldState }) => (
        <Field data-invalid={fieldState.invalid} className="min-w-0 gap-1">
          <FieldLabel htmlFor={field.name}>
            {forwarder ? "Forward to" : "Primary servers"}
          </FieldLabel>

          <Input
            {...field}
            {...controlProps(field.name, fieldState, !fieldState.error)}
            aria-label={forwarder ? "Forward to" : "Primary servers"}
            placeholder={forwarder ? "10.0.0.1, 10.0.0.2:5353" : "192.168.150.1:53"}
            autoComplete="off"
            className={cn(fieldStyle, "font-mono")}
          />

          {fieldState.error && (
            <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
          )}
          {!fieldState.error && (
            <FieldDescription id={field.name + "-hint"} className="text-xs lg:sr-only">
              {forwarder
                ? "Upstream servers, comma separated."
                : "Primary servers, comma separated."}
            </FieldDescription>
          )}
        </Field>
      )}
    />
  );
}

/**
 * The TSIG key select, in the SERIAL column and for the two types that pull from a
 * master.
 */
export function TSIGKeyField({
  type,
  control,
}: {
  type: Zone["type"];
  control: Control<AddZoneValues>;
}) {
  if (!pullsFromAMaster(type)) return null;
  return <TSIGKeySelect control={control} />;
}

function TSIGKeySelect({ control }: { control: Control<AddZoneValues> }) {
  const keys = useTSIGKeys();
  return (
    <Controller
      control={control}
      name="tsig_key_id"
      render={({ field, fieldState }) => (
        <Field data-invalid={fieldState.invalid} className="min-w-0 gap-1">
          <FieldLabel htmlFor={field.name}>TSIG key (optional)</FieldLabel>

          <NativeSelect
            {...field}
            {...controlProps(field.name, fieldState)}
            aria-label="TSIG key"
            className={selectStyle}
          >
            <NativeSelectOption value="">No key</NativeSelectOption>
            {(keys.data ?? []).map((key) => (
              <NativeSelectOption key={key.id} value={String(key.id)}>
                {key.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
      )}
    />
  );
}

function AddZoneRow({ onClose }: { onClose: () => void }) {
  const createZone = useCreateZone();
  const form = useForm<AddZoneValues>({
    resolver: zodResolver(addZoneSchema),
    defaultValues: ADD_ZONE_DEFAULTS,
  });

  useEffect(() => {
    form.setFocus("name");
  }, [form]);

  const type = useWatch({ control: form.control, name: "type" });

  function onSubmit(values: AddZoneValues) {
    // Omit inapplicable fields. The API rejects them even when empty.
    const upstreams = pullsFromAMaster(values.type)
      ? {
          primaries: values.primaries.trim(),
          // "" means an unsigned pull, which is 0 on the wire — and 0 is also
          // what the server reads an omitted field as, so the key is only
          // named when one was actually chosen.
          ...(values.tsig_key_id === "" ? {} : { tsig_key_id: Number(values.tsig_key_id) }),
        }
      : values.type === "forwarder" && values.forward_to.trim() !== ""
        ? { forward_to: values.forward_to.trim() }
        : {};
    createZone.mutate(
      {
        name: values.name.trim(),
        // Omitted at the default: handleZoneCreate already treats a
        // missing type as "primary" (zones_handlers.go), so there is no
        // need to say it explicitly in the common case.
        ...(values.type === "primary" ? {} : { type: values.type }),
        ...upstreams,
      },
      {
        onSuccess: () => {
          toast.success("Zone added");
          onClose();
        },
        onError: (err) =>
          toast.error(err instanceof ApiError ? err.message : "Couldn't add the zone"),
      },
    );
  }

  return (
    <ZoneEditor
      title="New zone"
      submit="Create zone"
      pending={createZone.isPending}
      onClose={onClose}
      onSubmit={form.handleSubmit(onSubmit)}
    >
      <Controller
        control={form.control}
        name="name"
        render={({ field, fieldState }) => (
          <Field data-invalid={fieldState.invalid} className="min-w-0 gap-1">
            <FieldLabel htmlFor={field.name}>Zone name</FieldLabel>

            <Input
              {...field}
              {...controlProps(field.name, fieldState)}
              aria-label="Zone name"
              placeholder="home.lan"
              autoComplete="off"
              className={cn(fieldStyle, "font-mono")}
            />

            {fieldState.error && (
              <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
            )}
          </Field>
        )}
      />
      <Controller
        control={form.control}
        name="type"
        render={({ field, fieldState }) => (
          <Field data-invalid={fieldState.invalid} className="min-w-0 gap-1">
            <FieldLabel htmlFor={field.name}>Zone type</FieldLabel>

            <NativeSelect
              {...field}
              {...controlProps(field.name, fieldState, true)}
              aria-label="Zone type"
              className={cn(selectStyle, "[&>select]:capitalize")}
            >
              {CREATABLE_TYPES.map((t) => (
                <NativeSelectOption key={t} value={t}>
                  {t}
                </NativeSelectOption>
              ))}
            </NativeSelect>

            <FieldDescription id={field.name + "-hint"} className="text-xs lg:sr-only">
              {
                {
                  primary: "Manage records on this server.",
                  secondary: "Copy records from a primary server.",
                  stub: "Fetch name servers and their addresses.",
                  forwarder: "Forward queries to the servers below.",
                }[type]
              }
            </FieldDescription>
          </Field>
        )}
      />
      <UpstreamField type={type} control={form.control} />
      <TSIGKeyField type={type} control={form.control} />
      {type === "forwarder" && (
        <p className="text-sm text-muted-foreground">
          Queries return SERVFAIL if no upstream responds.
        </p>
      )}
    </ZoneEditor>
  );
}

/** Show the status and any transfer issue together. */
function StatusCell({
  zone,
  status,
  warning,
}: {
  zone: Zone;
  status: ReturnType<typeof zoneStatus>;
  warning: ReturnType<typeof pullWarning>;
}) {
  // Baseline-aligned rather than centred, and nudged down to sit on the
  // status word's own baseline — so a two-line cell keeps the dot beside the
  // line it is about instead of floating between the two.
  const dot = warning ? (
    <TriangleAlert className={cn("size-3.5 shrink-0 self-start mt-1", status.text)} />
  ) : (
    <span aria-hidden className={cn("size-[7px] shrink-0", status.dot)} />
  );
  const body = (
    <span className="flex min-w-0 flex-col gap-1">
      <span className={cn("text-sm font-medium", status.text)}>{status.label}</span>
      {/* The sub-line: when it was last tried, then what went wrong. */}
      {warning && (
        <span
          data-testid="zone-pull-warning"
          className={cn(
            "hidden min-w-0 items-baseline gap-2 text-xs sm:flex",
            warning.tone === "bad" ? "text-destructive-foreground" : "text-warning-foreground",
          )}
        >
          {/* Never shrinks: an error with no date is a claim about the
              present made by an unknown past. */}
          <span data-testid="zone-pull-attempt" className="shrink-0 whitespace-nowrap">
            {warning.when}
          </span>
          {/* The server's own words, and the one thing in this cell with no bound on
              its length — so it is the only thing here that gives way when the column
              runs out of width. */}
          {warning.cause && (
            <span data-testid="zone-pull-error" className="min-w-0 truncate opacity-80">
              {warning.cause.lead}
            </span>
          )}
        </span>
      )}
    </span>
  );

  if (!warning && zone.type !== "forwarder") {
    return (
      <span data-testid="zone-status" className="flex min-w-0 items-center gap-2">
        {dot}
        {body}
      </span>
    );
  }

  return (
    <Tooltip>
      {/* A span, not the default button: this is a cell of a table, and the hover is
          help rather than an action. */}
      <TooltipTrigger
        data-testid="zone-status"
        render={<span />}
        tabIndex={0}
        className="relative flex min-w-0 cursor-help items-center gap-2 rounded-xs"
      >
        {dot}
        {body}
      </TooltipTrigger>
      {/* Align the popup with the status cell. */}
      <TooltipContent
        data-testid="zone-status-tip"
        role="tooltip"
        align="start"
        // bg-tooltip rather than the component's bg-foreground, which flips with the
        // mode and put a near-white slab on a near-black page.
        className="max-w-[min(380px,90vw)] bg-tooltip text-tooltip-foreground [&_[data-side]]:bg-tooltip [&_[data-side]]:fill-tooltip"
      >
        {warning ? (
          <span className="flex flex-col gap-1">
            <span className="font-mono text-xs font-semibold tracking-widest uppercase opacity-[0.72]">
              {warning.label}
            </span>
            <span className="text-xs text-pretty">{warning.note}</span>
            {/* The server's own words, in full. */}
            {warning.cause && (
              <span
                data-testid="zone-status-tip-cause"
                // break-all because this is the one string here with no
                // bound and no spaces to break at: a dial error is one long
                // token, and without it the popup grows past its own width
                // instead of wrapping.
                className="font-mono text-xs break-all opacity-[0.78]"
              >
                {warning.cause.full}
              </span>
            )}
          </span>
        ) : (
          FORWARDER_STATUS_TIP
        )}
      </TooltipContent>
    </Tooltip>
  );
}

function ZoneRow({
  zone,
  showNotifications,
  onClone,
  onDelete,
}: {
  zone: Zone;
  showNotifications?: boolean;
  /** Absent for a built-in zone, which has no menu to hold the action. */
  onClone?: () => void;
  onDelete?: () => void;
}) {
  const { row, visible } = useRowVisibility();
  const isInternal = zone.type === "internal";
  const status = zoneStatus(zone);
  const warning = pullWarning(zone);
  // Zone *definitions* travel in the bundle, so on a replica clone, enable, disable
  // and delete are the main's.
  const sharedReadOnly = useSharedReadOnly();
  const pullVerb = pullVerbFor(zone);
  const viewer = useReadOnly();
  const refreshZone = useRefreshZone();
  const updateZone = useUpdateZone();
  const fetches = zone.type === "stub";

  function onPullNow() {
    refreshZone.mutate(zone.id, {
      onSuccess: () => toast.success(`${zone.name} ${fetches ? "fetched" : "transferred"}`),
      // The server's text names every primary it tried and why each refused — see
      // useRefreshZone.
      onError: (err) =>
        toast.error(
          err instanceof ApiError
            ? err.message
            : `Couldn't ${fetches ? "fetch" : "transfer"} ${zone.name}`,
        ),
    });
  }

  /**
   * Enable or disable, ported verbatim from the zone detail page's own
   * `onToggleEnabled` (detail.tsx) — same PATCH of `{ enabled }`, same two toasts,
   * and deliberately the same *absence* of a confirmation.
   */
  function onToggleEnabled() {
    updateZone.mutate(
      { id: zone.id, enabled: !zone.enabled },
      {
        onSuccess: () => toast.success(zone.enabled ? "Zone disabled" : "Zone enabled"),
        onError: () => toast.error(`Couldn't ${zone.enabled ? "disable" : "enable"} ${zone.name}`),
      },
    );
  }

  return (
    <div
      ref={row}
      data-testid="zone-row"
      data-slot="zone-row"
      className={cn(
        "relative border-b text-sm",
        isInternal ? "text-muted-foreground" : "hover:bg-card focus-within:bg-card",
      )}
    >
      <div className={cn(GRID, "min-h-[76px] py-2 sm:min-h-[58px] sm:py-2")}>
        <div className="flex min-w-0 items-center gap-2 max-sm:self-end">
          {isInternal ? (
            <>
              <Lock size={14} />
              <span className="truncate" title={zone.name}>
                {zone.name}
              </span>
            </>
          ) : (
            <Link
              to={`/zones/${zone.id}`}
              className="flex min-w-0 items-center gap-2 font-mono font-medium text-primary after:absolute after:inset-0"
              title={zone.name}
            >
              <span className="truncate">{zone.name}</span>
              <ChevronRight className="hidden size-3.5 shrink-0 sm:block" aria-hidden />
            </Link>
          )}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 max-sm:col-start-1 max-sm:row-start-2 max-sm:self-start max-sm:pt-1 max-sm:text-xs max-sm:text-muted-foreground sm:contents">
          <span className="flex items-center gap-2">
            <span className="capitalize">{zone.type}</span>
            {pullsFromAMaster(zone.type) && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <ArrowDownToLine
                      aria-label="Pulled from another server"
                      className="relative hidden size-3.5 text-muted-foreground sm:block"
                    />
                  }
                />
                <TooltipContent role="tooltip">Pulled from another server</TooltipContent>
              </Tooltip>
            )}
          </span>
          <span className="text-muted-foreground sm:col-start-4 sm:row-start-1">
            {zone.type === "forwarder" ? (
              <span className="max-sm:hidden">—</span>
            ) : (
              <>
                <span aria-hidden className="mr-1 sm:hidden">
                  ·
                </span>
                <RecordsCell zoneId={zone.id} onScreen={visible} />
              </>
            )}
          </span>
        </div>
        <div className="min-w-0 max-sm:col-start-2 max-sm:row-span-2 max-sm:row-start-1 sm:col-start-3 sm:row-start-1">
          <StatusCell zone={zone} status={status} warning={warning} />
          {showNotifications && visible && zone.notify_to && (
            <NotificationStatus zoneId={zone.id} />
          )}
        </div>
        <span className="hidden font-mono text-muted-foreground lg:block">
          {zone.type === "forwarder" ? "—" : zone.soa_serial}
        </span>
        <span className="hidden text-muted-foreground lg:block">
          {relativeTime(zone.modified_at)}
        </span>
        <span className="flex items-center justify-end max-sm:col-start-3 max-sm:row-span-2 max-sm:row-start-1">
          {isInternal ? (
            <span className="text-xs text-muted-foreground max-sm:sr-only">Built-in</span>
          ) : (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    size="icon"
                    className="relative size-11"
                    variant="ghost"
                    // Named for the zone, not just "Actions": in a list of
                    // forty rows the bare word is forty identical buttons.
                    aria-label={`Actions for ${zone.name}`}
                  />
                }
              >
                <Ellipsis />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {/* Only secondary and stub zones have a master to refresh from. */}
                {pullsFromAMaster(zone.type) && (
                  <>
                    <DropdownMenuItem
                      onClick={onPullNow}
                      disabled={viewer || refreshZone.isPending}
                    >
                      {refreshZone.isPending ? pullVerb.retrying : pullVerb.retry}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                  </>
                )}
                {/* A second site's zone is this one with a different apex:
                    the same hosts, the same ACL, the same notify targets.
                    The server does the copying (POST /zones/{id}/clone) —
                    this only asks for the one value a copy cannot inherit. */}
                <DropdownMenuItem disabled={sharedReadOnly} onClick={onClone}>
                  Clone
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onClick={onToggleEnabled}
                  disabled={updateZone.isPending || sharedReadOnly}
                >
                  {zone.enabled ? "Disable" : "Enable"}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                {/* The one item that cannot be undone, so it is the one item
                    behind a confirmation — and the only one drawn in the
                    destructive variant. */}
                <DropdownMenuItem
                  variant="destructive"
                  disabled={sharedReadOnly}
                  onClick={onDelete}
                >
                  Delete zone
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </span>
      </div>
    </div>
  );
}

function BuiltinsDisclosure({ zones }: { zones: Zone[] }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger
        type="button"
        className="flex min-h-[50px] w-full cursor-pointer items-center gap-2 px-4 sm:px-6 text-left text-sm text-muted-foreground select-none hover:bg-muted hover:text-foreground"
      >
        <ChevronRight
          aria-hidden="true"
          className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")}
        />
        <span>
          {zones.length} built-in {zones.length === 1 ? "zone" : "zones"}
        </span>
        <Lock aria-hidden size={14} />
      </CollapsibleTrigger>
      <CollapsibleContent>
        {zones.map((zone) => (
          // No onDelete: ZoneRow draws no menu at all for an `internal`
          // zone (see its own comment), so there is nothing to hand it.
          <ZoneRow key={zone.id} zone={zone} />
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

export function ZonesList() {
  const zones = useZones();
  const deleteZone = useDeleteZone();
  const cloneZone = useCloneZone();
  const sharedReadOnly = useSharedReadOnly();
  // The Records column is the one thing here a transfer changes that the
  // zones response does not carry, so it follows the zone rather than
  // polling on its own — see useRecordsFollowTransfers.
  useRecordsFollowTransfers(zones.data);

  const [addOpen, setAddOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Zone | null>(null);
  const [cloneTarget, setCloneTarget] = useState<Zone | null>(null);

  const phone = useMediaQuery(PHONE);
  const filters = useZoneFilters(CREATABLE_TYPES);
  const all = useMemo(() => zones.data ?? [], [zones.data]);
  // Exclude built-ins so a fresh install shows the empty state.
  const { mine, builtins } = useMemo(() => {
    const mine: Zone[] = [];
    const builtins: Zone[] = [];
    for (const zone of all) (zone.type === "internal" ? builtins : mine).push(zone);
    return { mine, builtins };
  }, [all]);

  const visible = mine.filter(
    (z) =>
      (!filters.type || z.type === filters.type) &&
      z.name.toLowerCase().includes(filters.name.trim().toLowerCase()),
  );
  function onConfirmDelete() {
    if (!deleteTarget) return;
    const target = deleteTarget;
    deleteZone.mutate(target.id, {
      onSuccess: () => {
        toast.success("Zone deleted");
        setDeleteTarget(null);
      },
      onError: () => toast.error(`Couldn't delete ${target.name}`),
    });
  }

  /**
   * The name rules are the server's, so a refusal is shown in its own words and the
   * dialog stays open on the value that was typed.
   */
  function onConfirmClone(name: string) {
    if (!cloneTarget) return;
    cloneZone.mutate(
      { id: cloneTarget.id, name },
      {
        onSuccess: (created) => {
          toast.success(`Cloned to ${created.name}`);
          setCloneTarget(null);
        },
        onError: (err) =>
          toast.error(err instanceof ApiError ? err.message : `Couldn't clone ${cloneTarget.name}`),
      },
    );
  }

  let body: ReactNode;
  if (zones.isPending) {
    body = (
      <div className="flex flex-col gap-2 p-4" aria-hidden="true">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-8 w-full" />
        ))}
      </div>
    );
  } else if (zones.data === undefined) {
    body = (
      <div className="p-4">
        <Alert variant="destructive">
          <TriangleAlert />
          <AlertTitle>Couldn&apos;t load zones</AlertTitle>
          <AlertDescription>Try refreshing the page.</AlertDescription>
        </Alert>
      </div>
    );
  } else {
    body = (
      <>
        {visible.map((zone) => (
          <ZoneRow
            key={zone.id}
            zone={zone}
            showNotifications={!phone}
            onClone={() => setCloneTarget(zone)}
            onDelete={() => setDeleteTarget(zone)}
          />
        ))}
        {!filters.name && !filters.type && builtins.length > 0 && (
          <BuiltinsDisclosure zones={builtins} />
        )}
        {visible.length === 0 && (
          <p className="p-8 text-center text-sm text-muted-foreground">
            {mine.length ? "No zones match these filters." : "No custom zones configured"}
          </p>
        )}
      </>
    );
  }

  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="flex flex-wrap items-center gap-x-3 border-b px-4 max-sm:border-0 sm:min-h-[76px] sm:px-6">
        <div className="flex h-16 items-center gap-1 max-sm:-ml-3 sm:gap-3">
          {phone && <PhoneMenu />}
          <h1 className="text-xl font-bold tracking-tight sm:text-2xl">Zones</h1>
          {zones.data && (
            <span className="hidden text-sm text-muted-foreground lg:block">
              {mine.length} {mine.length === 1 ? "zone" : "zones"}
            </span>
          )}
        </div>
        <div className="ml-auto flex min-w-0 flex-1 items-center gap-2 max-sm:order-last max-sm:basis-full max-sm:pt-2 max-sm:pb-2 sm:max-w-[476px] sm:gap-3">
          <ZoneFilters filters={filters} />
        </div>
        {sharedReadOnly ? (
          <span className="ml-auto">
            <ManagedNotice />
          </span>
        ) : (
          !addOpen && (
            <Button
              className="ml-auto h-11 gap-1 px-2 sm:ml-0 sm:h-9 sm:w-[124px]"
              onClick={() => setAddOpen(true)}
            >
              <Plus />
              New zone
            </Button>
          )
        )}
      </div>
      {zones.isError && zones.data !== undefined && (
        <div className="shrink-0 border-b border-border p-3">
          <StaleDataAlert
            what="zones"
            onRetry={() => void zones.refetch()}
            isRetrying={zones.isFetching}
          />
        </div>
      )}

      {addOpen && !sharedReadOnly && <AddZoneRow onClose={() => setAddOpen(false)} />}
      {visible.length > 0 && (
        <div
          className={cn(
            GRID,
            "hidden h-[38px] border-b bg-card text-xs text-muted-foreground sm:grid",
          )}
        >
          <span>Name</span>
          <span>Type</span>
          <span>Status</span>
          <span>Records</span>
          <span className="hidden lg:block">Serial</span>
          <span className="hidden lg:block">Modified</span>
        </div>
      )}
      {/* Blank rather than pre-filled with the source's name: the one value a
          copy cannot inherit is the one being asked for, and a field holding
          a name the server will refuse is a field that has to be cleared
          before it can be used. */}
      <RenameDialog
        fullScreenOnPhone
        targetId={cloneTarget?.id ?? null}
        title="Clone this zone"
        description={
          cloneTarget && (
            <>
              Everything in <span className="font-medium text-foreground">{cloneTarget.name}</span>{" "}
              — its SOA settings, transfer configuration and every record — is copied under the new
              name. The serial starts at 1.
            </>
          )
        }
        label="New zone name"
        initialName=""
        placeholder="e412.dev"
        schema={cloneSchema}
        submitLabel="Clone"
        pendingLabel="Cloning…"
        isPending={cloneZone.isPending}
        onSubmit={onConfirmClone}
        onClose={() => setCloneTarget(null)}
      />

      {body}

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this zone?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget && (
                <>
                  <span className="font-medium text-foreground">{deleteTarget.name}</span> and its
                  records will stop being served immediately.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-solid-foreground hover:bg-destructive/90"
              onClick={onConfirmDelete}
              disabled={deleteZone.isPending}
            >
              {deleteZone.isPending ? "Deleting…" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
