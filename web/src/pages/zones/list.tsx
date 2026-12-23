import { useReadOnly } from "../../hooks/use-auth";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import {
  ArrowDownToLine,
  ChevronRight,
  EllipsisVertical,
  Lock,
  Plus,
  TriangleAlert,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useForm, useFormState, useWatch, type Control } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertTitle,
  Badge,
  Button,
  cn,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Form,
  FormControl,
  FormField,
  FormItem,
  FormMessage,
  Input,
  NativeSelect,
  NativeSelectOption,
  Skeleton,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@e412/rnui-react";
import { ApiError } from "../../api/client";
import type { Zone } from "../../api/types";
import {
  useCreateZone,
  useCloneZone,
  useDeleteZone,
  useRecordsFollowTransfers,
  useRefreshZone,
  useUpdateZone,
  useZoneRecords,
  useZones,
} from "../../hooks/use-zones";
import { useTSIGKeys } from "../../hooks/use-tsig-keys";
import { useSharedReadOnly } from "../../hooks/use-sync";
import { ManagedNotice } from "../../components/managed-notice";
import { StaleDataAlert } from "../../components/stale-data-alert";
import { relativeTime } from "../../lib/format";
import { dnsNameSchema } from "../../lib/dns-name";
import { RenameDialog } from "../dialogs";
import { lastTransferError, pullsFromAMaster, pullState, transferErrorLead } from "../../lib/zones";
import { ZONE_TYPE_VARIANT } from "./zone-type-variant";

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

const GRID = "grid grid-cols-[1fr_108px_192px_116px_84px_116px_92px] items-center gap-3.5 px-4";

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

/** Request each zone's record count when its row becomes visible. */
function RecordsCell({ zoneId }: { zoneId: number }) {
  const cell = useRef<HTMLSpanElement>(null);
  const [onScreen, setOnScreen] = useState(false);
  useEffect(() => {
    if (onScreen) return;
    const el = cell.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setOnScreen(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setOnScreen(true);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [onScreen]);

  const records = useZoneRecords(zoneId, { enabled: onScreen });
  return (
    <span ref={cell} className="text-right font-mono text-sm">
      {records.data ? records.data.length.toLocaleString() : "—"}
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
  if (!forwarder && !pullsFromAMaster(type)) return <span />;
  return (
    <FormField
      control={control}
      name={forwarder ? "forward_to" : "primaries"}
      render={({ field }) => (
        <FormItem>
          <FormControl>
            <Input
              {...field}
              aria-label={forwarder ? "Forward to" : "Primary servers"}
              placeholder={forwarder ? "10.0.0.1, 10.0.0.2:5353" : "192.168.150.1:53"}
              autoComplete="off"
              className="font-mono"
            />
          </FormControl>
        </FormItem>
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
  if (!pullsFromAMaster(type)) return <TSIGKeyFieldPlaceholder />;
  return <TSIGKeySelect control={control} />;
}

/** The SERIAL column's resting content: the same em dash every other
 * server-decided cell in the create row shows. */
function TSIGKeyFieldPlaceholder() {
  return <span className="text-right font-mono text-sm text-muted-foreground">—</span>;
}

function TSIGKeySelect({ control }: { control: Control<AddZoneValues> }) {
  const keys = useTSIGKeys();
  return (
    <FormField
      control={control}
      name="tsig_key_id"
      render={({ field }) => (
        <FormItem>
          <FormControl>
            <NativeSelect {...field} aria-label="TSIG key">
              <NativeSelectOption value="">No TSIG</NativeSelectOption>
              {(keys.data ?? []).map((key) => (
                <NativeSelectOption key={key.id} value={String(key.id)}>
                  {key.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </FormControl>
        </FormItem>
      )}
    />
  );
}

export function CreateRowHint({
  type,
  control,
}: {
  type: Zone["type"];
  control: Control<AddZoneValues>;
}) {
  const forwarder = type === "forwarder";
  const pulls = pullsFromAMaster(type);
  // The field whose error this cell shows, which is the same switch
  // UpstreamField makes one row above — deliberately derived from `type`
  // once, so the message and the input it sits under can never name
  // different fields.
  const upstreamField = forwarder ? "forward_to" : "primaries";
  const { errors } = useFormState({ control });
  const nameError = errors.name?.message;
  const upstreamError = errors[upstreamField]?.message;
  return (
    <div className={cn(GRID, "items-start pb-2.5 text-xs text-pretty")}>
      <span>
        {nameError ? (
          <FormField control={control} name="name" render={() => <FormMessage />} />
        ) : type === "primary" ? (
          <span className="text-muted-foreground">SOA defaults are filled in.</span>
        ) : null}
      </span>
      <span />
      <span>
        {forwarder || pulls ? (
          upstreamError ? (
            // Forwarders can have no upstreams. Only primaries currently produce validation errors here.
            <FormField control={control} name={upstreamField} render={() => <FormMessage />} />
          ) : (
            <span className="text-muted-foreground">
              {forwarder
                ? "Upstream servers, comma separated."
                : "Primary servers, comma separated."}
            </span>
          )
        ) : null}
      </span>
      <span>{pulls && <span className="text-muted-foreground">Optional.</span>}</span>
      <span />
      <span />
      <span />
    </div>
  );
}

/**
 * The create row: one persistent band, not a dialog — matching the create affordance
 * already used for groups and clients (see filtering/groups-clients.tsx's
 * AddGroupRow).
 */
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
    <Form {...form}>
      <form
        onSubmit={(e) => void form.handleSubmit(onSubmit)(e)}
        noValidate
        data-slot="add-zone-row"
        className="shrink-0 border-b border-border bg-card shadow-[inset_3px_0_0_var(--primary)]"
      >
        <div className={cn(GRID, "py-2.5")}>
          <FormField
            control={form.control}
            name="name"
            render={({ field }) => (
              <FormItem>
                <FormControl>
                  <Input
                    {...field}
                    aria-label="Zone name"
                    placeholder="home.lan"
                    autoComplete="off"
                    className="font-mono"
                  />
                </FormControl>
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="type"
            render={({ field }) => (
              <FormItem>
                <FormControl>
                  {/* The four types the API creates — see CREATABLE_TYPES. */}
                  <NativeSelect {...field} aria-label="Zone type">
                    {CREATABLE_TYPES.map((t) => (
                      <NativeSelectOption key={t} value={t}>
                        {t}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </FormControl>
              </FormItem>
            )}
          />
          <UpstreamField type={type} control={form.control} />
          <TSIGKeyField type={type} control={form.control} />
          <span className="text-right font-mono text-sm text-muted-foreground">—</span>
          <span className="text-right font-mono text-xs text-muted-foreground">—</span>
          <div className="flex items-center justify-end gap-1">
            <Button type="submit" size="sm" disabled={createZone.isPending}>
              {createZone.isPending ? "Adding…" : "Add"}
            </Button>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="Close the add-zone row"
              onClick={onClose}
            >
              <X />
            </Button>
          </div>
        </div>

        <CreateRowHint type={type} control={form.control} />
      </form>
    </Form>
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
  const dot = <span aria-hidden className={cn("mt-[5px] size-1.5 shrink-0", status.dot)} />;
  const body = (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className={cn("text-sm", status.text)}>{status.label}</span>
      {/* The sub-line: when it was last tried, then what went wrong. */}
      {warning && (
        <span
          data-testid="zone-pull-warning"
          className={cn(
            "flex min-w-0 items-baseline gap-1.5 font-mono text-[10.5px]",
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
      <span data-testid="zone-status" className="flex min-w-0 items-baseline gap-2">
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
        className="flex min-w-0 cursor-help items-baseline gap-2 rounded-xs"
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
        className="max-w-[380px] bg-tooltip text-tooltip-foreground [&_[data-side]]:bg-tooltip [&_[data-side]]:fill-tooltip"
      >
        {warning ? (
          <span className="flex flex-col gap-1.5">
            <span className="font-mono text-[9.5px] leading-none font-semibold tracking-[0.14em] uppercase opacity-[0.72]">
              {warning.label}
            </span>
            <span className="text-[12.5px] leading-[1.4] text-pretty">{warning.note}</span>
            {/* The server's own words, in full. */}
            {warning.cause && (
              <span
                data-testid="zone-status-tip-cause"
                // break-all because this is the one string here with no
                // bound and no spaces to break at: a dial error is one long
                // token, and without it the popup grows past its own width
                // instead of wrapping.
                className="font-mono text-[11.5px] leading-[1.45] break-all opacity-[0.78]"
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
  onClone,
  onDelete,
}: {
  zone: Zone;
  /** Absent for a built-in zone, which has no menu to hold the action. */
  onClone?: () => void;
  onDelete?: () => void;
}) {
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
      data-testid="zone-row"
      data-slot="zone-row"
      className={cn(
        "border-b border-border-muted",
        isInternal && "bg-muted/30 text-muted-foreground",
        // A row whose status cell carries a warning gets a left-edge mark
        // and a tint — the same "this needs a human" treatment idle filter
        // lists get in filtering/lists.tsx, on the row that holds the reason.
        warning?.tone === "bad" && "bg-destructive/5 shadow-[inset_3px_0_0_var(--destructive)]",
        warning?.tone === "warn" && "bg-warning/5 shadow-[inset_3px_0_0_var(--warning)]",
      )}
    >
      <div className={cn(GRID, "py-2.5")}>
        {isInternal ? (
          <span className="flex min-w-0 items-center gap-1.5 truncate text-sm" title={zone.name}>
            <Lock aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate">{zone.name}</span>
          </span>
        ) : (
          // Zone detail owns SOA fields and records.
          <span className="flex min-w-0 items-center gap-1.5">
            <Link
              to={`/zones/${zone.id}`}
              className="truncate text-sm font-medium text-primary underline decoration-2 underline-offset-[3px]"
              title={zone.name}
            >
              {zone.name}
            </Link>
            {/* A pulled zone is marked at its name, not only by its type
                badge: the badge says what kind of zone it is, this says the
                records under it were written by someone else. It is also the
                one thing that stays visible when the type column is scanned
                past. */}
            {pullsFromAMaster(zone.type) && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <ArrowDownToLine
                      aria-label="Pulled from another server"
                      className="size-3 shrink-0 text-muted-foreground"
                    />
                  }
                />
                <TooltipContent role="tooltip">Pulled from another server</TooltipContent>
              </Tooltip>
            )}
          </span>
        )}
        <span>
          <Badge variant={ZONE_TYPE_VARIANT[zone.type]}>{zone.type}</Badge>
        </span>
        <StatusCell zone={zone} status={status} warning={warning} />
        {/* Display the serial without digit grouping. */}
        <span className="text-right font-mono text-sm">{zone.soa_serial}</span>
        <RecordsCell zoneId={zone.id} />
        <span className="text-right font-mono text-xs">{relativeTime(zone.modified_at)}</span>
        <span className="flex items-center justify-end">
          {isInternal ? (
            <span className="font-mono text-[9.5px] tracking-widest text-muted-foreground uppercase">
              Built-in
            </span>
          ) : (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    // Named for the zone, not just "Actions": in a list of
                    // forty rows the bare word is forty identical buttons.
                    aria-label={`Actions for ${zone.name}`}
                  />
                }
              >
                <EllipsisVertical />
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
        className="flex w-full cursor-pointer items-center gap-[9px] border-b border-border-muted px-4 py-[9px] text-left font-mono text-[11px] text-muted-foreground select-none hover:bg-muted hover:text-foreground"
      >
        <ChevronRight
          aria-hidden="true"
          className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")}
        />
        <span>
          {zones.length} built-in {zones.length === 1 ? "zone" : "zones"}
        </span>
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

  const all = useMemo(() => zones.data ?? [], [zones.data]);
  // Exclude built-ins so a fresh install shows the empty state.
  const { mine, builtins } = useMemo(() => {
    const mine: Zone[] = [];
    const builtins: Zone[] = [];
    for (const zone of all) (zone.type === "internal" ? builtins : mine).push(zone);
    return { mine, builtins };
  }, [all]);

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
        {mine.length > 0 &&
          mine.map((zone) => (
            <ZoneRow
              key={zone.id}
              zone={zone}
              onClone={() => setCloneTarget(zone)}
              onDelete={() => setDeleteTarget(zone)}
            />
          ))}
        {builtins.length > 0 && <BuiltinsDisclosure zones={builtins} />}
        {mine.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center">
            <p className="font-heading text-sm font-semibold">No zones yet</p>
            <p className="text-sm text-muted-foreground">Everything is forwarded upstream.</p>
            {!addOpen && (
              <Button
                type="button"
                size="sm"
                disabled={sharedReadOnly}
                onClick={() => setAddOpen(true)}
              >
                <Plus />
                New zone
              </Button>
            )}
          </div>
        )}
      </>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2.5 border-b border-border bg-card px-4 py-2.5">
        <span className="font-mono text-xs text-muted-foreground">
          {mine.length} {mine.length === 1 ? "zone" : "zones"}
        </span>
        <div className="ml-auto flex items-center gap-3">
          {sharedReadOnly && <ManagedNotice />}
          {!addOpen && (
            <Button
              type="button"
              size="sm"
              disabled={sharedReadOnly}
              onClick={() => setAddOpen(true)}
            >
              <Plus />
              New zone
            </Button>
          )}
        </div>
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

      <div
        className={cn(
          GRID,
          "shrink-0 border-b border-border py-2",
          "font-mono text-xs tracking-widest text-muted-foreground uppercase",
        )}
      >
        <span>Name</span>
        <span>Type</span>
        <span>Status</span>
        <span className="text-right">Serial</span>
        <span className="text-right">Records</span>
        <span className="text-right">Modified</span>
        <span className="text-right">Actions</span>
      </div>

      {addOpen && <AddZoneRow onClose={() => setAddOpen(false)} />}

      {/* Blank rather than pre-filled with the source's name: the one value a
          copy cannot inherit is the one being asked for, and a field holding
          a name the server will refuse is a field that has to be cleared
          before it can be used. */}
      <RenameDialog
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

      <div className="min-h-0 flex-1 overflow-y-auto">{body}</div>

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
