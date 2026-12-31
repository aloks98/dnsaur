import { useMemo, useState, type ReactNode } from "react";
import { Pencil, RefreshCw, Trash2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { useForm, useWatch, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Field, FieldLabel, FieldError } from "@/components/ui/field";
import { controlProps } from "@/lib/field";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useReadOnly } from "../../hooks/use-auth";
import { PHONE, useMediaQuery } from "../../hooks/use-media-query";
import {
  COMPACT_TOOLBAR,
  AddButton,
  FilterButton,
  heading,
  RowActions,
  SearchField,
  selectStyle,
  toggleStyle,
  toolbar,
} from "./controls";
import { Editor, editorSelect, inputStyle, RenameEditor } from "./editor";
import { ListHealth, listStatus, needsAttention } from "./list-status";
import { ApiError } from "../../api/client";
import type { List, ListStatus } from "../../api/types";
import {
  useAddList,
  useDeleteList,
  useLists,
  useRefreshFilters,
  useRefreshList,
  useRenameList,
  useToggleList,
} from "../../hooks/use-filters";
import { useSharedReadOnly } from "../../hooks/use-sync";
import { formatDuration, relativeTime } from "../../lib/format";
import { deriveListName } from "../../lib/list-name";
import { ManagedNotice } from "../../components/managed-notice";
import { StaleDataAlert } from "../../components/stale-data-alert";
import { ConfirmDestructiveDialog } from "../dialogs";

function schedule(list: List): string {
  const checked = list.last_attempt
    ? `Checked ${relativeTime(list.last_attempt)}`
    : "Not checked yet";
  if (!list.next_refresh_at) return checked;
  return `${checked} · next in ${formatDuration(list.next_refresh_at - Date.now())}`;
}

/** Mirrors the server's own check (net/url.Parse + scheme/host, see
 * internal/api/filters_handlers.go's handleListCreate) so a bad URL never
 * reaches the network — the 400 the server would return is caught inline
 * instead. One refinement rather than a chain: each step depends on the
 * previous having parsed, and each has its own message. */
const listUrlSchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message });
    if (!value) return fail("URL is required");
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return fail("Enter a valid URL, e.g. https://example.com/hosts");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return fail("URL must start with http:// or https://");
    }
    if (!parsed.host) return fail("URL must include a host");
  });

const addListSchema = z.object({
  url: listUrlSchema,
  kind: z.enum(["block", "allow"]),
  // Optional: blank means "use the server's URL-derived default", shown live as the
  // field's placeholder.
  name: z.string().trim().max(120, "Name is too long (max 120)"),
});
type AddListValues = z.infer<typeof addListSchema>;
const ADD_LIST_DEFAULTS: AddListValues = { url: "", kind: "block", name: "" };

function AddList({ onClose }: { onClose: () => void }) {
  const add = useAddList();
  const form = useForm<AddListValues>({
    resolver: zodResolver(addListSchema),
    defaultValues: ADD_LIST_DEFAULTS,
  });
  const url = useWatch({ control: form.control, name: "url" }).trim();

  return (
    <Editor
      title="Add list"
      columns="lg:grid-cols-[1.45fr_1fr_0.77fr_214px]"
      onClose={onClose}
      pending={add.isPending}
      hint="Applies to all existing groups. Change assignments in Groups & clients."
      onSubmit={form.handleSubmit((values) =>
        add.mutate(values, {
          onSuccess: () => {
            toast.success("List added — refreshing now");
            onClose();
          },
          onError: (err) =>
            toast.error(err instanceof ApiError ? err.message : "Couldn't add the list"),
        }),
      )}
    >
      <Controller
        control={form.control}
        name="url"
        render={({ field, fieldState }) => (
          <Field data-invalid={fieldState.invalid}>
            <FieldLabel htmlFor={field.name}>List URL</FieldLabel>

            <Input
              {...field}
              {...controlProps(field.name, fieldState)}
              inputMode="url"
              autoComplete="off"
              placeholder="https://example.com/hosts"
              className={cn(inputStyle, "font-mono")}
            />

            {fieldState.error && (
              <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
            )}
          </Field>
        )}
      />
      <Controller
        control={form.control}
        name="name"
        render={({ field, fieldState }) => (
          <Field data-invalid={fieldState.invalid}>
            <FieldLabel htmlFor={field.name}>Name (optional)</FieldLabel>

            <Input
              {...field}
              {...controlProps(field.name, fieldState)}
              autoComplete="off"
              placeholder={url ? deriveListName(url) : "Use name from URL"}
              className={inputStyle}
            />

            {fieldState.error && (
              <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
            )}
          </Field>
        )}
      />
      <Controller
        control={form.control}
        name="kind"
        render={({ field, fieldState }) => (
          <Field data-invalid={fieldState.invalid}>
            <FieldLabel htmlFor={field.name}>Kind</FieldLabel>

            <NativeSelect
              {...field}
              {...controlProps(field.name, fieldState)}
              className={editorSelect}
            >
              <option value="block">Block</option>
              <option value="allow">Allow</option>
            </NativeSelect>
          </Field>
        )}
      />
    </Editor>
  );
}

const grid =
  "lg:grid lg:grid-cols-[minmax(0,1fr)_8%_8%_minmax(224px,21%)_11%_60px_44px] items-center gap-4 px-4 sm:px-6";

function ListRow({
  list,
  onRename,
  onDelete,
  editing,
}: {
  list: List;
  onRename: () => void;
  onDelete: () => void;
  editing: boolean;
}) {
  const readOnly = useSharedReadOnly();
  const viewer = useReadOnly();
  const toggle = useToggleList();
  const refresh = useRefreshList();
  const retry = needsAttention(list) && !viewer;
  const kind = list.kind === "allow" ? "Allow" : "Block";
  const entries = list.last_status === "pending" ? "—" : list.entry_count.toLocaleString();
  const checked = list.last_attempt ? relativeTime(list.last_attempt) : "Never";
  function refreshOne() {
    refresh.mutate(list.id, {
      onSuccess: (updated) => {
        if (needsAttention(updated)) toast.error(`${list.name} · ${listStatus(updated).label}`);
        else toast.success(`Refreshed ${list.name}`);
      },
      onError: () => toast.error(`Couldn't refresh ${list.name}`),
    });
  }
  return (
    <div
      data-slot="list-row"
      className={cn(
        grid,
        "grid min-h-[74px] grid-cols-[minmax(0,1fr)_44px_44px] gap-x-1 gap-y-0 border-b py-2 text-sm lg:gap-x-4 lg:py-3",
      )}
    >
      <div className="min-w-0">
        <p className="text-sm font-medium [overflow-wrap:anywhere]">{list.name}</p>
        <p
          className="mt-1 truncate font-mono text-xs text-muted-foreground max-lg:hidden"
          title={list.url}
        >
          {list.url}
        </p>
        <p className="text-xs text-muted-foreground lg:hidden">
          {kind} · {entries} {list.entry_count === 1 ? "entry" : "entries"}
        </p>
      </div>
      <span className="max-lg:hidden">{kind}</span>
      <span className="text-right font-mono max-lg:hidden lg:pr-4">{entries}</span>
      <div className="flex items-start justify-between gap-2 max-lg:col-span-3 max-lg:row-start-2 max-lg:text-xs lg:items-center">
        <ListHealth list={list} />
        {retry ? (
          <Button
            type="button"
            variant="ghost"
            className="relative h-auto shrink-0 px-1 py-0 text-primary after:absolute after:inset-x-0 after:top-0 after:h-10 lg:after:-top-2"
            aria-label={`Retry ${list.name}`}
            disabled={refresh.isPending}
            onClick={refreshOne}
          >
            {refresh.isPending ? "Retrying…" : "Retry"}
          </Button>
        ) : (
          <span className="shrink-0 text-muted-foreground lg:hidden">{checked}</span>
        )}
      </div>
      <span className="text-muted-foreground max-lg:hidden" title={schedule(list)}>
        {checked}
      </span>
      <Switch
        checked={list.enabled}
        disabled={toggle.isPending || readOnly}
        className={cn(toggleStyle, "justify-self-center")}
        onCheckedChange={(enabled) =>
          toggle.mutate(
            { id: list.id, enabled },
            {
              onError: () => toast.error(`Couldn't ${enabled ? "enable" : "disable"} ${list.name}`),
            },
          )
        }
        aria-label={`${list.enabled ? "Disable" : "Enable"} ${list.name}`}
      />
      <RowActions
        name={list.name}
        actions={[
          {
            label: "Refresh",
            icon: RefreshCw,
            disabled: viewer || refresh.isPending || !list.enabled,
            onClick: refreshOne,
          },
          { label: "Rename", icon: Pencil, disabled: readOnly || editing, onClick: onRename },
          {
            label: "Delete",
            icon: Trash2,
            disabled: readOnly || editing,
            destructive: true,
            onClick: onDelete,
          },
        ]}
      >
        <span className="font-mono">{list.url}</span>
        <span>{schedule(list)}</span>
        {!!list.last_refreshed && <span>Refreshed {relativeTime(list.last_refreshed)}</span>}
        {list.last_error && <span>{list.last_error}</span>}
      </RowActions>
    </div>
  );
}

type StatusFilter = "" | "attention" | "disabled" | ListStatus;
export function ListsTab() {
  const lists = useLists();
  const deleteList = useDeleteList();
  const rename = useRenameList();
  const refresh = useRefreshFilters();
  const viewer = useReadOnly();
  const sharedReadOnly = useSharedReadOnly();
  const phone = useMediaQuery(PHONE);
  const compact = useMediaQuery(COMPACT_TOOLBAR);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [kindFilter, setKindFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("");
  const [deleteTarget, setDeleteTarget] = useState<List | null>(null);
  const [editor, setEditor] = useState<"add" | List | null>(null);
  const all = useMemo(() => lists.data ?? [], [lists.data]);
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return all.filter((l) => {
      if (kindFilter && kindFilter !== l.kind) return false;
      if (
        statusFilter === "attention"
          ? !needsAttention(l)
          : statusFilter && statusFilter !== (l.enabled ? l.last_status : "disabled")
      )
        return false;
      return !q || l.name.toLowerCase().includes(q) || l.url.toLowerCase().includes(q);
    });
  }, [all, search, kindFilter, statusFilter]);

  function onConfirmDelete() {
    if (!deleteTarget) return;
    deleteList.mutate(deleteTarget.id, {
      onSuccess: () => {
        toast.success("List deleted");
        setDeleteTarget(null);
      },
      onError: () => toast.error(`Couldn't delete ${deleteTarget.name}`),
    });
  }
  let body: ReactNode;
  if (lists.isPending) {
    body = (
      <div className="flex flex-col gap-2 p-4" aria-hidden="true">
        {Array.from({ length: 5 }).map((_, i) => (
          <Skeleton key={i} className="h-10 w-full" />
        ))}
      </div>
    );
  } else if (lists.data === undefined) {
    body = (
      <div className="p-4">
        <Alert variant="destructive">
          <TriangleAlert />
          <AlertTitle>Couldn&apos;t load filter lists</AlertTitle>
          <AlertDescription>Try refreshing the page.</AlertDescription>
        </Alert>
      </div>
    );
  } else if (all.length === 0) {
    body = <p className="p-6 text-center text-sm text-muted-foreground">No filter lists yet.</p>;
  } else if (shown.length === 0) {
    body = (
      <p className="p-6 text-center text-sm text-muted-foreground">
        No lists match this filter.{" "}
        <Button
          type="button"
          variant="link"
          size="sm"
          className="text-sm"
          onClick={() => {
            setSearch("");
            setKindFilter("");
            setStatusFilter("");
          }}
        >
          Clear it
        </Button>
      </p>
    );
  } else {
    body = shown.map((list) => (
      <ListRow
        key={list.id}
        list={list}
        editing={!!editor}
        onRename={() => setEditor(list)}
        onDelete={() => setDeleteTarget(list)}
      />
    ));
  }
  const filters = (
    <>
      <NativeSelect
        className={cn(selectStyle, "sm:w-[130px]")}
        value={kindFilter}
        onChange={(e) => setKindFilter(e.target.value)}
        aria-label="Filter by kind"
      >
        <option value="">All kinds</option>
        <option value="block">Block</option>
        <option value="allow">Allow</option>
      </NativeSelect>
      <NativeSelect
        className={cn(selectStyle, "sm:w-[172px]")}
        value={statusFilter}
        onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
        aria-label="Filter by status"
      >
        <option value="">Any status</option>
        <option value="attention">Needs attention</option>
        <option value="ok">Active</option>
        <option value="stale">Using saved copy</option>
        <option value="failed">Download failed</option>
        <option value="empty">No entries</option>
        <option value="pending">Pending</option>
        <option value="disabled">Disabled</option>
      </NativeSelect>
    </>
  );
  return (
    <div className="min-h-0 flex-1 overflow-y-auto text-sm">
      {editor === "add" ? (
        <AddList onClose={() => setEditor(null)} />
      ) : editor ? (
        <RenameEditor
          name={editor.name}
          listDefault={deriveListName(editor.url)}
          pending={rename.isPending}
          onClose={() => setEditor(null)}
          onSave={(name) =>
            rename.mutate(
              { id: editor.id, name },
              {
                onSuccess: () => {
                  toast.success("List renamed");
                  setEditor(null);
                },
                onError: (err) =>
                  toast.error(
                    err instanceof ApiError ? err.message : `Couldn't rename ${editor.name}`,
                  ),
              },
            )
          }
        />
      ) : (
        <>
          <div className={toolbar}>
            <SearchField
              label="Search lists"
              placeholder={phone ? "Find a list" : "Find a list or URL"}
              value={search}
              onChange={setSearch}
            />
            {compact ? (
              <FilterButton
                active={!!(statusFilter || kindFilter)}
                open={filtersOpen}
                toggle={() => setFiltersOpen(!filtersOpen)}
              />
            ) : (
              filters
            )}
            <Button
              type="button"
              variant="ghost"
              aria-label="Refresh all"
              disabled={viewer || refresh.isPending}
              className="ml-auto h-11 shrink-0 text-primary max-sm:w-11 sm:h-10 sm:w-36 lg:mr-2"
              onClick={() =>
                refresh.mutate(undefined, {
                  onSuccess: () => toast.success("Refreshing filter lists…"),
                  onError: () => toast.error("Couldn't start a refresh — try again"),
                })
              }
            >
              <RefreshCw className={refresh.isPending ? "animate-spin" : undefined} />
              {!phone && (refresh.isPending ? "Refreshing…" : "Refresh all")}
            </Button>
            {!compact && sharedReadOnly && <ManagedNotice />}
            <AddButton label="Add list" onClick={() => setEditor("add")} />
          </div>
          {compact && filtersOpen && (
            <div className="grid grid-cols-[2fr_3fr] gap-2 px-4 pb-3">{filters}</div>
          )}
          {compact && sharedReadOnly && (
            <div className="px-4 pb-2">
              <ManagedNotice />
            </div>
          )}
        </>
      )}
      {lists.isError && lists.data !== undefined && (
        <StaleDataAlert
          what="filter lists"
          onRetry={() => void lists.refetch()}
          isRetrying={lists.isFetching}
        />
      )}
      <div className={cn(grid, heading, "sticky top-0 z-10")}>
        <span>List</span>
        <span>Kind</span>
        <span className="pr-4 text-right">Entries</span>
        <span>Status</span>
        <span>Last checked</span>
        <span className="text-center">Enabled</span>
      </div>
      {body}
      <ConfirmDestructiveDialog
        confirmLabel="Delete list"
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title="Delete this list?"
        description={
          deleteTarget && (
            <>
              <span className="font-medium text-foreground">{deleteTarget.name}</span> (
              <code className="font-mono break-all">{deleteTarget.url}</code>) stops being fetched,
              and its entries stop being enforced.
            </>
          )
        }
        isPending={deleteList.isPending}
        onConfirm={onConfirmDelete}
      />
    </div>
  );
}
