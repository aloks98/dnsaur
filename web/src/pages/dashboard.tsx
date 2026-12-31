import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ArrowRight, ChevronRight, CircleAlert, Ellipsis, Radio, RefreshCw, X } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import { toast } from "sonner";
import type { UseQueryResult } from "@tanstack/react-query";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { VolumePlot } from "@/components/volume-plot";
import { cn } from "@/lib/utils";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import type { Group, QueryEntry, StatsOverview, TimelineBucket, TopEntry } from "../api/types";
import { CompactQuery, Decision } from "../components/query-row";
import { PHONE, useMediaQuery } from "../hooks/use-media-query";
import { useSharedReadOnly } from "../hooks/use-sync";
import { useAddRule } from "../hooks/use-filters";
import { useGroups } from "../hooks/use-groups";
import { useClients } from "../hooks/use-clients";
import { useLiveTail } from "../hooks/use-queries";
import { useStatsOverview, useStatsTimeline, useStatsTop } from "../hooks/use-stats";
import { clockTime, DEFAULT_GROUP_ID, durationLabel, namesByKey, rowKey } from "../lib/query-rows";
import { hoursFor, parseWindow, WINDOW_PARAM, windowPhrase } from "../lib/stats-window";
import { useTheme, type Theme } from "../lib/theme";
import { StaleDataAlert } from "../components/stale-data-alert";

/** Rows of live tail the panel shows. The hook keeps 500; this is what
 * fits the split without turning the page into a second query log. */
const LIVE_ROWS = 12;

interface RuleStatus {
  state: "pending" | "done";
  action: "allow" | "block";
}

/** Sizes of the two right-rail panels, per the design. */
const TOP_BLOCKED_N = 6;
const TOP_CLIENTS_N = 5;

// --- small formatting helpers ----------------------------------------------

/** What every cell with nothing honest to put in it renders. Never a blank
 * cell (which reads as a rendering bug) and never a guess. */
const EM_DASH = "—";

/** blocked/total as a whole-number percent string; an em dash (never NaN)
 * when there's no data yet. */
function pct(numerator: number, denominator: number): string {
  if (denominator <= 0) return EM_DASH;
  return `${Math.round((numerator / denominator) * 100)}%`;
}

function SectionTitle({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <h2 id={id} className="text-lg font-bold tracking-tight">
      {children}
    </h2>
  );
}

function Note({ className, children }: { className?: string; children: ReactNode }) {
  return <span className={cn("text-xs text-muted-foreground", className)}>{children}</span>;
}

function Prose({ children }: { children: ReactNode }) {
  return <div className="px-4 py-3 font-sans">{children}</div>;
}

// --- 1. stat strip -----------------------------------------------------------

function Stat({ label, value, count }: { label: string; value: string; count?: number }) {
  return (
    <div className="min-w-0 py-3">
      <dt className="text-sm font-medium text-muted-foreground">{label}</dt>
      <dd className="mt-1 flex flex-wrap items-center gap-x-2 text-2xl font-bold tracking-tight tabular-nums sm:text-3xl">
        {value}
        {count !== undefined && (
          <span className="text-sm font-normal tracking-normal text-muted-foreground">
            ({count.toLocaleString()})
          </span>
        )}
      </dd>
    </div>
  );
}

function StatStrip({
  overview,
  hours,
}: {
  overview: UseQueryResult<StatsOverview, Error>;
  hours: number;
}) {
  if (overview.isPending) {
    return (
      <div className="grid grid-cols-2 border-b border-border sm:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="flex min-h-[78px] flex-col gap-1 px-4 py-3 sm:min-h-[88px]">
            <Skeleton className="h-5 w-24" />
            <Skeleton className="h-8 w-20" />
          </div>
        ))}
      </div>
    );
  }

  // isPending is already ruled out, so no data means the *first* fetch failed
  // and there are genuinely no numbers to show.
  if (overview.data === undefined) {
    return (
      <div className="border-b border-border">
        <Prose>
          <Alert variant="destructive">
            <CircleAlert />
            <AlertTitle>Couldn&apos;t load stats</AlertTitle>
            <AlertDescription>
              <button className="underline" onClick={() => void overview.refetch()}>
                Retry
              </button>
            </AlertDescription>
          </Alert>
        </Prose>
      </div>
    );
  }

  const { total, blocked, cached, clients } = overview.data;

  return (
    // The window is named once, on the region, rather than on all four
    // labels: every number in the strip answers for the same span, and
    // "TOTAL QUERIES IN THE LAST 24 HOURS" is not a KPI label.
    <section aria-label={`Query stats ${windowPhrase(hours)}`} className="border-b border-border">
      {overview.isError && (
        <Prose>
          <StaleDataAlert
            what="stats"
            onRetry={() => void overview.refetch()}
            isRetrying={overview.isFetching}
          />
        </Prose>
      )}
      <dl className="grid grid-cols-2 border-transparent px-4 sm:min-h-[87px] sm:grid-cols-4 sm:px-6">
        <Stat label="Queries" value={total.toLocaleString()} />
        <Stat label="Blocked" value={pct(blocked, total)} count={total ? blocked : undefined} />
        <Stat
          label="Cached + stale"
          value={pct(cached, total)}
          count={total ? cached : undefined}
        />
        <Stat label="Client IPs" value={clients.toLocaleString()} />
      </dl>
    </section>
  );
}

// --- 2. query volume ---------------------------------------------------------

// Resolve CSS variables before passing colors to the canvas.
const CHART_TOKENS = {
  blocked: "--chart-blocked",
  resolved: "--chart-resolved",
  // The third band. `--chart-5` is the one slot in the theme's ramp that is
  // off the green axis entirely (violet/blue), which is what "this is
  // neither a resolve nor a block" needs to say at a glance.
  other: "--chart-5",
  gridline: "--border-muted",
  axis: "--muted-foreground",
  tooltip: "--tooltip",
  tooltipText: "--tooltip-foreground",
} as const;

const CHART_FALLBACKS: Record<Theme, Record<keyof typeof CHART_TOKENS, string>> = {
  light: {
    blocked: "oklch(0.2622 0.0446 157.77)",
    resolved: "oklch(0.9082 0.0983 157.22)",
    other: "oklch(0.55 0.11 265)",
    gridline: "oklch(0.9507 0.0108 158.84)",
    axis: "oklch(0.511 0.0259 155.36)",
    tooltip: "#07140c",
    tooltipText: "#f7faf8",
  },
  dark: {
    blocked: "oklch(0.8014 0.1844 155.96)",
    resolved: "oklch(0.2826 0.0101 151.46)",
    other: "oklch(0.68 0.13 300)",
    gridline: "oklch(0.2138 0.006 156.68)",
    axis: "oklch(0.6441 0.0137 156.83)",
    tooltip: "#111312",
    tooltipText: "#e6e8e4",
  },
};

function readColorToken(token: string, fallback: string): string {
  if (typeof document === "undefined") return fallback;
  const value = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
  // A token defined in terms of another var() is exactly as unpaintable as
  // the reference we're trying to get rid of.
  return value === "" || value.includes("var(") ? fallback : value;
}

/** Resolve chart colors again when the theme changes. */
type ChartColors = Record<keyof typeof CHART_TOKENS, string>;

function useChartColors(): ChartColors {
  const { theme } = useTheme();
  return useMemo(() => {
    const fallback = CHART_FALLBACKS[theme];
    return {
      blocked: readColorToken(CHART_TOKENS.blocked, fallback.blocked),
      resolved: readColorToken(CHART_TOKENS.resolved, fallback.resolved),
      other: readColorToken(CHART_TOKENS.other, fallback.other),
      gridline: readColorToken(CHART_TOKENS.gridline, fallback.gridline),
      axis: readColorToken(CHART_TOKENS.axis, fallback.axis),
      tooltip: readColorToken(CHART_TOKENS.tooltip, fallback.tooltip),
      tooltipText: readColorToken(CHART_TOKENS.tooltipText, fallback.tooltipText),
    };
  }, [theme]);
}

const HOUR_SEC = 3600;

/** Safety valve on the synthesised axis, nothing more: a bucket from a
 * wildly wrong clock must not stretch it to thousands of empty hours. The
 * widest window the UI offers is 7d — 169 hourly buckets — so this never
 * trips on data the API can actually return. */
const MAX_BUCKETS = 24 * 8 + 1;

/** The x-axis category for one hourly bucket. */
function bucketLabel(bucketSec: number, hours: number): string {
  const date = new Date(bucketSec * 1000);
  const clock = date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  if (hours <= 24) return clock;
  return `${date.toLocaleDateString([], { month: "short", day: "numeric" })} ${clock}`;
}

/** The decisions that make up the bottom band. */
const SERVED_DECISIONS = ["forwarded", "cached", "stale"] as const;

/**
 * The three bands, named once for the legend, the ECharts series and the figure's
 * text alternative alike.
 */
const SERIES_SERVED = "Forwarded + cached";
const SERIES_BLOCKED = "Blocked";
const SERIES_OTHER = "Authoritative + error";

/**
 * Fill missing hours in the sparse Unix-seconds timeline before stacking the series.
 * Keep failures distinct from successful answers.
 */
function timelineSeries(buckets: TimelineBucket[], hours: number) {
  const byBucket = new Map<number, Record<string, number>>();
  for (const b of buckets) byBucket.set(b.bucket, b.decisions);
  const present = [...byBucket.keys()];

  const nowSec = Math.floor(Date.now() / 1000);
  const lastHour = Math.floor(nowSec / HOUR_SEC) * HOUR_SEC;
  // The hour *after* the one `now - hours` falls in.
  const firstHour = Math.floor((nowSec - hours * HOUR_SEC) / HOUR_SEC) * HOUR_SEC + HOUR_SEC;

  // The axis spans the requested window *and* every bucket the API actually
  // handed over — dropping a returned bucket to keep a tidy axis would be
  // losing real traffic to make a picture neater.
  const end = Math.max(lastHour, ...present);
  const start = Math.max(Math.min(firstHour, ...present), end - (MAX_BUCKETS - 1) * HOUR_SEC);

  const categories: string[] = [];
  const served: number[] = [];
  const blocked: number[] = [];
  const other: number[] = [];
  for (let t = start; t <= end; t += HOUR_SEC) {
    const decisions = byBucket.get(t);
    const total = decisions ? Object.values(decisions).reduce((sum, n) => sum + n, 0) : 0;
    const blockedCount = decisions?.blocked ?? 0;
    const servedCount = decisions
      ? SERVED_DECISIONS.reduce((sum, key) => sum + (decisions[key] ?? 0), 0)
      : 0;
    categories.push(bucketLabel(t, hours));
    served.push(servedCount);
    blocked.push(blockedCount);
    other.push(total - servedCount - blockedCount);
  }
  return { categories, served, blocked, other };
}

function Swatch({ tone, label }: { tone: string; label: string }) {
  return (
    <span className="flex items-center gap-2">
      <span aria-hidden="true" className={cn("size-2 shrink-0", tone)} />
      <span className="text-xs font-medium">
        {label === SERIES_OTHER ? (
          <>
            <span className="sm:hidden" title={label}>
              Other
            </span>
            <span className="max-sm:sr-only">{label}</span>
          </>
        ) : (
          label
        )}
      </span>
    </span>
  );
}

// ECharts draws the caption style on a canvas and needs numeric pixel values.
const axisCaption = {
  margin: 10,
  fontSize: 12,
  lineHeight: 16,
  fontFamily: "Space Grotesk, sans-serif",
};

/** The plot itself, isolated and memoised. */
const VolumeChart = memo(function VolumeChart({
  categories,
  served,
  blocked,
  other,
  colors,
}: {
  categories: string[];
  served: number[];
  blocked: number[];
  other: number[];
  colors: ChartColors;
}) {
  const series = useMemo(
    () => [
      {
        name: SERIES_SERVED,
        type: "bar" as const,
        stack: "volume",
        data: served,
        barMaxWidth: 36,
        itemStyle: { borderRadius: 0, color: colors.resolved },
      },
      {
        name: SERIES_BLOCKED,
        type: "bar" as const,
        stack: "volume",
        data: blocked,
        barMaxWidth: 36,
        itemStyle: { borderRadius: 0, color: colors.blocked },
      },
      {
        name: SERIES_OTHER,
        type: "bar" as const,
        stack: "volume",
        data: other,
        barMaxWidth: 36,
        itemStyle: { borderRadius: 0, color: colors.other },
      },
    ],
    [served, blocked, other, colors],
  );

  const option = useMemo(
    () => ({
      series,
      grid: { left: 0, right: 0, top: 8, bottom: 0, containLabel: true },
      xAxis: {
        type: "category" as const,
        data: categories,
        axisTick: { show: false },
        axisLine: { show: false, lineStyle: { color: colors.gridline } },
        axisLabel: { ...axisCaption, color: colors.axis, hideOverlap: true },
        splitLine: { show: false },
      },
      yAxis: {
        type: "value" as const,
        axisTick: { show: false },
        axisLine: { show: false },
        axisLabel: { ...axisCaption, color: colors.axis },
        // The design's chrome: hairline gridlines only, in the muted border
        // tone, so the bars are the only ink with any weight.
        splitLine: { lineStyle: { color: colors.gridline, type: "solid" as const } },
      },
      tooltip: {
        trigger: "axis" as const,
        confine: true,
        padding: [8, 12],
        backgroundColor: colors.tooltip,
        borderColor: colors.gridline,
        borderRadius: 0,
        textStyle: {
          color: colors.tooltipText,
          fontFamily: axisCaption.fontFamily,
          fontSize: 14,
          lineHeight: 20,
        },
      },
    }),
    [categories, colors, series],
  );

  return <VolumePlot option={option} />;
});

/** The box every state of this section renders into. */
function PlotFrame({ children }: { children: ReactNode }) {
  return (
    <div className="px-4 pb-3 sm:px-6">
      <div data-slot="query-volume-plot" className="h-[136px] sm:h-[158px]">
        {children}
      </div>
    </div>
  );
}

/** Turns buckets into series once, and wraps the plot in its text alternative. */
function VolumeBody({ buckets, hours }: { buckets: TimelineBucket[]; hours: number }) {
  const colors = useChartColors();
  const { categories, served, blocked, other } = useMemo(
    () => timelineSeries(buckets, hours),
    [buckets, hours],
  );
  const sum = (ns: number[]) => ns.reduce((s, n) => s + n, 0);
  const totalServed = sum(served);
  const totalBlocked = sum(blocked);
  const totalOther = sum(other);
  const grand = totalServed + totalBlocked + totalOther;

  return (
    <figure
      className="h-full"
      aria-label={`Query volume over ${categories.length} hourly buckets: ${grand.toLocaleString()} queries — ${totalServed.toLocaleString()} forwarded or cached, ${totalBlocked.toLocaleString()} blocked, ${totalOther.toLocaleString()} authoritative or error`}
    >
      <VolumeChart
        categories={categories}
        served={served}
        blocked={blocked}
        other={other}
        colors={colors}
      />
    </figure>
  );
}

function QueryVolume({
  timeline,
  hours,
}: {
  timeline: UseQueryResult<TimelineBucket[], Error>;
  hours: number;
}) {
  let body: ReactNode;
  if (timeline.isPending) {
    body = <Skeleton className="h-full w-full" />;
  } else if (timeline.data === undefined) {
    // isPending is already ruled out, so no data means the *first* load failed —
    // there is genuinely nothing to draw.
    body = (
      <div className="flex h-full flex-col justify-center font-sans">
        <Alert variant="destructive">
          <CircleAlert />
          <AlertTitle>Couldn&apos;t load the timeline</AlertTitle>
          <AlertDescription>
            <button className="underline" onClick={() => void timeline.refetch()}>
              Retry
            </button>
          </AlertDescription>
        </Alert>
      </div>
    );
  } else if (timeline.data.length === 0) {
    // Deliberately not a zero-filled flat chart: an axis of empty hours
    // claims dnsaur was up and quiet, which on a fresh instance is a guess.
    body = (
      <div className="flex h-full flex-col items-center justify-center gap-2">
        <p className="text-sm text-muted-foreground">No query activity yet.</p>
        {hours < 168 && (
          <Link className="text-sm underline" to={hours === 1 ? "/?window=24h" : "/?window=7d"}>
            Try a longer time window
          </Link>
        )}
      </div>
    );
  } else {
    body = <VolumeBody buckets={timeline.data} hours={hours} />;
  }

  return (
    <section aria-labelledby="query-volume-title" className="border-b border-border">
      <div className="flex flex-wrap items-center gap-2 px-4 py-3 sm:px-6">
        <SectionTitle id="query-volume-title">Query volume</SectionTitle>
        <div className="ml-auto flex items-center justify-between gap-1 max-sm:w-full sm:gap-5">
          {/* Listed bottom-up, in stacking order. */}
          <Swatch tone="bg-chart-resolved" label={SERIES_SERVED} />
          <Swatch tone="bg-chart-blocked" label={SERIES_BLOCKED} />
          <Swatch tone="bg-chart-5" label={SERIES_OTHER} />
        </div>
      </div>
      {timeline.isError && timeline.data !== undefined && (
        <Prose>
          <StaleDataAlert
            what="the timeline"
            onRetry={() => void timeline.refetch()}
            isRetrying={timeline.isFetching}
          />
        </Prose>
      )}
      <PlotFrame>{body}</PlotFrame>
    </section>
  );
}

// --- 3a. live queries --------------------------------------------------------

const RATE_WINDOW_MS = 30_000;
// Nothing is shown before this much of the window has actually been
// observed: "0.3 q/s" computed over 900ms of uptime is a number, not a
// measurement, and it would be the twitchiest thing on the page.
const RATE_MIN_OBSERVED_MS = 10_000;
const RATE_TICK_MS = 1_000;

/** Arrivals per second, measured — there is no endpoint for this. */
function useArrivalRate(entries: QueryEntry[]): number | undefined {
  // A lazy state initialiser rather than useRef(Date.now()): useRef evaluates
  // its argument on every render and discards all but the first, so a clock
  // read there is an impurity in render (react(purity)) for a value that is
  // fixed at mount. This one never changes and is never written.
  const [observedFrom] = useState(() => Date.now());
  // Streamed rows have ID zero until the batch is stored. Track new arrivals by
  // object identity.
  const counted = useRef(new WeakSet<QueryEntry>());
  const arrivals = useRef<{ at: number; n: number }[]>([]);
  const [rate, setRate] = useState<number | undefined>(undefined);

  useEffect(() => {
    // `entries` is newest-first and only ever grows at the front, so the run of
    // uncounted rows there is exactly what arrived.
    let added = 0;
    for (const entry of entries) {
      if (counted.current.has(entry)) break;
      counted.current.add(entry);
      // The one page of history the tail is seeded with (useLiveTail's
      // LIVE_TAIL_SEED) comes from the database and carries a real id.
      if (entry.id === 0) added += 1;
    }
    if (added > 0) arrivals.current.push({ at: Date.now(), n: added });
  }, [entries]);

  useEffect(() => {
    const timer = setInterval(() => {
      const now = Date.now();
      arrivals.current = arrivals.current.filter((a) => a.at >= now - RATE_WINDOW_MS);
      const observed = now - observedFrom;
      if (observed < RATE_MIN_OBSERVED_MS) {
        setRate(undefined);
        return;
      }
      const counted = arrivals.current.reduce((sum, a) => sum + a.n, 0);
      setRate(counted / (Math.min(observed, RATE_WINDOW_MS) / 1000));
    }, RATE_TICK_MS);
    return () => clearInterval(timer);
    // observedFrom is fixed at mount, so this still runs exactly once.
  }, [observedFrom]);

  return rate;
}

function RateReadout({ entries }: { entries: QueryEntry[] }) {
  const rate = useArrivalRate(entries);
  if (rate === undefined) return null;
  return <Note>{rate.toFixed(1)} q/s</Note>;
}

type RuleControl = (
  pattern: string,
  action: "block" | "allow",
  onOpen?: (open: boolean) => void,
) => ReactNode;

function LiveQueries({ actions, picker }: { actions: RuleControl; picker: ReactNode }) {
  const { entries, state, reconnect } = useLiveTail(true);
  const phone = useMediaQuery(PHONE);
  const [expanded, setExpanded] = useState(false);
  // Keep the trigger and its query together as newer events arrive.
  const [snapshot, setSnapshot] = useState<{ entries: QueryEntry[]; phone: boolean } | null>(null);
  if (snapshot && snapshot.phone !== phone) setSnapshot(null);
  const limit = expanded ? LIVE_ROWS : phone ? 4 : 6;
  const rows = (snapshot?.entries ?? entries).slice(0, limit);
  const hostnames = useClientHostnames();
  const actionFor = (entry: QueryEntry) =>
    actions(entry.q_name, entry.decision === "blocked" ? "allow" : "block", (open) =>
      setSnapshot(open ? { entries, phone } : null),
    );

  return (
    <section aria-labelledby="live-queries-title" className="min-w-0 flex-1 xl:border-r">
      <div className="flex min-h-14 flex-wrap items-center gap-2 px-4 sm:px-6">
        <span
          data-slot="status-indicator"
          data-state={state === "open" ? "active" : "idle"}
          className={cn("size-2", state === "open" ? "bg-success" : "bg-warn")}
        />
        <SectionTitle id="live-queries-title">Live queries</SectionTitle>
        <div className="max-sm:ml-auto">
          {state === "open" ? (
            <RateReadout entries={entries} />
          ) : state === "failed" ? (
            <button className="text-sm underline" onClick={reconnect}>
              Reconnect
            </button>
          ) : (
            <Note>Reconnecting…</Note>
          )}
        </div>
        {!phone && <div className="ml-auto">{picker}</div>}
      </div>
      {!rows.length ? (
        <Prose>
          <p className="text-sm text-muted-foreground">
            {state === "failed"
              ? "The live stream isn't connected. The query log has the full history."
              : "Waiting for queries"}
          </p>
        </Prose>
      ) : phone ? (
        <ul>
          {rows.map((entry) => (
            <li key={rowKey(entry)} className="flex h-[68px] items-center gap-2 border-b pr-3 pl-4">
              <CompactQuery entry={entry} hostname={hostnames.get(entry.client_id)} />
              {actionFor(entry)}
            </li>
          ))}
        </ul>
      ) : (
        <table className="w-full table-fixed text-left text-sm">
          <caption className="sr-only">
            The most recent {rows.length} queries dnsaur answered
          </caption>
          <thead className="h-[34px] border-b bg-card text-xs text-muted-foreground [&_th]:font-medium">
            <tr>
              <th className="w-[14%] pl-6">Time</th>
              <th>Domain</th>
              <th className="w-[10%]">Type</th>
              <th className="w-[20%]">Client</th>
              <th className="w-28">Decision</th>
              <th className="w-10 text-right">ms</th>
              <th className="w-14">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((entry) => (
              <tr key={rowKey(entry)} className="h-[39px] border-b hover:bg-accent/40">
                <td className="pl-6 font-mono text-xs text-muted-foreground">
                  {clockTime(entry.at)}
                </td>
                <td className="truncate pr-3 font-mono" title={entry.q_name}>
                  {entry.q_name || "—"}
                </td>
                <td className="truncate font-mono text-xs text-muted-foreground">{entry.q_type}</td>
                <td className="truncate pr-2" title={entry.client_ip}>
                  {hostnames.get(entry.client_id) || entry.client_ip || EM_DASH}
                </td>
                <td>
                  <Decision value={entry.decision} />
                </td>
                <td
                  className="text-right font-mono text-xs text-muted-foreground"
                  title={entry.upstream}
                >
                  {durationLabel(entry.duration_ms)}
                </td>
                <td className="text-center">{actionFor(entry)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="flex h-14 items-center justify-center gap-3 px-4 text-sm sm:justify-between sm:px-6">
        {entries.length > (phone ? 4 : 6) ? (
          <button
            className="min-h-11 text-muted-foreground hover:underline"
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? "Show fewer" : "Show more"}
          </button>
        ) : (
          <Note className="max-sm:hidden">
            {rows.length > 0 && (
              <>
                Showing the latest {rows.length} {rows.length === 1 ? "query" : "queries"}
              </>
            )}
          </Note>
        )}
        <Link
          to="/queries"
          className="flex min-h-11 items-center gap-2 font-medium hover:underline"
        >
          View query log <ArrowRight size={14} />
        </Link>
      </div>
    </section>
  );
}

function QuickRuleAction({
  pattern,
  action,
  status,
  reason,
  picker,
  onAction,
  onOpen,
}: {
  pattern: string;
  action: "allow" | "block";
  status?: RuleStatus;
  reason: string;
  picker: ReactNode;
  onAction: () => void;
  onOpen?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  function change(next: boolean) {
    setOpen(next);
    onOpen?.(next);
  }
  return (
    <Popover open={open} onOpenChange={change}>
      <PopoverTrigger
        aria-label={"Actions for " + pattern}
        className="inline-grid size-11 shrink-0 place-items-center hover:bg-accent sm:size-8"
      >
        <Ellipsis size={18} />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-[min(358px,calc(100vw-2rem))] space-y-4 bg-background p-4"
      >
        <div className="flex items-start justify-between gap-2">
          <strong className="wrap-anywhere">{pattern}</strong>
          <button aria-label="Close" onClick={() => change(false)}>
            <X size={18} />
          </button>
        </div>
        {!reason && picker}
        <p className="text-xs text-muted-foreground">
          {reason || "Applies to all devices in this group."}
        </p>
        <div className="flex items-center justify-between">
          <Link
            className="flex items-center gap-2 text-sm font-medium hover:underline"
            to={"/queries?q=" + encodeURIComponent(pattern)}
          >
            View in log <ArrowRight size={14} />
          </Link>
          {status?.state === "done" ? (
            <output className="font-semibold text-primary">
              {status.action === "block" ? "Blocked" : "Allowed"}
            </output>
          ) : (
            <Button
              className="min-h-11 min-w-32"
              disabled={!!reason || status?.state === "pending"}
              onClick={onAction}
            >
              {action === "block" ? "Block domain" : "Allow domain"}
            </Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function RailPanel({
  title,
  allTo,
  allLabel,
  children,
  className,
}: {
  title: string;
  allTo: string;
  allLabel: string;
  children: ReactNode;
  className?: string;
}) {
  const titleId = "rail-" + title.toLowerCase().replaceAll(" ", "-");
  return (
    <section aria-labelledby={titleId} className={cn("min-w-0 px-4 sm:px-5", className)}>
      <div className="flex h-12 items-center justify-between">
        <h2 className="font-bold tracking-tight" id={titleId}>
          {title}
        </h2>
        <Link
          className="flex h-11 items-center gap-2 text-sm font-medium hover:underline"
          aria-label={allLabel}
          to={allTo}
        >
          {allTo === "/filtering/clients" ? "Clients" : "View all"} <ChevronRight size={14} />
        </Link>
      </div>
      {children}
    </section>
  );
}

function RailRow({
  label,
  count,
  share,
  ip,
  action,
}: {
  label: string;
  count: number;
  share?: number;
  ip?: string;
  action?: ReactNode;
}) {
  return (
    <li className="flex min-h-9 items-center gap-2 text-sm">
      <span
        title={label}
        className={cn("min-w-0 flex-1 truncate", (!ip || label === ip) && "font-mono")}
      >
        {label}
      </span>
      {ip && ip !== label && (
        <span title={ip} className="max-w-[41%] truncate font-mono text-xs text-muted-foreground">
          {ip}
        </span>
      )}
      {share !== undefined && (
        <span aria-hidden className="h-[5px] w-14 bg-border">
          <span className="block h-full bg-success" style={{ width: share + "%" }} />
        </span>
      )}
      <span className="min-w-12 text-right font-mono">{count.toLocaleString()}</span>
      {action}
    </li>
  );
}

/** Largest count in the panel — the bar denominator. */
function maxCount(entries: TopEntry[]): number {
  return Math.max(1, ...entries.map((e) => e.count));
}

function RailBody({
  query,
  emptyText,
  what,
  rows,
  reserve,
  children,
}: {
  query: UseQueryResult<TopEntry[], Error>;
  emptyText: string;
  what: string;
  /** How many rows this panel can hold — the skeleton draws that many. */
  rows: number;
  /**
   * The height that many rows occupy, so loading → empty → populated never moves the
   * panel below (or the rule under the rail).
   */
  reserve: string;
  children: (entries: TopEntry[]) => ReactNode;
}) {
  const [more, setMore] = useState(false);
  if (query.isPending) {
    return (
      <div data-slot="rail-body" className={reserve} aria-hidden="true">
        {Array.from({ length: rows }).map((_, i) => (
          <div key={i} className="px-3 py-2">
            <Skeleton className="h-4 w-full" />
          </div>
        ))}
      </div>
    );
  }
  if (query.data === undefined) {
    // First load failed outright. A poll that fails with rows still cached
    // keeps them on screen under the StaleDataAlert below instead.
    return (
      <div
        data-slot="rail-body"
        className={cn(reserve, "px-3 py-3 font-sans text-sm text-muted-foreground")}
      >
        Couldn&apos;t load this list.{" "}
        <button className="underline" onClick={() => void query.refetch()}>
          Retry
        </button>
      </div>
    );
  }
  return (
    <>
      {query.isError && (
        <div className="px-3 py-3 font-sans">
          <StaleDataAlert
            what={what}
            onRetry={() => void query.refetch()}
            isRetrying={query.isFetching}
          />
        </div>
      )}
      <div data-slot="rail-body" className={reserve}>
        {query.data.length === 0 ? (
          <p className="px-3 py-3 font-sans text-sm text-muted-foreground">{emptyText}</p>
        ) : (
          <>
            <ul>{children(more ? query.data : query.data.slice(0, 4))}</ul>
            {query.data.length > 4 && (
              <button
                className="min-h-9 text-xs text-muted-foreground hover:underline"
                onClick={() => setMore(!more)}
              >
                {more ? "Show fewer" : "Show more"}
              </button>
            )}
          </>
        )}
      </div>
    </>
  );
}

/**
 * `GET /stats/top?metric=client` answers with an IP and nothing else, so a name has
 * to come from the client registry — and only where the registry can actually answer
 * for that IP.
 */
/**
 * The live table's HOSTNAME column, and the one column on this page with a caveat
 * worth spelling out.
 */
function useClientHostnames(): Map<number, string> {
  const clients = useClients();
  return useMemo(() => namesByKey(clients.data, (client) => client.id), [clients.data]);
}

function useClientNames(): Map<string, string> {
  const clients = useClients();
  return useMemo(
    () =>
      namesByKey(
        clients.data?.filter((client) => !client.matcher.includes("/")),
        (client) => client.matcher,
      ),
    [clients.data],
  );
}

function RuleGroupStrip({
  groups,
  value,
  onChange,
}: {
  groups: Group[];
  value: number;
  onChange: (groupId: number) => void;
}) {
  const items = Object.fromEntries(groups.map((g) => [String(g.id), g.name]));
  return (
    <div className="flex items-center justify-between gap-2">
      <Note>Apply rules to</Note>
      <Select items={items} value={String(value)} onValueChange={(v) => onChange(Number(v))}>
        <SelectTrigger aria-label="Rule group" className="h-[34px] w-36 bg-white dark:bg-card">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {groups.map((g) => (
            <SelectItem key={g.id} value={String(g.id)}>
              {g.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

// --- page --------------------------------------------------------------------

export function Dashboard() {
  const [params] = useSearchParams();
  const hours = hoursFor(parseWindow(params.get(WINDOW_PARAM)));

  const overview = useStatsOverview(hours);
  const timeline = useStatsTimeline(hours);
  const topBlocked = useStatsTop("blocked_domain", TOP_BLOCKED_N, hours);
  const topClients = useStatsTop("client", TOP_CLIENTS_N, hours);
  const clientNames = useClientNames();

  const groups = useGroups();
  const availableGroups = groups.data ?? [];
  const [ruleGroupId, setRuleGroupId] = useState(DEFAULT_GROUP_ID);
  // A group can be deleted from the Filtering page while this is mounted.
  const selectedGroup =
    availableGroups.find((g) => g.id === ruleGroupId) ??
    availableGroups.find((g) => g.id === DEFAULT_GROUP_ID);
  const effectiveGroupId = selectedGroup?.id ?? DEFAULT_GROUP_ID;
  const readOnly = useSharedReadOnly();
  const reason = readOnly
    ? "Rules are read-only."
    : groups.isPending
      ? "Loading groups…"
      : groups.isError || !selectedGroup
        ? "Couldn't load groups — reload to write rules from here"
        : "";
  const picker = !reason && (
    <RuleGroupStrip groups={availableGroups} value={effectiveGroupId} onChange={setRuleGroupId} />
  );

  const addRule = useAddRule();
  const [ruleStatus, setRuleStatus] = useState<Record<string, RuleStatus>>({});

  function quickRule(action: "allow" | "block", pattern: string) {
    if (reason) return;
    const key = effectiveGroupId + ":" + pattern;
    // Named in the toast only when there was a choice — on a single-group
    // instance "in default" is noise, not information.
    const scope = availableGroups.length > 1 && selectedGroup ? ` in ${selectedGroup.name}` : "";
    setRuleStatus((s) => ({ ...s, [key]: { state: "pending", action } }));
    addRule.mutate(
      { groupId: effectiveGroupId, action, pattern },
      {
        onSuccess: () => {
          setRuleStatus((s) => ({ ...s, [key]: { state: "done", action } }));
          toast.success(
            action === "block" ? `Blocked ${pattern}${scope}` : `Allowed ${pattern}${scope}`,
          );
        },
        onError: () => {
          setRuleStatus((s) => {
            const next = { ...s };
            delete next[key];
            return next;
          });
          toast.error(
            action === "block" ? `Couldn't block ${pattern}` : `Couldn't allow ${pattern}`,
          );
        },
      },
    );
  }

  const actions: RuleControl = (pattern, action, onOpen) => (
    <QuickRuleAction
      pattern={pattern}
      action={action}
      status={ruleStatus[effectiveGroupId + ":" + pattern]}
      reason={pattern ? reason : "This query has no domain."}
      picker={picker}
      onOpen={onOpen}
      onAction={() => quickRule(action, pattern)}
    />
  );
  const stats = [overview, timeline, topBlocked, topClients];
  const unavailable = stats.every((query) => query.isError && !query.data);
  const empty = overview.data?.total === 0 && timeline.data?.length === 0 && !timeline.isError;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <h1 className="sr-only max-sm:hidden">Dashboard</h1>
      {!unavailable && <StatStrip overview={overview} hours={hours} />}
      {unavailable ? (
        <section
          role="alert"
          className="flex min-h-[340px] flex-col items-center justify-center gap-3 border-b p-4 text-center"
        >
          <CircleAlert className="text-destructive" />
          <h2 className="text-xl font-bold">Statistics unavailable</h2>
          <Note>Check the server connection and try again.</Note>
          <Button
            variant="outline"
            className="h-11 min-w-36"
            onClick={() => stats.forEach((query) => void query.refetch())}
          >
            <RefreshCw />
            Try again
          </Button>
        </section>
      ) : empty ? (
        <section className="flex min-h-[340px] flex-col items-center justify-center gap-3 border-b p-4 text-center">
          <Radio className="text-muted-foreground" />
          <h2 className="text-xl font-bold">No queries {windowPhrase(hours)}</h2>
          <Note className="max-w-sm">Check that your devices use dnsaur for DNS.</Note>
          {hours < 168 && (
            <Link
              className="border px-5 py-3 text-sm font-medium text-primary hover:bg-accent"
              to="/?window=7d"
            >
              Show last 7 days
            </Link>
          )}
        </section>
      ) : (
        <QueryVolume timeline={timeline} hours={hours} />
      )}
      <div className="flex flex-col xl:flex-row">
        <LiveQueries actions={actions} picker={empty || unavailable ? null : picker} />
        {!unavailable &&
          !(
            empty &&
            topBlocked.data?.length === 0 &&
            topClients.data?.length === 0 &&
            !topBlocked.isError &&
            !topClients.isError
          ) && (
            <div className="grid shrink-0 max-xl:border-t sm:max-xl:grid-cols-2 xl:w-[388px]">
              <RailPanel
                title="Top blocked domains"
                // The panel counts blocks, so the log it opens counts blocks:
                // the filter is in the URL (see pages/queries.tsx's URL_FILTERS)
                // and applies on arrival.
                allTo="/queries?decision=blocked"
                allLabel="All blocked domains in the query log"
                className="max-sm:border-b sm:max-xl:border-r xl:border-b"
              >
                <RailBody
                  query={topBlocked}
                  what="top blocked"
                  emptyText="Nothing blocked in this window yet."
                  rows={4}
                  reserve="min-h-36"
                >
                  {(entries) => {
                    const max = maxCount(entries);
                    return entries.map((entry) => (
                      <RailRow
                        key={entry.key}
                        label={entry.key}
                        count={entry.count}
                        share={(entry.count / max) * 100}
                        action={actions(entry.key, "allow")}
                      />
                    ));
                  }}
                </RailBody>
              </RailPanel>

              {/* "Client IPs", not "Clients", for the same reason the strip
              above says "Client IPs seen": the metric groups by address, so
              a registered client with two addresses is two rows here. */}
              <RailPanel
                title="Top client IPs"
                allTo="/filtering/clients"
                allLabel="All clients in Groups & Clients"
              >
                <RailBody
                  query={topClients}
                  what="top clients"
                  emptyText="No clients have queried in this window yet."
                  rows={4}
                  reserve="min-h-36"
                >
                  {(entries) => {
                    return entries.map((entry) => (
                      <RailRow
                        key={entry.key}
                        label={clientNames.get(entry.key) ?? entry.key}
                        count={entry.count}
                        ip={entry.key}
                      />
                    ));
                  }}
                </RailBody>
              </RailPanel>
            </div>
          )}
      </div>
    </div>
  );
}
