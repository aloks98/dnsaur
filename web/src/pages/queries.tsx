import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { getCoreRowModel, useReactTable, type ColumnDef, type Table } from "@tanstack/react-table";
import { toast } from "sonner";
import {
  Sheet,
  SheetContent,
  SheetTitle,
  SheetTrigger,
  Button,
  cn,
  DataGrid,
  DataGridContainer,
  DataGridScrollArea,
  DataGridTableVirtual,
  DateSelector,
  formatDateValue,
  NativeSelect,
  NativeSelectOption,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Skeleton,
  type DateSelectorPeriodType,
  type DateSelectorValue,
} from "@e412/rnui-react";
import {
  ArrowLeft,
  CircleAlert,
  ArrowUp,
  Calendar,
  ChevronRight,
  Copy,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { PHONE, useMediaQuery } from "../hooks/use-media-query";
import { CompactQuery, Decision } from "../components/query-row";
import { Link, useSearchParams } from "react-router";
import type { Client, List, QueryEntry, Rule } from "../api/types";
import { StaleDataAlert } from "../components/stale-data-alert";
import { useClients } from "../hooks/use-clients";
import { useGroups } from "../hooks/use-groups";
import { useSettings } from "../hooks/use-settings";
import { useSharedReadOnly } from "../hooks/use-sync";
import { useAddRule, useRules, useLists } from "../hooks/use-filters";
import { useLiveTail, useQuerySearch, type QuerySearchFilter } from "../hooks/use-queries";
import { useLiveTailPaused, usePublishLiveTailStatus } from "../lib/live-tail";
import { clockTime, DEFAULT_GROUP_ID, durationLabel, namesByKey, rowKey } from "../lib/query-rows";
import { parseUpstreams } from "../lib/upstreams";

const UNKNOWN = "—";

/** Show the actual upstream address when the query used one. */
function upstreamAddr(canonical: string): string {
  const parsed = parseUpstreams(canonical);
  return parsed.ok && parsed.entries.length === 1 ? parsed.entries[0].addr : canonical;
}

/** Render counters, exported as a test seam rather than as telemetry. */
export const renderCounts = { filterBar: 0, inspector: 0 };

/** Count one commit of `which`. */
function useRenderCount(which: keyof typeof renderCounts) {
  useEffect(() => {
    renderCounts[which] += 1;
  });
}

// --- group resolution --------------------------------------------------------

/**
 * The group whose rules actually govern this row, resolved through the row's client
 * — NOT a hardcoded group 1.
 */
function groupForEntry(entry: QueryEntry, clientGroups: Map<number, number>): number | null {
  if (!entry.client_id) return DEFAULT_GROUP_ID;
  return clientGroups.get(entry.client_id) ?? null;
}

function clientGroupMap(clients: Client[] | undefined): Map<number, number> {
  return new Map((clients ?? []).map((c) => [c.id, c.group_id]));
}

/** `client_id` → that client's name, for the table's HOSTNAME column. */
function clientNameMap(clients: Client[] | undefined): Map<number, string> {
  return namesByKey(clients, (c) => c.id);
}

// --- decisions ---------------------------------------------------------------

/** The decisions the resolver actually writes — the filter's whole vocabulary. */
const DECISIONS = ["blocked", "forwarded", "cached", "stale", "authoritative", "error"];

/** The record types worth offering as a fixed list. */
const QUERY_TYPES = ["A", "AAAA", "HTTPS", "PTR", "TXT"];

function Note({ className, children }: { className?: string; children: ReactNode }) {
  return <span className={cn("text-[13px] text-muted-foreground", className)}>{children}</span>;
}

function Prose({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn("px-4 py-3 font-sans", className)}>{children}</div>;
}

// --- filter state ------------------------------------------------------------

interface FilterState {
  q: string;
  decision: string;
  type: string;
  client: string;
  /** Inclusive epoch-ms bounds, straight from the DateSelector — the shape
   * `GET /queries` wants, applied only when set (internal/store/search.go). */
  from?: number;
  to?: number;
}

/** The four filters that live in the URL. */
const URL_FILTERS = ["q", "decision", "type", "client"] as const;

function filtersFromParams(
  params: URLSearchParams,
  range: Pick<FilterState, "from" | "to">,
): FilterState {
  return {
    q: params.get("q") ?? "",
    decision: params.get("decision") ?? "",
    type: params.get("type") ?? "",
    client: params.get("client") ?? "",
    ...range,
  };
}

function toSearchFilter(filters: FilterState, q: string): QuerySearchFilter {
  return {
    q: q.trim() || undefined,
    decision: filters.decision || undefined,
    type: filters.type || undefined,
    client: filters.client || undefined,
    from: filters.from,
    to: filters.to,
  };
}

function isFiltered(filter: QuerySearchFilter): boolean {
  return Object.values(filter).some((value) => value !== undefined);
}

// --- the time range ----------------------------------------------------------

/** Only day and month. */
const RANGE_PERIODS: DateSelectorPeriodType[] = ["day", "month"];

const THIS_YEAR = new Date().getFullYear();

/** ISO, not the component's `MM/dd/yyyy` default. */
const DAY_FORMAT = "yyyy-MM-dd";
const DAY_HINT = "YYYY-MM-DD";

/** Midnight local on `d`, and the last millisecond of that same day. */
function dayBounds(d: Date): [number, number] {
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return [start, new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() - 1];
}

/** Midnight local on the 1st, and the last millisecond of that month. */
function monthBounds(year: number, month: number): [number, number] {
  return [new Date(year, month, 1).getTime(), new Date(year, month + 1, 1).getTime() - 1];
}

/**
 * The bounds of the single period a DateSelectorValue names — the day it points at,
 * or the month.
 */
function periodBounds(value: DateSelectorValue): [number, number] | null {
  if (value.period === "month") {
    if (value.year === undefined || value.month === undefined) return null;
    return monthBounds(value.year, value.month);
  }
  return value.startDate ? dayBounds(value.startDate) : null;
}

/** The bounds of the *end* of a `between` selection, which is a second day or
 * a second month rather than a second copy of the first. */
function rangeEndBounds(value: DateSelectorValue): [number, number] | null {
  if (value.period === "month") {
    return value.rangeEnd ? monthBounds(value.rangeEnd.year, value.rangeEnd.value) : null;
  }
  return value.endDate ? dayBounds(value.endDate) : null;
}

/** The start of a `between` selection — the range anchor for months, the
 * start date for days. */
function rangeStartBounds(value: DateSelectorValue): [number, number] | null {
  if (value.period === "month") {
    return value.rangeStart ? monthBounds(value.rangeStart.year, value.rangeStart.value) : null;
  }
  return value.startDate ? dayBounds(value.startDate) : null;
}

/**
 * Convert the selected dates to inclusive Unix millisecond bounds for GET /queries.
 */
function toEpochRange(value: DateSelectorValue): {
  from: number | undefined;
  to: number | undefined;
} {
  const none = { from: undefined, to: undefined };
  if (value.operator === "between") {
    const start = rangeStartBounds(value);
    const end = rangeEndBounds(value);
    if (start === null) return none;
    return { from: start[0], to: end?.[1] };
  }
  const bounds = periodBounds(value);
  if (bounds === null) return none;
  if (value.operator === "after") return { from: bounds[0], to: undefined };
  if (value.operator === "before") return { from: undefined, to: bounds[1] };
  return { from: bounds[0], to: bounds[1] };
}

/** What the trigger says once something is picked: the operator plus the
 * period, because "08/06/2026" alone doesn't say whether it means that day,
 * everything before it, or everything after. */
function rangeSummary(value: DateSelectorValue | null): string {
  if (value === null) return "";
  const formatted = formatDateValue(value, undefined, DAY_FORMAT);
  return formatted === "" ? "" : `${value.operator} ${formatted}`;
}

// --- filter bar --------------------------------------------------------------

/** One labelled select in the filter strip. The `<label>` wraps the control,
 * so the visible label *is* the accessible name — no aria-label to drift. */
function FilterSelect({
  label,
  value,
  onChange,
  className,
  disabled = false,
  children,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  className?: string;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <label className="flex min-w-0 flex-col gap-2 text-sm font-medium [&>div]:w-full">
      <span className="lg:sr-only">{label}</span>
      <NativeSelect
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        className={cn(
          "h-11 w-full bg-white [&>select]:h-full max-lg:[&>select]:text-base lg:h-9 dark:bg-card",
          value && "[&>select]:border-success bg-accent dark:bg-accent",
          className,
        )}
      >
        {children}
      </NativeSelect>
    </label>
  );
}

/** An option per known client, `<ip> <name>`. */
interface ClientOption {
  ip: string;
  name: string;
}

/** The filter row, memoised. */
const FilterBar = memo(function FilterBar({
  value,
  clients,
  clientIpsMasked,
  resetToken,
  range,
  clear,
  onChange,
  onTimeRange,
}: {
  value: FilterState;
  clients: ClientOption[];
  /** `qlog.privacy` is not `full`, so a stored `client_ip` is masked or
   * absent and can never equal a client's exact-IP matcher. */
  clientIpsMasked: boolean;
  /** Bumped when the filters are cleared, so the DateSelector — which keeps
   * its own selection internally — is remounted empty rather than left
   * showing a range the page is no longer filtering on. */
  resetToken: number;
  range: DateSelectorValue | null;
  clear: () => void;
  onChange: (patch: Partial<FilterState>) => void;
  onTimeRange: (value: DateSelectorValue) => void;
}) {
  useRenderCount("filterBar");

  const summary = rangeSummary(range);

  const phone = useMediaQuery(PHONE);
  const narrow = useMediaQuery("(max-width: 369px)");
  const compact = useMediaQuery("(max-width: 1023px)");
  const [open, setOpen] = useState(false);
  const count = [value.decision, value.type, value.client, summary].filter(Boolean).length;
  const decision = (
    <FilterSelect
      label="Decision"
      value={value.decision}
      onChange={(decision) => onChange({ decision })}
    >
      <NativeSelectOption value="">All decisions</NativeSelectOption>
      {DECISIONS.map((decision) => (
        <NativeSelectOption key={decision} value={decision}>
          {decision.charAt(0).toUpperCase() + decision.slice(1)}
        </NativeSelectOption>
      ))}
    </FilterSelect>
  );
  const options = (
    <>
      <FilterSelect label="Type" value={value.type} onChange={(type) => onChange({ type })}>
        <NativeSelectOption value="">All types</NativeSelectOption>
        {QUERY_TYPES.map((type) => (
          <NativeSelectOption key={type} value={type}>
            {type}
          </NativeSelectOption>
        ))}
      </FilterSelect>

      {/* Filter by the exact logged IP even for clients matched by subnet. */}
      <FilterSelect
        label="Client"
        value={value.client}
        onChange={(client) => onChange({ client })}
        className="lg:max-w-40 xl:max-w-56"
        disabled={clientIpsMasked}
      >
        {clientIpsMasked ? (
          <NativeSelectOption value="">Client IPs masked</NativeSelectOption>
        ) : (
          <>
            <NativeSelectOption value="">All client IPs</NativeSelectOption>
            {clients.map((client) => (
              <NativeSelectOption key={client.ip} value={client.ip}>
                {client.ip} {client.name}
              </NativeSelectOption>
            ))}
          </>
        )}
      </FilterSelect>
    </>
  );
  const dates = (
    <DateSelector
      key={resetToken}
      label={compact ? "" : "Time range"}
      value={range ?? undefined}
      periodTypes={RANGE_PERIODS}
      defaultPeriodType="day"
      defaultFilterType="is"
      minYear={THIS_YEAR - 1}
      maxYear={THIS_YEAR}
      showTwoMonths={false}
      dayDateFormat={DAY_FORMAT}
      inputHint={DAY_HINT}
      onChange={onTimeRange}
      className="w-full lg:w-80"
    />
  );
  return (
    <div className="flex min-w-0 items-center px-4 pb-3.5 sm:min-h-16 sm:gap-3 sm:border-b sm:px-6 sm:py-3">
      <div className="flex h-11 min-w-0 flex-1 items-center gap-2 border bg-white px-3 focus-within:border-primary sm:h-9 dark:bg-card">
        <Search size={16} className="shrink-0 text-muted-foreground" />
        <input
          type="search"
          aria-label="Search domains"
          aria-describedby="query-search-hint"
          value={value.q}
          placeholder={narrow ? "Domain" : "Search by domain"}
          onChange={(event) => onChange({ q: event.target.value })}
          className="h-full min-w-0 flex-1 text-base outline-none placeholder:text-muted-foreground sm:text-sm"
        />
        <span id="query-search-hint" className="sr-only">
          Search ignores % and _.
        </span>
      </div>
      {!phone && <div className="w-36 lg:w-40 [&_span:first-child]:sr-only">{decision}</div>}
      {compact ? (
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetTrigger
            data-active={count > 0}
            className="data-[active=true]:text-primary relative flex h-11 shrink-0 items-center justify-center gap-2 border bg-white px-4 text-sm font-medium max-sm:-ml-px max-sm:w-[36%] max-sm:border-l-0 max-sm:px-1 sm:h-9 dark:bg-card"
          >
            <span aria-hidden className="absolute left-0 h-5 border-l sm:hidden" />
            <SlidersHorizontal size={16} />
            Filters{count > 0 && " (" + count + ")"}
          </SheetTrigger>
          <SheetContent
            side="right"
            showCloseButton={false}
            className="gap-0 bg-background data-[side=right]:w-full"
          >
            <div className="flex min-h-16 items-center justify-between px-4">
              <SheetTitle className="text-[22px] font-bold tracking-tight">
                Filter queries
              </SheetTitle>
              <button
                className="flex h-11 items-center gap-2 text-sm"
                onClick={() => setOpen(false)}
              >
                Close <X size={16} />
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5 max-[360px]:px-3">
              {decision}
              {options}
              <div className="space-y-2">
                <p className="text-sm font-medium">Time range</p>
                {dates}
                <Note>Dates use your device’s time zone.</Note>
              </div>
            </div>
            <div className="grid grid-cols-[2fr_3fr] gap-3 border-t p-5">
              <Button variant="outline" className="h-11" onClick={clear}>
                Clear filters
              </Button>
              <Button className="h-11" onClick={() => setOpen(false)}>
                Show results
              </Button>
            </div>
          </SheetContent>
        </Sheet>
      ) : (
        <>
          {options}
          <Popover>
            <PopoverTrigger
              render={
                <Button
                  className="h-9 w-44 justify-start bg-white dark:bg-card"
                  variant="outline"
                />
              }
            >
              <Calendar size={16} />
              <span className="truncate" title={summary || undefined}>
                {summary || "Time range"}
              </span>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-auto">
              {dates}
            </PopoverContent>
          </Popover>
          {(count > 0 || value.q) && (
            <Button variant="ghost" onClick={clear}>
              Clear filters
            </Button>
          )}
        </>
      )}
    </div>
  );
});

// --- table -------------------------------------------------------------------

type RowStatus = "pending" | "blocked" | "allowed";

/** Everything a cell needs that changes while the table is mounted. */
interface QueryTableMeta {
  selectedKey: string | null;
  /** `client_id` → hostname, for the HOSTNAME column. See clientNameMap. */
  hostnames: Map<number, string>;
  onSelect: (entry: QueryEntry) => void;
}

function tableMeta(table: Table<QueryEntry>): QueryTableMeta {
  return table.options.meta as QueryTableMeta;
}

const QUERY_COLUMNS: ColumnDef<QueryEntry>[] = [
  {
    accessorKey: "at",
    header: "Time",
    size: 96,
    meta: {
      headerClassName: "pl-4",
      // `relative` so the selection marker can hang off the row's leading
      // edge without a spacer column to live in.
      cellClassName:
        "relative pl-4 pr-1 font-mono whitespace-nowrap text-muted-foreground tabular-nums",
    },
    cell: ({ row, table }) => {
      const selected = rowKey(row.original) === tableMeta(table).selectedKey;
      return (
        <>
          {selected && (
            // Also what tints the row: styles/app.css has no hand-written
            // rule for this — `has-data-selected:bg-card` on the row picks
            // this element up. One marker, both effects.
            <span
              data-selected=""
              aria-hidden="true"
              className="absolute inset-y-0 left-0 w-0.5 bg-primary"
            />
          )}
          {clockTime(row.original.at)}
        </>
      );
    },
  },
  {
    accessorKey: "q_name",
    header: "Domain",
    size: 184,
    meta: { headerClassName: "px-2", cellClassName: "px-2" },
    cell: ({ row, table }) => {
      const entry = row.original;
      // A request without a question has no q_name.
      const named = entry.q_name !== "";
      return (
        // A real button, not just a click handler on the row: selecting a row is
        // what opens the inspector, and that has to be reachable without a mouse.
        <button
          type="button"
          aria-label={
            named
              ? `Why was ${entry.q_name} ${entry.decision}?`
              : `Why was an unnamed query ${entry.decision}?`
          }
          title={entry.q_name}
          onClick={() => tableMeta(table).onSelect(entry)}
          className={cn(
            "block w-full truncate font-mono text-left transition-colors hover:text-primary",
            "outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
          )}
        >
          {named ? entry.q_name : UNKNOWN}
        </button>
      );
    },
  },
  {
    accessorKey: "q_type",
    header: "Type",
    size: 64,
    meta: { headerClassName: "px-2", cellClassName: "px-2 font-mono text-muted-foreground" },
    cell: ({ row }) => row.original.q_type,
  },
  {
    accessorKey: "client_ip",
    header: "Client IP",
    size: 136,
    meta: {
      headerClassName: "px-2",
      cellClassName: "truncate px-2 font-mono text-muted-foreground",
    },
    cell: ({ row }) => row.original.client_ip,
  },
  {
    id: "hostname",
    header: "Hostname",
    size: 128,
    meta: { headerClassName: "px-2", cellClassName: "truncate px-2" },
    cell: ({ row, table }) =>
      tableMeta(table).hostnames.get(row.original.client_id) ?? row.original.hostname ?? UNKNOWN,
  },
  {
    accessorKey: "decision",
    header: "Decision",
    size: 116,
    meta: { headerClassName: "px-2", cellClassName: "px-2" },
    cell: ({ row }) => <Decision value={row.original.decision} />,
  },
  {
    accessorKey: "upstream",
    header: "Upstream",
    size: 128,
    meta: { headerClassName: "px-2", cellClassName: "px-2 font-mono text-muted-foreground" },
    cell: ({ row }) => {
      const full = row.original.upstream;
      if (!full) return UNKNOWN;
      return (
        <span title={full} className="block truncate">
          {upstreamAddr(full)}
        </span>
      );
    },
  },
  {
    accessorKey: "duration_ms",
    header: "ms",
    size: 68,
    meta: { headerClassName: "px-2", cellClassName: "px-2 text-muted-foreground" },
    cell: ({ row }) => (
      <span className="flex items-center justify-between font-mono">
        {durationLabel(row.original.duration_ms)}
        <ChevronRight size={14} />
      </span>
    ),
  },
];

const RAIL_COLUMNS = QUERY_COLUMNS.filter(
  (col) => !("accessorKey" in col && col.accessorKey === "upstream"),
);
const TABLET_COLUMNS: ColumnDef<QueryEntry>[] = RAIL_COLUMNS.filter(
  (col) => !("accessorKey" in col && col.accessorKey === "client_ip"),
).map((col) =>
  col.id !== "hostname"
    ? col
    : {
        ...col,
        header: "Client",
        size: 112,
        cell: ({ row, table }) =>
          tableMeta(table).hostnames.get(row.original.client_id) ||
          row.original.hostname ||
          row.original.client_ip ||
          UNKNOWN,
      },
);

const PHONE_COLUMNS: ColumnDef<QueryEntry>[] = [
  {
    id: "query",
    size: 280,
    header: "Queries",
    meta: { cellClassName: "p-0!" },
    cell: ({ row, table }) => {
      const entry = row.original;
      const { hostnames, onSelect } = tableMeta(table);
      return (
        <button
          className="flex h-[67px] w-full items-center gap-2 pr-8 pl-4"
          onClick={() => onSelect(entry)}
          aria-label={
            "Why was " + (entry.q_name || "an unnamed query") + " " + entry.decision + "?"
          }
        >
          <CompactQuery entry={entry} hostname={hostnames.get(entry.client_id) || entry.hostname} />
          <ChevronRight size={16} className="text-muted-foreground" />
        </button>
      );
    },
  },
];

function QueryTable({
  entries,
  isLoading,
  emptyMessage,
  meta,
  onFetchMore,
  isFetchingMore,
  hasMore,
}: {
  entries: QueryEntry[];
  isLoading: boolean;
  emptyMessage: ReactNode;
  meta: QueryTableMeta;
  /** Paged mode only — omitted for the live tail, which has no "more". */
  onFetchMore?: () => void;
  isFetchingMore?: boolean;
  hasMore?: boolean;
}) {
  const phone = useMediaQuery(PHONE);
  const tablet = useMediaQuery("(max-width: 1023px)");
  const smallScreen = useMediaQuery("(max-width: 1279px)");
  const rail = meta.selectedKey !== null && !smallScreen;
  // oxlint-disable-next-line react/incompatible-library -- the DataGrid's table prop is TanStack's own API; this project does not run the React Compiler
  const table = useReactTable({
    data: entries,
    columns: phone ? PHONE_COLUMNS : tablet ? TABLET_COLUMNS : rail ? RAIL_COLUMNS : QUERY_COLUMNS,
    meta,
    getRowId: rowKey,
    getCoreRowModel: getCoreRowModel(),
  });

  return (
    <DataGrid
      table={table}
      recordCount={entries.length}
      isLoading={isLoading}
      emptyMessage={emptyMessage}
      onRowClick={meta.onSelect}
      fetchingMoreMessage="Loading more matches…"
      allRowsLoadedMessage="All matching queries loaded"
      tableLayout={{
        dense: true,
        width: "fixed",
        rowBorder: true,
        headerBorder: true,
        headerBackground: false,
        headerSticky: true,
      }}
      tableClassNames={{
        headerRow: phone ? "hidden" : "h-9 text-[13px] font-medium text-muted-foreground",
        headerSticky: phone ? "hidden" : "sticky top-0 z-10 bg-card",
        bodyRow: "text-[13px] hover:bg-accent/60 has-data-selected:bg-card sm:h-[39px]",
      }}
    >
      {/* `flex min-h-0 flex-1 flex-col` on the container, not just on the
          panes above it: DataGridContainer is a plain block `div`
          (`w-full overflow-hidden`), so a height chain that stops at its
          parent leaves everything below it sized by content. */}
      <DataGridContainer border={false} className="flex min-h-0 flex-1 flex-col">
        {isLoading ? (
          <div className="flex flex-col gap-2 px-4 py-3" aria-hidden="true">
            {Array.from({ length: 12 }).map((_, i) => (
              <Skeleton key={i} className="h-5 w-full" />
            ))}
          </div>
        ) : (
          // Virtualize the 500-row live tail so each SSE batch only rerenders
          // visible rows.
          <div className="flex min-h-0 flex-1">
            <DataGridScrollArea className="h-full min-w-0 flex-1">
              <DataGridTableVirtual
                estimateSize={phone ? 68 : 39}
                overscan={12}
                onFetchMore={onFetchMore}
                isFetchingMore={isFetchingMore}
                hasMore={hasMore}
              />
            </DataGridScrollArea>
          </div>
        )}
      </DataGridContainer>
    </DataGrid>
  );
}

// --- inspector ---------------------------------------------------------------

interface RawField {
  name: string;
  value: string;
  /** What a zero/empty value actually means. The contract's zero values are
   * not "missing data" — each one says something specific — and an
   * unannotated `list_id 0` reads as a bug in the log. */
  note?: string;
}

function rawRow(entry: QueryEntry): RawField[] {
  return [
    { name: "at", value: String(entry.at), note: new Date(entry.at).toLocaleString() },
    { name: "client_ip", value: entry.client_ip },
    {
      name: "client_id",
      value: String(entry.client_id),
      note: entry.client_id === 0 ? "no client entry matched" : undefined,
    },
    { name: "q_type", value: entry.q_type },
    { name: "decision", value: entry.decision },
    {
      name: "rule_id",
      value: String(entry.rule_id),
      note: entry.rule_id === 0 ? "no rule matched" : undefined,
    },
    {
      name: "list_id",
      value: String(entry.list_id),
      note: entry.list_id === 0 ? "not attributed" : undefined,
    },
    {
      name: "upstream",
      value: entry.upstream || UNKNOWN,
      note: entry.upstream ? undefined : "Served locally",
    },
    {
      name: "r_code",
      value: entry.r_code || UNKNOWN,
      note: entry.r_code ? undefined : "no answer",
    },
    {
      name: "duration_ms",
      value: String(entry.duration_ms),
      note: entry.duration_ms === 0 ? "(<1 ms)" : undefined,
    },
  ];
}

/** What matched, in one line. The group is named, not assumed: a rule that
 * governs this row lives in the row's *client's* group (see groupForEntry),
 * and "rule #1" means nothing without saying which group's rule #1. */
function matchTitle(entry: QueryEntry, groupName?: string, list?: List): string {
  if (entry.rule_id > 0) {
    return groupName === undefined
      ? `Matched rule #${entry.rule_id}`
      : `Matched rule #${entry.rule_id} in group ${groupName}`;
  }
  // The list is already resolved for the prose below, so name it here too:
  // "#3" is an internal id the admin has no way to look up.
  if (entry.list_id > 0 && list && entry.decision === "blocked") return "Blocked by " + list.name;
  if (entry.list_id > 0) return list ? `Matched ${list.name}` : `Matched list #${entry.list_id}`;
  return "No rule or list matched";
}

/** The pattern that actually fired. */
function MatchedEntry({ matched }: { matched: string }) {
  if (matched === "") return null;
  return (
    <p>
      Entry <code className="font-mono break-all text-foreground">{matched}</code>.
    </p>
  );
}

function MatchProse({
  entry,
  rule,
  ruleLoading,
  list,
}: {
  entry: QueryEntry;
  rule?: Rule;
  /** The row's group's rules are still in flight — see the page's `rules`. */
  ruleLoading?: boolean;
  list?: List;
}) {
  if (entry.rule_id > 0) {
    if (rule) {
      return (
        <p>
          Matched a {rule.action === "block" ? "block" : "allow"} rule for{" "}
          <code className="font-mono text-foreground">{rule.pattern}</code>
          {rule.is_regex ? " (regex)" : ""}.
        </p>
      );
    }
    // Never claim the rule is missing while its group's rules are still in
    // flight — the rail populates before that request comes back.
    if (ruleLoading) return <p>Looking up the matching rule…</p>;
    return (
      <>
        <p>
          Matched rule #{entry.rule_id}, which isn&apos;t available right now (it may have been
          deleted).
        </p>
        <MatchedEntry matched={entry.matched} />
      </>
    );
  }
  if (entry.list_id > 0) {
    return (
      <>
        {list ? (
          <Link
            to="/filtering/lists"
            className="font-medium text-primary hover:underline"
            title={list.url}
          >
            View {list.kind} list ↗
          </Link>
        ) : (
          <p>Matched list #{entry.list_id}, which isn&apos;t available right now.</p>
        )}
        <MatchedEntry matched={entry.matched} />
      </>
    );
  }
  return <p>No rule or list matched — resolved by the default policy.</p>;
}

/** The inspector's action pair. Which rule the primary button writes follows
 * the row: a blocked row needs an allow, anything else needs a block. */
function ActionStrip({
  entry,
  status,
  disabled,
  disabledReason,
  onQuickRule,
  groupName,
}: {
  entry: QueryEntry;
  status?: RowStatus;
  disabled: boolean;
  disabledReason: string;
  onQuickRule: (action: "allow" | "block", entry: QueryEntry, pattern?: string) => void;
  groupName?: string;
}) {
  const action = entry.decision === "blocked" ? "allow" : "block";
  const done = status === "blocked" || status === "allowed";
  // A rule needs a pattern, and a row with no question has none: the POST
  // would carry `pattern: ""` and come back 400, after the button had
  // already promised to write it.
  const unnamed = entry.q_name === "";
  const held = disabled || unnamed;
  const heldReason = unnamed ? "This query carried no name to write a rule for" : disabledReason;

  return (
    <div className="space-y-2 border-y p-5 text-sm">
      <h3 className="font-bold">
        {action === "allow" ? "Allow" : "Block"}
        {groupName && " in " + groupName}
      </h3>
      {held && <p className="text-muted-foreground">{heldReason}</p>}
      <div className="flex items-center justify-between gap-3">
        <code className="break-all text-[13px]">{entry.q_name || UNKNOWN}</code>
        {done ? (
          <Button type="button" className="h-11 min-w-32 shrink-0 sm:h-9" disabled>
            {status === "blocked" ? "Blocked" : "Allowed"}
          </Button>
        ) : (
          <Button
            type="button"
            className="h-11 min-w-32 shrink-0 sm:h-9"
            disabled={status === "pending" || held}
            // Still visible while unavailable, just visibly inert and carrying
            // the reason — silently having no affordance is how "why can't I
            // block from here?" starts.
            title={held ? heldReason : undefined}
            onClick={() => onQuickRule(action, entry)}
          >
            {action === "allow" ? "Allow domain" : "Block domain"}
          </Button>
        )}
      </div>
      {/* Offered only when the entry differs from the queried name: an entry equal to
          it is already what the button beside this one writes. */}
      {!done && action === "allow" && entry.matched !== "" && entry.matched !== entry.q_name && (
        <>
          <div className="flex items-center justify-between gap-3">
            <code className="break-all text-[13px]">{entry.matched}</code>
            <Button
              type="button"
              className="h-11 min-w-32 shrink-0 sm:h-9"
              variant="outline"
              disabled={status === "pending" || disabled}
              title={disabled ? disabledReason : undefined}
              onClick={() => onQuickRule("allow", entry, entry.matched)}
            >
              Allow entry
            </Button>
          </div>
          <Note>The entry also covers matching subdomains.</Note>
        </>
      )}
    </div>
  );
}

/**
 * The right-hand rail: why this row got the decision it did, and the raw record
 * behind it.
 */
const Inspector = memo(function Inspector({
  entry,
  hostname,
  groupName,
  rule,
  ruleLoading,
  list,
  status,
  actionsDisabled,
  actionsDisabledReason,
  onClose,
  onQuickRule,
  onCopy,
}: {
  entry: QueryEntry;
  hostname?: string;
  groupName?: string;
  rule?: Rule;
  ruleLoading?: boolean;
  list?: List;
  status?: RowStatus;
  actionsDisabled: boolean;
  actionsDisabledReason: string;
  onClose: () => void;
  onQuickRule: (action: "allow" | "block", entry: QueryEntry, pattern?: string) => void;
  onCopy: (entry: QueryEntry) => void;
}) {
  useRenderCount("inspector");
  const overlay = useMediaQuery("(max-width: 1279px)");
  const copy = (
    <button
      className="flex min-h-11 items-center gap-2 text-[13px] font-medium"
      onClick={() => onCopy(entry)}
    >
      <Copy size={14} />
      Copy JSON
    </button>
  );
  const body = (
    <div className="min-h-0 flex-1 overflow-y-auto text-sm">
      <div className="space-y-3 border-b p-5">
        <h3 className="text-xl font-bold tracking-tight break-all">{entry.q_name || UNKNOWN}</h3>
        <div className="flex flex-wrap gap-4">
          <Decision value={entry.decision} />
          <span className="font-mono text-[13px] text-muted-foreground">
            {entry.q_type} · {entry.r_code || "no answer"} · {durationLabel(entry.duration_ms)} ms
          </span>
        </div>
        <section aria-label="Decision explanation">
          <h3 className="mt-6 mb-2 font-bold">{matchTitle(entry, groupName, list)}</h3>
          <div className="flex flex-col-reverse gap-2 wrap-anywhere text-muted-foreground">
            <MatchProse entry={entry} rule={rule} ruleLoading={ruleLoading} list={list} />
          </div>
        </section>
      </div>
      <dl className="grid grid-cols-[6rem_1fr] gap-2 p-5 wrap-anywhere font-medium [&_dt]:font-normal [&_dt]:text-muted-foreground">
        <dt>Time</dt>
        <dd>
          {new Date(entry.at).toLocaleString(undefined, {
            dateStyle: "medium",
            timeStyle: "medium",
            hourCycle: "h23",
          })}
        </dd>
        <dt>Client</dt>
        <dd>{hostname || entry.hostname || UNKNOWN}</dd>
        <dt>Client IP</dt>
        <dd>{entry.client_ip || UNKNOWN}</dd>
        <dt>Group</dt>
        <dd>{groupName || UNKNOWN}</dd>
      </dl>
      <ActionStrip
        entry={entry}
        status={status}
        groupName={groupName}
        disabled={actionsDisabled}
        disabledReason={actionsDisabledReason}
        onQuickRule={onQuickRule}
      />
      <div className="relative px-5 py-2">
        {!overlay && <div className="absolute right-5 top-2">{copy}</div>}
        <details>
          <summary className="w-fit cursor-pointer py-3 font-medium">Raw fields</summary>
          <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5 font-mono text-xs">
            {rawRow(entry).map((field) => (
              <Fragment key={field.name}>
                <dt className="text-muted-foreground">{field.name}</dt>
                <dd className="break-all">
                  {field.value}
                  {field.note !== undefined && (
                    <span className="text-muted-foreground"> {field.note}</span>
                  )}
                </dd>
              </Fragment>
            ))}
          </dl>
        </details>
      </div>
    </div>
  );
  if (overlay)
    return (
      <Sheet
        open
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <SheetContent
          side="right"
          showCloseButton={false}
          className="gap-0 bg-background data-[side=right]:w-full"
        >
          <div className="flex h-16 shrink-0 items-center gap-1 pr-5 pl-1">
            <button
              aria-label="Back to query log"
              className="grid size-11 place-items-center"
              onClick={onClose}
            >
              <ArrowLeft size={18} />
            </button>
            <SheetTitle className="mr-auto text-xl font-bold tracking-tight">
              Query details
            </SheetTitle>
            {copy}
          </div>
          {body}
        </SheetContent>
      </Sheet>
    );
  return (
    <aside className="flex w-[382px] shrink-0 flex-col border-l" aria-labelledby="why-title">
      <div className="flex h-14 shrink-0 items-center justify-between border-b bg-card px-5">
        <h2 id="why-title" className="font-bold">
          Query details
        </h2>
        <button
          aria-label="Close the inspector and clear the selected row"
          className="flex h-11 items-center gap-2 text-sm"
          onClick={onClose}
        >
          Close <X size={16} />
        </button>
      </div>
      {body}
    </aside>
  );
});

// // --- footer ------------------------------------------------------------------

function Footer({
  rows,
  paused,
  filtered,
  hasMore,
  isFetchingMore,
  onOlder,
  onNewer,
}: {
  rows: number;
  paused: boolean;
  filtered: boolean;
  hasMore: boolean;
  isFetchingMore: boolean;
  onOlder: () => void;
  onNewer: () => void;
}) {
  return (
    <div className="flex min-h-11 shrink-0 items-center justify-between gap-2 border-t px-4 text-[13px] sm:min-h-14 sm:px-6">
      <Note>
        {paused && !filtered ? (
          "Updates paused"
        ) : (
          <>
            {rows}{" "}
            {filtered
              ? rows === 1
                ? "result"
                : "results"
              : rows === 1
                ? "recent query"
                : "recent queries"}
          </>
        )}
      </Note>
      {filtered && hasMore && (
        <button className="min-h-11 font-medium" disabled={isFetchingMore} onClick={onOlder}>
          Load older
        </button>
      )}
      {rows > 0 && (
        <button className="flex min-h-11 items-center gap-2 font-medium" onClick={onNewer}>
          <ArrowUp size={14} />
          Back to top
        </button>
      )}
    </div>
  );
}

// --- page --------------------------------------------------------------------

export function QueryLog() {
  // `replace`, everywhere the filters are written: they are a view setting,
  // not a navigation, and typing eight characters into the search box is not
  // eight entries in the back stack.
  const [params, setParams] = useSearchParams();
  const [range, setRange] = useState<DateSelectorValue | null>(null);
  const filters = useMemo(
    () => filtersFromParams(params, range ? toEpochRange(range) : {}),
    [params, range],
  );
  // Light debounce so the domain box doesn't fire a LIKE query per keystroke.
  // The other four are discrete selections, so they apply immediately.
  const [debouncedQ, setDebouncedQ] = useState(filters.q);
  const [selected, setSelected] = useState<QueryEntry | null>(null);
  const [resetToken, setResetToken] = useState(0);
  // The flag is shared with the chrome's own cell (components/top-nav.tsx),
  // so both toggles observe and write one value. See lib/live-tail.ts.
  const { paused } = useLiveTailPaused();

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(filters.q), 300);
    return () => clearTimeout(timer);
  }, [filters.q]);

  const searchFilter = useMemo(() => toSearchFilter(filters, debouncedQ), [filters, debouncedQ]);
  const filtered = isFiltered(searchFilter);

  const live = useLiveTail(!filtered && !paused);
  const paged = useQuerySearch(searchFilter, { enabled: filtered });

  // Use the client's actual group for rule creation and lookup so the rule applies to this query.
  const clients = useClients();
  const clientGroups = useMemo(() => clientGroupMap(clients.data), [clients.data]);
  const hostnames = useMemo(() => clientNameMap(clients.data), [clients.data]);
  const selectedGroupId = selected ? groupForEntry(selected, clientGroups) : null;

  // Only exact-IP matchers become options.
  const clientOptions = useMemo<ClientOption[]>(
    () =>
      (clients.data ?? [])
        .filter((c) => !c.matcher.includes("/"))
        .map((c) => ({ ip: c.matcher, name: c.name })),
    [clients.data],
  );

  // Only an explicit non-`full` value closes the filter.
  const privacy = useSettings().data?.["qlog.privacy"];
  const clientIpsMasked = privacy !== undefined && privacy !== "full";

  const groups = useGroups();
  const groupName = useMemo(
    () => groups.data?.find((g) => g.id === selectedGroupId)?.name,
    [groups.data, selectedGroupId],
  );

  // Only once a row is selected: with nothing selected there is no group to
  // ask about, and falling back to group 1 fetched a ruleset the page had no
  // use for on every mount.
  const rules = useRules(selectedGroupId ?? DEFAULT_GROUP_ID, {
    enabled: selectedGroupId !== null,
  });
  const lists = useLists();
  const rulesById = useMemo(() => new Map((rules.data ?? []).map((r) => [r.id, r])), [rules.data]);
  const listsById = useMemo(() => new Map((lists.data ?? []).map((l) => [l.id, l])), [lists.data]);

  const sharedReadOnly = useSharedReadOnly();
  const { mutate: addRule } = useAddRule();
  const [rowStatus, setRowStatus] = useState<Record<string, RowStatus>>({});

  // `pattern` defaults to the queried name; the rail passes the row's matched entry
  // instead when the pattern that actually fired is the one to write.
  const quickRule = useCallback(
    (action: "allow" | "block", entry: QueryEntry, pattern: string = entry.q_name) => {
      const verb = action === "block" ? "block" : "allow";
      const groupId = groupForEntry(entry, clientGroups);
      if (groupId === null) {
        toast.error(`Couldn't ${verb} ${pattern} — this client's group is unknown`);
        return;
      }
      const key = rowKey(entry);
      setRowStatus((s) => ({ ...s, [key]: "pending" }));
      addRule(
        { groupId, action, pattern },
        {
          onSuccess: () => {
            setRowStatus((s) => ({ ...s, [key]: action === "block" ? "blocked" : "allowed" }));
            toast.success(action === "block" ? `Blocked ${pattern}` : `Allowed ${pattern}`);
          },
          onError: () => {
            setRowStatus((s) => {
              const next = { ...s };
              delete next[key];
              return next;
            });
            toast.error(`Couldn't ${verb} ${pattern}`);
          },
        },
      );
    },
    [addRule, clientGroups],
  );

  const copyRow = useCallback((entry: QueryEntry) => {
    // Optional-chaining the call would `await undefined` and then toast a
    // success for a copy that never happened — the clipboard API is absent
    // outside secure contexts, which is exactly where a homelab instance
    // reached over plain HTTP lives.
    if (!navigator.clipboard) {
      toast.error("Couldn't copy — this browser won't allow clipboard access here");
      return;
    }
    navigator.clipboard.writeText(JSON.stringify(entry, null, 2)).then(
      () => toast.success("Row JSON copied"),
      () => toast.error("Couldn't copy the row JSON"),
    );
  }, []);

  const onSelect = useCallback((entry: QueryEntry) => {
    setSelected(entry);
  }, []);
  const onClearSelection = useCallback(() => {
    setSelected(null);
  }, []);
  const patchFilters = useCallback(
    (patch: Partial<FilterState>) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const key of URL_FILTERS) {
            const value = patch[key];
            if (value === undefined) continue;
            // An empty filter is an absent parameter, not `?decision=`: the
            // URL says what is being filtered on and nothing else.
            if (value) next.set(key, value);
            else next.delete(key);
          }
          return next;
        },
        { replace: true },
      ),
    [setParams],
  );

  const clearFilters = useCallback(() => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const key of URL_FILTERS) next.delete(key);
        return next;
      },
      { replace: true },
    );
    setRange(null);
    setDebouncedQ("");
    // The DateSelector keeps its own selection; remount it so the trigger
    // stops claiming a range the page is no longer filtering on.
    setResetToken((n) => n + 1);
  }, [setParams]);

  usePublishLiveTailStatus({
    filtered,
    streamState: live.state,
    reconnect: live.reconnect,
    clearFilters,
  });

  const clientsUnavailable = clients.isPending || clients.isError;
  const actionsDisabledReason = clients.isError
    ? "Couldn't load clients — reload to write rules from here"
    : "Loading clients…";

  const selectedKey = selected ? rowKey(selected) : null;
  const gridMeta: QueryTableMeta = useMemo(
    () => ({ selectedKey, hostnames, onSelect }),
    [selectedKey, hostnames, onSelect],
  );

  // Deduplicate by ID because new rows can shift offset-based pages between
  // requests.
  const pages = paged.data?.pages;
  const pagedEntries = useMemo(
    () => Array.from(new Map((pages?.flat() ?? []).map((e) => [e.id, e])).values()),
    [pages],
  );
  const entries = filtered ? pagedEntries : live.entries;
  const isLoading = filtered && paged.isPending;

  /**
   * Keep the pagination callback stable and guard against duplicate requests when
   * virtual rows change.
   */
  const pagedRef = useRef(paged);
  useEffect(() => {
    pagedRef.current = paged;
  });
  const fetchMoreInFlight = useRef(false);
  const fetchMore = useCallback(() => {
    const p = pagedRef.current;
    if (fetchMoreInFlight.current || p.isFetchingNextPage || !p.hasNextPage) return;
    fetchMoreInFlight.current = true;
    void p.fetchNextPage().finally(() => {
      fetchMoreInFlight.current = false;
    });
  }, []);

  const tableRef = useRef<HTMLDivElement>(null);
  const scrollToNewest = useCallback(() => {
    const viewport = tableRef.current?.querySelector('[data-slot="scroll-area-viewport"]');
    if (viewport) viewport.scrollTop = 0;
  }, []);

  let emptyMessage: ReactNode;
  if (filtered) {
    emptyMessage = (
      <div className="flex min-h-[max(180px,calc(100dvh-20rem))] flex-col items-center justify-center gap-3 whitespace-normal">
        {paged.isError ? <CircleAlert className="text-destructive" /> : <Search />}
        <h2 className="text-lg font-bold text-foreground">
          {paged.isError ? "Couldn’t load queries" : "No matching queries"}
        </h2>
        <p className="text-sm">
          {paged.isError
            ? "Check your connection and try again."
            : "Try another decision or clear the filters."}
        </p>
        <Button
          className="h-11 min-w-36 sm:h-9"
          aria-label={paged.isError ? "Try again" : "Clear all query filters"}
          onClick={paged.isError ? () => void paged.refetch() : clearFilters}
        >
          {paged.isError ? "Try again" : "Clear filters"}
        </Button>
      </div>
    );
  } else if (paused) {
    emptyMessage = "Paused. Resume the live tail to start appending rows.";
  } else {
    emptyMessage = "Waiting for traffic";
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <h1 className="sr-only max-sm:hidden">Query log</h1>
      <FilterBar
        value={filters}
        clients={clientOptions}
        clientIpsMasked={clientIpsMasked}
        resetToken={resetToken}
        onChange={patchFilters}
        onTimeRange={setRange}
        range={range}
        clear={clearFilters}
      />
      <div className="flex min-h-0 flex-1">
        <div ref={tableRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* The one surface this page never had: a background or next-page
              fetch that fails with rows still in hand used to render
              nothing at all, leaving a stale table that looked live. Every
              other screen shows this over still-valid data. */}
          {paged.isError && pagedEntries.length > 0 && (
            <Prose className="border-b border-border">
              <StaleDataAlert
                what="the query log"
                onRetry={() => void paged.refetch()}
                isRetrying={paged.isFetching}
              />
            </Prose>
          )}
          <QueryTable
            entries={entries}
            isLoading={isLoading}
            emptyMessage={emptyMessage}
            meta={gridMeta}
            onFetchMore={filtered ? fetchMore : undefined}
            isFetchingMore={paged.isFetchingNextPage}
            hasMore={filtered ? paged.hasNextPage : undefined}
          />
          {!isLoading && (entries.length > 0 || (filtered && !paged.isError)) && (
            <Footer
              rows={entries.length}
              paused={paused}
              filtered={filtered}
              hasMore={paged.hasNextPage}
              isFetchingMore={paged.isFetchingNextPage}
              onOlder={fetchMore}
              onNewer={scrollToNewest}
            />
          )}
        </div>

        {selected !== null && (
          <Inspector
            entry={selected}
            hostname={hostnames.get(selected.client_id)}
            groupName={groupName}
            rule={selected && selected.rule_id > 0 ? rulesById.get(selected.rule_id) : undefined}
            ruleLoading={rules.isPending || rules.isFetching}
            list={selected && selected.list_id > 0 ? listsById.get(selected.list_id) : undefined}
            status={selectedKey === null ? undefined : rowStatus[selectedKey]}
            actionsDisabled={clientsUnavailable || sharedReadOnly || selectedGroupId === null}
            actionsDisabledReason={
              sharedReadOnly
                ? "Rules are read-only"
                : !clientsUnavailable && selectedGroupId === null
                  ? "This client’s group is unknown"
                  : actionsDisabledReason
            }
            onClose={onClearSelection}
            onQuickRule={quickRule}
            onCopy={copyRow}
          />
        )}
      </div>
    </div>
  );
}
