import { useId, useEffect, useRef, type ReactNode, type FormEventHandler } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Info, X } from "lucide-react";
import { useForm } from "react-hook-form";
import { PHONE, useMediaQuery } from "../../hooks/use-media-query";
import { useSharedReadOnly } from "../../hooks/use-sync";
import { selectStyle } from "./controls";

export const inputStyle =
  "w-full min-w-0 h-12 sm:h-[42px] focus-visible:ring-1 focus-visible:ring-ring border-input bg-white text-base sm:text-sm shadow-none dark:bg-card";
export const editorSelect = cn(selectStyle, "h-12 sm:h-[42px] max-sm:[&>select]:text-base");

export function Hint({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-center gap-2 text-sm text-muted-foreground [overflow-wrap:anywhere]">
      <Info className="size-4 shrink-0 text-primary" />
      {children}
    </p>
  );
}

export function PhoneForm({
  title,
  pending,
  onClose,
  children,
  footer,
}: {
  title: string;
  pending: boolean;
  onClose: () => void;
  children: ReactNode;
  footer: ReactNode;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        className="flex h-dvh w-screen max-w-none flex-col gap-0 rounded-none border-0 bg-background p-0 ring-0"
      >
        <div className="flex min-h-[68px] shrink-0 items-center justify-between gap-2 border-b px-4">
          <DialogTitle className="truncate text-xl font-bold tracking-tight">{title}</DialogTitle>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close"
            className="size-11 shrink-0 text-primary"
            disabled={pending}
            onClick={onClose}
          >
            <X />
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
        <div className="shrink-0 border-t p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          {footer}
        </div>
      </DialogContent>
    </Dialog>
  );
}

// Each caller owns its form state so a viewport change preserves the draft.
export function Editor({
  title,
  submit = title,
  pending,
  onClose,
  onSubmit,
  children,
  columns,
  hint,
  slot,
  disabled,
}: {
  title: string;
  submit?: string;
  pending: boolean;
  onClose: () => void;
  onSubmit: FormEventHandler<HTMLFormElement>;
  children: ReactNode;
  columns: string;
  hint?: ReactNode;
  slot?: string;
  disabled?: boolean;
}) {
  const phone = useMediaQuery(PHONE);
  const readOnly = useSharedReadOnly();
  const formId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    // The inline editor replaces its trigger. Give keyboard users a starting
    // point and scroll the editor into view even when editing a distant row.
    if (!phone) formRef.current?.querySelector("input")?.focus();
  }, [phone]);

  useEffect(() => {
    const element = formRef.current;
    if (phone || pending || !element) return;
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented) onClose();
    }
    element.addEventListener("keydown", escape);
    return () => element.removeEventListener("keydown", escape);
  }, [phone, pending, onClose]);
  const locked = pending || readOnly || disabled;
  const save = (
    <Button
      type="submit"
      form={formId}
      className="h-12 w-full text-base sm:h-[42px] sm:w-32 sm:text-sm"
      disabled={locked}
    >
      {pending ? "Saving…" : submit}
    </Button>
  );
  const form = (
    <form
      ref={formRef}
      id={formId}
      data-slot={slot}
      aria-label={title}
      noValidate
      onSubmit={(e) => {
        if (locked) e.preventDefault();
        else onSubmit(e);
      }}
      className="p-5 pt-7 text-sm [overflow-wrap:anywhere] sm:border-b sm:bg-card sm:px-6 sm:pt-4 sm:pb-7"
    >
      {!phone && <h2 className="mb-4 text-base font-bold">{title}</h2>}
      <div
        className={cn(
          "grid grid-cols-1 items-start gap-6 sm:grid-cols-2 sm:gap-4 [&>*]:min-w-0",
          columns,
        )}
      >
        {children}
        {!phone && (
          <div className="flex justify-end gap-3 sm:pt-6">
            <Button
              type="button"
              variant="ghost"
              className="h-[42px] w-[74px] text-muted-foreground"
              onClick={onClose}
              disabled={pending}
            >
              Cancel
            </Button>
            {save}
          </div>
        )}
      </div>
      {hint && (
        <div className="mt-9 sm:mt-3">
          <Hint>{hint}</Hint>
        </div>
      )}
    </form>
  );
  return phone ? (
    <PhoneForm title={title} pending={pending} onClose={onClose} footer={save}>
      {form}
    </PhoneForm>
  ) : (
    form
  );
}

export function RenameEditor({
  name,
  listDefault,
  pending,
  onClose,
  onSave,
}: {
  name: string;
  listDefault?: string;
  pending: boolean;
  onClose: () => void;
  onSave: (name: string) => void;
}) {
  const list = listDefault !== undefined;
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<{ name: string }>({ defaultValues: { name: list ? "" : name } });
  return (
    <Editor
      title={list ? "Rename list" : "Rename group"}
      submit="Save"
      columns="sm:grid-cols-[minmax(0,1fr)_214px]"
      pending={pending}
      onClose={onClose}
      onSubmit={handleSubmit(({ name }) => onSave(name.trim()))}
      hint={list ? `Blank goes back to ${listDefault}.` : undefined}
    >
      <label className="grid gap-1 font-medium">
        Name
        <Input
          className={inputStyle}
          placeholder={name}
          autoComplete="off"
          aria-invalid={!!errors.name}
          {...register("name", {
            validate: (value) =>
              list
                ? value.trim().length <= 120 || "Name is too long (max 120)"
                : !!value.trim() || "Name is required",
          })}
        />
        {errors.name && (
          <span role="alert" className="text-destructive">
            {errors.name.message}
          </span>
        )}
      </label>
    </Editor>
  );
}
