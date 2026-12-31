import { Fragment, useId, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { ArrowRight, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import {
  useFieldArray,
  useForm,
  useFormContext,
  useWatch,
  type FieldErrors,
  type UseFormReturn,
  Controller,
  FormProvider,
} from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Field, FieldLabel, FieldError } from "@/components/ui/field";
import { controlProps } from "@/lib/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { ApiError } from "../../api/client";
import type { DHCPClass, DHCPScope, DHCPStatus } from "../../api/types";
import {
  useApplyDHCP,
  useClasses,
  useCreateScope,
  useDeleteScope,
  useDHCPStatus,
  useReservations,
  useScopes,
  useUpdateScope,
  type ScopeInput,
} from "../../hooks/use-dhcp";
import { useManagedBy, useSharedReadOnly } from "../../hooks/use-sync";
import { StaleDataAlert } from "../../components/stale-data-alert";
import { ConfirmDestructiveDialog } from "../dialogs";
import { requiredText } from "../../lib/schemas";
import { DHCP_RESERVATIONS_PATH } from "../../lib/nav";
import { parseIPv4 } from "../../lib/acl";
import { PHONE, useMediaQuery } from "../../hooks/use-media-query";
import {
  clientOptionsShape,
  clientOptionsToForm,
  clientOptionsToInput,
  ClientOptionSections,
  halfFilled,
  isBlankRow,
  type ClientOptionFields,
} from "./client-options";
import {
  MiniTable,
  useRowErrorIds,
  Editor,
  Section,
  EditorUnavailable,
  useEditorExit,
  useEditorRoute,
} from "./editor";
import { action, address, columns, row, ListBody, ListHeader, PhoneRow, RowActions } from "./ui";

/** A replica outside an HA pair runs its own Kea instance, but the network may still have a pair. */
export function engineLine(status: DHCPStatus | undefined, isReplica: boolean) {
  if (!status?.enabled) return null;
  if (status.engine === "unreachable" || status.engine === "config rejected") {
    const rejected = status.engine === "config rejected";
    return {
      title: rejected ? "Kea rejected the configuration" : "Kea is unreachable",
      detail: status.message,
      rejected,
      warning: true,
    };
  }
  const ha = status.ha;
  const title = ["Kea", status.engine_version, status.engine === "ok" ? "online" : "status unknown"]
    .filter(Boolean)
    .join(" ");
  const detail = ha
    ? ha.mode + (ha.peer ? " with " + ha.peer : "") + " · " + ha.local_state
    : isReplica
      ? "Outside the HA pair"
      : "Standalone";
  return { title, detail, rejected: false, warning: status.engine !== "ok" };
}

function EngineStatusLine({
  status,
  scopes,
  managed,
  onEdit,
}: {
  status?: DHCPStatus;
  scopes: DHCPScope[];
  managed: boolean;
  onEdit: (id: number) => void;
}) {
  const apply = useApplyDHCP();
  const replica = !!useManagedBy();
  const line = engineLine(status, replica);
  if (!line || !status) return null;
  if (!line.warning)
    return (
      <output className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
        <span className="flex items-center gap-2 font-medium">
          <span className="size-2 bg-success" />
          {line.title}
        </span>
        <span className="text-muted-foreground">{line.detail}</span>
      </output>
    );
  const subnets = status.message?.match(/(?:\d{1,3}\.){3}\d{1,3}\/\d{1,2}\b/g);
  const matches = scopes.filter((s) => subnets?.includes(s.cidr));
  return (
    <div
      role="alert"
      className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-2 text-sm max-sm:justify-between"
    >
      <div className="flex min-w-0 items-start gap-2 wrap-anywhere">
        <TriangleAlert size={18} className="shrink-0 text-warning" />
        <div>
          <p className="font-semibold text-destructive-foreground">{line.title}</p>
          <p>{line.detail}</p>
        </div>
      </div>
      {line.rejected && (
        <>
          {matches.length === 1 && !managed && (
            <button className={action} onClick={() => onEdit(matches[0].id)}>
              Review {matches[0].name} <ArrowRight size={16} />
            </button>
          )}
          <Button
            variant="outline"
            disabled={managed || apply.isPending}
            onClick={() =>
              apply.mutate(undefined, {
                onError: (err) =>
                  toast.error(err instanceof ApiError ? err.message : "Couldn't apply"),
              })
            }
          >
            {apply.isPending ? "Applying…" : "Apply again"}
          </Button>
        </>
      )}
    </div>
  );
}

// --- the scope form --------------------------------------------------------

/** Every field is a string: these are `<input>` values, and a number field
 * that is briefly empty while being retyped has to survive the round trip
 * through the form state. Conversion happens once, in `toInput` below. */
interface ScopeFormValues extends ClientOptionFields {
  name: string;
  cidr: string;
  pools: PoolRow[];
  gateway: string;
  domain: string;
  lease_seconds: string;
  dns_servers: string;
  enabled: boolean;
  /** The switch is "Ignore client identifier", which is this field's
   * opposite — see the control's comment. */
  match_client_id: boolean;
  reservations_only: boolean;
}

/** One row of the Pools table. `class_id` is the select's value: "0" is
 * any client. */
interface PoolRow {
  start: string;
  end: string;
  class_id: string;
}

function v4(s: string): number | null {
  const b = parseIPv4(s.trim());
  return b && ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
}

/** `a.b.c.d/n` as its first and last address, or null. */
function v4Range(cidr: string): [number, number] | null {
  const [addr, len, extra] = cidr.trim().split("/");
  const base = v4(addr);
  if (base === null || extra !== undefined || !/^\d{1,2}$/.test(len ?? "") || Number(len) > 32) {
    return null;
  }
  const size = 2 ** (32 - Number(len));
  const first = base - (base % size);
  return [first, first + size - 1];
}

export function poolRowErrors(
  rows: readonly PoolRow[],
  cidr: string,
  classes: ReadonlySet<number> | undefined,
  names: ReadonlyMap<number, string>,
): (string | undefined)[] {
  const subnet = v4Range(cidr);
  const ranges: ([number, number] | null)[] = [];
  return rows.map((row, i) => {
    if (isBlankRow(row.start, row.end)) return undefined;
    const start = v4(row.start);
    const end = v4(row.end);
    const both = start !== null && end !== null;
    ranges[i] = both && start <= end ? [start, end] : null;
    if (subnet) {
      const outside = (a: number | null) => a !== null && (a < subnet[0] || a > subnet[1]);
      if (outside(start) || outside(end)) return `Not in subnet ${cidr.trim()}`;
    }
    if (both && start > end) return "Start is after end";
    const mine = ranges[i];
    if (mine) {
      for (let j = 0; j < i; j++) {
        const other = ranges[j];
        if (other && mine[0] <= other[1] && other[0] <= mine[1]) {
          const next = other[1] + 1;
          if (
            mine[0] >= other[0] &&
            next <= mine[1] &&
            !ranges.slice(0, i).some((range) => range && range[0] <= next && range[1] >= next)
          ) {
            const address = [24, 16, 8, 0].map((shift) => (next >>> shift) & 255).join(".");
            return "Overlaps pool " + (j + 1) + ". Start at " + address + " or later.";
          }
          return (
            "Overlaps pool " +
            (j + 1) +
            " (" +
            rows[j].start.trim() +
            " – " +
            rows[j].end.trim() +
            ")."
          );
        }
      }
    }
    const id = Number(row.class_id);
    if (id !== 0 && classes !== undefined && !classes.has(id)) {
      return `Unknown class ${names.get(id) ?? id}`;
    }
    return undefined;
  });
}

/**
 * Client-side validation: a name, a subnet, and the pool rows — the board draws
 * their four states live, so they are checked here too (see poolRowErrors).
 */
function scopeFormSchema(
  classes: ReadonlySet<number> | undefined,
  names: ReadonlyMap<number, string>,
) {
  return z
    .object({
      name: requiredText("Name is required"),
      cidr: requiredText("Subnet is required"),
      pools: z
        .array(z.object({ start: z.string(), end: z.string(), class_id: z.string() }))
        .superRefine((rows, ctx) => {
          rows.forEach((row, index) => {
            if (isBlankRow(row.start, row.end)) return;
            if (row.start.trim() === "") halfFilled(ctx, index, "start", "the start");
            if (row.end.trim() === "") halfFilled(ctx, index, "end", "the end");
          });
        }),
      gateway: z.string(),
      domain: z.string(),
      lease_seconds: z
        .string()
        .refine(
          (v) => v.trim() === "" || /^\d+$/.test(v.trim()),
          "Lease time must be a whole number",
        ),
      dns_servers: z.string(),
      enabled: z.boolean(),
      ...clientOptionsShape,
      match_client_id: z.boolean(),
      reservations_only: z.boolean(),
    })
    .superRefine((v, ctx) => {
      if (!v.reservations_only && v.pools.every((p) => isBlankRow(p.start, p.end))) {
        ctx.addIssue({ code: "custom", path: ["pools"], message: "Add a pool" });
      }
      poolRowErrors(v.pools, v.cidr, classes, names).forEach((message, index) => {
        if (message !== undefined) {
          ctx.addIssue({ code: "custom", path: ["pools", index, "start"], message });
        }
      });
    });
}

function toFormValues(scope: DHCPScope | null): ScopeFormValues {
  return {
    name: scope?.name ?? "",
    cidr: scope?.cidr ?? "",
    // A new scope starts with one empty row, so the placeholders show
    // where the range goes.
    pools: scope
      ? scope.pools.map((p) => ({ start: p.start, end: p.end, class_id: String(p.class_id) }))
      : [{ start: "", end: "", class_id: "0" }],
    gateway: scope?.gateway ?? "",
    domain: scope?.domain ?? "",
    // 0 is "use the dhcp.lease_seconds setting", which is what an empty
    // box means — printing the sentinel would make it look chosen.
    lease_seconds: scope?.lease_seconds ? String(scope.lease_seconds) : "",
    dns_servers: scope?.dns_servers ?? "",
    enabled: scope?.enabled ?? true,
    ...clientOptionsToForm(scope),
    match_client_id: scope?.match_client_id ?? true,
    reservations_only: scope?.reservations_only ?? false,
  };
}

/** The request body. */
function toInput(values: ScopeFormValues): ScopeInput {
  return {
    name: values.name.trim(),
    cidr: values.cidr.trim(),
    // Blank rows are dropped like the other tables'; poolIndexes maps the
    // server's `pools[i]` back to the row it came from.
    pools: values.pools
      .filter((p) => !isBlankRow(p.start, p.end))
      .map((p) => ({ start: p.start.trim(), end: p.end.trim(), class_id: Number(p.class_id) })),
    gateway: values.gateway.trim(),
    domain: values.domain.trim(),
    lease_seconds: Number(values.lease_seconds.trim() || 0),
    enabled: values.enabled,
    dns_servers: values.dns_servers.trim(),
    ...clientOptionsToInput(values),
    match_client_id: values.match_client_id,
    reservations_only: values.reservations_only,
  };
}

/** The form row each sent pool came from: `pools[i]` in a refusal is the
 * i-th non-blank row. */
function poolIndexes(values: ScopeFormValues): number[] {
  return values.pools.flatMap((p, i) => (isBlankRow(p.start, p.end) ? [] : [i]));
}

/** A labelled switch, in the one shape the form uses for all three. */
function SwitchRow({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  const id = useId();
  const {
    formState: { disabled },
  } = useFormContext();
  return (
    <span className="flex min-h-11 items-center gap-2 max-sm:flex-row-reverse max-sm:justify-between">
      <Switch
        disabled={disabled}
        checked={checked}
        onCheckedChange={onChange}
        aria-labelledby={id}
      />
      <span id={id} className="text-sm font-medium">
        {label}
      </span>
    </span>
  );
}

/** The phone layout splits pools into a separate tab. */
const TAB_NETWORK = "basics";
const TAB_OPTIONS = "options";

/** Switch to Client options when validation fails on that tab. */
const OPTIONS_TAB_FIELDS = new Set<string>([
  "domain_search",
  "ntp_servers",
  "static_routes",
  "options",
  "next_server",
  "server_hostname",
  "boot_file",
  "match_client_id",
  "reservations_only",
]);

/** The tab a refusal is on, or null when everything the form disliked is
 * already in view. */
function tabForErrors(fields: readonly string[]): string | null {
  if (fields.length === 0) return null;
  if (fields.every((name) => OPTIONS_TAB_FIELDS.has(name))) return TAB_OPTIONS;
  return TAB_NETWORK;
}

/**
 * The scope editor's Client options tab: the shared sections, then the two
 * behaviour switches only a scope has.
 */
function ScopeOptions({ form }: { form: UseFormReturn<ScopeFormValues> }) {
  return (
    <div className="flex flex-col">
      <ClientOptionSections />

      <Section head="Behaviour" compact>
        <div className="flex flex-col gap-2 max-sm:divide-y sm:flex-row sm:flex-wrap sm:items-center sm:gap-6">
          {/* Labelled for what switching it *on* does, which is the opposite
              of the stored column: `match_client_id` false is what cloned
              VMs sharing a client id need, and "Match client identifier ·
              off" is a double negative on screen. */}
          <Controller
            control={form.control}
            name="match_client_id"
            render={({ field }) => (
              <SwitchRow
                label="Ignore client identifier"
                checked={!field.value}
                onChange={(next) => field.onChange(!next)}
              />
            )}
          />
          <Controller
            control={form.control}
            name="reservations_only"
            render={({ field }) => (
              <SwitchRow
                label="Reservations only"
                checked={field.value}
                onChange={field.onChange}
              />
            )}
          />
        </div>
      </Section>
    </div>
  );
}

/** The Pools table on the Network tab. */
function PoolsTable({
  form,
  errors: live,
  classes,
  names,
}: {
  form: UseFormReturn<ScopeFormValues>;
  errors: (string | undefined)[];
  classes: DHCPClass[] | undefined;
  names: ReadonlyMap<number, string>;
}) {
  const pools = useFieldArray({ control: form.control, name: "pools" });
  const errors = form.formState.errors.pools;
  const tableError = errors?.message ?? errors?.root?.message;
  const rowError = (index: number) =>
    live[index] ?? errors?.[index]?.start?.message ?? errors?.[index]?.end?.message;
  const { errorId, describedBy } = useRowErrorIds(rowError);

  return (
    <div className="flex min-w-0 flex-col gap-1 sm:col-span-2">
      <MiniTable
        columns={["Start address", "End address", "Client class"]}
        template="sm:grid-cols-[1fr_1fr_1fr_44px]"
        noun="pool"
        rowError={rowError}
        errorId={errorId}
        rows={pools.fields.map((row, index) => (
          <Fragment key={row.id}>
            <Controller
              control={form.control}
              name={`pools.${index}.start`}
              render={({ field, fieldState }) => (
                <Input
                  {...field}
                  placeholder="10.0.0.100"
                  autoComplete="off"
                  aria-label={`Pool ${index + 1} start`}
                  aria-invalid={live[index] !== undefined || fieldState.error !== undefined}
                  aria-describedby={describedBy(index)}
                  className="font-mono"
                />
              )}
            />
            <Controller
              control={form.control}
              name={`pools.${index}.end`}
              render={({ field, fieldState }) => (
                <Input
                  {...field}
                  placeholder="10.0.0.199"
                  autoComplete="off"
                  aria-label={`Pool ${index + 1} end`}
                  aria-invalid={live[index] !== undefined || fieldState.error !== undefined}
                  aria-describedby={describedBy(index)}
                  className="font-mono"
                />
              )}
            />
            <Controller
              control={form.control}
              name={`pools.${index}.class_id`}
              render={({ field }) => {
                const id = Number(field.value);
                const listed = id === 0 || (classes ?? []).some((c) => c.id === id);
                return (
                  <NativeSelect
                    {...field}
                    size="sm"
                    aria-label={`Pool ${index + 1} class`}
                    aria-invalid={live[index]?.startsWith("Unknown class") === true}
                    aria-describedby={describedBy(index)}
                  >
                    <NativeSelectOption value="0">Any class</NativeSelectOption>
                    {(classes ?? []).map((c) => (
                      <NativeSelectOption key={c.id} value={String(c.id)}>
                        {c.name}
                      </NativeSelectOption>
                    ))}
                    {/* A class this row names that the list no longer has
                        (or has not loaded yet) still needs an option, or the
                        select would show "any" for it. */}
                    {!listed && (
                      <NativeSelectOption value={field.value}>
                        {names.get(id) ?? field.value}
                      </NativeSelectOption>
                    )}
                  </NativeSelect>
                );
              }}
            />
          </Fragment>
        ))}
        onRemove={(index) => pools.remove(index)}
        onAdd={() => pools.append({ start: "", end: "", class_id: "0" })}
        addLabel="Add pool"
      />
      {tableError !== undefined && (
        <p role="alert" className="text-sm text-destructive-foreground">
          {tableError}
        </p>
      )}
    </div>
  );
}

/**
 * Every class name this editor has seen, so a class deleted elsewhere while
 * it is open can still be named in its row's error.
 */
function useClassNames(classes: DHCPClass[] | undefined): ReadonlyMap<number, string> {
  const merge = (prev: ReadonlyMap<number, string>) =>
    new Map([...prev, ...(classes ?? []).map((c) => [c.id, c.name] as const)]);
  const [names, setNames] = useState(() => merge(new Map()));
  const [mergedFor, setMergedFor] = useState(classes);
  // Adjusting state while rendering, React's documented pattern for state
  // derived from a changing prop.
  if (classes !== mergedFor) {
    setMergedFor(classes);
    setNames(merge);
  }
  return names;
}

function ScopeEditor({
  scope,
  onCreated,
  onDelete,
  managed,
  onClose,
}: {
  scope: DHCPScope | null;
  onDelete: (exit: () => void) => void;
  managed: boolean;
  onCreated: (id: number) => void;
  onClose: () => void;
}) {
  const create = useCreateScope();
  const update = useUpdateScope();
  const classes = useClasses().data;
  const names = useClassNames(classes);
  const classIds = useMemo(() => classes && new Set(classes.map((c) => c.id)), [classes]);
  const schema = useMemo(() => scopeFormSchema(classIds, names), [classIds, names]);
  const form = useForm<ScopeFormValues>({
    resolver: zodResolver(schema),
    defaultValues: toFormValues(scope),
    disabled: managed,
  });
  const phone = useMediaQuery(PHONE);
  const { onSaved, prompt } = useEditorExit(form.formState.isDirty, onClose);
  const isPending = create.isPending || update.isPending;
  const [pools, cidr] = useWatch({ control: form.control, name: ["pools", "cidr"] });
  const poolErrors = poolRowErrors(pools, cidr, classIds, names);
  const poolsInvalid = poolErrors.some((e) => e !== undefined);
  // Controlled, because a refusal has to be able to change it: see tabForErrors.
  const [tab, setTab] = useState<string>(TAB_NETWORK);

  function onSubmit(values: ScopeFormValues) {
    const body = toInput(values);
    const sent = poolIndexes(values);
    const onError = (err: unknown) => {
      const match =
        err instanceof ApiError
          ? /^pools\[(\d+)\](?:.* overlaps pools\[(\d+)\])?/.exec(err.message)
          : null;
      const rows = (match ? [match[1], match[2]] : [])
        .filter((i) => i !== undefined)
        .map((i) => sent[Number(i)])
        .filter((row) => row !== undefined);
      if (err instanceof ApiError && rows.length > 0) {
        for (const row of rows) {
          form.setError(`pools.${row}.start`, { type: "server", message: err.message });
        }
        setTab(phone ? "pools" : TAB_NETWORK);
        return;
      }
      toast.error(err instanceof ApiError ? err.message : "Couldn't save the scope");
    };
    if (scope) {
      update.mutate({ id: scope.id, ...body }, { onSuccess: onSaved, onError });
      return;
    }
    create.mutate(body, {
      onSuccess: (created) => {
        onCreated(created.id);
        onSaved();
      },
      onError,
    });
  }

  /** A field the form refused is no use behind a tab nobody is looking at. */
  function onInvalid(errors: FieldErrors<ScopeFormValues>) {
    const next = tabForErrors(Object.keys(errors));
    if (next !== null) setTab(phone && Object.keys(errors)[0] === "pools" ? "pools" : next);
  }

  const network = (
    <Section
      head="Network"
      aside={
        <Controller
          control={form.control}
          name="enabled"
          render={({ field }) => (
            <SwitchRow label="Enabled" checked={field.value} onChange={field.onChange} />
          )}
        />
      }
    >
      <div className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
        {(
          [
            ["name", "Name", "Office"],
            ["cidr", "Subnet (CIDR)", "192.168.151.0/24"],
            ["gateway", "Gateway", "192.168.151.1"],
            ["lease_seconds", "Lease time (seconds)", "Default"],
            ["domain", "DNS suffix", "office.lan"],
            ["dns_servers", "DNS servers", "Automatic"],
          ] as const
        ).map(([key, label, placeholder]) => (
          <Controller
            key={key}
            control={form.control}
            name={key}
            render={({ field, fieldState }) => (
              <Field data-invalid={fieldState.invalid} className="min-w-0 gap-1">
                <FieldLabel htmlFor={field.name} className="text-sm font-medium">
                  {label}
                </FieldLabel>
                <Input
                  {...field}
                  {...controlProps(field.name, fieldState)}
                  placeholder={placeholder}
                  autoComplete="off"
                  inputMode={key === "lease_seconds" ? "numeric" : undefined}
                  className={cn(
                    key !== "name" && key !== "domain" && "font-mono placeholder:font-sans",
                  )}
                />
                {fieldState.error && (
                  <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
                )}
              </Field>
            )}
          />
        ))}
      </div>
    </Section>
  );
  const poolsTable = <PoolsTable form={form} errors={poolErrors} classes={classes} names={names} />;
  const ranges = phone ? (
    <div className="pb-4">
      <div className="flex min-h-13.5 items-center justify-between gap-2 border-b">
        <span className="text-muted-foreground">Subnet</span>
        <span className="font-mono wrap-anywhere">{cidr || "Set on Network"}</span>
      </div>
      {poolsTable}
    </div>
  ) : (
    <Section
      head="Address pools"
      aside={
        <p className="text-muted-foreground">
          A pool with a client class only serves devices in that class.
        </p>
      }
    >
      {poolsTable}
    </Section>
  );
  return (
    <FormProvider {...form}>
      <Editor
        noun="scope"
        name={scope?.name}
        summary={tab === TAB_OPTIONS && scope && scope.name + " · " + cidr}
        tab={!phone && tab === "pools" ? TAB_NETWORK : tab}
        onTab={setTab}
        onSubmit={form.handleSubmit(onSubmit, onInvalid)}
        pending={isPending}
        invalid={poolsInvalid}
        managed={managed}
        close={onClose}
        tabs={[
          {
            id: TAB_NETWORK,
            label: phone ? "Network" : "Network & pools",
            invalid: !phone && poolsInvalid,
            content: (
              <>
                {network}
                {!phone && ranges}
              </>
            ),
          },
          ...(phone
            ? [{ id: "pools", label: "Pools", invalid: poolsInvalid, content: ranges }]
            : []),
          { id: TAB_OPTIONS, label: "Client options", content: <ScopeOptions form={form} /> },
        ]}
        extra={
          scope && (
            <div className="flex flex-wrap items-center justify-between border-t py-4">
              <Link className={action} to={DHCP_RESERVATIONS_PATH + "?scope=" + scope.id}>
                Reservations <ArrowRight size={16} />
              </Link>
              {!managed && (
                <Button
                  type="button"
                  variant="ghost"
                  className="text-destructive-foreground"
                  disabled={isPending}
                  onClick={() => onDelete(onSaved)}
                >
                  Delete scope
                </Button>
              )}
            </div>
          )
        }
      />
      {prompt}
    </FormProvider>
  );
}

const GRID =
  "sm:grid-cols-[minmax(0,1fr)_128px_minmax(122px,1fr)_64px_102px] lg:grid-cols-[1fr_1.55fr_128px_150px_64px_102px] xl:grid-cols-[1.18fr_1.8fr_.9fr_1.1fr_1.05fr_76px_100px]";

function Usage({ usage }: { usage?: { pool_size: number; leased: number } }) {
  if (!usage || !usage.pool_size)
    return <span className="text-muted-foreground">{usage ? "No pool" : "Unknown"}</span>;
  const percent = (100 * usage.leased) / usage.pool_size;
  const warning = percent >= 90;
  return (
    <span className="grid w-full max-w-31 gap-2">
      <span className="sr-only">Leased</span>
      <span className="flex flex-wrap items-center gap-2 font-mono text-sm font-medium">
        <span>{usage.leased}</span>
        <span>/ {usage.pool_size}</span>
        {warning && (
          <TriangleAlert size={15} className="text-warning" aria-label="Pool nearly full" />
        )}
      </span>
      <span className="h-1 bg-border">
        <span
          style={{ width: Math.min(100, percent) + "%" }}
          className={cn("block h-full", warning ? "bg-warning" : "bg-primary")}
        />
      </span>
    </span>
  );
}

function ScopeRow({
  scope,
  usage,
  reservations,
  managed,
  isNew,
  onEdit,
  onDelete,
}: {
  scope: DHCPScope;
  usage: { pool_size: number; leased: number } | undefined;
  reservations: number | undefined;
  managed: boolean;
  /** Created by this session, and not yet superseded by another create. */
  isNew: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const update = useUpdateScope();
  const phone = useMediaQuery(PHONE);
  const label = (
    <span className="grid min-w-0 gap-1">
      <span className="text-base font-semibold">
        {scope.name} {isNew && <span className="text-sm text-success-foreground">New</span>}
      </span>
      <span className={cn(address, "text-xs text-muted-foreground")}>{scope.cidr}</span>
    </span>
  );
  if (phone)
    return (
      <PhoneRow onClick={onEdit}>
        <span className="flex items-center justify-between gap-3">
          {label}
          <span className="w-25 shrink-0">
            {scope.enabled ? (
              <Usage usage={usage} />
            ) : (
              <span className="text-muted-foreground">Disabled</span>
            )}
          </span>
        </span>
      </PhoneRow>
    );
  return (
    <div
      data-testid="scope-row"
      className={cn(row, GRID, "dhcp-scope min-h-19.5", isNew && "bg-card")}
    >
      {label}
      <div className="hidden lg:grid">
        {scope.pools.length ? (
          scope.pools.map((p) => (
            <span key={p.id} className={address}>
              {p.start} – {p.end}
            </span>
          ))
        ) : (
          <span className="text-muted-foreground">Reservations only</span>
        )}
      </div>
      <Usage usage={usage} />
      <div className="hidden xl:grid">
        <span className={address}>{scope.gateway || "—"}</span>
        <span className="text-xs text-muted-foreground">{scope.domain || "—"}</span>
      </div>
      <Link className={action} to={DHCP_RESERVATIONS_PATH + "?scope=" + scope.id}>
        {reservations === undefined
          ? "Reservations"
          : reservations === 0 && !managed
            ? "Add reservation"
            : reservations + " reservation" + (reservations === 1 ? "" : "s")}
        <ArrowRight size={15} className="shrink-0" />
      </Link>
      <Switch
        aria-label={scope.name + " enabled"}
        checked={scope.enabled}
        disabled={managed || update.isPending}
        onCheckedChange={(enabled) =>
          update.mutate(
            { id: scope.id, enabled },
            {
              onError: (err) =>
                toast.error(err instanceof ApiError ? err.message : "Couldn't save the scope"),
            },
          )
        }
      />
      <RowActions name={scope.name} disabled={managed} onEdit={onEdit} onDelete={onDelete} />
    </div>
  );
}

export function DHCPScopes() {
  const scopes = useScopes();
  const status = useDHCPStatus();
  const managed = useSharedReadOnly();
  const reservations = useReservationCounts();
  const deleteScope = useDeleteScope();
  const [deletion, setDeletion] = useState<{ item: DHCPScope; exit?: () => void } | null>(null);
  const deleteTarget = deletion?.item;
  const [createdId, setCreatedId] = useState<number | null>(null);
  const { edit, open, close } = useEditorRoute();
  const rows = scopes.data ?? [];
  const usage = new Map(status.data?.scopes.map((s) => [s.id, s]));
  const target = rows.find((scope) => String(scope.id) === edit);
  let content: ReactNode;
  if (edit !== null) {
    content =
      target || (!managed && edit === "new") ? (
        <ScopeEditor
          key={edit}
          scope={target ?? null}
          managed={managed}
          onCreated={setCreatedId}
          onClose={close}
          onDelete={(exit) => target && setDeletion({ item: target, exit })}
        />
      ) : (
        <EditorUnavailable pending={scopes.isPending} close={close} />
      );
  } else {
    content = (
      <>
        <ListHeader managed={managed} create={{ label: "New scope", onClick: () => open("new") }}>
          <EngineStatusLine status={status.data} managed={managed} scopes={rows} onEdit={open} />
        </ListHeader>
        {status.isError && (
          <StaleDataAlert
            what="engine status"
            onRetry={() => void status.refetch()}
            isRetrying={status.isFetching}
          />
        )}
        <ListBody query={scopes} noun="scopes" empty={!rows.length}>
          <div className={cn(columns, GRID)}>
            <span>Scope / Subnet</span>
            <span className="hidden lg:block">Address pools</span>
            <span>Leased</span>
            <span className="hidden xl:block">Gateway / Suffix</span>
            <span>Reservations</span>
            <span>Enabled</span>
          </div>
          <div className="sticky top-0 flex min-h-10 items-center justify-between border-b bg-background px-4 text-sm font-medium text-muted-foreground sm:hidden">
            <span>Scope / Subnet</span>
            <span className="w-[129px]">Leased</span>
          </div>
          {rows.map((scope) => (
            <ScopeRow
              key={scope.id}
              scope={scope}
              usage={usage.get(scope.id)}
              reservations={reservations && (reservations.get(scope.id) ?? 0)}
              managed={managed}
              isNew={createdId === scope.id}
              onEdit={() => open(scope.id)}
              onDelete={() => setDeletion({ item: scope })}
            />
          ))}
        </ListBody>
      </>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {content}

      <ConfirmDestructiveDialog
        confirmLabel="Delete scope"
        open={!!deleteTarget}
        onOpenChange={(open) => !open && setDeletion(null)}
        title="Delete this scope?"
        description={
          deleteTarget && (
            <>
              <span className="font-medium text-foreground">{deleteTarget.name}</span> and its
              reservations stop being handed out.
            </>
          )
        }
        disabled={managed}
        isPending={deleteScope.isPending}
        onConfirm={() =>
          deleteTarget &&
          deleteScope.mutate(deleteTarget.id, {
            onSuccess: () => {
              deletion?.exit?.();
              setDeletion(null);
            },
            onError: (err) =>
              toast.error(err instanceof ApiError ? err.message : "Couldn't delete the scope"),
          })
        }
      />
    </div>
  );
}

function useReservationCounts() {
  const { data } = useReservations();
  if (!data) return undefined;
  const counts = new Map<number, number>();
  for (const r of data) counts.set(r.scope_id, (counts.get(r.scope_id) ?? 0) + 1);
  return counts;
}
