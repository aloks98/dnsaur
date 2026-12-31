import { useEffect, type ReactNode } from "react";
import { useForm, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import type { z } from "zod";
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
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldLabel, FieldError, FieldDescription } from "@/components/ui/field";
import { controlProps } from "@/lib/field";
import { Input } from "@/components/ui/input";

/** The two dialogs every list-shaped screen needs, in one place. */

interface RenameValues {
  name: string;
}

/** Ask for one name and do something with it — rename a group, clone a zone. */
export function RenameDialog({
  targetId,
  fullScreenOnPhone = false,
  title,
  description,
  label = "Name",
  initialName,
  placeholder,
  hint,
  schema,
  submitLabel = "Save",
  pendingLabel = "Saving…",
  isPending,
  onSubmit,
  onClose,
}: {
  /** The thing being renamed; `null` closes the dialog. */
  targetId: number | null;
  fullScreenOnPhone?: boolean;
  title: string;
  description?: ReactNode;
  label?: string;
  /** What the field opens on — a group's current name, or blank where the
   * server reads blank as "go back to the default". */
  initialName: string;
  placeholder?: string;
  hint?: ReactNode;
  /** The caller's own validation, since "blank" means different things:
   * a group needs a name, a list reads blank as "back to the URL default". */
  schema: z.ZodType<RenameValues, RenameValues>;
  /** The confirm button's words, and the words it wears while the request is
   * in flight. "Save" is right for a rename and wrong for anything that
   * creates something. */
  submitLabel?: string;
  pendingLabel?: string;
  isPending: boolean;
  onSubmit: (name: string) => void;
  onClose: () => void;
}) {
  const form = useForm<RenameValues>({
    resolver: zodResolver(schema),
    defaultValues: { name: initialName },
  });
  const { reset } = form;

  useEffect(() => {
    reset({ name: initialName });
  }, [targetId, initialName, reset]);

  if (targetId === null) return null;

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        className={
          fullScreenOnPhone
            ? "max-sm:flex max-sm:h-dvh max-sm:w-screen max-sm:max-w-none max-sm:flex-col max-sm:overflow-auto max-sm:rounded-none max-sm:border-0 max-sm:bg-background max-sm:p-5"
            : undefined
        }
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description !== undefined && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>

        <form
          className={cn("flex flex-col gap-4", fullScreenOnPhone && "max-sm:flex-1")}
          onSubmit={(e) => void form.handleSubmit((values) => onSubmit(values.name.trim()))(e)}
          noValidate
        >
          <Controller
            control={form.control}
            name="name"
            render={({ field, fieldState }) => (
              <Field data-invalid={fieldState.invalid}>
                <FieldLabel htmlFor={field.name}>{label}</FieldLabel>

                <Input
                  {...field}
                  {...controlProps(field.name, fieldState, hint !== undefined)}
                  placeholder={placeholder}
                  autoComplete="off"
                  className={
                    fullScreenOnPhone
                      ? "max-sm:h-12 max-sm:rounded-none max-sm:text-base"
                      : undefined
                  }
                />

                {hint !== undefined && (
                  <FieldDescription id={field.name + "-hint"}>{hint}</FieldDescription>
                )}
                {fieldState.error && (
                  <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
                )}
              </Field>
            )}
          />
          <DialogFooter
            className={fullScreenOnPhone ? "max-sm:mt-auto max-sm:[&_button]:h-12" : undefined}
          >
            <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
            <Button type="submit" disabled={isPending}>
              {isPending ? pendingLabel : submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Confirm a destructive action. */
export function ConfirmDestructiveDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel = "Cancel",
  pendingLabel = "Deleting…",
  isPending,
  disabled = false,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  pendingLabel?: string;
  isPending: boolean;
  /** Refused before it is asked: the description says why. */
  disabled?: boolean;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!isPending) onOpenChange(next);
      }}
    >
      <AlertDialogContent className="confirm-action max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] gap-6 overflow-y-auto border bg-background p-5 data-[size=default]:max-w-[432px] data-[size=default]:sm:max-w-[432px] sm:p-6">
        <AlertDialogHeader className="min-w-0 place-items-start gap-3 text-left wrap-anywhere">
          <AlertDialogTitle className="text-xl font-bold tracking-tight">{title}</AlertDialogTitle>
          <AlertDialogDescription className="text-sm text-foreground">
            {description}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="m-0 flex-row flex-wrap justify-end gap-3 border-0 bg-transparent p-0 [&>button]:min-h-11 [&>button]:px-5">
          <AlertDialogCancel disabled={isPending}>{cancelLabel}</AlertDialogCancel>
          <AlertDialogAction
            className="bg-destructive text-destructive-solid-foreground hover:bg-destructive/90"
            disabled={isPending || disabled}
            onClick={onConfirm}
          >
            {isPending ? pendingLabel : confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
