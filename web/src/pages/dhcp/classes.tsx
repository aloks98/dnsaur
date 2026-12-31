import { Fragment, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { ArrowRight } from "lucide-react";
import { toast } from "sonner";
import {
  useFieldArray,
  useForm,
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
import { ApiError } from "../../api/client";
import type { DHCPClass, DHCPScope } from "../../api/types";
import {
  useClasses,
  useCreateClass,
  useDeleteClass,
  useScopes,
  useUpdateClass,
  type ClassInput,
} from "../../hooks/use-dhcp";
import { useSharedReadOnly } from "../../hooks/use-sync";

import { ConfirmDestructiveDialog } from "../dialogs";
import { requiredText } from "../../lib/schemas";
import {
  ClientOptionSections,
  clientOptionsShape,
  clientOptionsToForm,
  clientOptionsToInput,
  type ClientOptionFields,
} from "./client-options";

import { PHONE, useMediaQuery } from "../../hooks/use-media-query";
import { DHCP_BASE } from "../../lib/nav";
import {
  MiniTable,
  useRowErrorIds,
  Editor,
  Section,
  EditorUnavailable,
  useEditorExit,
  useEditorRoute,
} from "./editor";
import {
  action,
  address,
  columns,
  row,
  ListBody,
  ListHeader,
  PhoneRow,
  RowActions,
  useFilters,
} from "./ui";

type MatcherKind = "vendor" | "mac";

interface MatcherRow {
  kind: MatcherKind;
  value: string;
}

const PLACEHOLDER: Record<MatcherKind, string> = {
  vendor: "PXEClient:Arch:00007",
  mac: "a4:cf:12",
};

/** 1–6 whole octets, colon-separated: what the server takes as a prefix. */
const MAC_PREFIX = /^[0-9a-f]{2}(:[0-9a-f]{2}){0,5}$/i;

/**
 * What is wrong with each matcher row as typed, or undefined. A blank row is
 * not yet wrong, and a vendor prefix is the server's to refuse (its text
 * lands on the row): only the MAC grammar is checked here.
 */
export function matcherRowErrors(rows: readonly MatcherRow[]): (string | undefined)[] {
  return rows.map((row) => {
    const value = row.value.trim();
    if (value === "" || row.kind !== "mac" || MAC_PREFIX.test(value)) return undefined;
    return `Not a MAC prefix: ${value}`;
  });
}

/** A stored `kind:value`, split on the first colon — a mac value has more. */
function toRow(matcher: string): MatcherRow {
  const at = matcher.indexOf(":");
  const kind = matcher.slice(0, at);
  return { kind: kind === "mac" ? "mac" : "vendor", value: matcher.slice(at + 1) };
}

function toMatcher(row: MatcherRow): string {
  const value = row.value.trim();
  return `${row.kind}:${row.kind === "mac" ? value.toLowerCase() : value}`;
}

/**
 * The OPTIONS cell: the set fields in a fixed order, or "" when the class
 * sets nothing and inherits everything from the scope.
 */
export function classSummary(c: DHCPClass): string {
  const dns = c.dns_servers
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  const parts: string[] = [];
  if (dns.length > 0) parts.push(`DNS ${dns[0]}${dns.length > 1 ? ` +${dns.length - 1}` : ""}`);
  if (c.domain !== "") parts.push(`suffix ${c.domain}`);
  if (c.domain_search !== "") parts.push("search");
  if (c.ntp_servers !== "") parts.push("NTP");
  if (c.static_routes.length > 0) parts.push(`routes ${c.static_routes.length}`);
  if (c.next_server !== "" || c.server_hostname !== "" || c.boot_file !== "") parts.push("PXE");
  if (c.options.length > 0) parts.push(`opt ${c.options.length}`);
  return parts.join(" · ");
}

interface Usage {
  pools: number;
  scopes: string[];
}

/** How many pools name each class, and in which scopes, from the scope list. */
function classUsage(scopes: DHCPScope[] | undefined): Map<number, Usage> {
  const usage = new Map<number, Usage>();
  for (const scope of scopes ?? []) {
    for (const pool of scope.pools) {
      if (pool.class_id === 0) continue;
      const u = usage.get(pool.class_id) ?? { pools: 0, scopes: [] };
      u.pools++;
      if (!u.scopes.includes(scope.name)) u.scopes.push(scope.name);
      usage.set(pool.class_id, u);
    }
  }
  return usage;
}

function poolsLabel(n: number): string {
  return n === 1 ? "1 pool" : `${n} pools`;
}

// --- the class form ----------------------------------------------------------

interface ClassFormValues extends ClientOptionFields {
  name: string;
  matchers: MatcherRow[];
  dns_servers: string;
  domain: string;
}

const TAB_MATCHERS = "matchers";
const TAB_OPTIONS = "options";

const classFormSchema = z
  .object({
    name: requiredText("Name is required"),
    matchers: z.array(z.object({ kind: z.enum(["vendor", "mac"]), value: z.string() })),
    dns_servers: z.string(),
    domain: z.string(),
    ...clientOptionsShape,
  })
  .superRefine((v, ctx) => {
    if (v.matchers.every((m) => m.value.trim() === "")) {
      ctx.addIssue({ code: "custom", path: ["matchers"], message: "Add a matcher" });
    }
    matcherRowErrors(v.matchers).forEach((message, index) => {
      if (message !== undefined) {
        ctx.addIssue({ code: "custom", path: ["matchers", index, "value"], message });
      }
    });
  });

function toFormValues(c: DHCPClass | null): ClassFormValues {
  return {
    name: c?.name ?? "",
    matchers: c ? c.matchers.map(toRow) : [{ kind: "vendor", value: "" }],
    dns_servers: c?.dns_servers ?? "",
    domain: c?.domain ?? "",
    ...clientOptionsToForm(c),
  };
}

/** Blank matcher rows are dropped, like the other tables' blank rows. */
function sentRows(values: ClassFormValues): number[] {
  return values.matchers.flatMap((m, i) => (m.value.trim() === "" ? [] : [i]));
}

function toInput(values: ClassFormValues): ClassInput {
  return {
    name: values.name.trim(),
    matchers: sentRows(values).map((i) => toMatcher(values.matchers[i])),
    dns_servers: values.dns_servers.trim(),
    domain: values.domain.trim(),
    ...clientOptionsToInput(values),
  };
}

function MatchersTable({
  form,
  live,
}: {
  form: UseFormReturn<ClassFormValues>;
  live: (string | undefined)[];
}) {
  const matchers = useFieldArray({ control: form.control, name: "matchers" });
  const kinds = useWatch({ control: form.control, name: "matchers" });
  const errors = form.formState.errors.matchers;
  const tableError = errors?.message ?? errors?.root?.message;
  const rowError = (index: number) => live[index] ?? errors?.[index]?.value?.message;
  const { errorId, describedBy } = useRowErrorIds(rowError);

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <MiniTable
        columns={["Match by", "Prefix"]}
        template="sm:grid-cols-[32%_1fr_44px]"
        noun="matcher"
        rowError={rowError}
        errorId={errorId}
        rows={matchers.fields.map((row, index) => (
          <Fragment key={row.id}>
            <Controller
              control={form.control}
              name={`matchers.${index}.kind`}
              render={({ field }) => (
                <NativeSelect
                  {...field}
                  size="sm"
                  aria-label={`Matcher ${index + 1} kind`}
                  aria-describedby={describedBy(index)}
                >
                  <NativeSelectOption value="vendor">Vendor prefix</NativeSelectOption>
                  <NativeSelectOption value="mac">MAC prefix</NativeSelectOption>
                </NativeSelect>
              )}
            />
            <Controller
              control={form.control}
              name={`matchers.${index}.value`}
              render={({ field, fieldState }) => (
                <Input
                  {...field}
                  placeholder={PLACEHOLDER[kinds[index]?.kind ?? "vendor"]}
                  autoComplete="off"
                  aria-label={`Matcher ${index + 1} value`}
                  aria-invalid={live[index] !== undefined || fieldState.error !== undefined}
                  aria-describedby={describedBy(index)}
                  className="font-mono"
                />
              )}
            />
          </Fragment>
        ))}
        onRemove={(index) => matchers.remove(index)}
        onAdd={() => matchers.append({ kind: "vendor", value: "" })}
        addLabel="Add matcher"
      />
      {tableError !== undefined && (
        <p role="alert" className="text-sm text-destructive-foreground">
          {tableError}
        </p>
      )}
    </div>
  );
}

function ClassEditor({
  target,
  onClose,
  onDelete,
  managed,
  scopes,
}: {
  target: DHCPClass | null;
  onClose: () => void;
  onDelete: (exit: () => void) => void;
  managed: boolean;
  scopes: DHCPScope[] | undefined;
}) {
  const create = useCreateClass();
  const update = useUpdateClass();
  const form = useForm<ClassFormValues>({
    resolver: zodResolver(classFormSchema),
    defaultValues: toFormValues(target),
    disabled: managed,
  });
  const { onSaved, prompt } = useEditorExit(form.formState.isDirty, onClose);
  const isPending = create.isPending || update.isPending;
  const live = matcherRowErrors(useWatch({ control: form.control, name: "matchers" }));
  const [tab, setTab] = useState<string>(TAB_MATCHERS);

  function onSubmit(values: ClassFormValues) {
    const sent = sentRows(values);
    const onError = (err: unknown) => {
      // `matchers[i]: …` belongs on the row it came from, in the server's words.
      const match = err instanceof ApiError ? /^matchers\[(\d+)\]/.exec(err.message) : null;
      const row = match ? sent[Number(match[1])] : undefined;
      if (err instanceof ApiError && row !== undefined) {
        form.setError(`matchers.${row}.value`, { type: "server", message: err.message });
        setTab(TAB_MATCHERS);
        return;
      }
      toast.error(err instanceof ApiError ? err.message : "Couldn't save the class");
    };
    const body = toInput(values);
    if (target) {
      update.mutate({ id: target.id, ...body }, { onSuccess: onSaved, onError });
    } else {
      create.mutate(body, { onSuccess: onSaved, onError });
    }
  }

  function onInvalid(errors: FieldErrors<ClassFormValues>) {
    const fields = Object.keys(errors);
    if (fields.length === 0) return;
    setTab(fields.some((f) => f === "name" || f === "matchers") ? TAB_MATCHERS : TAB_OPTIONS);
  }

  const used = scopes?.flatMap((s) =>
    s.pools
      .filter((pool) => pool.class_id === target?.id)
      .map((pool) => (
        <div key={pool.id} className="flex flex-wrap items-center gap-x-5">
          <span className="text-base font-medium wrap-anywhere">{s.name}</span>
          <span className={cn(address, "text-muted-foreground")}>
            {pool.start} – {pool.end}
          </span>
          <Link className={cn(action, "ml-auto")} to={DHCP_BASE + "?edit=" + s.id}>
            View scope <ArrowRight size={16} />
          </Link>
        </div>
      )),
  );
  const matchers = (
    <>
      <Section compact head="General">
        <div className="grid sm:grid-cols-2 sm:gap-6">
          <Controller
            control={form.control}
            name="name"
            render={({ field, fieldState }) => (
              <Field data-invalid={fieldState.invalid} className="min-w-0 gap-1">
                <FieldLabel htmlFor={field.name} className="text-sm font-medium">
                  Class name
                </FieldLabel>
                <Input
                  {...field}
                  {...controlProps(field.name, fieldState)}
                  autoComplete="off"
                  placeholder="printers"
                />
                {fieldState.error && (
                  <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
                )}
              </Field>
            )}
          />
        </div>
      </Section>
      <Section
        compact
        head="Matchers"
        aside={<p className="text-muted-foreground">A device matches if any prefix matches.</p>}
      >
        <MatchersTable form={form} live={live} />
      </Section>
      {target && (
        <Section head="Used by">
          {used?.length ? (
            used
          ) : (
            <p className="text-muted-foreground">{scopes ? "No pools" : "Usage unavailable"}</p>
          )}
        </Section>
      )}
    </>
  );
  const options = (
    <ClientOptionSections inherit>
      <Controller
        control={form.control}
        name="dns_servers"
        render={({ field, fieldState }) => (
          <Field data-invalid={fieldState.invalid} className="min-w-0 gap-1">
            <FieldLabel htmlFor={field.name} className="text-sm font-medium">
              DNS servers
            </FieldLabel>
            <Input
              {...field}
              {...controlProps(field.name, fieldState)}
              placeholder="Inherit"
              autoComplete="off"
              className="font-mono"
            />
            {fieldState.error && (
              <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
            )}
          </Field>
        )}
      />
      <Controller
        control={form.control}
        name="domain"
        render={({ field, fieldState }) => (
          <Field data-invalid={fieldState.invalid} className="min-w-0 gap-1">
            <FieldLabel htmlFor={field.name} className="text-sm font-medium">
              DNS suffix
            </FieldLabel>
            <Input
              {...field}
              {...controlProps(field.name, fieldState)}
              placeholder="Inherit"
              autoComplete="off"
            />
            {fieldState.error && (
              <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
            )}
          </Field>
        )}
      />
    </ClientOptionSections>
  );
  const invalid = live.some(Boolean);
  return (
    <FormProvider {...form}>
      <Editor
        noun="class"
        name={target?.name}
        summary={tab === TAB_OPTIONS && target?.name}
        tab={tab}
        onTab={setTab}
        onSubmit={form.handleSubmit(onSubmit, onInvalid)}
        pending={isPending}
        invalid={invalid}
        managed={managed}
        close={onClose}
        tabs={[
          { id: TAB_MATCHERS, label: "Matchers", content: matchers, invalid },
          { id: TAB_OPTIONS, label: "Client options", content: options },
        ]}
        extra={
          target &&
          !managed && (
            <Button
              type="button"
              variant="ghost"
              className="my-4 text-destructive-foreground"
              disabled={isPending}
              onClick={() => onDelete(onSaved)}
            >
              Delete class
            </Button>
          )
        }
      />
      {prompt}
    </FormProvider>
  );
}

const GRID = "sm:grid-cols-[1fr_1.75fr_1fr_102px] lg:grid-cols-[1fr_1.8fr_1.55fr_.9fr_102px]";

export function DHCPClasses() {
  const classes = useClasses();
  const scopes = useScopes().data;
  const usage = classUsage(scopes);
  const managed = useSharedReadOnly();
  const deleteClass = useDeleteClass();
  const phone = useMediaQuery(PHONE);
  const { controls, matches, filtered } = useFilters();
  const { edit, open, close } = useEditorRoute();
  const target = classes.data?.find((c) => String(c.id) === edit);
  const [deletion, setDeletion] = useState<{ item: DHCPClass; exit?: () => void } | null>(null);
  const deleteTarget = deletion?.item;
  const [refusal, setRefusal] = useState<string | null>(null);
  const inUse = deleteTarget ? usage.get(deleteTarget.id) : undefined;
  const blocked = inUse !== undefined || refusal !== null;
  const rows = (classes.data ?? []).filter((c) => matches(c.name, ...c.matchers));
  let content: ReactNode;
  if (edit !== null) {
    content =
      target || (!managed && edit === "new") ? (
        <ClassEditor
          key={edit}
          target={target ?? null}
          managed={managed}
          scopes={scopes}
          onClose={close}
          onDelete={(exit) => target && setDeletion({ item: target, exit })}
        />
      ) : (
        <EditorUnavailable pending={classes.isPending} close={close} />
      );
  } else {
    content = (
      <>
        <ListHeader managed={managed} create={{ label: "New class", onClick: () => open("new") }}>
          {controls}
        </ListHeader>
        <ListBody query={classes} noun="classes" empty={!rows.length} filtered={filtered}>
          <div className={cn(columns, GRID)}>
            <span>Name</span>
            <span>Matches</span>
            <span className="hidden lg:block">Client options</span>
            <span>Used by</span>
          </div>
          {rows.map((c) => {
            const count = scopes ? poolsLabel(usage.get(c.id)?.pools ?? 0) : "Unknown";
            const options = classSummary(c) || "Inherit from scope";
            const matchers = c.matchers.map(toRow);
            const edit = () => open(c.id);
            if (phone)
              return (
                <PhoneRow key={c.id} onClick={edit}>
                  <span className="flex justify-between gap-2">
                    <strong className="text-base">{c.name}</strong>
                    <span className="shrink-0 text-muted-foreground">
                      {count === "0 pools" ? "Unused" : count}
                    </span>
                  </span>
                  {matchers.slice(0, matchers.length > 2 ? 1 : 2).map(({ kind, value }, i) => (
                    <span key={i} className="flex gap-2">
                      <span className="shrink-0 text-muted-foreground">
                        {kind === "mac" ? "MAC" : "Vendor"} prefix
                      </span>
                      <span className={address}>{value}</span>
                    </span>
                  ))}
                  <span className="text-muted-foreground">
                    {matchers.length > 2 && (
                      <span className="mr-2 font-semibold text-primary">
                        +{matchers.length - 1} more prefixes
                      </span>
                    )}
                    {options}
                  </span>
                </PhoneRow>
              );
            return (
              <div key={c.id} data-testid="class-row" className={cn(row, GRID, "min-h-19.5")}>
                <strong className="text-base font-semibold">{c.name}</strong>
                <div className="grid gap-1">
                  {matchers.map(({ kind, value }, i) => (
                    <div key={i} className="grid grid-cols-[65px_1fr] lg:grid-cols-[112px_1fr]">
                      <span className="text-muted-foreground">
                        {kind === "mac" ? "MAC" : "Vendor"}
                        <span className="hidden lg:inline"> prefix</span>
                      </span>
                      <span className={address}>{value}</span>
                    </div>
                  ))}
                </div>
                <span className="hidden lg:block">{options}</span>
                <span>{count}</span>
                <RowActions
                  name={c.name}
                  disabled={managed}
                  onEdit={edit}
                  onDelete={() => setDeletion({ item: c })}
                />
              </div>
            );
          })}
        </ListBody>
      </>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {content}
      <ConfirmDestructiveDialog
        confirmLabel="Delete class"
        open={!!deleteTarget}
        onOpenChange={(open) => {
          if (open) return;
          setDeletion(null);
          setRefusal(null);
        }}
        title={
          blocked && deleteTarget ? `Delete class · ${deleteTarget.name}` : "Delete this class?"
        }
        description={
          inUse
            ? `In use by ${poolsLabel(inUse.pools)} in ${inUse.scopes.join(" and ")}. Remove it from those pools first.`
            : (refusal ??
              (deleteTarget && (
                <>
                  <span className="font-medium text-foreground">{deleteTarget.name}</span> stops
                  matching clients.
                </>
              )))
        }
        isPending={deleteClass.isPending}
        disabled={managed || blocked}
        onConfirm={() =>
          deleteTarget &&
          deleteClass.mutate(deleteTarget.id, {
            onSuccess: () => {
              deletion?.exit?.();
              setDeletion(null);
            },
            onError: (err) => {
              if (err instanceof ApiError && err.status === 409) setRefusal(err.message);
              else toast.error(err instanceof ApiError ? err.message : "Couldn't delete the class");
            },
          })
        }
      />
    </div>
  );
}
