import { useState } from "react";

import { ArrowLeft, Lock, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useForm, Controller, FormProvider } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Field, FieldLabel, FieldError } from "@/components/ui/field";
import { controlProps } from "@/lib/field";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { ApiError } from "../../api/client";
import type { DHCPReservation, DHCPScope } from "../../api/types";
import {
  useCreateReservation,
  useDeleteReservation,
  useReservations,
  useScopes,
  useUpdateReservation,
} from "../../hooks/use-dhcp";
import { useSharedReadOnly } from "../../hooks/use-sync";
import { ManagedNotice } from "../../components/managed-notice";

import { ConfirmDestructiveDialog } from "../dialogs";
import { canonicalMAC, macSchema } from "../../lib/mac";
import { requiredText } from "../../lib/schemas";

import { systemDialog } from "../../components/system-ui";
import { PHONE, useMediaQuery } from "../../hooks/use-media-query";

import {
  address,
  columns,
  row,
  ListBody,
  ListHeader,
  PhoneRow,
  RowActions,
  useFilters,
} from "./ui";

const reservationSchema = z.object({
  scope_id: z.string(),
  ip: requiredText("Address is required"),
  mac: macSchema,
  hostname: z.string(),
  comment: z.string(),
});
type ReservationValues = z.infer<typeof reservationSchema>;

function ReservationForm({
  target,
  scopes,
  defaultScopeId,
  onClose,
  managed,
  onDelete,
}: {
  target: DHCPReservation | null;
  scopes: DHCPScope[];
  defaultScopeId: number;
  managed: boolean;
  onDelete: () => void;
  onClose: () => void;
}) {
  const create = useCreateReservation();
  const update = useUpdateReservation();
  const form = useForm<ReservationValues>({
    resolver: zodResolver(reservationSchema),
    defaultValues: {
      scope_id: String(target?.scope_id ?? defaultScopeId),
      ip: target?.ip ?? "",
      mac: target?.mac ?? "",
      hostname: target?.hostname ?? "",
      comment: target?.comment ?? "",
    },
  });
  const isPending = create.isPending || update.isPending;

  function onSubmit(values: ReservationValues) {
    const onError = (err: unknown) =>
      toast.error(err instanceof ApiError ? err.message : "Couldn't save the reservation");
    const body = {
      // Canonical lowercase colon form, which is how the server stores it:
      // sending "AA-BB-CC-DD-EE-FF" would be accepted and come back spelled
      // differently, so the row would appear to change under the operator.
      mac: canonicalMAC(values.mac),
      ip: values.ip.trim(),
      hostname: values.hostname.trim(),
      comment: values.comment.trim(),
    };
    if (target) {
      update.mutate({ id: target.id, ...body }, { onSuccess: onClose, onError });
      return;
    }
    create.mutate({ scope_id: Number(values.scope_id), ...body }, { onSuccess: onClose, onError });
  }

  const scopeName = scopes.find((s) => s.id === target?.scope_id)?.name ?? "";

  const phone = useMediaQuery(PHONE);
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !isPending) onClose();
      }}
    >
      <DialogContent
        showCloseButton={!phone}
        className={cn(
          systemDialog,
          "max-sm:h-dvh max-sm:max-h-dvh max-sm:w-screen max-sm:max-w-none max-sm:border-0 max-sm:p-0 sm:max-w-[552px] sm:px-7",
        )}
      >
        <FormProvider {...form}>
          <form
            data-slot="reservation-form"
            onSubmit={
              managed || isPending ? (e) => e.preventDefault() : form.handleSubmit(onSubmit)
            }
            noValidate
            className="flex min-h-0 flex-col"
          >
            <div className="flex shrink-0 items-center gap-1 max-sm:h-16 max-sm:border-b max-sm:px-2 sm:pb-5">
              {phone && (
                <Button
                  className="size-11"
                  type="button"
                  size="icon"
                  aria-label="Back"
                  variant="ghost"
                  onClick={onClose}
                  disabled={isPending}
                >
                  <ArrowLeft />
                </Button>
              )}
              <DialogTitle>
                {managed ? "Reservation" : target ? "Edit reservation" : "New reservation"}
              </DialogTitle>
              <DialogDescription className="sr-only">
                Assign an IP address to a device in this scope.
              </DialogDescription>
            </div>
            <fieldset
              disabled={managed || isPending}
              className="grid min-h-0 flex-1 content-start gap-6 max-sm:overflow-y-auto max-sm:px-4 max-sm:py-4 sm:gap-4"
            >
              {target ? (
                <div className="flex items-center gap-3 border-b pb-4 sm:pt-3">
                  <div className="flex flex-wrap gap-x-3 gap-y-1 max-sm:flex-col">
                    <span className="text-sm text-muted-foreground">Scope</span>
                    <span className="font-semibold wrap-anywhere">
                      {scopeName || "Unknown scope"}
                    </span>
                  </div>
                  <Lock
                    aria-label="Scope locked"
                    size={16}
                    className="shrink-0 text-muted-foreground max-sm:ml-auto"
                  />
                </div>
              ) : (
                <Controller
                  control={form.control}
                  name="scope_id"
                  render={({ field, fieldState }) => (
                    <Field data-invalid={fieldState.invalid} className="min-w-0 gap-1">
                      <FieldLabel htmlFor={field.name} className="text-sm font-medium">
                        Scope
                      </FieldLabel>
                      <NativeSelect
                        {...field}
                        {...controlProps(field.name, fieldState)}
                        aria-label="Scope"
                      >
                        {scopes.map((s) => (
                          <NativeSelectOption key={s.id} value={s.id}>
                            {s.name}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      {fieldState.error && (
                        <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
                      )}
                    </Field>
                  )}
                />
              )}
              <div className="grid min-w-0 gap-x-5 gap-y-6 sm:grid-cols-[1fr_1.25fr] sm:gap-y-4">
                {(
                  [
                    ["ip", "IP address", "192.168.1.20"],
                    ["mac", "MAC address", "aa:bb:cc:dd:ee:ff"],
                    ["hostname", "Hostname (optional)", ""],
                    ["comment", "Comment (optional)", ""],
                  ] as const
                ).map(([key, label, placeholder]) => {
                  const technical = key === "ip" || key === "mac";
                  return (
                    <div key={key} className={cn("min-w-0", !technical && "sm:col-span-2")}>
                      <Controller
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
                              autoComplete="off"
                              placeholder={placeholder}
                              className={cn(technical && "font-mono")}
                            />
                            {fieldState.error && (
                              <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
                            )}
                          </Field>
                        )}
                      />
                    </div>
                  );
                })}
              </div>
              {phone && target && !managed && (
                <Button
                  type="button"
                  variant="ghost"
                  onClick={onDelete}
                  className="mt-4 justify-self-start px-0 text-destructive-foreground"
                >
                  <Trash2 />
                  Delete reservation…
                </Button>
              )}
            </fieldset>
            <div className="flex shrink-0 items-center justify-end gap-3 pt-6 max-sm:border-t max-sm:bg-card max-sm:p-4">
              {managed ? (
                <ManagedNotice />
              ) : (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    className="px-6"
                    disabled={isPending}
                    onClick={onClose}
                  >
                    Cancel
                  </Button>
                  <Button type="submit" className="px-6 max-sm:flex-1" disabled={isPending}>
                    {isPending ? "Saving…" : "Save reservation"}
                  </Button>
                </>
              )}
            </div>
          </form>
        </FormProvider>
      </DialogContent>
    </Dialog>
  );
}

const GRID =
  "sm:grid-cols-[1fr_128px_155px_1fr_102px] lg:grid-cols-[1.05fr_1fr_1.28fr_1fr_1.45fr_102px]";

export function DHCPReservations() {
  const reservations = useReservations();
  const scopes = useScopes();
  const managed = useSharedReadOnly();
  const deleteReservation = useDeleteReservation();
  const phone = useMediaQuery(PHONE);
  const [formFor, setFormFor] = useState<DHCPReservation | null | undefined>(undefined);
  const [deleteTarget, setDeleteTarget] = useState<DHCPReservation | null>(null);
  const allScopes = scopes.data ?? [];
  const { controls, scope, matches, filtered } = useFilters(allScopes);
  const names = new Map(allScopes.map((s) => [s.id, s.name]));
  const rows = (reservations.data ?? []).filter(
    (r) => (!scope || scope === r.scope_id) && matches(r.hostname, r.ip, r.mac),
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ListHeader
        managed={managed}
        create={{
          label: "New reservation",
          onClick: () => setFormFor(null),
          disabled: !allScopes.length,
        }}
      >
        {controls}
      </ListHeader>
      <ListBody query={reservations} noun="reservations" empty={!rows.length} filtered={filtered}>
        <div className={cn(columns, GRID)}>
          <span>Hostname</span>
          <span>IP address</span>
          <span>MAC address</span>
          <span>Scope</span>
          <span className="hidden lg:block">Comment</span>
        </div>
        {rows.map((r) => {
          const edit = () => setFormFor(r);
          const name = r.hostname || "No hostname";
          const scopeName = names.get(r.scope_id) ?? "—";
          if (phone)
            return (
              <PhoneRow key={r.id} onClick={edit}>
                <span className="flex justify-between gap-2">
                  <strong className="text-base">{name}</strong>
                  <span className="text-muted-foreground">{scopeName}</span>
                </span>
                <span className={cn(address, "grid gap-1")}>
                  <span>{r.ip}</span>
                  <span className="text-muted-foreground">{r.mac}</span>
                </span>
              </PhoneRow>
            );
          return (
            <div
              data-testid="reservation-row"
              key={r.id}
              className={cn(row, GRID, "min-h-16", r.id === formFor?.id && "bg-accent")}
            >
              <span className="text-base font-medium">{name}</span>
              <span className={address}>{r.ip}</span>
              <span className={address}>{r.mac}</span>
              <span>{scopeName}</span>
              <span className="hidden text-muted-foreground lg:block">{r.comment || "—"}</span>
              <RowActions
                name={name + " " + r.ip}
                disabled={managed}
                onEdit={edit}
                onDelete={() => setDeleteTarget(r)}
              />
            </div>
          );
        })}
      </ListBody>
      {formFor !== undefined && (
        <ReservationForm
          target={formFor}
          scopes={allScopes}
          managed={managed}
          defaultScopeId={scope || allScopes[0]?.id || 0}
          onClose={() => setFormFor(undefined)}
          onDelete={() => {
            setDeleteTarget(formFor);
            setFormFor(undefined);
          }}
        />
      )}
      <ConfirmDestructiveDialog
        confirmLabel="Delete reservation"
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title="Delete this reservation?"
        description={
          deleteTarget && (
            <>
              <span className="font-medium text-foreground">{deleteTarget.mac}</span> goes back to
              taking its turn in the pool.
            </>
          )
        }
        disabled={managed}
        isPending={deleteReservation.isPending}
        onConfirm={() =>
          deleteTarget &&
          deleteReservation.mutate(deleteTarget.id, {
            onSuccess: () => setDeleteTarget(null),
            onError: (err) =>
              toast.error(
                err instanceof ApiError ? err.message : "Couldn't delete the reservation",
              ),
          })
        }
      />
    </div>
  );
}
