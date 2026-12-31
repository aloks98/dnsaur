import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "sonner";
import type { Group } from "../../api/types";
import { useLists } from "../../hooks/use-filters";
import { useGroupLists, type useSetGroupLists } from "../../hooks/use-groups";
import { PHONE, useMediaQuery } from "../../hooks/use-media-query";
import { useSharedReadOnly } from "../../hooks/use-sync";
import { heading } from "./controls";
import { Hint, PhoneForm } from "./editor";
import { ListHealth, listStatus, needsAttention } from "./list-status";

const grid = "sm:grid sm:grid-cols-[minmax(0,1fr)_16%_minmax(180px,26%)] sm:gap-4 sm:px-6";

export function ListAssignments({
  group,
  update,
  onClose,
}: {
  group: Group;
  update: ReturnType<typeof useSetGroupLists>;
  onClose: () => void;
}) {
  const phone = useMediaQuery(PHONE);
  const readOnly = useSharedReadOnly();
  const lists = useLists();
  const assigned = useGroupLists(group.id);
  const title = `Lists for ${group.name}`;
  const selected = new Set(assigned.data?.map((l) => l.id));
  const failed = assigned.isError || lists.isError;
  // The PUT replaces the entire set. Wait for the post-write read before
  // deriving the next set, and never write against a failed or partial read.
  const locked =
    readOnly ||
    failed ||
    !assigned.data ||
    !lists.data ||
    assigned.isFetching ||
    lists.isFetching ||
    update.isPending;
  function toggle(id: number, checked: boolean) {
    if (locked) return;
    const next = new Set(selected);
    if (checked) next.add(id);
    else next.delete(id);
    update.mutate(
      { groupId: group.id, listIds: [...next] },
      {
        onSuccess: () =>
          toast.success(
            checked ? `List applied to ${group.name}` : `List removed from ${group.name}`,
          ),
        onError: () => toast.error(`Couldn't update lists for ${group.name}`),
      },
    );
  }

  const done = (
    <Button
      type="button"
      className="h-12 w-full text-base sm:h-9 sm:w-[98px] sm:text-sm"
      disabled={update.isPending}
      onClick={onClose}
    >
      Done
    </Button>
  );
  const content = failed ? (
    <div className="flex items-center justify-between gap-2 p-5" role="alert">
      Couldn’t load list assignments.
      <Button
        variant="outline"
        disabled={assigned.isFetching || lists.isFetching}
        onClick={() => {
          void lists.refetch();
          void assigned.refetch();
        }}
      >
        Retry
      </Button>
    </div>
  ) : !lists.data || !assigned.data ? (
    <Skeleton className="m-5 h-12" />
  ) : (
    <>
      <div
        className="flex min-h-[76px] items-center px-5 sm:min-h-[62px] sm:px-6"
        aria-live="polite"
      >
        <Hint>
          {selected.size} selected.{" "}
          {readOnly ? "Read only." : update.isPending ? "Saving…" : "Changes apply immediately."}
        </Hint>
      </div>
      <div className={cn(heading, grid)}>
        <span>List</span>
        <span>Kind</span>
        <span>Status</span>
      </div>
      {lists.data.length === 0 && <p className="p-6 text-muted-foreground">No filter lists yet.</p>}
      {lists.data.map((list) => {
        const kind = list.kind === "allow" ? "Allow" : "Block";
        return (
          <label
            key={list.id}
            className={cn(
              grid,
              "flex min-h-[78px] items-center border-b px-5 py-2 sm:min-h-[67px]",
              !locked && "cursor-pointer hover:bg-card",
            )}
          >
            <span className="flex min-w-0 items-center gap-3">
              <Checkbox
                checked={selected.has(list.id)}
                aria-labelledby={`assigned-list-${list.id}`}
                disabled={locked}
                className="border-input data-disabled:opacity-60"
                onCheckedChange={(checked) => toggle(list.id, checked)}
              />
              <span className="[overflow-wrap:anywhere]">
                <span id={`assigned-list-${list.id}`} className="block text-sm font-medium">
                  {list.name}
                </span>
                {phone && (
                  <span
                    className={cn(
                      "text-xs text-muted-foreground",
                      needsAttention(list) &&
                        (list.last_status === "stale" ? "text-foreground" : "text-destructive"),
                    )}
                  >
                    {kind} · {listStatus(list).label}
                  </span>
                )}
              </span>
            </span>
            {!phone && (
              <>
                <span>{kind}</span>
                <ListHealth list={list} />
              </>
            )}
          </label>
        );
      })}
    </>
  );
  if (phone)
    return (
      <PhoneForm title={title} pending={update.isPending} onClose={onClose} footer={done}>
        {content}
      </PhoneForm>
    );
  return (
    <section aria-label={title}>
      <div className="flex min-h-[72px] items-center justify-between gap-4 border-b px-6">
        <h2 className="text-lg font-bold [overflow-wrap:anywhere]">{title}</h2>
        {done}
      </div>
      {content}
    </section>
  );
}
