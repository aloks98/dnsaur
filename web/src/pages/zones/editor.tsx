import { type FormEventHandler, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { X } from "lucide-react";
import { PHONE, useMediaQuery } from "../../hooks/use-media-query";

export const fieldStyle =
  "h-12 w-full min-w-0 rounded-none bg-white px-3 text-base shadow-none sm:h-10 sm:text-sm dark:bg-card";
export const selectStyle = cn(
  fieldStyle,
  "px-0 [&>select]:h-full [&>select]:rounded-none [&>select]:bg-transparent max-sm:[&>select]:text-base",
);

// Keep the draft in the caller so resizing the editor doesn't discard values.
export function ZoneEditor({
  title,
  submit,
  pending,
  onClose,
  onSubmit,
  children,
  record = false,
  onDelete,
  cancelLabel,
  single = false,
}: {
  title: string;
  single?: boolean;
  cancelLabel?: string;
  submit: string;
  pending: boolean;
  onClose: () => void;
  onSubmit: FormEventHandler<HTMLFormElement>;
  children: ReactNode;
  record?: boolean;
  onDelete?: () => void;
}) {
  const phone = useMediaQuery(PHONE);
  const form = (
    <form
      data-slot={single ? "zone-value-form" : record ? "zone-record-form-row" : "add-zone-row"}
      data-testid={record ? "record-form-row" : undefined}
      aria-label={title}
      noValidate
      onSubmit={onSubmit}
      className="flex min-h-0 flex-1 flex-col sm:flex-none sm:border-b sm:bg-card"
    >
      {phone && (
        <div className="flex min-h-[68px] shrink-0 items-center justify-between border-b px-5">
          <DialogTitle className="text-xl font-bold tracking-tight">{title}</DialogTitle>
          <Button
            type="button"
            aria-label="Close"
            variant="ghost"
            size="icon"
            className="size-11"
            disabled={pending}
            onClick={onClose}
          >
            <X />
          </Button>
        </div>
      )}
      <div
        className={cn(
          "grid min-h-0 flex-1 content-start items-start gap-5 overflow-y-auto px-5 py-6 sm:grid-cols-2 sm:gap-4 sm:overflow-visible sm:px-6 sm:py-4",
          single
            ? "lg:grid-cols-[minmax(0,2fr)_minmax(180px,1fr)_228px]"
            : record
              ? "lg:grid-cols-[minmax(0,1.4fr)_minmax(95px,0.58fr)_minmax(0,1.56fr)_minmax(112px,0.63fr)_228px]"
              : "lg:grid-cols-[minmax(0,1.5fr)_minmax(120px,0.62fr)_minmax(0,1.33fr)_minmax(0,1fr)_228px]",
        )}
      >
        {children}
        {phone && onDelete && (
          <Button
            type="button"
            variant="ghost"
            className="h-11 justify-self-start text-destructive"
            onClick={onDelete}
            disabled={pending}
          >
            Delete record
          </Button>
        )}
        {!phone && (
          <div
            className={cn(
              "col-span-2 flex justify-end gap-4 lg:col-span-1 lg:row-start-1 lg:pt-6",
              single ? "lg:col-start-3" : "lg:col-start-5",
            )}
          >
            <Button
              type="button"
              variant="ghost"
              aria-label={cancelLabel}
              className="h-10 w-[82px] text-muted-foreground"
              onClick={onClose}
              disabled={pending}
            >
              Cancel
            </Button>
            <Button type="submit" className="h-10 w-[130px]" disabled={pending}>
              {pending ? "Saving…" : submit}
            </Button>
          </div>
        )}
      </div>
      {phone && (
        <div className="shrink-0 border-t p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          <Button className="h-12 w-full text-base" type="submit" disabled={pending}>
            {pending ? "Saving…" : submit}
          </Button>
        </div>
      )}
    </form>
  );
  if (!phone) return form;
  return (
    <ZoneEditorDialog pending={pending} onClose={onClose}>
      {form}
    </ZoneEditorDialog>
  );
}

export function ZoneEditorDialog({
  children,
  pending,
  onClose,
}: {
  children: ReactNode;
  pending: boolean;
  onClose: () => void;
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
        className="flex h-dvh w-screen max-w-none flex-col gap-0 rounded-none border-0 bg-background p-0 ring-0"
        aria-describedby={undefined}
      >
        {children}
      </DialogContent>
    </Dialog>
  );
}
