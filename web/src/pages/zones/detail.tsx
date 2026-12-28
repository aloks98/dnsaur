import { useReadOnly } from "../../hooks/use-auth";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router";
import {
  AlertCircle,
  ArrowLeft,
  Ellipsis,
  ChevronRight,
  Lock,
  Plus,
  RotateCw,
  TriangleAlert,
} from "lucide-react";
import { toast } from "sonner";
import { useForm, useWatch, type Control, type UseFormReturn } from "react-hook-form";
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
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  FormLabel,
  Button,
  cn,
  CopyButton,
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormMessage,
  Input,
  Kbd,
  NativeSelect,
  NativeSelectOption,
  Skeleton,
  Textarea,
  useFormField,
} from "@e412/rnui-react";
import { ApiError } from "../../api/client";
import type { Zone, ZoneRecord } from "../../api/types";
import { parseACL } from "../../lib/acl";
import { isNotifyBehind, notifyRestLabel, notifyRollup, parseNotifyTo } from "../../lib/notify";
import {
  useCreateZoneRecord,
  useDeleteZone,
  useDeleteZoneRecord,
  useRecordsFollowTransfers,
  useRefreshZone,
  useSetZoneRecordsTTL,
  useUpdateZone,
  useUpdateZoneRecord,
  useZone,
  useZoneNotifies,
  useZoneRecords,
  type ZoneNotify,
  type ZoneUpdateInput,
} from "../../hooks/use-zones";
import { useTSIGKeys } from "../../hooks/use-tsig-keys";
import { useSharedReadOnly } from "../../hooks/use-sync";
import { ManagedNotice } from "../../components/managed-notice";
import { StaleDataAlert } from "../../components/stale-data-alert";
import { NotFound } from "../not-found";
import { useMediaQuery, PHONE } from "../../hooks/use-media-query";
import { ZoneEditor, fieldStyle, selectStyle } from "./editor";
import { useZoneFilters, ZoneFilters } from "./filters";
import { formatDuration, relativeTime } from "../../lib/format";
import { RenameDialog } from "../dialogs";
import { ZoneActions } from "./zone-file-actions";
import {
  forwardTargets,
  isServing,
  lastTransferError,
  nextRefreshAt,
  retryIntervalMs,
  schedulerNote,
  transferErrorLead,
  transferState,
} from "../../lib/zones";

const RECORD_TYPES = ["A", "AAAA", "CNAME", "TXT", "MX", "SRV", "NS", "CAA", "PTR"] as const;
type RecordType = (typeof RECORD_TYPES)[number];

/**
 * Everything the type select must be able to show for `current`: the nine above plus
 * — when the record already holds something else — that value.
 */
function recordTypeOptions(current: string | undefined): string[] {
  const known: string[] = [...RECORD_TYPES];
  if (current === undefined || current === "" || known.includes(current)) return known;
  return [...known, current];
}

/**
 * The types whose rdata gets a growing textarea rather than a single-line input: the
 * two whose values are routinely longer than the column.
 */
const LONG_RDATA_TYPES = new Set(["TXT", "DNSKEY"]);

/** The server validates record data according to the selected type. */
const DATA_PLACEHOLDER: Record<RecordType, string> = {
  A: "192.168.150.28",
  AAAA: "fd00::28",
  CNAME: "bifrost.home.lan.",
  TXT: '"v=spf1 -all"',
  MX: "10 mail.example.com.",
  SRV: "0 5 5060 sip.home.lan.",
  NS: "ns1.home.lan.",
  CAA: '0 issue "letsencrypt.org"',
  PTR: "bifrost.e412.in.",
};

/** Only offer the zone suffix for record types whose data contains a domain name. */
const NAME_VALUED_TYPES = new Set<RecordType>(["CNAME", "MX", "NS", "PTR", "SRV"]);

const SUFFIX_VISIBLE_CHARS = 12;

function clipApex(apex: string): string {
  // At exactly one character over, the ellipsis costs as much as it saves.
  if (apex.length <= SUFFIX_VISIBLE_CHARS + 1) return apex;
  // A dot immediately before the ellipsis reads as a fourth, empty octet —
  // `.150.168.192.…` — so the cut moves back onto the label it lands after.
  return `${apex.slice(0, SUFFIX_VISIBLE_CHARS).replace(/\.$/, "")}…`;
}

/**
 * The create/edit row's two composite fields: a borderless input plus a fixed chip,
 * sharing one border and one focus ring so the pair reads as a single control.
 */
const FIELD_SHELL = cn(
  "flex min-h-12 sm:min-h-10 min-w-0 items-stretch rounded-none border border-input bg-white transition-colors",
  "focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50 dark:bg-card",
);

/** The invalid state moves to the shell with the border — same tones rnui's
 * Input uses for `aria-invalid`, so an errored Data field looks unchanged. */
const FIELD_SHELL_INVALID =
  "border-destructive ring-3 ring-destructive/20 dark:border-destructive/50 dark:ring-destructive/40";

/** Strips the box off the input so the shell above can draw it once. */
const FIELD_INPUT = cn(
  "h-auto min-w-0 flex-1 rounded-none border-0 bg-transparent font-mono shadow-none dark:bg-transparent",
  "focus-visible:ring-0 aria-invalid:ring-0",
);

/** Match the editor columns, with the two action buttons sharing the final track. */
const GRID =
  "grid items-center gap-x-4 px-4 sm:px-6 sm:grid-cols-[minmax(0,1fr)_68px_minmax(0,1.15fr)_94px_100px] lg:grid-cols-[minmax(0,1.4fr)_minmax(95px,0.58fr)_minmax(0,1.56fr)_minmax(112px,0.63fr)_228px]";

/** RFC 2181 §8: the largest TTL a resolver reads back as typed, mirroring
 * maxRecordTTL in internal/api/zonerecords_handlers.go. */
const MAX_TTL = 2147483647;
/** The top of a uint32, mirroring zonePatch's SOA fields (internal/api/zones_handlers.go). */
const MAX_UINT32 = 4294967295;

/**
 * The bulk-TTL dialog's one field, spelled as `name` because that is the key the
 * shared one-field dialog carries (RenameDialog, pages/dialogs.tsx).
 */
const bulkTTLSchema = z.object({
  name: z
    .string()
    .trim()
    .regex(/^\d+$/, "TTL must be a whole number of seconds")
    .refine((v) => Number(v) <= MAX_TTL, "TTL must not exceed 2147483647"),
});

const recordFormSchema = z.object({
  // Blank is a legitimate value — the server folds "" and the zone's own
  // name to "@" (normalizeRecordName) — so this is deliberately
  // unconstrained rather than "required".
  name: z.string(),
  // Free-form rather than z.enum(RECORD_TYPES): the select's own options are
  // what constrain this, and an enum would reject the passthrough option
  // recordTypeOptions adds for a stored type this build doesn't list —
  // turning "edit this record's TTL" into a form that cannot be submitted.
  type: z.string().min(1),
  ttl: z
    .string()
    .trim()
    .regex(/^\d+$/, "TTL must be a whole number of seconds")
    .refine((v) => Number(v) <= MAX_TTL, "TTL must not exceed 2147483647"),
  // Deliberately no rdata rule: dns.NewRR is the one validator (see
  // DATA_PLACEHOLDER's comment) and its rejection is surfaced verbatim via
  // the mutation's onError below, not pre-empted by a client guess.
  rdata: z.string(),
});
type RecordFormValues = z.infer<typeof recordFormSchema>;

function recordFormDefaults(record: ZoneRecord | null): RecordFormValues {
  return {
    name: record?.name ?? "",
    type: record?.type ?? "A",
    ttl: String(record?.ttl ?? 300),
    rdata: record?.rdata ?? "",
  };
}

/** Mono, with `@` and any wildcard name (`*`, `*.nexus`) picked out in
 * primary/600 — the two shapes worth scanning for in a long record list.
 * A disabled record's name is muted instead: the highlight says "scan for
 * this", and a record that is not being served is not what to scan for. */
function RecordName({ name, dimmed = false }: { name: string; dimmed?: boolean }) {
  const highlighted = name === "@" || name.startsWith("*");
  return (
    <span
      className={cn(
        "truncate font-mono text-sm",
        highlighted ? "font-semibold" : "font-normal",
        dimmed ? "text-muted-foreground" : highlighted ? "text-primary" : "text-foreground",
      )}
      title={name}
    >
      {name}
    </span>
  );
}

/**
 * The rejected rdata, in the DNS parser's own words — mono, with an alert-circle,
 * rather than the plain FormMessage every other column gets.
 */
function RdataErrorLine({ message }: { message: string }) {
  const { formMessageId } = useFormField();
  return (
    <span
      id={formMessageId}
      className="flex items-start gap-1.5 text-xs text-pretty text-destructive-foreground"
    >
      <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <span className="font-mono">{message}</span>
    </span>
  );
}

/** Share one record form between the create row and inline edits. */
function RecordFormRow({
  zoneId,
  apex,
  editing,
  onDelete,
  onDone,
}: {
  zoneId: number;
  /** The zone's own name, shown beside Name so the field reads as the
   * subdomain it actually is. Passed in rather than re-fetched: the row is
   * only ever mounted from a loaded zone. */
  apex: string;
  editing: ZoneRecord | null;
  onDelete?: () => void;
  onDone: () => void;
}) {
  const createRecord = useCreateZoneRecord();
  const updateRecord = useUpdateZoneRecord();
  const form = useForm<RecordFormValues>({
    resolver: zodResolver(recordFormSchema),
    defaultValues: recordFormDefaults(editing),
  });
  const phone = useMediaQuery(PHONE);
  const ttl = useWatch({ control: form.control, name: "ttl" });
  const isEdit = editing !== null;
  const busy = createRecord.isPending || updateRecord.isPending;

  // Focus Name on mount.
  useEffect(() => {
    form.setFocus("name");
  }, [form]);

  const type = useWatch({ control: form.control, name: "type" });

  // At "@" the zone *is* the name, so the chip carries the apex whole and the typed
  // text goes muted — the field is saying "there is nothing left for you to add".
  const atApex = (useWatch({ control: form.control, name: "name" }) ?? "").trim() === "@";
  const suffixFull = atApex ? apex : `.${apex}`;
  const suffixShown = atApex ? clipApex(apex) : `.${clipApex(apex)}`;
  const dataIsName = NAME_VALUED_TYPES.has(type as RecordType);
  const longRdata = LONG_RDATA_TYPES.has(type);

  function onSubmit(values: RecordFormValues) {
    if (busy) return;
    const payload = {
      name: values.name.trim(),
      type: values.type,
      ttl: Number(values.ttl.trim()),
      rdata: values.rdata.trim(),
      ...(editing !== null ? { enabled: editing.enabled, comment: editing.comment } : {}),
    };
    const onError = (err: unknown) => {
      if (isEdit && err instanceof ApiError && err.status === 404) {
        toast.error("That record no longer exists");
        onDone();
        return;
      }
      const message =
        err instanceof ApiError ? err.message : `Couldn't ${isEdit ? "update" : "add"} the record`;
      form.setError("rdata", { type: "server", message });
    };
    if (isEdit) {
      updateRecord.mutate(
        { zoneId, id: editing.id, ...payload },
        {
          onSuccess: () => {
            toast.success("Record updated");
            onDone();
          },
          onError,
        },
      );
      return;
    }
    createRecord.mutate(
      { zoneId, ...payload },
      {
        onSuccess: () => {
          toast.success("Record added");
          // Only what identifies the record just written.
          if (phone) {
            onDone();
            return;
          }
          form.reset({ ...values, name: "", rdata: "" });
          form.setFocus("name");
        },
        onError,
      },
    );
  }

  const rdataError = form.formState.errors.rdata?.message;

  return (
    <Form {...form}>
      <ZoneEditor
        record
        title={isEdit ? "Edit record" : "Add record"}
        submit={isEdit ? "Save changes" : "Add record"}
        pending={busy}
        onClose={onDone}
        onDelete={onDelete}
        onSubmit={form.handleSubmit(onSubmit)}
      >
        <FormField
          control={form.control}
          name="name"
          render={({ field }) => (
            <FormItem className="min-w-0 gap-1.5">
              <FormLabel>Name</FormLabel>
              {/* The shell sits inside FormItem rather than replacing it,
                    so FormControl still slots onto the input itself — the
                    id, the label association and aria-invalid all stay
                    where a form control's belong. */}
              <div className={FIELD_SHELL}>
                <FormControl>
                  <Input
                    {...field}
                    aria-label="Zone record name"
                    placeholder="@ or bifrost"
                    autoComplete="off"
                    className={cn(
                      FIELD_INPUT,
                      "w-auto flex-initial field-sizing-content pr-0",
                      atApex && "text-muted-foreground",
                    )}
                  />
                </FormControl>
                {/* Hidden from assistive tech because what it shows may be clipped;
                      the unclipped apex is next to it, and that is what gets
                      announced. */}
                <FormLabel
                  data-testid="zone-name-suffix"
                  aria-hidden="true"
                  title={suffixFull}
                  className="flex min-w-fit flex-1 cursor-text items-center pr-2 font-mono text-sm font-normal whitespace-nowrap text-muted-foreground max-sm:text-base"
                >
                  {suffixShown}
                </FormLabel>

                <FormDescription className="sr-only">{suffixFull}</FormDescription>
              </div>
              {phone && !isEdit && (
                <span className="text-[13px] text-muted-foreground">Use @ for the zone root.</span>
              )}
              <FormMessage className="text-xs" />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="type"
          render={({ field }) => (
            <FormItem className="min-w-0 gap-1.5">
              <FormLabel>Type</FormLabel>
              <FormControl>
                <NativeSelect {...field} aria-label="Record type" className={selectStyle}>
                  {recordTypeOptions(editing?.type).map((t) => (
                    <NativeSelectOption key={t} value={t}>
                      {t}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </FormControl>
              <FormMessage className="text-xs" />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="rdata"
          render={({ field }) => (
            <FormItem className="min-w-0 gap-1.5">
              <FormLabel>
                {(phone || isEdit) && type === "A"
                  ? "IPv4 address"
                  : (phone || isEdit) && type === "AAAA"
                    ? "IPv6 address"
                    : "Value"}
              </FormLabel>
              <div
                className={cn(
                  FIELD_SHELL,
                  longRdata && "h-auto",
                  rdataError && FIELD_SHELL_INVALID,
                )}
              >
                <FormControl>
                  {longRdata ? (
                    <Textarea
                      {...field}
                      rows={1}
                      onChange={(e) => {
                        field.onChange(e);
                        if (form.formState.errors.rdata) form.clearErrors("rdata");
                      }}
                      aria-label="Data"
                      placeholder={DATA_PLACEHOLDER[type as RecordType]}
                      autoComplete="off"
                      spellCheck={false}
                      // field-sizing-content comes with rnui's Textarea, so
                      // the box grows with a DKIM key instead of scrolling
                      // it; min-h-16 does not belong on a grid row.
                      className={cn(FIELD_INPUT, "min-h-16 py-2 text-sm")}
                    />
                  ) : (
                    <Input
                      {...field}
                      onChange={(e) => {
                        field.onChange(e);
                        // A fresh attempt deserves a fresh read of the parser,
                        // not last submit's stale rejection sitting under it.
                        if (form.formState.errors.rdata) form.clearErrors("rdata");
                      }}
                      aria-label="Data"
                      placeholder={DATA_PLACEHOLDER[type as RecordType]}
                      autoComplete="off"
                      className={FIELD_INPUT}
                    />
                  )}
                </FormControl>
                {dataIsName && (
                  // Described by the chip itself, not a hidden twin: this one is
                  // never clipped, so its own text is the whole of what it says.
                  <FormDescription
                    data-testid="record-data-suffix"
                    className="self-center px-2 text-xs text-muted-foreground"
                  >
                    Full name
                  </FormDescription>
                )}
              </div>
              {/* Keep the DNS parser's message next to the record data. */}
              {phone && editing && (
                <span className="wrap-anywhere text-[13px] text-muted-foreground">
                  Current value {editing.rdata}
                </span>
              )}
              {rdataError && <RdataErrorLine message={rdataError} />}
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="ttl"
          render={({ field }) => (
            <FormItem className="min-w-0 gap-1.5">
              <FormLabel>TTL (seconds)</FormLabel>
              <FormControl>
                <Input
                  {...field}
                  aria-label="TTL"
                  className={cn(fieldStyle, "font-mono")}
                  inputMode="numeric"
                />
              </FormControl>
              {phone && /^\d+$/.test(ttl) && Number(ttl) > 0 && Number(ttl) <= MAX_TTL && (
                <span className="text-[13px] text-muted-foreground">
                  {Number(ttl) % 60 === 0 && Number(ttl) < 3600
                    ? Number(ttl) / 60 + " minute" + (Number(ttl) === 60 ? "" : "s")
                    : formatDuration(Number(ttl) * 1000)}
                </span>
              )}
              <FormMessage className="text-xs" />
            </FormItem>
          )}
        />
      </ZoneEditor>
    </Form>
  );
}

function RecordRow({
  record,
  readOnly,
  actionsInert,
  selected = false,
  phone,
  onEdit,
  onDelete,
}: {
  record: ZoneRecord;
  readOnly: boolean;
  /** Some other row is being edited. */
  actionsInert: boolean;
  selected?: boolean;
  phone: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const label = `${record.name} ${record.type} ${record.rdata}`;
  const off = !record.enabled;
  return (
    <div
      data-testid="zone-record-row"
      data-enabled={record.enabled}
      className={cn(
        GRID,
        selected && "bg-accent",
        "relative min-h-[70px] grid-cols-[minmax(0,1fr)_44px] border-b py-2 sm:min-h-[46px] sm:py-0 hover:bg-card",
        off && "bg-muted/30",
      )}
    >
      <div className="flex min-w-0 items-center gap-2 sm:contents">
        <div className="flex min-w-0 items-center gap-2 max-sm:w-[33%] max-sm:flex-wrap">
          <RecordName name={record.name} dimmed={off} />
          {off && <span className="text-xs text-muted-foreground">Disabled</span>}
        </div>
        <span className="text-[13px] sm:text-sm">{record.type}</span>
        <span className="min-w-0 wrap-anywhere text-[13px] text-muted-foreground sm:font-mono sm:text-sm sm:col-start-4 sm:row-start-1">
          <span className="font-sans text-[13px] sm:hidden">TTL </span>
          {record.ttl.toLocaleString()}
          <span className="sm:hidden"> s</span>
        </span>
      </div>
      <span
        className={cn(
          "font-mono text-[13px] max-sm:col-start-1 max-sm:row-start-2 max-sm:wrap-anywhere max-sm:text-muted-foreground sm:col-start-3 sm:row-start-1 sm:truncate sm:text-sm",
          off && "text-muted-foreground",
        )}
        title={record.rdata}
      >
        {record.rdata}
      </span>
      {selected ? (
        <span className="text-right text-sm text-muted-foreground">Editing</span>
      ) : (
        !readOnly && (
          <div className="flex items-center justify-end gap-2 max-sm:col-start-2 max-sm:row-span-2 max-sm:row-start-1">
            <button
              type="button"
              className="flex min-h-11 min-w-11 items-center justify-center text-sm font-medium text-primary hover:underline disabled:opacity-40 max-sm:after:absolute max-sm:after:inset-0"
              disabled={actionsInert}
              aria-label={`Edit ${label}`}
              onClick={onEdit}
            >
              {phone ? <ChevronRight size={16} /> : "Edit"}
            </button>
            {!phone && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  disabled={actionsInert}
                  render={
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="size-11"
                      aria-label={`Actions for ${label}`}
                    />
                  }
                >
                  <Ellipsis />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem variant="destructive" onClick={onDelete}>
                    Delete record
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        )
      )}
    </div>
  );
}

const soaFieldSchema = z
  .string()
  .trim()
  .regex(/^\d+$/, "Whole number of seconds")
  .refine((v) => Number(v) <= MAX_UINT32, "Too large");

const soaFormSchema = z.object({
  soa_ns: z.string().trim().min(1, "Required"),
  soa_mbox: z.string().trim().min(1, "Required"),
  soa_refresh: soaFieldSchema,
  soa_retry: soaFieldSchema,
  soa_expire: soaFieldSchema,
  soa_minimum: soaFieldSchema,
});
type SoaFormValues = z.infer<typeof soaFormSchema>;

function soaDefaults(zone: Zone): SoaFormValues {
  return {
    soa_ns: zone.soa_ns,
    soa_mbox: zone.soa_mbox,
    soa_refresh: String(zone.soa_refresh),
    soa_retry: String(zone.soa_retry),
    soa_expire: String(zone.soa_expire),
    soa_minimum: String(zone.soa_minimum),
  };
}

function SoaField({
  control,
  name,
  label,
  unit,
  copyable = false,
  readOnly,
}: {
  control: Control<SoaFormValues>;
  name: keyof SoaFormValues;
  label: string;
  /** Present on the four interval fields, all of which are seconds — which
   * is also what makes them the numeric ones. */
  unit?: string;
  /** Whether the field's current value gets a copy button beside it. */
  copyable?: boolean;
  readOnly: boolean;
}) {
  return (
    <FormField
      control={control}
      name={name}
      render={({ field }) => (
        <FormItem className={cn("min-w-0 gap-1.5", !unit && "max-sm:col-span-2")}>
          <FormLabel>
            {label}
            {unit && " (s)"}
          </FormLabel>
          <div className="relative flex min-w-0 items-center gap-1">
            <FormControl>
              <Input
                {...field}
                aria-label={label}
                readOnly={readOnly}
                inputMode={unit === undefined ? undefined : "numeric"}
                className={cn(fieldStyle, "h-11 sm:h-11 font-mono", copyable && "pr-9")}
              />
            </FormControl>
            {/* The value being edited, not the saved one: what is on screen
                  is what the button should hand over, and an unsaved edit is
                  still the thing the operator is looking at. */}
            {copyable && field.value !== "" && (
              <span className="absolute right-1 flex">
                <CopyButton value={field.value} label={`Copy ${label.toLowerCase()}`} />
              </span>
            )}
          </div>
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

/** The server owns the serial. Only the SOA fields are writable. */
function SoaBand({ zone }: { zone: Zone }) {
  const updateZone = useUpdateZone();
  const sharedReadOnly = useSharedReadOnly();
  const form = useForm<SoaFormValues>({
    resolver: zodResolver(soaFormSchema),
    defaultValues: soaDefaults(zone),
  });

  const { soa_ns, soa_mbox, soa_refresh, soa_retry, soa_expire, soa_minimum } = zone;
  useEffect(() => {
    form.reset({
      soa_ns,
      soa_mbox,
      soa_refresh: String(soa_refresh),
      soa_retry: String(soa_retry),
      soa_expire: String(soa_expire),
      soa_minimum: String(soa_minimum),
    });
  }, [soa_ns, soa_mbox, soa_refresh, soa_retry, soa_expire, soa_minimum, form]);

  function onSubmit(values: SoaFormValues) {
    updateZone.mutate(
      {
        id: zone.id,
        soa_ns: values.soa_ns.trim(),
        soa_mbox: values.soa_mbox.trim(),
        soa_refresh: Number(values.soa_refresh),
        soa_retry: Number(values.soa_retry),
        soa_expire: Number(values.soa_expire),
        soa_minimum: Number(values.soa_minimum),
      },
      {
        onSuccess: () => toast.success("SOA saved"),
        onError: (err) =>
          toast.error(err instanceof ApiError ? err.message : "Couldn't save the SOA"),
      },
    );
  }

  const readOnly = sharedReadOnly || zone.type !== "primary";
  return (
    <Form {...form}>
      <form className="px-4 pb-8 sm:px-6" onSubmit={form.handleSubmit(onSubmit)} noValidate>
        <div className="flex flex-wrap items-center justify-between sm:min-h-16">
          <h2 className="flex min-h-12 items-center text-lg font-bold">Start of authority</h2>
          <div className="flex min-h-11 items-center gap-2 text-sm max-sm:w-full max-sm:justify-between">
            <span className="text-muted-foreground">Serial number</span>
            <span className="flex items-center gap-2 font-mono">
              {zone.soa_serial}
              <CopyButton value={String(zone.soa_serial)} label="Copy serial" />
            </span>
          </div>
        </div>
        <div className="grid max-w-[752px] grid-cols-2 gap-4 pt-3 sm:gap-x-5 sm:gap-y-6 sm:pt-1">
          <SoaField
            control={form.control}
            name="soa_ns"
            label="Primary name server"
            copyable
            readOnly={readOnly}
          />
          <SoaField
            control={form.control}
            name="soa_mbox"
            label="Responsible mailbox"
            copyable
            readOnly={readOnly}
          />
          <SoaField
            control={form.control}
            name="soa_refresh"
            label="Refresh"
            unit="s"
            readOnly={readOnly}
          />
          <SoaField
            control={form.control}
            name="soa_retry"
            label="Retry"
            unit="s"
            readOnly={readOnly}
          />
          <SoaField
            control={form.control}
            name="soa_expire"
            label="Expire"
            unit="s"
            readOnly={readOnly}
          />
          <SoaField
            control={form.control}
            name="soa_minimum"
            label="Minimum TTL"
            unit="s"
            readOnly={readOnly}
          />
        </div>
        {!readOnly && (
          <Button
            className="mt-6 h-11 max-sm:w-full sm:w-[142px]"
            type="submit"
            disabled={!form.formState.isDirty || updateZone.isPending}
          >
            {updateZone.isPending ? "Saving…" : "Save changes"}
          </Button>
        )}
      </form>
    </Form>
  );
}

/** Show the secondary's transfer source, refresh history and current status. */
function TransferBand({ zone, asOf }: { zone: Zone; asOf: number }) {
  const state = transferState(zone);
  const failure = lastTransferError(zone);
  const scheduled = schedulerNote(zone, asOf);
  /**
   * A disabled zone is outside all of this, and has to be checked before any of it —
   * the same order the zones list checks it in.
   */
  const disabled = !zone.enabled;
  const serving = !disabled && state !== "never" && state !== "expired";

  /** When the schedule next comes round. */
  let nextRefresh: string;
  if (disabled) {
    // Not "due now", and not an interval: the scheduler will not look at this
    // zone at all until it is enabled again.
    nextRefresh = "not while disabled";
  } else if (state === "never") {
    nextRefresh = "due now";
  } else if (state === "fresh") {
    nextRefresh = `in ${formatDuration(nextRefreshAt(zone) - asOf)}`;
  } else {
    nextRefresh = `retrying every ${formatDuration(retryIntervalMs(zone))}`;
  }

  const bad = !disabled && (state === "never" || state === "expired");
  const warn = !disabled && (state === "failing" || state === "overdue");

  // Where it pulls from and what it signs with are not here: they are
  // editable, and live in the row below this band (UpstreamRow) rather than
  // being printed twice.
  const fields: { label: string; value: string; strong?: boolean; tone?: string }[] = [
    { label: "Serial", value: String(zone.soa_serial) },
    {
      label: "Last refresh",
      value: relativeTime(zone.refreshed_at),
      strong: !disabled && state !== "fresh",
      tone: bad ? "text-destructive-foreground" : warn ? "text-warning-foreground" : undefined,
    },
    {
      label: "Next refresh",
      value: nextRefresh,
      tone: bad || warn ? "text-warning-foreground" : "text-muted-foreground",
    },
  ];

  // What the zone is doing about it right now, stated as a consequence rather
  // than a diagnosis — the cause is the error beside it, in the server's own
  // words.
  const note = disabled
    ? // Not "answers nothing", which is the one behaviour a disabled zone does
      // not have: Index.Find skips it entirely (internal/zones/zone.go), so names
      // under it fall through upstream.
      "Nothing transfers while this zone is disabled."
    : serving
      ? `Still serving the copy from ${relativeTime(zone.refreshed_at)}.`
      : state === "never"
        ? "Answering nothing until the first transfer succeeds."
        : "Answering nothing until a transfer succeeds.";
  // "LAST ATTEMPT · 4m ago" when there is a failure to date, and otherwise the
  // reason there is nothing to date: the zone is switched off, or it is behind
  // with nothing recorded against it (a process that has only just started).
  const noteLabel = failure
    ? `Last attempt · ${relativeTime(failure.at)}`
    : disabled
      ? // Not "Disabled": the badge one row above already says that, and a
        // label that repeats it wastes the one line this band has for saying
        // what the *transfers* are doing.
        "Not transferring"
      : state === "overdue"
        ? "Overdue"
        : state;
  // A disabled zone always explains itself, whatever its transfer state:
  // "nothing is happening here" is the one thing the fields above cannot say
  // on their own.
  const showNote = disabled || state !== "fresh" || scheduled !== "";
  // One tone for the whole note line, so the icon, the label, the error and
  // the tint cannot disagree. Muted is the disabled case and is deliberately
  // neither of the alarm colours: nothing here needs fixing.
  const noteTone = bad
    ? "text-destructive-foreground"
    : warn
      ? "text-warning-foreground"
      : "text-muted-foreground";
  // What to lead the error line with. A verbatim tail of the message, never a
  // rewrite of it, and equal to the whole message whenever the message has no
  // shape to take a tail from — see transferErrorLead.
  const lead = failure ? transferErrorLead(failure.message) : "";

  return (
    <div
      className={cn(
        "shrink-0",
        bad
          ? "bg-destructive/5 shadow-[inset_3px_0_0_var(--destructive)]"
          : warn
            ? "bg-warning/5 shadow-[inset_3px_0_0_var(--warning)]"
            : "bg-card",
      )}
    >
      <div className="grid gap-3 px-4 py-3 sm:grid-cols-3 sm:px-6">
        {fields.map((field) => (
          <div key={field.label} className="flex min-w-0 gap-1 max-sm:justify-between sm:flex-col">
            <span className="text-sm text-muted-foreground">{field.label}</span>
            <span
              className={cn(
                "truncate font-mono text-sm",
                field.strong && "font-semibold",
                field.tone,
              )}
              title={field.value}
            >
              {field.value}
            </span>
          </div>
        ))}
      </div>
      {/* Give long errors a separate row so they cannot displace the controls. */}
      {showNote && (
        <div className="grid grid-cols-[14px_1fr] gap-x-2 border-t border-border-muted px-4 pt-[9px] pb-2.5">
          <AlertCircle aria-hidden="true" className={cn("mt-0.5 size-3.5", noteTone)} />
          <div className="flex min-w-0 flex-col gap-0.5">
            {/* Wraps rather than overflows: the note is short and authored
                here, the error is not, so when the two cannot share a line the
                note drops to its own rather than being pushed off the end. */}
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5">
              <span className={cn("shrink-0 text-[13px] font-medium", noteTone)}>{noteLabel}</span>
              {/* The innermost part of the transfer's own words — see
                  transferErrorLead. */}
              {failure && (
                <span
                  data-testid="transfer-error"
                  title={failure.message}
                  className={cn("min-w-0 truncate font-mono text-sm font-semibold", noteTone)}
                >
                  {lead}
                </span>
              )}
              {/* Never shrinks. What the zone is doing about it is the one
                  thing on this line that an operator has to be able to read
                  without hovering anything, and an unbounded error string is
                  exactly what would have crowded it out. */}
              <span
                data-testid="transfer-note"
                className="max-w-full text-sm text-muted-foreground"
              >
                {note}
              </span>
              {/* The scheduler's own two facts, last on the line because
                  they are the only ones on it that a restart forgets. */}
              {scheduled !== "" && (
                <span
                  data-testid="scheduler-note"
                  className="min-w-0 wrap-anywhere text-[13px] text-muted-foreground"
                >
                  {scheduled}
                </span>
              )}
            </div>
            {/* The message in full, dim, on its own line — omitted when the
                lead already is the whole of it, since a short error would
                otherwise be printed twice. */}
            {failure && lead !== failure.message && (
              <span
                data-testid="transfer-error-raw"
                title={failure.message}
                className="wrap-anywhere font-mono text-xs text-muted-foreground"
              >
                {failure.message}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ── The inline value rows ─────────────────────────────────────────────────

interface InlineFormValues {
  value: string;
}

interface InlineValueEdit {
  form: UseFormReturn<InlineFormValues>;
  editing: boolean;
  pending: boolean;
  start: () => void;
  cancel: () => void;
  onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
}

function useInlineValueEdit({
  zoneId,
  saved,
  schema,
  payload,
  savedMessage,
  failedMessage,
}: {
  zoneId: number;
  /** The stored value this row edits — the one the form resets to. */
  saved: string;
  schema: z.ZodType<InlineFormValues, InlineFormValues>;
  /** What a successful Save sends, built from the trimmed field. Called at
   * submit time, so a row carrying a second control (the key select beside
   * a secondary's primaries) can fold that control's value in here. */
  payload: (value: string) => ZoneUpdateInput;
  savedMessage: string;
  failedMessage: string;
}): InlineValueEdit {
  const [editing, setEditing] = useState(false);
  const updateZone = useUpdateZone();
  const form = useForm<InlineFormValues>({
    resolver: zodResolver(schema),
    defaultValues: { value: saved },
  });

  // Reset only when the *saved* value changes — initial load, or the refetch that
  // follows a successful save.
  useEffect(() => {
    form.reset({ value: saved });
  }, [saved, form]);

  // Focus the field the moment editing opens — RecordFormRow's own habit for
  // a form that has just appeared.
  useEffect(() => {
    if (editing) form.setFocus("value");
  }, [editing, form]);

  function start() {
    // Always the saved value, never a previous attempt's abandoned draft —
    // the pencil opens onto what is actually set, every time.
    form.reset({ value: saved });
    setEditing(true);
  }

  function cancel() {
    form.reset({ value: saved });
    setEditing(false);
  }

  function submit(values: InlineFormValues) {
    updateZone.mutate(
      { id: zoneId, ...payload(values.value.trim()) },
      {
        onSuccess: () => {
          toast.success(savedMessage);
          setEditing(false);
        },
        // The server's own words wherever it has any: for the values these
        // rows carry it is the only account of what was wrong with one.
        onError: (err) => toast.error(err instanceof ApiError ? err.message : failedMessage),
      },
    );
  }

  return {
    form,
    editing,
    pending: updateZone.isPending,
    start,
    cancel,
    onSubmit: (event) => void form.handleSubmit(submit)(event),
  };
}

/** Transfer policy and upstream editors share the same phone and desktop behavior. */
function InlineValueRow({
  edit,
  caption,
  inputLabel,
  editLabel,
  cancelLabel,
  placeholder,
  read,
  warning,
  editExtra,
  footer,
}: {
  edit: InlineValueEdit;
  caption: string;
  inputLabel: string;
  editLabel: string;
  cancelLabel: string;
  placeholder: string;
  read: ReactNode;
  warning?: string;
  editExtra?: ReactNode;
  footer?: ReactNode;
}) {
  const readOnly = useSharedReadOnly();
  return (
    <section className="border-b">
      <div className="flex min-h-[60px] items-center justify-between gap-2 px-4 sm:px-6">
        <h2 className="text-lg font-bold tracking-tight">{caption}</h2>
        {!edit.editing && (
          <Button
            type="button"
            variant="ghost"
            className="h-11 text-primary"
            disabled={readOnly}
            aria-label={editLabel}
            onClick={edit.start}
          >
            {editLabel === "Edit notify targets" ? "Edit targets" : "Edit"}
          </Button>
        )}
      </div>
      {edit.editing && !readOnly ? (
        <Form {...edit.form}>
          <ZoneEditor
            single
            title={editLabel}
            submit="Save"
            pending={edit.pending}
            onClose={edit.cancel}
            cancelLabel={cancelLabel}
            onSubmit={edit.onSubmit}
          >
            <FormField
              control={edit.form.control}
              name="value"
              render={({ field }) => (
                <FormItem className="min-w-0 gap-1.5">
                  <FormLabel>{inputLabel}</FormLabel>
                  <FormControl>
                    <Input
                      {...field}
                      aria-label={inputLabel}
                      placeholder={placeholder}
                      autoComplete="off"
                      spellCheck={false}
                      className={cn(fieldStyle, "font-mono")}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            {editExtra && (
              <div className="grid min-w-0 gap-1.5">
                <span className="text-sm font-medium">TSIG key</span>
                {editExtra}
              </div>
            )}
          </ZoneEditor>
        </Form>
      ) : warning ? (
        <div className="flex min-h-11 items-center gap-2 border-t bg-card px-4 text-[13px] sm:px-6">
          <TriangleAlert size={15} className="text-warning-foreground" />
          {warning}
        </div>
      ) : (
        <div className="flex min-h-[46px] flex-wrap items-center gap-2 border-t px-4 py-2 text-sm sm:px-6">
          {inputLabel !== caption && (
            <span className="w-[124px] text-muted-foreground sm:w-[184px]">{inputLabel}</span>
          )}
          {read}
        </div>
      )}
      {footer}
    </section>
  );
}

// ── The allow-transfer band ───────────────────────────────────────────────

const allowTransferSchema = z.object({
  value: z.string().superRefine((value, ctx) => {
    const result = parseACL(value);
    if (!result.ok) ctx.addIssue({ code: "custom", message: result.error });
  }),
});

function xfrServedLine(zone: Zone): string {
  if (zone.last_xfr_at === 0) return "No requests yet";
  if (zone.last_xfr_error === "") {
    return `Last served ${relativeTime(zone.last_xfr_at)} to ${zone.last_xfr_peer}`;
  }
  return `Refused ${zone.last_xfr_peer} — ${zone.last_xfr_error}`;
}

/** Show the outbound transfer ACL and last request. */
function AllowTransferBand({ zone }: { zone: Zone }) {
  const edit = useInlineValueEdit({
    zoneId: zone.id,
    saved: zone.allow_transfer,
    schema: allowTransferSchema,
    payload: (value) => ({ allow_transfer: value }),
    savedMessage: "Allow transfer saved",
    failedMessage: "Couldn't save allow transfer",
  });
  const hasAcl = zone.allow_transfer !== "";

  return (
    <InlineValueRow
      edit={edit}
      caption="Outgoing transfers"
      inputLabel="Allow transfer"
      editLabel="Edit allow transfer"
      cancelLabel="Cancel editing allow transfer"
      placeholder="10.0.0.0/24, key:ns2"

      read={
        <>
          {/* The saved value, mono — muted when there is none, so an empty
              ACL reads as a stated fact rather than a blank field waiting to
              be filled in. */}
          <span
            className={cn(
              "min-w-0 wrap-anywhere font-mono text-sm",
              hasAcl ? "text-foreground" : "text-muted-foreground",
            )}
            title={hasAcl ? zone.allow_transfer : undefined}
          >
            {hasAcl ? zone.allow_transfer : "No peer may transfer this zone."}
          </span>
          {/* Only with something to copy — an empty ACL is a stated fact, not
              a value. Same rule the primaries row follows. */}
          {hasAcl && <CopyButton value={zone.allow_transfer} label="Copy allow transfer" />}
          <div className="flex min-h-10 w-full items-center gap-2 border-t pt-2">
            <span className="w-[124px] shrink-0 text-muted-foreground sm:w-[184px]">
              Last transfer
            </span>
            <span className="min-w-0 wrap-anywhere">{xfrServedLine(zone)}</span>
          </div>
        </>
      }
    />
  );
}

// ── The upstream row: PRIMARIES for a pulling zone, FORWARD TO for a
//    forwarder ─────────────────────────────────────────────────────────────

/**
 * Where this zone's queries go, and — for one that pulls — what it signs the asking
 * with.
 */
function upstreamSchema(required: boolean, message: string) {
  return z.object({
    value: z.string().superRefine((value, ctx) => {
      if (required && value.trim() === "") ctx.addIssue({ code: "custom", message });
    }),
  });
}

function UpstreamRow({ zone }: { zone: Zone }) {
  const forwarder = zone.type === "forwarder";
  /**
   * Whether this zone signs what it asks for, and so whether the row carries a key
   * select beside the addresses.
   */
  const signs = zone.type === "secondary" || zone.type === "stub";
  const keys = useTSIGKeys();
  /** The key while the row is being edited. */
  const [keyId, setKeyId] = useState(zone.tsig_key_id);
  // Reset during render rather than from an effect — React's own recipe for
  // adjusting state when a prop changes.
  const [keyIdFor, setKeyIdFor] = useState(zone.tsig_key_id);
  if (keyIdFor !== zone.tsig_key_id) {
    setKeyIdFor(zone.tsig_key_id);
    setKeyId(zone.tsig_key_id);
  }

  // The field this row edits, and the only difference between the shapes that
  // reaches the wire.
  const saved = forwarder ? zone.forward_to : zone.primaries;
  const label = forwarder ? "Forward to" : "Primaries";
  const schema = useMemo(
    () => upstreamSchema(!forwarder, "Where to fetch from, e.g. 192.168.150.1"),
    [forwarder],
  );

  const edit = useInlineValueEdit({
    zoneId: zone.id,
    saved,
    schema,
    payload: (value) =>
      forwarder ? { forward_to: value } : { primaries: value, tsig_key_id: keyId },
    savedMessage: forwarder ? "Upstreams saved" : "Primaries saved",
    failedMessage: forwarder ? "Couldn't save the upstreams" : "Couldn't save the primaries",
  });

  /**
   * The note beside the value, and for a zone that pulls it is the state of the last
   * fetch.
   */
  const failure = zone.type === "stub" ? lastTransferError(zone) : null;
  const scheduled = zone.type === "stub" ? schedulerNote(zone) : "";
  const upstreams = forwardTargets(saved);
  let note = "";
  if (forwarder) {
    note =
      upstreams.length === 0
        ? ""
        : `${upstreams.length} upstream${upstreams.length === 1 ? "" : "s"}`;
  } else if (zone.refreshed_at === 0) {
    note = zone.type === "stub" ? "no NS set yet" : "nothing pulled yet";
  } else if (failure) {
    // The age of what is being served, not of the fetch that failed to
    // replace it: the failure's own date is on the line below.
    note = `from ${relativeTime(zone.refreshed_at)}`;
  } else {
    note = `fetched ${relativeTime(zone.refreshed_at)}`;
  }

  return (
    <InlineValueRow
      edit={edit}
      caption={label}
      inputLabel={label}
      editLabel={forwarder ? "Edit upstreams" : "Edit primaries"}
      cancelLabel={forwarder ? "Cancel editing upstreams" : "Cancel editing primaries"}
      placeholder={forwarder ? "10.0.0.1, 10.0.0.2:5353" : "192.168.150.1:53"}
      editExtra={signs && <TSIGKeySelect keys={keys} value={keyId} onChange={setKeyId} />}
      read={
        <>
          <span
            className={cn(
              "min-w-0 wrap-anywhere font-mono text-sm",
              saved === "" ? "text-muted-foreground" : "text-foreground",
            )}
            title={saved === "" ? undefined : saved}
          >
            {saved === "" ? "none" : saved}
          </span>
          {saved !== "" && <CopyButton value={saved} label={`Copy ${label.toLowerCase()}`} />}
          {signs && <TSIGKeyReadout keys={keys} keyId={zone.tsig_key_id} />}
          {note !== "" && (
            <span
              data-testid="upstream-note"
              className={cn(
                "min-w-0 wrap-anywhere text-[13px]",
                // A stale set is a warning about what is being routed to,
                // not a neutral fact about it.
                failure && zone.refreshed_at !== 0
                  ? "text-warning-foreground"
                  : "text-muted-foreground",
              )}
            >
              {note}
            </span>
          )}
        </>
      }
      footer={
        /*
         * The failed fetch, in the fetcher's own words, with the date of the attempt
         * that produced it and the age of what is still being served.
         */
        failure && !edit.editing ? (
          <div className="grid grid-cols-[13px_1fr] gap-x-2 border-t border-border-muted px-4 pt-[7px] pb-2">
            <AlertCircle aria-hidden="true" className="mt-0.5 size-3.5 text-warning-foreground" />
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5">
              <span className="shrink-0 text-[13px] font-medium text-warning-foreground">
                Last fetch · {relativeTime(failure.at)}
              </span>
              <span
                data-testid="stub-fetch-error"
                title={failure.message}
                className="min-w-0 wrap-anywhere font-mono text-[13px] text-warning-foreground"
              >
                {failure.message}
              </span>
              <span className="min-w-0 wrap-anywhere text-[13px] text-muted-foreground">
                {zone.refreshed_at === 0
                  ? "Answering nothing until the first fetch succeeds."
                  : `serving what arrived ${relativeTime(zone.refreshed_at)}`}
              </span>
              {/* The running scheduler's account of the retrying — the one thing the
                  dated error beside it cannot say. */}
              {scheduled !== "" && (
                <span
                  data-testid="scheduler-note"
                  className="min-w-0 wrap-anywhere text-[13px] text-muted-foreground"
                >
                  {scheduled}
                </span>
              )}
            </div>
          </div>
        ) : null
      }
    />
  );
}

/** The key a pulling zone signs with, at rest. */
function TSIGKeyReadout({ keys, keyId }: { keys: ReturnType<typeof useTSIGKeys>; keyId: number }) {
  if (keyId === 0) return <span className="min-w-0 wrap-anywhere text-[13px]">unsigned</span>;
  const named = keys.data?.find((k) => k.id === keyId);
  const label = named ? named.name : keys.isSuccess ? `#${keyId} (missing)` : `#${keyId}`;
  return (
    <span className="flex min-w-0 shrink items-center gap-1.5">
      <span className="min-w-0 truncate font-mono text-[13px]" title={label}>
        {label}
      </span>
      {named && <CopyButton value={named.name} label="Copy the TSIG key name" />}
    </span>
  );
}

/** The same choice as the zones list's create row: every key by name, plus
 * "unsigned". A stored id the list cannot name keeps an option of its own,
 * so saving an unrelated edit never silently unsigns the zone. */
function TSIGKeySelect({
  keys,
  value,
  onChange,
}: {
  keys: ReturnType<typeof useTSIGKeys>;
  value: number;
  onChange: (id: number) => void;
}) {
  const known = keys.data ?? [];
  const unlisted = value !== 0 && !known.some((k) => k.id === value);
  return (
    <NativeSelect
      aria-label="TSIG key"
      value={String(value)}
      onChange={(e) => onChange(Number(e.target.value))}
      className={cn(selectStyle, "font-mono")}
    >
      <NativeSelectOption value="0">unsigned</NativeSelectOption>
      {known.map((k) => (
        <NativeSelectOption key={k.id} value={String(k.id)}>
          {k.name}
        </NativeSelectOption>
      ))}
      {unlisted && <NativeSelectOption value={String(value)}>#{value}</NativeSelectOption>}
    </NativeSelect>
  );
}

/**
 * The one thing a forwarder's page has to say out loud, and the reason a page with a
 * header, one row and two buttons does not read as one that failed to load.
 */
function ForwarderConsequence({ zone }: { zone: Zone }) {
  return (
    <div className="grid shrink-0 grid-cols-[13px_1fr] gap-x-2 px-4 py-2.5">
      <AlertCircle aria-hidden="true" className="mt-0.5 size-3.5 text-muted-foreground" />
      <span className="text-[12.5px] leading-normal text-pretty text-muted-foreground">
        <span className="font-mono text-foreground">{zone.name}</span> is claimed outright: with no
        upstream reachable, queries for it get SERVFAIL.
      </span>
    </div>
  );
}

// ── The notify-out band ───────────────────────────────────────────────────

const notifyToSchema = z.object({
  // Same reasoning as allow_transfer's own schema above: "valid" means
  // "parses as notify_to", which only parseNotifyTo can answer — see
  // lib/notify.ts's own top comment on why the client-side port is worth
  // having and why it is never the last word.
  value: z.string().superRefine((value, ctx) => {
    const result = parseNotifyTo(value);
    if (!result.ok) ctx.addIssue({ code: "custom", message: result.error });
  }),
});

function notifyStateLabel(row: ZoneNotify): string {
  switch (row.state) {
    case "current":
      return "current";
    case "never":
      return "never notified";
    case "retrying":
      return row.attempts > 0 ? `retrying · try ${row.attempts}/${row.max_attempts}` : "retrying";
    case "gave_up":
      return "not acknowledged";
  }
}

/** "—" for a target that has never been delivered — there is no serial to
 * show — the last serial it actually acknowledged otherwise. */
function notifySerial(row: ZoneNotify): string {
  return row.state === "never" ? "—" : String(row.notified_serial);
}

/** What a target's row is dated by: `notified_at` for anything that has
 * ever landed, `created_at` — when the target was added — for one that
 * hasn't. `never`'s `notified_at` is always 0, and dating the row by it
 * would read as "0 ago" rather than what it actually means. */
function notifyWhen(row: ZoneNotify): string {
  if (row.state === "never") return `added ${relativeTime(row.created_at)}`;
  return relativeTime(row.notified_at);
}

function NotifyTargetRow({ row }: { row: ZoneNotify }) {
  const behind = isNotifyBehind(row.state);
  return (
    <dl data-testid="notify-target-row" className="border-b text-sm">
      {[
        ["Target", row.target],
        ["Last serial", notifySerial(row)],
        [row.state === "never" ? "Created" : "Last success", notifyWhen(row)],
        ["Status", notifyStateLabel(row)],
        ["Last error", row.last_error],
      ].map(
        ([key, value]) =>
          value && (
            <div key={key} className="flex min-h-[46px] items-center gap-2 border-t py-2">
              <dt className="w-[124px] shrink-0 text-muted-foreground sm:w-[184px]">{key}</dt>
              <dd
                className={cn(
                  "flex min-w-0 items-center gap-2 wrap-anywhere font-mono",
                  (key === "Status" || key === "Last error") &&
                    (behind ? "text-warning-foreground" : "text-muted-foreground"),
                )}
              >
                {value}
                {key === "Target" && <CopyButton value={row.target} label="Copy target" />}
              </dd>
            </div>
          ),
      )}
    </dl>
  );
}

/** Show delivery status for each NOTIFY target. */
function NotifyBand({
  zone,
  notifies,
}: {
  zone: Zone;
  notifies: ReturnType<typeof useZoneNotifies>;
}) {
  const [showAll, setShowAll] = useState(false);

  const edit = useInlineValueEdit({
    zoneId: zone.id,
    saved: zone.notify_to,
    schema: notifyToSchema,
    payload: (value) => ({ notify_to: value }),
    savedMessage: "Notify targets saved",
    failedMessage: "Couldn't save notify targets",
  });

  const hasValue = zone.notify_to !== "";
  const rows = notifies.data ?? [];
  const rollup = notifyRollup(rows);
  // A query that hasn't landed yet (or never will) reads as zero targets
  // above, which would otherwise flash "no targets" ahead of a value this
  // page already knows is set — so pending/error get their own words
  // instead of borrowing the empty state's.
  const summaryLabel = notifies.isPending
    ? "loading…"
    : notifies.isError
      ? "couldn't load targets"
      : rollup.label;
  const behindRows = rows.filter((r) => isNotifyBehind(r.state));
  const restRows = rows.filter((r) => !isNotifyBehind(r.state));
  // Don't repeat a single target above its own expanded delivery details.
  const singleFailure =
    !notifies.isError && rows.length === 1 && behindRows[0]?.target === zone.notify_to;

  return (
    <InlineValueRow
      edit={edit}
      caption="Notifications"
      inputLabel="Notify to"
      editLabel="Edit notify targets"
      cancelLabel="Cancel editing notify targets"
      placeholder="10.0.0.2, 10.0.0.3 key:ns2"
      warning={singleFailure ? "1 notification is behind" : undefined}
      read={
        <>
          <span
            className={cn(
              "min-w-0 wrap-anywhere font-mono text-sm",
              hasValue ? "text-foreground" : "text-muted-foreground",
            )}
            title={hasValue ? zone.notify_to : undefined}
          >
            {hasValue ? zone.notify_to : "No targets are notified."}
          </span>
          {hasValue && <CopyButton value={zone.notify_to} label="Copy notify targets" />}
          {/* Doubles as the disclosure: with anything to expand it is a real
              button (Enter/Space-operable, aria-expanded carries the state);
              with nothing to show it is inert text rather than a control
              that does nothing on click. */}
          {restRows.length > 0 ? (
            <button
              type="button"
              onClick={() => setShowAll((v) => !v)}
              aria-expanded={showAll}
              title={showAll ? "Show only targets behind" : "Show every target"}
              className={cn(
                "ml-auto flex min-h-9 cursor-pointer items-center gap-1 text-sm hover:text-foreground",
                rollup.behind > 0 ? "text-warning-foreground" : "text-muted-foreground",
              )}
            >
              <ChevronRight
                aria-hidden="true"
                className={cn("size-2.5 shrink-0 transition-transform", showAll && "rotate-90")}
              />
              {summaryLabel}
            </button>
          ) : (
            <span
              className={cn(
                "ml-auto text-[13px]",
                rollup.behind > 0 ? "text-warning-foreground" : "text-muted-foreground",
              )}
            >
              {summaryLabel}
            </span>
          )}
        </>
      }
      footer={
        /* Behind targets always show; the rest sit behind the caret above. */
        <div className="px-4 sm:px-6">
          {behindRows.length > 0 && (
            <div>
              {behindRows.map((row) => (
                <NotifyTargetRow key={row.target} row={row} />
              ))}
              {!showAll && restRows.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowAll(true)}
                  className="min-h-11 cursor-pointer text-sm text-muted-foreground hover:text-foreground"
                >
                  {notifyRestLabel(restRows)}
                </button>
              )}
            </div>
          )}
          {showAll && restRows.length > 0 && (
            <div>
              {restRows.map((row) => (
                <NotifyTargetRow key={row.target} row={row} />
              ))}
            </div>
          )}
        </div>
      }
    />
  );
}
export function ZoneDetail() {
  const params = useParams<{ id: string }>();
  const zoneId = Number(params.id);
  /**
   * `/zones/wat` never named a zone, so it is the catch-all's question and not a
   * zone that failed to load.
   */
  if (!Number.isInteger(zoneId) || zoneId <= 0) return <NotFound />;
  return <ZoneDetailFor zoneId={zoneId} />;
}

/** Share the write check between keyboard shortcuts and the editor controls. */
function recordsAreReadOnly(type: Zone["type"] | undefined, managed: boolean): boolean {
  return managed || type !== "primary";
}

function ZoneDetailFor({ zoneId }: { zoneId: number }) {
  const navigate = useNavigate();

  const zone = useZone(zoneId);
  const records = useZoneRecords(zoneId);
  // A transfer replaces the whole record set, and the zone query is what notices one
  // landed — whether it was the scheduler's or this page's own Refresh now.
  useRecordsFollowTransfers(zone.data);
  const updateZone = useUpdateZone();
  const deleteZone = useDeleteZone();
  const deleteRecord = useDeleteZoneRecord();
  // Zone definitions and their records are the main's on a replica.
  const sharedReadOnly = useSharedReadOnly();

  /** The filter field, so `/` can put the caret in it. */
  const filterRef = useRef<HTMLInputElement>(null);
  const phone = useMediaQuery(PHONE);
  const filters = useZoneFilters(RECORD_TYPES);
  const { name: nameFilter, type: typeFilter } = filters;
  const hasTransfers = zone.data?.type === "primary" || zone.data?.type === "secondary";
  const hasSettings = zone.data?.type === "primary" || zone.data?.type === "internal";
  const notifies = useZoneNotifies(zoneId, hasTransfers);
  const tab =
    filters.tab === "settings" && hasSettings
      ? "settings"
      : filters.tab === "transfers" && hasTransfers
        ? "transfers"
        : "records";
  const behind = notifyRollup(notifies.data ?? []).behind;
  const notification =
    behind === 1 ? "1 notification is behind" : behind + " notifications are behind";
  function selectTab(next: string) {
    setAddOpen(false);
    setEditingId(null);
    filters.change("tab", next === "records" ? "" : next);
  }
  /** Open the editor directly below this record on larger screens. */
  const [editingId, setEditingId] = useState<number | null>(null);
  /**
   * Whether the add band — the form in its other placement, above the list — is
   * mounted.
   */
  const [addOpen, setAddOpen] = useState(false);
  /** The add band's React key, bumped on every Add record press. */
  const [addCue, setAddCue] = useState(0);
  /** Whether the bulk-TTL prompt is open. It has no target of its own: what
   * it applies to is the filtered set on screen when it was opened. */
  const [ttlOpen, setTTLOpen] = useState(false);
  const [deleteZoneOpen, setDeleteZoneOpen] = useState(false);
  const [deleteRecordTarget, setDeleteRecordTarget] = useState<ZoneRecord | null>(null);
  const viewer = useReadOnly();
  const refreshZone = useRefreshZone();
  const setRecordsTTL = useSetZoneRecordsTTL();

  /** Ask for a transfer now. */
  function onRefreshNow() {
    // Stubs refresh via SOA and NS queries without AXFR permission.
    const fetches = zone.data?.type === "stub";
    refreshZone.mutate(zoneId, {
      onSuccess: (result) =>
        toast.success(
          `${fetches ? "Fetched" : "Transferred"} ${result.records} records from ${result.primary}`,
        ),
      // A short toast to close the interaction; the row carries the detail.
      onError: () => toast.error(fetches ? "The fetch failed" : "The transfer failed"),
    });
  }

  const allRecords = useMemo(() => records.data ?? [], [records.data]);
  // The edited row filters like any other row — there is no carve-out
  // keeping it listed, because touching a filter closes the edit outright
  // (see onFiltersTouched below).
  const shownRecords = useMemo(() => {
    const q = nameFilter.trim().toLowerCase();
    return allRecords.filter(
      (r) =>
        (typeFilter === "" || r.type === typeFilter) &&
        (q === "" || r.name.toLowerCase().includes(q)),
    );
  }, [allRecords, nameFilter, typeFilter]);
  /** The record `editingId` names, or null if it names none. */
  const editingRecord = shownRecords.find((r) => r.id === editingId) ?? null;
  /** Whether either filter is narrowing the list — what makes "the filtered
   * records" a set the user chose rather than the whole zone. */
  const filtered = nameFilter.trim() !== "" || typeFilter !== "";

  /** One form at a time — see `addOpen`'s comment.
   *
   * useCallback because the keyboard listener below names it: setState
   * functions are stable, so this is too, and the listener is installed once
   * rather than torn down and re-added on every render. */
  const openAdd = useCallback(() => {
    setEditingId(null);
    setAddOpen(true);
    setAddCue((c) => c + 1);
  }, []);

  function openEdit(target: ZoneRecord) {
    setAddOpen(false);
    setEditingId(target.id);
  }

  /** The `n` shortcut's gate, asked before the branch below that would make
   * it unreachable from an effect. Same rule as `recordsReadOnly`. */
  const readOnly = recordsAreReadOnly(zone.data?.type, sharedReadOnly);

  /**
   * The three keys the record grid is worth having: `/` to filter, `n` to add, Esc
   * to close whatever is open.
   */
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        tab !== "records" ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        document.querySelector("[role=dialog],[role=alertdialog],[role=menu]")
      )
        return;

      if (event.key === "Escape") {
        setAddOpen(false);
        setEditingId(null);
        return;
      }

      const target = event.target as HTMLElement | null;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target?.isContentEditable === true
      ) {
        return;
      }
      if (event.key === "/" && filterRef.current) {
        event.preventDefault();
        filterRef.current.focus();
        return;
      }
      if (event.key === "n" && !readOnly) {
        event.preventDefault();
        openAdd();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openAdd, readOnly, tab]);

  /** Either filter changing closes an in-progress edit, discarding it. */
  function onFiltersTouched() {
    setEditingId(null);
  }

  /** Retune the filtered set to one TTL. */
  function onConfirmTTL(value: string) {
    setRecordsTTL.mutate(
      { zoneId, ids: shownRecords.map((r) => r.id), ttl: Number(value) },
      {
        onSuccess: () => {
          toast.success(
            `TTL set on ${shownRecords.length} ${shownRecords.length === 1 ? "record" : "records"}`,
          );
          setTTLOpen(false);
        },
        onError: (err) =>
          toast.error(err instanceof ApiError ? err.message : "Couldn't set the TTL"),
      },
    );
  }

  function onConfirmDeleteZone() {
    if (!zone.data) return;
    const target = zone.data;
    deleteZone.mutate(target.id, {
      onSuccess: () => {
        toast.success("Zone deleted");
        navigate("/zones");
      },
      onError: () => {
        toast.error(`Couldn't delete ${target.name}`);
        setDeleteZoneOpen(false);
      },
    });
  }

  function onToggleEnabled() {
    if (!zone.data) return;
    const target = zone.data;
    updateZone.mutate(
      { id: target.id, enabled: !target.enabled },
      {
        onSuccess: () => toast.success(target.enabled ? "Zone disabled" : "Zone enabled"),
        onError: () =>
          toast.error(`Couldn't ${target.enabled ? "disable" : "enable"} ${target.name}`),
      },
    );
  }

  function onConfirmDeleteRecord() {
    if (!deleteRecordTarget) return;
    const target = deleteRecordTarget;
    deleteRecord.mutate(
      { zoneId, id: target.id },
      {
        onSuccess: () => {
          toast.success("Record deleted");
          if (editingId === target.id) setEditingId(null);
          setDeleteRecordTarget(null);
        },
        onError: (err) => {
          // Already gone — deleted from somewhere else.
          if (err instanceof ApiError && err.status === 404) {
            toast.error("That record no longer exists");
            if (editingId === target.id) setEditingId(null);
            setDeleteRecordTarget(null);
            return;
          }
          toast.error(`Couldn't delete ${target.name}`);
        },
      },
    );
  }

  if (zone.isPending) {
    return (
      <div className="flex flex-col gap-2 p-4" aria-hidden="true">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-8 w-full" />
        ))}
      </div>
    );
  }

  if (zone.data === undefined) {
    // A 404 is a zone that was deleted — from another tab, or by another
    // admin — rather than a page that failed to load, and "try refreshing"
    // is advice that cannot work: the refresh 404s again. The way out is
    // the list, so that is what this offers.
    const deleted = zone.error instanceof ApiError && zone.error.status === 404;
    return (
      <div className="p-4">
        <Alert variant="destructive">
          <TriangleAlert />
          <AlertTitle>
            {deleted ? "This zone no longer exists" : "Couldn't load this zone"}
          </AlertTitle>
          <AlertDescription>
            <div className="flex flex-wrap items-center gap-4">
              <Link to="/zones" className="underline underline-offset-2">
                Back to zones
              </Link>
              {!deleted && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={zone.isFetching}
                  onClick={() => void zone.refetch()}
                >
                  Try again
                </Button>
              )}
            </div>
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  const z = zone.data;
  // The RFC 6303 zones seeded at migration (localhost, the reverse-mapping
  // arpa zones, …) — the server 409s every write to one ("built-in zones
  // cannot be changed"), so every control that would produce that 409 is
  // omitted here rather than left to fail on click.
  const isInternal = z.type === "internal";
  /** A secondary's records are its primary's. */
  const isSecondary = z.type === "secondary";
  const isForwarder = z.type === "forwarder";
  const isStub = z.type === "stub";
  const isRouting = isForwarder || isStub;
  const recordsReadOnly = readOnly;
  const canAdd = !readOnly && tab === "records" && !addOpen;
  const addButton = canAdd && (
    <Button
      type="button"
      className="h-11 shrink-0 gap-2 px-3 text-sm max-[360px]:px-2 max-[360px]:[&>svg]:hidden sm:h-10 sm:px-4"
      onClick={openAdd}
    >
      <Plus />
      Add record
    </Button>
  );
  const refresh = (isSecondary || isStub) && (
    <Button
      type="button"
      onClick={onRefreshNow}
      disabled={viewer || refreshZone.isPending}
      className="h-10 shrink-0"
    >
      <RotateCw />
      {refreshZone.isPending ? (isStub ? "Fetching…" : "Transferring…") : "Refresh now"}
    </Button>
  );
  const status = !z.enabled ? "Disabled" : isServing(z) ? "Enabled" : "Not answering";

  let body: ReactNode;
  if (records.isPending) {
    body = (
      <div className="flex flex-col gap-2 p-4" aria-hidden="true">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-8 w-full" />
        ))}
      </div>
    );
  } else if (records.data === undefined) {
    body = (
      <div className="p-4">
        <Alert variant="destructive">
          <TriangleAlert />
          <AlertTitle>Couldn&apos;t load records</AlertTitle>
          <AlertDescription>Try refreshing the page.</AlertDescription>
        </Alert>
      </div>
    );
  } else if (shownRecords.length === 0) {
    // An empty secondary is not an invitation to add a record — it cannot
    // hold one — it is a zone whose first transfer has not landed, which is
    // the same fact the transfer band above states in more detail.
    const emptyMessage = isSecondary
      ? "Nothing transferred yet."
      : isStub
        ? // Present tense only while it is true. A stub with a recorded
          // failure is not fetching, it has failed — and the primaries row
          // above already carries that error with its date, so this line says
          // the one thing left: there is no set.
          lastTransferError(z)
          ? "No NS set yet."
          : `Fetching the NS set from ${z.primaries}`
        : // Not "add one above": the add band is closed until Add record
          // opens it, so there is nothing above to point at.
          "No records yet.";
    body = (
      <p className="p-6 text-center text-sm text-muted-foreground">
        {allRecords.length === 0 ? emptyMessage : "No records match this filter."}
      </p>
    );
  } else {
    body = shownRecords.map((record) => {
      const selected = !recordsReadOnly && record.id === editingRecord?.id;
      return (
        <div key={record.id}>
          <RecordRow
            phone={phone}
            record={record}
            selected={selected && !phone}
            readOnly={recordsReadOnly}
            actionsInert={editingRecord !== null}
            onEdit={() => openEdit(record)}
            onDelete={() => setDeleteRecordTarget(record)}
          />
          {selected && (
            <RecordFormRow
              zoneId={z.id}
              apex={z.name}
              editing={record}
              onDelete={() => setDeleteRecordTarget(record)}
              onDone={() => setEditingId(null)}
            />
          )}
        </div>
      );
    });
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-h-[72px] shrink-0 items-center gap-1 px-1.5 sm:min-h-[76px] sm:gap-3 sm:px-6">
        <Link
          to="/zones"
          className="flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-3 text-sm font-medium text-primary"
        >
          {phone ? <ArrowLeft aria-hidden size={21} /> : null}
          <span className="max-sm:sr-only">Zones</span>
          <ChevronRight aria-hidden size={16} className="hidden text-muted-foreground sm:block" />
        </Link>
        <div className="min-w-0 sm:flex sm:items-center sm:gap-3">
          <h1 title={z.name} className="truncate text-xl font-bold tracking-tight sm:text-[22px]">
            {z.name}
          </h1>
          <div className="flex shrink-0 items-center gap-3 text-[13px] sm:text-sm">
            <span className="capitalize text-muted-foreground">{z.type}</span>
            <span
              className={cn(
                "flex items-center gap-1.5 font-medium",
                !z.enabled && "text-muted-foreground",
                status === "Not answering" && "text-destructive-foreground",
              )}
            >
              {status === "Not answering" ? (
                <TriangleAlert size={14} />
              ) : (
                <span
                  aria-hidden
                  className={cn("size-[7px]", z.enabled ? "bg-success" : "bg-muted-foreground")}
                />
              )}
              {status}
            </span>
          </div>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {!phone && addButton}
          {!phone && refresh}
          <ZoneActions zone={z}>
            {!isInternal && (
              <>
                <DropdownMenuItem
                  onClick={onToggleEnabled}
                  disabled={updateZone.isPending || sharedReadOnly}
                >
                  {z.enabled ? "Disable zone" : "Enable zone"}
                </DropdownMenuItem>
                <DropdownMenuItem
                  variant="destructive"
                  disabled={sharedReadOnly}
                  onClick={() => setDeleteZoneOpen(true)}
                >
                  Delete zone
                </DropdownMenuItem>
              </>
            )}
          </ZoneActions>
        </div>
      </div>
      {(hasSettings || hasTransfers) && (
        <nav aria-label="Zone sections" className="flex h-[46px] shrink-0 border-b bg-card sm:px-3">
          {[
            "records",
            ...(hasSettings ? ["settings"] : []),
            ...(hasTransfers ? ["transfers"] : []),
          ].map((name) => (
            <button
              type="button"
              key={name}
              aria-pressed={name === tab}
              onClick={() => {
                if (tab !== name) selectTab(name);
              }}
              className={cn(
                "flex flex-1 items-center justify-center gap-1.5 border-b-2 text-sm font-medium capitalize sm:w-[118px] sm:flex-none",
                tab === name
                  ? "border-primary font-bold text-primary"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {name[0].toUpperCase() + name.slice(1)}
              {name === "transfers" && behind > 0 && (
                <span title={notification} className="sm:hidden">
                  <span className="sr-only">{notification}</span>
                  <TriangleAlert size={15} className="text-warning-foreground" />
                </span>
              )}
            </button>
          ))}
        </nav>
      )}
      <div key={tab} className="min-h-0 flex-1 overflow-y-auto">
        {(sharedReadOnly || isInternal || isSecondary || isStub) && (
          <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2 text-sm text-muted-foreground sm:px-6">
            {(isInternal || isSecondary || isStub) && (
              <span className="flex items-center gap-2">
                <Lock size={14} />
                {isInternal ? "Built-in" : isSecondary ? "Pulled" : "Fetched"} · Read-only
              </span>
            )}
            {sharedReadOnly && <ManagedNotice />}
            {phone && <div className="ml-auto">{refresh}</div>}
          </div>
        )}
        {tab === "settings" ? (
          <SoaBand zone={z} />
        ) : tab === "transfers" ? (
          <>
            <AllowTransferBand zone={z} />
            <NotifyBand zone={z} notifies={notifies} />
          </>
        ) : (
          <>
            {isSecondary && <TransferBand zone={z} asOf={zone.dataUpdatedAt} />}
            {(isRouting || isSecondary) && <UpstreamRow zone={z} />}
            {isForwarder && <ForwarderConsequence zone={z} />}
            {behind > 0 && (
              <div className="hidden h-11 items-center gap-2 border-b bg-card px-6 text-[13px] sm:flex">
                <TriangleAlert size={15} className="text-warning-foreground" />
                {notification}
                <button
                  type="button"
                  className="ml-auto h-10 font-medium text-primary"
                  onClick={() => selectTab("transfers")}
                >
                  Review
                </button>
              </div>
            )}
            {!isRouting && (
              <div className="flex min-h-16 flex-wrap items-center gap-2 px-4 py-2 sm:min-h-[62px] sm:gap-3 sm:px-6">
                <ZoneFilters
                  filters={filters}
                  record
                  inputRef={filterRef}
                  onChange={onFiltersTouched}
                />
                {phone && addButton}
                <span data-testid="record-shortcuts" className="sr-only">
                  <Kbd>/</Kbd> filter{" "}
                  {!recordsReadOnly && (
                    <>
                      <Kbd>n</Kbd> add record
                    </>
                  )}
                </span>
                <span className="text-[13px] text-muted-foreground max-sm:sr-only">
                  {shownRecords.length} {shownRecords.length === 1 ? "record" : "records"}
                </span>
                {!recordsReadOnly && filtered && shownRecords.length > 0 && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="max-sm:w-full"
                    onClick={() => setTTLOpen(true)}
                  >
                    Set TTL for {shownRecords.length} filtered{" "}
                    {shownRecords.length === 1 ? "record" : "records"}
                  </Button>
                )}
              </div>
            )}
            {!isForwarder && (
              <>
                {records.isError && records.data !== undefined && (
                  <StaleDataAlert
                    what="records"
                    onRetry={() => void records.refetch()}
                    isRetrying={records.isFetching}
                  />
                )}
                {(!addOpen || recordsReadOnly) && (
                  <div
                    className={cn(
                      GRID,
                      "hidden min-h-9 border-b bg-card text-[13px] text-muted-foreground sm:grid",
                    )}
                  >
                    <span>Name</span>
                    <span>Type</span>
                    <span>Value</span>
                    <span>TTL (seconds)</span>
                  </div>
                )}
                {!recordsReadOnly && addOpen && (
                  <RecordFormRow
                    key={addCue}
                    zoneId={z.id}
                    apex={z.name}
                    editing={null}
                    onDone={() => setAddOpen(false)}
                  />
                )}
                <div data-testid="zone-record-list">{body}</div>
              </>
            )}
          </>
        )}
      </div>
      <RenameDialog
        fullScreenOnPhone
        targetId={ttlOpen ? z.id : null}
        title="Set TTL"
        description={`Every one of the ${shownRecords.length} records this filter shows gets this TTL. Records outside the filter keep theirs.`}
        label="TTL (seconds)"
        initialName=""
        placeholder="300"
        schema={bulkTTLSchema}
        submitLabel="Set TTL"
        pendingLabel="Saving…"
        isPending={setRecordsTTL.isPending}
        onSubmit={onConfirmTTL}
        onClose={() => setTTLOpen(false)}
      />

      <AlertDialog open={deleteZoneOpen} onOpenChange={setDeleteZoneOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this zone?</AlertDialogTitle>
            <AlertDialogDescription>
              <span className="font-medium text-foreground">{z.name}</span> and its records will
              stop being served immediately.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-solid-foreground hover:bg-destructive/90"
              onClick={onConfirmDeleteZone}
              disabled={deleteZone.isPending}
            >
              {deleteZone.isPending ? "Deleting…" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={deleteRecordTarget !== null}
        onOpenChange={(open) => !open && setDeleteRecordTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this record?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteRecordTarget && (
                <>
                  <code className="font-mono break-all text-foreground">
                    {deleteRecordTarget.name} {deleteRecordTarget.type}
                  </code>{" "}
                  will stop being served.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-solid-foreground hover:bg-destructive/90"
              onClick={onConfirmDeleteRecord}
              disabled={deleteRecord.isPending}
            >
              {deleteRecord.isPending ? "Deleting…" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
