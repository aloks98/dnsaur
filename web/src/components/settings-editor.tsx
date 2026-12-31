import { useId, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Copy, Check, LockKeyhole } from "lucide-react";
import { systemDialog } from "./system-ui";

/** Keep the heading and actions visible while a settings panel scrolls. */
export function SettingsEditor({
  title,
  panels,
  tab,
  select,
  dirty,
  close,
  review,
  wide = false,
}: {
  title: string;
  panels: [string, ReactNode][];
  tab: string;
  select: (tab: string) => void;
  dirty: boolean;
  close: () => void;
  review: () => void;
  wide?: boolean;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        className={cn(
          systemDialog,
          "flex flex-col gap-0 overflow-hidden p-0 sm:p-0 max-sm:h-dvh max-sm:max-h-none max-sm:max-w-none max-sm:border-0",
          wide ? "sm:max-w-[688px]" : "sm:max-w-[640px]",
        )}
      >
        <DialogTitle className="flex min-h-16 shrink-0 items-center pl-4 sm:pl-6">
          {title}
        </DialogTitle>
        <Tabs
          value={tab}
          onValueChange={(value) => select(String(value))}
          className="min-h-0 flex-1 gap-0"
        >
          <TabsList
            variant="line"
            aria-label={title}
            className="h-11.5! w-full shrink-0 justify-start gap-0 border-b bg-card p-0 sm:px-2"
          >
            {panels.map(([name]) => (
              <TabsTrigger
                key={name}
                value={name}
                className="h-full font-medium text-muted-foreground after:bottom-0! after:bg-primary data-active:font-bold data-active:text-primary flex-auto sm:flex-none sm:px-4 dark:data-active:text-primary"
              >
                {name}
              </TabsTrigger>
            ))}
          </TabsList>
          {panels.map(([name, content]) => (
            <TabsContent
              key={name}
              value={name}
              className="min-h-0 overflow-y-auto px-4 py-4 text-base sm:px-6"
            >
              {content}
            </TabsContent>
          ))}
        </Tabs>
        <div className="flex shrink-0 flex-wrap justify-end gap-3 border-t px-4 py-3 sm:px-6 sm:py-4">
          {dirty ? (
            <>
              <Button type="button" variant="outline" onClick={close} className="sm:min-w-24">
                Cancel
              </Button>
              <Button type="button" onClick={review} className="sm:min-w-36">
                Review changes
              </Button>
            </>
          ) : (
            <Button type="button" onClick={close} className="max-sm:w-full sm:min-w-24">
              Done
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function SettingSwitch({
  title,
  description,
  checked,
  locked,
  change,
}: {
  title: string;
  description?: string;
  checked: boolean;
  locked: boolean;
  change: (on: boolean) => void;
}) {
  const id = useId();
  return (
    <label className="flex min-h-11 cursor-pointer items-center justify-between gap-4 py-2 has-disabled:cursor-default">
      <span className="min-w-0">
        <span id={id} className="block font-medium">
          {title}
        </span>
        {description && (
          <span id={id + "-hint"} className="mt-1 block text-sm text-muted-foreground">
            {description}
          </span>
        )}
        {locked && (
          <span className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
            <LockKeyhole size={12} />
            Deployment managed
          </span>
        )}
      </span>
      <Switch
        className="data-unchecked:bg-muted-foreground! data-[size=default]:h-5 data-[size=default]:w-9"
        checked={checked}
        aria-labelledby={id}
        aria-describedby={description ? id + "-hint" : undefined}
        disabled={locked}
        onCheckedChange={change}
      />
    </label>
  );
}

/** Leave the original, selectable text available when the clipboard is blocked. */
export function CopyValue({
  value,
  label,
  showLabel = false,
}: {
  value: string;
  label: string;
  showLabel?: boolean;
}) {
  const [result, setResult] = useState<"copied" | "failed">();
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setResult("copied");
    } catch {
      setResult("failed");
    }
  }
  return (
    <div className="flex min-w-0 flex-col items-end">
      <button
        type="button"
        className="flex min-h-11 min-w-11 items-center justify-center gap-2 text-sm font-medium text-primary hover:underline"
        onClick={copy}
        aria-label={label}
        onBlur={() => setResult(undefined)}
      >
        {result === "copied" ? <Check size={17} /> : <Copy size={17} />}
        {showLabel && (result === "copied" ? "Copied" : label)}
      </button>
      <output className={result === "failed" ? "text-sm text-destructive-foreground" : "sr-only"}>
        {result === "failed"
          ? "Copy unavailable. Select the text to copy it."
          : result === "copied"
            ? "Copied"
            : ""}
      </output>
    </div>
  );
}
