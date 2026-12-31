import { useMemo, useState } from "react";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { NativeSelect } from "@/components/ui/native-select";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { ChevronRight, Info, Pencil, Plus, Trash2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { ApiError } from "../../api/client";
import type { Client, Group } from "../../api/types";
import { useClients, useDeleteClient } from "../../hooks/use-clients";
import {
  useGroups,
  useGroupLists,
  useRenameGroup,
  useSetGroupLists,
  useDeleteGroup,
  useToggleGroup,
} from "../../hooks/use-groups";
import { useLists } from "../../hooks/use-filters";
import { useLeaseHostnames } from "../../hooks/use-dhcp";
import { useSharedReadOnly } from "../../hooks/use-sync";
import { PHONE, useMediaQuery } from "../../hooks/use-media-query";
import { DEFAULT_GROUP_ID } from "../../lib/query-rows";
import { ManagedNotice } from "../../components/managed-notice";
import { PauseControl } from "../../components/pause-control";
import { StaleDataAlert } from "../../components/stale-data-alert";
import { ConfirmDestructiveDialog } from "../dialogs";
import { AddButton, heading, RowActions, selectStyle, toggleStyle } from "./controls";
import { RenameEditor } from "./editor";
import { AddClientRow, AddGroupRow } from "./group-editors";
import { ListAssignments } from "./assignments";

/** Which group a client lands in, on demand. Same treatment as the Rules
 * tab's match order: the sequence is the answer, so the popover is a list
 * and nothing else. */
function ClientMatchingPopover() {
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            className="h-10 text-primary max-sm:w-11"
            aria-label="Client matching"
            variant="ghost"
          />
        }
      >
        <Info />
        <span className="max-sm:hidden">Client matching</span>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 max-w-[calc(100vw-2rem)] p-0">
        <p className="border-b border-border px-3 py-2 font-mono text-xs font-semibold tracking-widest text-muted-foreground uppercase">
          First match wins
        </p>
        <ol className="flex flex-col">
          {[
            { label: "exact IP", pinned: true },
            { label: "CIDR, longest prefix first", pinned: true },
            { label: "default", pinned: false },
          ].map((stage, i) => (
            <li
              key={stage.label}
              className={cn(
                "grid grid-cols-[22px_1fr] items-center gap-2 border-b border-border-muted px-3 py-2 last:border-b-0",
                stage.pinned && "bg-accent",
              )}
            >
              <span className="font-mono text-xs text-muted-foreground">{i + 1}.</span>
              <span
                className={cn(
                  "font-mono text-sm",
                  stage.pinned ? "font-semibold text-foreground" : "text-muted-foreground",
                )}
              >
                {stage.label}
              </span>
            </li>
          ))}
        </ol>
        <p className="p-3 text-muted-foreground">
          A MAC address uses the IP of its current DHCP lease. Enter it as mac:aa:bb:cc:dd:ee:ff.
        </p>
      </PopoverContent>
    </Popover>
  );
}

function GroupRow({
  group,
  clientCount,
  selected,
  editing,
  onSelect,
  onRename,
  onLists,
}: {
  group: Group;
  clientCount?: number;
  selected: boolean;
  editing: boolean;
  onSelect: () => void;
  onRename: () => void;
  onLists: () => void;
}) {
  const toggle = useToggleGroup();
  const remove = useDeleteGroup();
  const lists = useGroupLists(group.id);
  const readOnly = useSharedReadOnly();
  const [confirm, setConfirm] = useState(false);
  const fallback = group.id === DEFAULT_GROUP_ID;
  const deleteReason = fallback
    ? "The fallback group can't be deleted."
    : clientCount === undefined
      ? "Wait for client counts to load before deleting."
      : clientCount
        ? `Move its ${clientCount} ${clientCount === 1 ? "client" : "clients"} first to delete it.`
        : null;
  const count = lists.data?.length;
  return (
    <div
      data-slot="group-row"
      className={cn(
        "flex min-h-16 items-center gap-1 border-b px-4 py-1 sm:min-h-[81px] lg:px-6",
        selected && "bg-primary/5 dark:bg-primary/15",
      )}
    >
      <div className="min-w-0 flex-1">
        <button
          type="button"
          aria-label={group.name}
          aria-pressed={selected}
          onClick={onSelect}
          disabled={editing}
          className="flex min-h-11 w-full flex-col justify-center gap-1 text-left hover:underline"
        >
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium [overflow-wrap:anywhere]">{group.name}</span>
            {!group.enabled && (
              <span className="flex items-center gap-1 text-sm">
                <TriangleAlert className="size-3.5 text-warn" />
                Disabled
              </span>
            )}
          </span>
          <span className="text-xs text-muted-foreground">
            {clientCount === undefined
              ? "Clients unavailable"
              : `${clientCount} ${clientCount === 1 ? "client" : "clients"}`}
            {fallback && " · Fallback"}
          </span>
        </button>
        {group.enabled && (
          <PauseControl scopeName={group.name} groupId={group.id} variant="paused" />
        )}
      </div>
      {lists.isError ? (
        <Button
          variant="ghost"
          aria-label={`Can't load lists for ${group.name}, retry`}
          className="h-11 text-destructive"
          disabled={lists.isFetching}
          onClick={() => void lists.refetch()}
        >
          Retry
        </Button>
      ) : (
        <Button
          type="button"
          variant="ghost"
          className="h-11 px-2 text-primary"
          onClick={onLists}
          disabled={editing || count === undefined}
          aria-label={`Lists for ${group.name}${count === undefined ? "" : ` (${count})`}`}
        >
          {count === undefined ? "Lists…" : `${count} ${count === 1 ? "list" : "lists"}`}
          <ChevronRight className="size-3.5" />
        </Button>
      )}
      <RowActions
        name={group.name}
        actions={[
          { label: "Rename", icon: Pencil, disabled: readOnly || editing, onClick: onRename },
          {
            label: "Delete",
            icon: Trash2,
            disabled: readOnly || !!deleteReason || editing,
            destructive: true,
            onClick: () => setConfirm(true),
          },
        ]}
      >
        <div className="flex min-h-11 items-center justify-between text-sm text-foreground">
          Enabled
          <Switch
            className={toggleStyle}
            checked={group.enabled}
            disabled={readOnly || toggle.isPending}
            aria-label={`${group.enabled ? "Disable" : "Enable"} ${group.name}`}
            onCheckedChange={(enabled) =>
              toggle.mutate(
                { id: group.id, enabled },
                {
                  onError: () =>
                    toast.error(`Couldn't ${enabled ? "enable" : "disable"} ${group.name}`),
                },
              )
            }
          />
        </div>
        {group.enabled ? (
          <PauseControl scopeName={group.name} groupId={group.id} />
        ) : (
          <p>
            {fallback
              ? "Nothing is blocked for any device not pinned to another group."
              : "Nothing is blocked for this group’s clients."}
          </p>
        )}
        {deleteReason && <p>{deleteReason}</p>}
      </RowActions>
      <ConfirmDestructiveDialog
        confirmLabel="Delete group"
        open={confirm}
        onOpenChange={setConfirm}
        title={`Delete ${group.name}?`}
        description="Its rules and list assignments go with it."
        isPending={remove.isPending}
        disabled={!!deleteReason || readOnly}
        onConfirm={() =>
          remove.mutate(group.id, {
            onSuccess: () => {
              toast.success(`${group.name} deleted`);
              setConfirm(false);
            },
            onError: (err) =>
              toast.error(
                err instanceof ApiError && err.status === 409
                  ? `Can't delete ${group.name} — it's still in use`
                  : `Couldn't delete ${group.name}`,
              ),
          })
        }
      />
    </div>
  );
}

function LoadError({ what, retry }: { what: string; retry: () => void }) {
  return (
    <Alert variant="destructive" className="flex flex-wrap items-center justify-between gap-2">
      <AlertTitle>Couldn't load {what}</AlertTitle>
      <Button variant="outline" onClick={retry}>
        Retry
      </Button>
    </Alert>
  );
}

type Panel =
  | { type: "add-group" | "add-client" }
  | { type: "rename"; group: Group }
  | { type: "assign"; id: number };
const sectionTitle =
  "flex min-h-[58px] flex-wrap items-center gap-2 border-b px-4 sm:min-h-[72px] lg:px-6";

export function GroupsClientsTab() {
  const groups = useGroups();
  const clients = useClients();
  const lists = useLists();
  const deleteClient = useDeleteClient();
  const rename = useRenameGroup();
  const sharedReadOnly = useSharedReadOnly();
  const leaseHostnames = useLeaseHostnames();
  const phone = useMediaQuery(PHONE);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Client | null>(null);
  const allGroups = groups.data ?? [];
  const groupById = new Map(allGroups.map((g) => [g.id, g]));
  const selected = selectedId !== null ? groupById.get(selectedId) : undefined;
  const assigning = panel?.type === "assign" ? groupById.get(panel.id) : undefined;
  const renaming = panel?.type === "rename" ? panel.group : undefined;
  const assignment = useSetGroupLists();
  const editing = !!renaming || panel?.type === "add-group" || panel?.type === "add-client";
  const busy = editing || assignment.isPending;
  const close = () => setPanel(null);
  const clientCounts = useMemo(() => {
    if (!clients.isSuccess) return;
    const counts = new Map<number, number>();
    for (const client of clients.data)
      counts.set(client.group_id, (counts.get(client.group_id) ?? 0) + 1);
    return counts;
  }, [clients.isSuccess, clients.data]);
  const shown = selected ? clients.data?.filter((c) => c.group_id === selected.id) : clients.data;
  const clientGrid = cn(
    "px-4 lg:px-6 lg:grid lg:items-center lg:gap-3",
    selected
      ? "lg:grid-cols-[1fr_1.4fr_minmax(118px,0.7fr)_44px]"
      : "lg:grid-cols-[1fr_1.28fr_0.65fr_minmax(118px,1.08fr)_44px]",
  );
  const stale = (groups.isError && groups.data) || (clients.isError && clients.data);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto text-sm lg:flex lg:flex-col">
      {stale && (
        <StaleDataAlert
          what="groups and clients"
          onRetry={() => {
            void groups.refetch();
            void clients.refetch();
          }}
          isRetrying={groups.isFetching || clients.isFetching}
        />
      )}
      <div className="min-h-0 flex-1 lg:grid lg:grid-cols-[min(30%,380px)_minmax(0,1fr)]">
        <section aria-label="Groups" className="lg:overflow-y-auto lg:border-r">
          <div className={sectionTitle}>
            <h2 className="mr-auto text-lg font-bold">Groups</h2>
            {sharedReadOnly && <ManagedNotice />}
            <Button
              variant={phone ? "ghost" : "outline"}
              className="h-11 text-primary sm:h-10 sm:w-[126px] sm:bg-white dark:sm:bg-card"
              disabled={sharedReadOnly || busy || !lists.isSuccess}
              onClick={() => setPanel({ type: "add-group" })}
            >
              <Plus />
              Add group
            </Button>
          </div>
          {lists.isError && <LoadError what="filter lists" retry={() => void lists.refetch()} />}
          <button
            type="button"
            onClick={() => {
              setSelectedId(null);
              close();
            }}
            disabled={busy}
            aria-pressed={!selected && !assigning}
            className="hidden min-h-[54px] w-full items-center justify-between border-b px-6 font-medium text-primary hover:bg-card aria-pressed:bg-primary/5 lg:flex dark:aria-pressed:bg-primary/15"
          >
            All clients{" "}
            <span className="text-muted-foreground">
              {clients.isSuccess ? clients.data.length : "—"}
            </span>
          </button>
          {groups.isPending ? (
            <Skeleton className="m-4 h-16" />
          ) : !groups.data ? (
            <LoadError what="groups" retry={() => void groups.refetch()} />
          ) : (
            allGroups.map((group) => (
              <GroupRow
                key={group.id}
                group={group}
                clientCount={clientCounts ? (clientCounts.get(group.id) ?? 0) : undefined}
                selected={(assigning ?? selected)?.id === group.id}
                editing={busy}
                onRename={() => setPanel({ type: "rename", group })}
                onLists={() => setPanel({ type: "assign", id: group.id })}
                onSelect={() => {
                  close();
                  setSelectedId(!assigning && selected?.id === group.id ? null : group.id);
                }}
              />
            ))
          )}
        </section>
        <section
          aria-label="Clients"
          key={assigning?.id ?? "clients"}
          className="min-w-0 lg:overflow-y-auto"
        >
          {assigning ? (
            <ListAssignments group={assigning} update={assignment} onClose={close} />
          ) : (
            <>
              {panel?.type === "add-group" && (
                <AddGroupRow allLists={lists.data ?? []} onClose={close} />
              )}
              {renaming && (
                <RenameEditor
                  name={renaming.name}
                  pending={rename.isPending}
                  onClose={close}
                  onSave={(name) =>
                    rename.mutate(
                      { id: renaming.id, name },
                      {
                        onSuccess: () => {
                          toast.success("Group renamed");
                          close();
                        },
                        onError: (err) =>
                          toast.error(
                            err instanceof ApiError ? err.message : "Couldn't rename the group",
                          ),
                      },
                    )
                  }
                />
              )}
              <div className={sectionTitle}>
                <h2 className="mr-auto min-w-0 text-lg font-bold [overflow-wrap:anywhere]">
                  <span className="lg:hidden">Clients</span>
                  <span className="hidden lg:inline">
                    {selected ? `${selected.name} clients` : "All clients"}
                  </span>
                </h2>
                <ClientMatchingPopover />
                <NativeSelect
                  aria-label="Filter clients by group"
                  className={cn(selectStyle, "w-[136px] lg:hidden")}
                  value={selected?.id ?? ""}
                  onChange={(e) => setSelectedId(e.target.value ? Number(e.target.value) : null)}
                  disabled={editing}
                >
                  <option value="">All groups</option>
                  {allGroups.map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.name}
                    </option>
                  ))}
                </NativeSelect>
                {!editing && (
                  <AddButton
                    label="Add client"
                    disabled={!allGroups.length || groups.isError}
                    onClick={() => setPanel({ type: "add-client" })}
                  />
                )}
              </div>
              {panel?.type === "add-client" && (
                <AddClientRow
                  groups={allGroups}
                  defaultGroupId={selected?.id ?? allGroups[0]?.id ?? DEFAULT_GROUP_ID}
                  onAdded={(id) => {
                    if (selected) setSelectedId(id);
                  }}
                  onClose={close}
                />
              )}
              <div className={cn(heading, clientGrid, "sticky top-0 z-10")}>
                <span>Client</span>
                <span>Address or network</span>
                {!selected && <span>Group</span>}
                <span>Blocking</span>
              </div>
              {clients.isPending ? (
                <Skeleton className="m-4 h-16" />
              ) : !shown ? (
                <LoadError what="clients" retry={() => void clients.refetch()} />
              ) : !shown.length ? (
                <div className="p-8 text-center">
                  <p className="font-semibold">
                    {selected ? `No clients in ${selected.name}` : "No clients yet"}
                  </p>
                  <p className="mt-2 text-muted-foreground">
                    Unpinned devices fall back to default.
                  </p>
                </div>
              ) : (
                shown.map((client) => {
                  const group = groupById.get(client.group_id);
                  const leaseName = leaseHostnames.get(client.matcher);
                  const status = !group
                    ? "Group unavailable"
                    : !group.enabled
                      ? "Group disabled"
                      : null;
                  return (
                    <div
                      key={client.id}
                      data-slot="client-row"
                      className={cn(
                        clientGrid,
                        "grid min-h-[75px] grid-cols-[fit-content(53%)_minmax(0,1fr)_44px] items-center gap-x-3 border-b py-2 [overflow-wrap:anywhere] lg:min-h-[60px] lg:py-2",
                      )}
                    >
                      <span className="font-medium max-lg:self-end">
                        {client.name || "Unnamed device"}
                      </span>
                      <span className="font-mono max-lg:col-span-2 max-lg:row-start-2 max-lg:self-start max-lg:text-xs max-lg:text-muted-foreground">
                        {client.matcher}
                        {leaseName && <span className="text-muted-foreground"> · {leaseName}</span>}
                      </span>
                      {!selected && (
                        <span className="text-muted-foreground max-lg:col-start-2 max-lg:row-start-1 max-lg:self-end max-lg:text-xs">
                          {group?.name ?? "Unknown"}
                        </span>
                      )}
                      <div className="min-w-0 max-lg:col-span-2 max-lg:row-start-3 max-lg:text-xs">
                        {status ?? (
                          <PauseControl
                            scopeName={client.name || client.matcher}
                            clientId={client.id}
                            variant={phone ? "paused" : "inline"}
                          />
                        )}
                      </div>
                      <div className="max-lg:col-start-3 max-lg:row-span-2 max-lg:row-start-1">
                        <RowActions
                          name={client.name || client.matcher}
                          actions={[
                            {
                              label: "Delete",
                              icon: Trash2,
                              destructive: true,
                              disabled: sharedReadOnly,
                              onClick: () => setDeleteTarget(client),
                            },
                          ]}
                        >
                          <span className="font-mono">{client.matcher}</span>
                          <span>{group?.name}</span>
                          {phone && !status && (
                            <PauseControl
                              scopeName={client.name || client.matcher}
                              clientId={client.id}
                            />
                          )}
                        </RowActions>
                      </div>
                    </div>
                  );
                })
              )}
            </>
          )}
        </section>
      </div>
      <ConfirmDestructiveDialog
        confirmLabel="Delete client"
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title="Delete this client?"
        description={
          deleteTarget && (
            <>
              <code className="font-mono break-all">{deleteTarget.matcher}</code> falls back to the
              default group.
            </>
          )
        }
        isPending={deleteClient.isPending}
        onConfirm={() => {
          if (!deleteTarget) return;
          const target = deleteTarget;
          deleteClient.mutate(target.id, {
            onSuccess: () => {
              toast.success("Client deleted");
              setDeleteTarget(null);
            },
            onError: () => toast.error(`Couldn't delete ${target.matcher}`),
          });
        }}
      />
    </div>
  );
}
