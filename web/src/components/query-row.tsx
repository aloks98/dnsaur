import { CircleAlert } from "lucide-react";
import { cn } from "@e412/rnui-react";
import type { QueryEntry } from "../api/types";
import { clockTime, decisionTone } from "../lib/query-rows";

export function Decision({ value }: { value: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 capitalize", decisionTone(value))}>
      {value === "error" && <CircleAlert size={14} />}
      {value}
    </span>
  );
}

export function CompactQuery({ entry, hostname }: { entry: QueryEntry; hostname?: string }) {
  return (
    <>
      <span className="min-w-0 flex-1 text-left">
        <span className="block truncate font-mono text-sm font-medium" title={entry.q_name}>
          {entry.q_name || "—"}
        </span>
        <span className="mt-1 block truncate text-xs text-muted-foreground">
          {clockTime(entry.at)} · {entry.q_type} · {hostname || entry.client_ip || "—"}
        </span>
      </span>
      <span className="w-24 shrink-0 text-left text-[13px] font-medium">
        <Decision value={entry.decision} />
      </span>
    </>
  );
}
