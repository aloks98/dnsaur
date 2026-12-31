import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

// The clipboard API may be unavailable when the admin UI is served over LAN HTTP.
async function copyText(value: string) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    const previous = document.activeElement;
    const input = document.createElement("textarea");
    input.value = value;
    input.className = "fixed opacity-0";
    // Keep the selection inside the active dialog's focus trap.
    const root = previous?.closest('[role="dialog"]') ?? document.body;
    root.append(input);
    try {
      input.focus({ preventScroll: true });
      input.select();
      if (!document.execCommand("copy")) throw new Error("Copy failed");
    } finally {
      input.remove();
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    }
  }
}

export function CopyButton({
  value,
  label,
  copiedLabel = "Copied!",
}: {
  value: string;
  label: string;
  copiedLabel?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timeout = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timeout.current), []);
  const Icon = copied ? Check : Copy;
  const text = copied ? copiedLabel : label;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<Button type="button" variant="ghost" size="icon-sm" />}
        aria-label={text}
        className={cn(
          "text-muted-foreground hover:text-foreground",
          copied && "text-success hover:text-success",
        )}
        onClick={async (event) => {
          event.preventDefault();
          event.stopPropagation();
          try {
            await copyText(value);
            window.clearTimeout(timeout.current);
            setCopied(true);
            timeout.current = window.setTimeout(() => setCopied(false), 2000);
          } catch {
            toast.error("Couldn’t copy to the clipboard");
          }
        }}
      >
        <Icon className="size-3.5" />
      </TooltipTrigger>
      <TooltipContent>{text}</TooltipContent>
    </Tooltip>
  );
}
