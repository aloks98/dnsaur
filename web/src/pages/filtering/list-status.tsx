import { cn } from "@e412/rnui-react";
import { TriangleAlert } from "lucide-react";
import type { List } from "../../api/types";
import { relativeTime } from "../../lib/format";

export function needsAttention(list: List) {
  return list.enabled && ["failed", "empty", "stale"].includes(list.last_status);
}

export function listStatus(list: List) {
  if (!list.enabled) return { label: "Disabled" };
  switch (list.last_status) {
    case "ok":
      return { label: "Active" };
    case "stale":
      return {
        label: "Using saved copy",
        detail: `Last updated ${relativeTime(list.last_refreshed)}`,
      };
    case "empty":
      return { label: "No entries", detail: list.last_error };
    case "failed":
      return { label: "Download failed", detail: list.last_error };
    default:
      return { label: "Pending", detail: "Added but not yet fetched." };
  }
}

export function ListHealth({ list }: { list: List }) {
  const { label, detail } = listStatus(list);
  const saved = list.last_status === "stale";
  const warning = needsAttention(list);
  return (
    <div className="min-w-0 [overflow-wrap:anywhere]">
      <div
        className={cn(
          "flex items-center gap-2 font-medium",
          warning && !saved && "text-destructive",
          !list.enabled && "text-muted-foreground",
        )}
      >
        {warning ? (
          <TriangleAlert className={cn("size-3.5 shrink-0", saved && "text-warn")} />
        ) : (
          <span
            aria-hidden
            className={cn(
              "size-[7px] shrink-0",
              list.enabled && list.last_status === "ok" ? "bg-success" : "bg-muted-foreground",
            )}
          />
        )}
        <span>{label}</span>
      </div>
      {detail && <p className="mt-0.5 text-[13px] text-muted-foreground">{detail}</p>}
    </div>
  );
}
