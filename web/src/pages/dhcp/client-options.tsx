import { Fragment, useId, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { useFieldArray, useFormContext, useWatch, Controller } from "react-hook-form";
import { z } from "zod";
import { Field, FieldLabel, FieldError } from "@/components/ui/field";
import { controlProps } from "@/lib/field";
import { Input } from "@/components/ui/input";
import type { DHCPScope } from "../../api/types";
import { Section, MiniTable } from "./editor";

/** The Client options fields a scope and a class share, as form strings. */
export interface ClientOptionFields {
  domain_search: string;
  ntp_servers: string;
  static_routes: { destination: string; router: string }[];
  options: { code: string; hex: string }[];
  next_server: string;
  server_hostname: string;
  boot_file: string;
}

/** A mini-table row nobody has filled in at all. */
export function isBlankRow(a: string, b: string): boolean {
  return a.trim() === "" && b.trim() === "";
}

export function halfFilled(ctx: z.RefinementCtx, index: number, field: string, what: string): void {
  ctx.addIssue({ code: "custom", path: [index, field], message: `Enter ${what}` });
}

/** The shared Client options fields' schema, spread into both forms'. */
export const clientOptionsShape = {
  domain_search: z.string(),
  ntp_servers: z.string(),
  static_routes: z
    .array(z.object({ destination: z.string(), router: z.string() }))
    .superRefine((rows, ctx) => {
      rows.forEach((row, index) => {
        if (isBlankRow(row.destination, row.router)) return;
        if (row.destination.trim() === "") halfFilled(ctx, index, "destination", "the destination");
        if (row.router.trim() === "") halfFilled(ctx, index, "router", "the router");
      });
    }),
  options: z.array(z.object({ code: z.string(), hex: z.string() })).superRefine((rows, ctx) => {
    rows.forEach((row, index) => {
      const code = row.code.trim();
      if (isBlankRow(code, row.hex)) return;
      if (code === "") halfFilled(ctx, index, "code", "the option code");
      else if (!/^\d+$/.test(code)) {
        ctx.addIssue({
          code: "custom",
          path: [index, "code"],
          message: "Option code must be a number",
        });
      }
      if (row.hex.trim() === "") halfFilled(ctx, index, "hex", "the value's bytes");
    });
  }),
  next_server: z.string(),
  server_hostname: z.string(),
  boot_file: z.string(),
};

type ClientOptionsWire = Pick<
  DHCPScope,
  | "domain_search"
  | "ntp_servers"
  | "static_routes"
  | "options"
  | "next_server"
  | "server_hostname"
  | "boot_file"
>;

export function clientOptionsToForm(src: ClientOptionsWire | null): ClientOptionFields {
  return {
    domain_search: src?.domain_search ?? "",
    ntp_servers: src?.ntp_servers ?? "",
    static_routes: src?.static_routes ?? [],
    options: (src?.options ?? []).map((o) => ({ code: String(o.code), hex: o.hex })),
    next_server: src?.next_server ?? "",
    server_hostname: src?.server_hostname ?? "",
    boot_file: src?.boot_file ?? "",
  };
}

export function clientOptionsToInput(values: ClientOptionFields): ClientOptionsWire {
  return {
    domain_search: values.domain_search.trim(),
    ntp_servers: values.ntp_servers.trim(),
    // Blank rows only — the schema has already refused every half-filled
    // one, so nothing that reaches here is being silently discarded.
    static_routes: values.static_routes
      .filter((r) => !isBlankRow(r.destination, r.router))
      .map((r) => ({ destination: r.destination.trim(), router: r.router.trim() })),
    options: values.options
      .filter((o) => !isBlankRow(o.code, o.hex))
      .map((o) => ({ code: Number(o.code.trim()), hex: o.hex.trim() })),
    next_server: values.next_server.trim(),
    server_hostname: values.server_hostname.trim(),
    boot_file: values.boot_file.trim(),
  };
}

function AdditionalOptions({
  head,
  summary,
  invalid,
  children,
}: {
  head: string;
  summary: string;
  invalid: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const expanded = open || invalid;
  const id = useId();
  return (
    <section className="border-b lg:grid lg:grid-cols-4">
      <button
        type="button"
        className="flex min-h-14.5 w-full items-center gap-3 text-left sm:min-h-16 sm:gap-4 lg:col-span-full"
        aria-controls={id}
        aria-expanded={expanded}
        onClick={() => setOpen(!open)}
        disabled={invalid}
      >
        <span className="text-base font-semibold sm:font-bold lg:w-[calc(25%-1rem)]">{head}</span>
        <span className="min-w-0 flex-1 wrap-anywhere text-muted-foreground max-sm:text-right">
          {summary}
        </span>
        <ChevronDown size={18} className={expanded ? "rotate-180" : "max-sm:-rotate-90"} />
      </button>
      <div id={id} hidden={!expanded} className="pb-5 lg:col-span-3 lg:col-start-2">
        {children}
      </div>
    </section>
  );
}
export function ClientOptionSections({
  inherit = false,
  children,
}: {
  inherit?: boolean;
  children?: ReactNode;
}) {
  const form = useFormContext<ClientOptionFields>();
  const hint = (example: string) => (inherit ? "Inherit" : example);
  const routes = useFieldArray({ control: form.control, name: "static_routes" });
  const options = useFieldArray({ control: form.control, name: "options" });
  const errors = form.formState.errors;
  const boot = useWatch({
    control: form.control,
    name: ["next_server", "server_hostname", "boot_file"],
  });
  const empty = inherit ? "Inherit from scope" : "None";

  return (
    <>
      <Section head="DNS and time">
        <div className="grid gap-4 gap-x-6 sm:grid-cols-2">
          {children}
          <Controller
            control={form.control}
            name="domain_search"
            render={({ field, fieldState }) => (
              <Field data-invalid={fieldState.invalid} className="min-w-0 gap-1">
                <FieldLabel htmlFor={field.name} className="text-sm font-medium">
                  Search domains
                </FieldLabel>
                <Input
                  {...field}
                  {...controlProps(field.name, fieldState)}
                  placeholder={hint("office.e412.in, e412.in")}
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
            name="ntp_servers"
            render={({ field, fieldState }) => (
              <Field data-invalid={fieldState.invalid} className="min-w-0 gap-1">
                <FieldLabel htmlFor={field.name} className="text-sm font-medium">
                  NTP servers
                </FieldLabel>
                <Input
                  {...field}
                  {...controlProps(field.name, fieldState)}
                  placeholder={hint("192.168.151.1")}
                  autoComplete="off"
                  className="font-mono"
                />
                {fieldState.error && (
                  <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
                )}
              </Field>
            )}
          />
        </div>
      </Section>

      <AdditionalOptions
        head="Static routes"
        invalid={!!errors.static_routes}
        summary={routes.fields.length ? String(routes.fields.length) : empty}
      >
        <MiniTable
          columns={["Destination", "Router"]}
          template="sm:grid-cols-[1fr_1fr_44px]"
          noun="route"
          rowError={(index) =>
            errors.static_routes?.[index]?.destination?.message ??
            errors.static_routes?.[index]?.router?.message
          }
          rows={routes.fields.map((row, index) => (
            <Fragment key={row.id}>
              <Controller
                control={form.control}
                name={`static_routes.${index}.destination`}
                render={({ field, fieldState }) => (
                  <Input
                    {...field}
                    placeholder="10.8.0.0/24"
                    aria-label={`Destination ${index + 1}`}
                    aria-invalid={fieldState.error !== undefined}
                    className="font-mono"
                  />
                )}
              />
              <Controller
                control={form.control}
                name={`static_routes.${index}.router`}
                render={({ field, fieldState }) => (
                  <Input
                    {...field}
                    placeholder="192.168.151.254"
                    aria-label={`Router ${index + 1}`}
                    aria-invalid={fieldState.error !== undefined}
                    className="font-mono"
                  />
                )}
              />
            </Fragment>
          ))}
          onRemove={(index) => routes.remove(index)}
          onAdd={() => routes.append({ destination: "", router: "" })}
          addLabel="Add route"
        />
      </AdditionalOptions>

      <AdditionalOptions
        head="Network boot"
        invalid={!!(errors.next_server || errors.server_hostname || errors.boot_file)}
        summary={boot.filter(Boolean).join(" · ") || empty}
      >
        <div className="grid gap-3 sm:grid-cols-3">
          <Controller
            control={form.control}
            name="next_server"
            render={({ field, fieldState }) => (
              <Field data-invalid={fieldState.invalid} className="min-w-0 gap-1">
                <FieldLabel htmlFor={field.name} className="text-sm font-medium">
                  Next server
                </FieldLabel>
                <Input
                  {...field}
                  {...controlProps(field.name, fieldState)}
                  placeholder={hint("192.168.151.5")}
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
            name="server_hostname"
            render={({ field, fieldState }) => (
              <Field data-invalid={fieldState.invalid} className="min-w-0 gap-1">
                <FieldLabel htmlFor={field.name} className="text-sm font-medium">
                  Server hostname
                </FieldLabel>
                <Input
                  {...field}
                  {...controlProps(field.name, fieldState)}
                  placeholder={hint("pxe.office.e412.in")}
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
            name="boot_file"
            render={({ field, fieldState }) => (
              <Field data-invalid={fieldState.invalid} className="min-w-0 gap-1">
                <FieldLabel htmlFor={field.name} className="text-sm font-medium">
                  Boot file
                </FieldLabel>
                <Input
                  {...field}
                  {...controlProps(field.name, fieldState)}
                  placeholder={hint("pxelinux.0")}
                  autoComplete="off"
                  className="font-mono"
                />
                {fieldState.error && (
                  <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
                )}
              </Field>
            )}
          />
        </div>
      </AdditionalOptions>

      <AdditionalOptions
        head="Custom options"
        invalid={!!errors.options}
        summary={options.fields.length ? String(options.fields.length) : empty}
      >
        <MiniTable
          columns={["Code", "Hex value"]}
          template="sm:grid-cols-[72px_1fr_44px]"
          noun="option"
          rowError={(index) =>
            errors.options?.[index]?.code?.message ?? errors.options?.[index]?.hex?.message
          }
          rows={options.fields.map((row, index) => (
            <Fragment key={row.id}>
              <Controller
                control={form.control}
                name={`options.${index}.code`}
                render={({ field, fieldState }) => (
                  <Input
                    {...field}
                    placeholder="252"
                    aria-label={`Code ${index + 1}`}
                    aria-invalid={fieldState.error !== undefined}
                    className="font-mono"
                  />
                )}
              />
              <Controller
                control={form.control}
                name={`options.${index}.hex`}
                render={({ field, fieldState }) => (
                  <Input
                    {...field}
                    placeholder="687474703a2f2f7770"
                    aria-label={`Hex value ${index + 1}`}
                    aria-invalid={fieldState.error !== undefined}
                    className="font-mono"
                  />
                )}
              />
            </Fragment>
          ))}
          onRemove={(index) => options.remove(index)}
          onAdd={() => options.append({ code: "", hex: "" })}
          addLabel="Add option"
        />
      </AdditionalOptions>
    </>
  );
}
