import { type ReactNode, useRef, useState } from "react";
import { Ellipsis, Download, TriangleAlert, Upload, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import type { Zone } from "../../api/types";
import {
  useExportZoneFile,
  useImportZoneFile,
  zoneFileErrors,
  type ZoneFileDiff,
  type ZoneRecordChange,
} from "../../hooks/use-zones";
import { useSharedReadOnly } from "../../hooks/use-sync";
import { formatBytes } from "../../lib/format";

/** Cap the number of visible rows in each diff group. */
const MAX_DIFF_ROWS = 5;

/** What the dialog's header band needs to name the file, known synchronously
 * from the File itself — before its bytes have been read, which is what lets
 * the dialog open the instant a file is chosen. */
interface FileMeta {
  name: string;
  size: number;
}

/** The file the admin picked, held as text because that's what gets posted:
 * the endpoint takes the master file in a JSON field, not a multipart upload,
 * so the bytes are read once here and sent twice — dry run, then commit. */
interface ChosenFile extends FileMeta {
  content: string;
}

/** Idle is "no dialog"; choosing a file is what opens it. */
type ImportPhase =
  | { kind: "idle" }
  | { kind: "checking"; file: FileMeta; token: number }
  | { kind: "diff"; file: ChosenFile; diff: ZoneFileDiff }
  | { kind: "rejected"; file: FileMeta; errors: string[] };

/** Per-bucket presentation. */
const DIFF_TONES = {
  add: {
    label: "Added",
    sign: "+",
    text: "text-success-foreground",
    mark: "shadow-[inset_3px_0_0_var(--success)]",
  },
  change: {
    label: "Changed",
    sign: "~",
    text: "text-warning-foreground",
    mark: "shadow-[inset_3px_0_0_var(--warning)]",
  },
  delete: {
    label: "Deleted",
    // U+2212 MINUS SIGN, not a hyphen: it sits at the same width and height
    // as the "+" above it, which a hyphen does not, and these three counts
    // are read as a column.
    sign: "−",
    text: "text-destructive-foreground",
    mark: "shadow-[inset_3px_0_0_var(--destructive)]",
  },
} as const;

function changeTransition(change: ZoneRecordChange): string {
  const moved: string[] = [];
  if (change.from.ttl !== change.to.ttl) moved.push(`ttl ${change.from.ttl} → ${change.to.ttl}`);
  if (change.from.enabled !== change.to.enabled) {
    moved.push(change.to.enabled ? "disabled → enabled" : "enabled → disabled");
  }
  return moved.join(" · ");
}

/** One line of the diff: the record, plus what moved if anything did. */
interface DiffRow {
  key: string;
  name: string;
  type: string;
  rdata: string;
  transition: string;
}

function DiffGroup({
  tone,
  rows,
  total,
}: {
  tone: keyof typeof DIFF_TONES;
  rows: DiffRow[];
  total: number;
}) {
  if (total === 0) return null;
  const { label, sign, text, mark } = DIFF_TONES[tone];
  const hidden = total - rows.length;
  return (
    <div>
      <div
        className={cn(
          "sticky top-0 flex items-center gap-2 border-b border-border-muted bg-muted px-4 py-2",
          mark,
        )}
      >
        <span className={cn("font-mono text-xs font-semibold tracking-widest uppercase", text)}>
          {label}
        </span>
        <span className="font-mono text-xs text-muted-foreground">
          {total} {total === 1 ? "record" : "records"}
        </span>
      </div>
      {rows.map((row) => (
        <div
          key={row.key}
          className="grid grid-cols-[16px_minmax(0,1fr)_56px] sm:grid-cols-[16px_minmax(0,196px)_64px_minmax(0,1fr)] items-baseline gap-3 border-b border-border-muted px-4 py-1"
        >
          <span className={cn("font-mono text-xs font-semibold", text)}>{sign}</span>
          <span className="truncate font-mono text-xs" title={row.name}>
            {row.name}
          </span>
          <span className="font-mono text-xs text-muted-foreground">{row.type}</span>
          <span
            className="wrap-anywhere font-mono text-xs max-sm:col-span-2 max-sm:col-start-2"
            title={row.rdata}
          >
            <span className="text-muted-foreground">{row.rdata}</span>
            {row.transition && <span className="text-foreground"> {row.transition}</span>}
          </span>
        </div>
      ))}
      {hidden > 0 && (
        <div className="border-b border-border-muted py-2 pr-4 pl-11 font-mono text-xs text-muted-foreground">
          + {hidden} more
        </div>
      )}
    </div>
  );
}

/** The import dialog's footer, shared by the dry run's wait and the diff. */
function ImportFooter({
  applyLabel,
  applyDisabled,
  onApply,
  onCancel,
}: {
  applyLabel: string;
  applyDisabled: boolean;
  onApply?: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-3 border-t border-border px-4 py-3">
      <span className="flex items-center gap-2 text-xs text-destructive-foreground">
        <TriangleAlert className="size-3.5 shrink-0" aria-hidden="true" />
        Anything not in the file is deleted.
      </span>
      <div className="ml-auto flex items-center gap-2">
        <Button type="button" size="sm" className="text-sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          className="text-sm"
          variant="destructive"
          onClick={onApply}
          disabled={applyDisabled}
        >
          {applyLabel}
        </Button>
      </div>
    </div>
  );
}

/**
 * Export and import for one zone: the zone actions menu, the file input behind
 * Import, and the dialog that makes a destructive replace legible before it happens.
 */
export function ZoneActions({ zone, children }: { zone: Zone; children: ReactNode }) {
  const [phase, setPhase] = useState<ImportPhase>({ kind: "idle" });
  const fileInput = useRef<HTMLInputElement>(null);
  const exportFile = useExportZoneFile();
  const importFile = useImportZoneFile();
  const sharedReadOnly = useSharedReadOnly();
  /** Invalidate pending results when the dialog closes or a newer request starts. */
  const requestToken = useRef(0);

  function closeDialog() {
    // Nothing recalls a request already on the wire, so the outstanding one
    // is disowned rather than cancelled.
    requestToken.current += 1;
    setPhase({ kind: "idle" });
  }

  /**
   * A primary is the only zone whose records are authored here, so it is the only
   * one an import means anything for.
   */
  // Import rewrites the whole record set, so on a replica it is the main's
  // — while export stays offered, because reading is never refused.
  const canImport = zone.type === "primary" && !sharedReadOnly;

  // A dry run or a commit is actually on the wire.
  const requestInFlight = phase.kind === "checking" || importFile.isPending;

  function onExport() {
    exportFile.mutate(
      { id: zone.id, name: zone.name },
      { onError: () => toast.error(`Couldn't export ${zone.name}`) },
    );
  }

  function onFileChosen(event: React.ChangeEvent<HTMLInputElement>) {
    if (requestInFlight) return;

    const picked = event.target.files?.[0];
    // Re-choosing the same file has to re-fire this, and a file input whose value
    // still holds that path won't emit `change` again.
    event.target.value = "";
    if (!picked) return;

    // Opened here, before the read and before the request, so the wait is visible
    // for all of it.
    const meta: FileMeta = { name: picked.name, size: picked.size };
    const token = ++requestToken.current;
    setPhase({ kind: "checking", file: meta, token });

    void picked.text().then(
      (content) => {
        if (requestToken.current !== token) return;
        importFile.mutate(
          { id: zone.id, content, dryRun: true },
          {
            onSuccess: (diff) => {
              if (requestToken.current !== token) return;
              setPhase({ kind: "diff", file: { ...meta, content }, diff });
            },
            onError: (err) => {
              if (requestToken.current !== token) return;
              setPhase({ kind: "rejected", file: meta, errors: zoneFileErrors(err) });
            },
          },
        );
      },
      () => {
        if (requestToken.current !== token) return;
        setPhase({ kind: "idle" });
        toast.error(`Couldn't read ${picked.name}`);
      },
    );
  }

  function onApply() {
    if (phase.kind !== "diff") return;
    const { file } = phase;
    const token = ++requestToken.current;
    importFile.mutate(
      { id: zone.id, content: file.content, dryRun: false },
      {
        // The toast lands whatever the dialog is doing: unlike the dry run,
        // this one wrote to the zone, and that is worth saying even if the
        // dialog it was started from has since been closed.
        onSuccess: (diff) => {
          toast.success(
            `Zone replaced — ${diff.add.length} added, ${diff.change.length} changed, ${diff.delete.length} deleted.`,
          );
          if (requestToken.current !== token) return;
          setPhase({ kind: "idle" });
        },
        // A file that passed the dry run can still be refused now: the zone
        // may have moved underneath it. The same rejected view says so.
        onError: (err) => {
          if (requestToken.current !== token) return;
          setPhase({ kind: "rejected", file, errors: zoneFileErrors(err) });
        },
      },
    );
  }

  const applying = importFile.isPending && phase.kind === "diff";

  // A forwarder holds no records at all — it claims a suffix and routes it — so the
  // file it would export is an SOA and nothing else.
  const canExport = zone.type !== "forwarder";

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Zone actions"
              className="size-11"
            />
          }
        >
          <Ellipsis />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {canExport && (
            <DropdownMenuItem onClick={onExport} disabled={exportFile.isPending}>
              <Download />
              Export
            </DropdownMenuItem>
          )}
          {canImport && (
            <DropdownMenuItem
              onClick={() => fileInput.current?.click()}
              disabled={phase.kind !== "idle"}
            >
              <Upload />
              Import
            </DropdownMenuItem>
          )}
          {children && canExport && <DropdownMenuSeparator />}
          {children}
        </DropdownMenuContent>
      </DropdownMenu>
      {canImport && (
        <input
          ref={fileInput}
          type="file"
          accept=".zone,text/dns,text/plain"
          aria-label="Zone file"
          className="sr-only"
          tabIndex={-1}
          disabled={requestInFlight}
          onChange={onFileChosen}
        />
      )}

      <Dialog
        open={phase.kind !== "idle"}
        onOpenChange={(open) => {
          if (!open) closeDialog();
        }}
      >
        <DialogContent
          showCloseButton={false}
          className="flex max-sm:h-dvh max-sm:w-screen max-sm:max-w-none sm:max-h-[calc(100%-5rem)] sm:w-[900px] flex-col gap-0 rounded-none border border-border bg-card p-0 ring-0 shadow-[0_18px_50px_rgba(0,0,0,0.34)] sm:max-w-[calc(100%-5rem)]"
        >
          {phase.kind !== "idle" && (
            <>
              <div className="flex shrink-0 items-center gap-3 border-b border-border px-4 py-3">
                <DialogTitle className="text-sm font-semibold">Import zone file</DialogTitle>
                <span className="truncate font-mono text-xs text-muted-foreground">
                  {phase.file.name} · {formatBytes(phase.file.size)}
                </span>
                <DialogClose
                  render={
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label="Close"
                      className="ml-auto shrink-0"
                    />
                  }
                >
                  <X />
                </DialogClose>
              </div>
              <DialogDescription className="sr-only">
                Review what this file would change before applying it.
              </DialogDescription>
            </>
          )}

          {/* The dry run's wait. */}
          {phase.kind === "checking" && (
            <>
              <div className="min-h-0 flex-1 overflow-y-auto">
                {/* <output> rather than a <p role="status">: it carries that
                    role implicitly, so the wait is announced rather than
                    passing silently for anyone not watching the dialog.
                    `block` because it is inline by default. */}
                <output className="block p-6 text-center text-sm text-muted-foreground">
                  Checking what this file would change…
                </output>
              </div>
              <ImportFooter applyLabel="Checking…" applyDisabled onCancel={closeDialog} />
            </>
          )}

          {phase.kind === "diff" && (
            <>
              <div className="flex shrink-0 items-center gap-3 border-b border-border px-4 py-2 font-mono text-xs">
                <span className="text-success-foreground">+{phase.diff.add.length} added</span>
                <span className="text-warning-foreground">~{phase.diff.change.length} changed</span>
                <span className="text-destructive-foreground">
                  −{phase.diff.delete.length} deleted
                </span>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto">
                {/* Re-importing a file that was just exported is the ordinary
                    way to reach this, and three empty groups under three
                    zeroes would read as a failure to load rather than as the
                    answer "nothing would change". */}
                {phase.diff.add.length === 0 &&
                  phase.diff.change.length === 0 &&
                  phase.diff.delete.length === 0 && (
                    <p className="p-6 text-center text-sm text-muted-foreground">
                      This file matches the zone. Applying it would change nothing.
                    </p>
                  )}
                <DiffGroup
                  tone="add"
                  total={phase.diff.add.length}
                  rows={phase.diff.add.slice(0, MAX_DIFF_ROWS).map((r, i) => ({
                    key: `add-${i}`,
                    name: r.name,
                    type: r.type,
                    rdata: r.rdata,
                    transition: "",
                  }))}
                />
                <DiffGroup
                  tone="change"
                  total={phase.diff.change.length}
                  rows={phase.diff.change.slice(0, MAX_DIFF_ROWS).map((c, i) => ({
                    key: `change-${i}`,
                    name: c.to.name,
                    type: c.to.type,
                    rdata: c.to.rdata,
                    transition: changeTransition(c),
                  }))}
                />
                <DiffGroup
                  tone="delete"
                  total={phase.diff.delete.length}
                  rows={phase.diff.delete.slice(0, MAX_DIFF_ROWS).map((r, i) => ({
                    key: `delete-${i}`,
                    name: r.name,
                    type: r.type,
                    rdata: r.rdata,
                    transition: "",
                  }))}
                />
              </div>
              <ImportFooter
                applyLabel={applying ? "Applying…" : "Apply"}
                applyDisabled={applying}
                onApply={onApply}
                onCancel={closeDialog}
              />
            </>
          )}

          {phase.kind === "rejected" && (
            <>
              <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-2 shadow-[inset_3px_0_0_var(--destructive)]">
                <span className="text-xs font-medium text-destructive-foreground">
                  File rejected — nothing was written.
                </span>
                <span className="font-mono text-xs text-muted-foreground">
                  {phase.errors.length} {phase.errors.length === 1 ? "problem" : "problems"}
                </span>
              </div>
              {/* Rendered exactly as they arrived, one per line. */}
              <div className="min-h-0 flex-1 overflow-y-auto">
                {phase.errors.map((message, i) => (
                  <p
                    key={`${i}-${message}`}
                    className="border-b border-border-muted px-4 py-1 font-mono text-xs text-destructive-foreground"
                  >
                    {message}
                  </p>
                ))}
              </div>
              <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-3">
                <Button
                  type="button"
                  size="sm"
                  className="text-sm"
                  variant="ghost"
                  onClick={closeDialog}
                >
                  Close
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className="text-sm"
                  variant="outline"
                  onClick={() => fileInput.current?.click()}
                >
                  Choose file
                </Button>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
