import { type ReactNode } from "react";
import { useSearchParams } from "react-router";
import { ChevronRight, Ellipsis, Plus, Search, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import type { DHCPScope } from "../../api/types";
import { PHONE, useMediaQuery } from "../../hooks/use-media-query";
import { findActiveGroup, DHCP_BASE } from "../../lib/nav";
import { PhoneMenu, SectionTabs } from "../../components/top-nav";
import { ManagedNotice } from "../../components/managed-notice";
import { StaleDataAlert } from "../../components/stale-data-alert";

export const columns =
  "sticky top-0 z-20 hidden min-h-10.5 items-center gap-4 border-b bg-card px-6 text-sm font-medium text-muted-foreground sm:grid";
export const row = "grid min-w-0 items-center gap-4 border-b px-6 py-2 text-sm wrap-anywhere";
export const address = "font-mono text-sm";
export const action =
  "inline-flex min-h-11 items-center gap-2 text-sm font-medium text-primary hover:underline";

export function ListHeader({
  managed,
  create,
  children,
  status,
}: {
  managed: boolean;
  create?: { label: string; onClick: () => void; disabled?: boolean };
  children?: ReactNode;
  status?: ReactNode;
}) {
  const phone = useMediaQuery(PHONE);
  const button = create && (
    <Button
      className="min-h-11 px-5 text-sm max-[360px]:px-3"
      disabled={managed || create.disabled}
      onClick={create.onClick}
    >
      <Plus />
      {create.label}
    </Button>
  );
  return (
    <>
      {phone && (
        <header className="shrink-0">
          <div className="flex h-16 items-center gap-1 px-2">
            <PhoneMenu />
            <h1 className="flex-1 text-xl font-bold tracking-tight">DHCP</h1>
            {button}
          </div>
          <SectionTabs group={findActiveGroup(DHCP_BASE)} />
        </header>
      )}
      <div className="dhcp-form flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2 sm:min-h-18 sm:gap-3 sm:px-6">
        {children}
        {status}
        {managed && <ManagedNotice />}
        {!phone && button && <div className="ml-auto">{button}</div>}
      </div>
    </>
  );
}

export function ListBody({
  query,
  noun,
  empty,
  filtered,
  children,
}: {
  query: {
    isPending: boolean;
    isError: boolean;
    data: unknown;
    refetch: () => unknown;
    isFetching: boolean;
  };
  noun: string;
  empty: boolean;
  filtered?: boolean;
  children: ReactNode;
}) {
  if (query.isPending)
    return (
      <div className="grid gap-3 p-4" aria-label={"Loading " + noun}>
        {[1, 2, 3].map((n) => (
          <Skeleton key={n} className="h-12" />
        ))}
      </div>
    );
  if (!query.data)
    return (
      <div role="alert" className="p-6">
        Couldn’t load {noun}.{" "}
        <Button variant="outline" onClick={() => void query.refetch()}>
          Retry
        </Button>
      </div>
    );
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {query.isError && (
        <StaleDataAlert
          what={noun}
          onRetry={() => void query.refetch()}
          isRetrying={query.isFetching}
        />
      )}
      {empty ? (
        <p className="p-12 text-center font-medium">
          {filtered ? "No matching " + noun : "No " + noun + " yet"}
        </p>
      ) : (
        children
      )}
    </div>
  );
}

export function useFilters(scopes?: DHCPScope[]) {
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "";
  const term = q.trim().toLowerCase();
  const id = Number(params.get("scope"));
  const scope = scopes?.some((s) => s.id === id) ? id : 0;
  function set(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  }
  const narrow = useMediaQuery("(max-width: 379px)");
  const placeholder = scopes ? "IP, MAC or hostname" : "Search class, vendor or MAC";
  const controls = (
    <div className="flex min-w-0 items-center gap-2 max-sm:w-full sm:max-w-[540px] sm:flex-1 sm:gap-3">
      <div className="relative min-w-0 flex-1">
        <Search
          size={18}
          aria-hidden
          className="pointer-events-none absolute top-3 left-3 text-muted-foreground"
        />
        <Input
          type="search"
          className="pl-10 max-sm:pr-1 max-sm:placeholder:text-sm max-[380px]:pl-8 max-[380px]:placeholder:text-xs"
          value={q}
          onChange={(e) => set("q", e.target.value)}
          placeholder={narrow && scopes ? "IP, MAC, name" : placeholder}
          aria-label={placeholder}
        />
      </div>
      {scopes && (
        <div className="w-[35%] min-w-30 max-w-44">
          <NativeSelect
            aria-label="Filter by scope"
            value={scope}
            onChange={(e) => set("scope", e.target.value === "0" ? "" : e.target.value)}
          >
            <NativeSelectOption value="0">All scopes</NativeSelectOption>
            {scopes.map((s) => (
              <NativeSelectOption key={s.id} value={s.id}>
                {s.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}
    </div>
  );
  return {
    controls,
    scope,
    filtered: !!term || !!scope,
    matches: (...values: string[]) => values.some((value) => value.toLowerCase().includes(term)),
  };
}

export function RowActions({
  name,
  disabled,
  onEdit,
  onDelete,
}: {
  name: string;
  disabled: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  if (disabled)
    return (
      <Button variant="ghost" className="min-h-11 justify-self-end text-sm" onClick={onEdit}>
        View
      </Button>
    );
  return (
    <div className="flex items-center justify-end">
      <Button variant="ghost" className="min-h-11 text-sm" onClick={onEdit}>
        Edit
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              size="icon"
              className="size-11"
              variant="ghost"
              aria-label={"Actions for " + name}
            />
          }
        >
          <Ellipsis />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem variant="destructive" onClick={onDelete}>
            <Trash2 />
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

export function PhoneRow({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button
      type="button"
      className="flex min-h-21.5 w-full items-center gap-3 border-b px-4 py-4 text-left text-sm wrap-anywhere enabled:hover:bg-accent"
      onClick={onClick}
    >
      <span className="grid min-w-0 flex-1 gap-1">{children}</span>
      <ChevronRight size={17} className="shrink-0 text-muted-foreground" />
    </button>
  );
}
