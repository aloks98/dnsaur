import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { CircleAlert } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import { toast } from "sonner";
import type { UseQueryResult } from "@tanstack/react-query";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  BarChart,
  cn,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StatCard,
  StatusIndicator,
} from "@e412/rnui-react";
import type { Group, QueryEntry, StatsOverview, TimelineBucket, TopEntry } from "../api/types";
import { useAddRule } from "../hooks/use-filters";
import { useGroups } from "../hooks/use-groups";
import { useClients } from "../hooks/use-clients";
import { LIVE_TAIL_CAP, useLiveTail } from "../hooks/use-queries";
import { useStatsOverview, useStatsTimeline, useStatsTop } from "../hooks/use-stats";
import {
  clockTime,
  DEFAULT_GROUP_ID,
  decisionTone,
  durationLabel,
  namesByKey,
  rowKey,
} from "../lib/query-rows";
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

/** The live table's cell padding, and its header cells' full skin. */
const CELL_PAD = "px-4 py-2";
const HEAD_CELL = `${CELL_PAD} truncate text-left font-normal`;

// --- section chrome ----------------------------------------------------------
// Every section is a hairline-bordered band, never a card: one 1px rule
// between bands, one between cells, and nothing else. These three keep that
// vocabulary in one place instead of restating the same class list a dozen
// times.

function SectionTitle({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <h2 id={id} className="text-sm tracking-widest uppercase">
      {children}
    </h2>
  );
}

function Note({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <span className={cn("text-xs tracking-widest text-muted-foreground uppercase", className)}>
      {children}
    </span>
  );
}

/** The `ALL →` affordance on each rail panel. */
function AllLink({ to, label, className }: { to: string; label: string; className?: string }) {
  return (
    <Link
      to={to}
      aria-label={label}
      className={cn(
        className,
        "text-xs tracking-widest text-muted-foreground uppercase transition-colors",
        "hover:text-foreground",
        "outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
      )}
    >
      All <span aria-hidden="true">→</span>
    </Link>
  );
}

/** Prose (alerts, empty-state sentences) is the one thing on this page that
 * isn't mono — and it needs the page's own horizontal gutter back, since
 * the bands themselves are full-bleed. */
function Prose({ children }: { children: ReactNode }) {
  return <div className="px-4 py-3 font-sans">{children}</div>;
}

// --- 1. stat strip -----------------------------------------------------------

const STAT_CELL = "border-r border-border bg-transparent py-3 ring-0 last:border-r-0";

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
          // Three bars for StatCard's three lines, at their heights, so the
          // strip doesn't change height when the numbers land.
          <div
            key={i}
            className="flex flex-col gap-1 border-r border-border px-4 py-3 last:border-r-0"
          >
            <Skeleton className="h-5 w-24" />
            <Skeleton className="h-8 w-20" />
            <Skeleton className="h-4 w-36" />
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
            <AlertDescription>Try refreshing the page.</AlertDescription>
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
      {/* The descriptions are not decoration: each one names what its number actually
          counts, and every one of them is a question this strip has been asked. */}
      <div className="grid grid-cols-2 sm:grid-cols-4">
        <StatCard
          className={STAT_CELL}
          title="Queries"
          value={total.toLocaleString()}
          description="every decision, incl. authoritative + error"
        />
        <StatCard
          className={STAT_CELL}
          title="Blocked"
          value={pct(blocked, total)}
          description={`${blocked.toLocaleString()} blocked`}
        />
        <StatCard
          className={STAT_CELL}
          title="Cached"
          value={pct(cached, total)}
          description={`${cached.toLocaleString()} cached + stale`}
        />
        <StatCard
          className={STAT_CELL}
          title="Client IPs seen"
          value={clients.toLocaleString()}
          description="distinct client_ip, not client rows"
        />
      </div>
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
} as const;

const CHART_FALLBACKS: Record<Theme, Record<keyof typeof CHART_TOKENS, string>> = {
  light: {
    blocked: "oklch(0.2622 0.0446 157.77)",
    resolved: "oklch(0.9082 0.0983 157.22)",
    other: "oklch(0.55 0.11 265)",
    gridline: "oklch(0.9507 0.0108 158.84)",
    axis: "oklch(0.511 0.0259 155.36)",
  },
  dark: {
    blocked: "oklch(0.8014 0.1844 155.96)",
    resolved: "oklch(0.2826 0.0101 151.46)",
    other: "oklch(0.68 0.13 300)",
    gridline: "oklch(0.2138 0.006 156.68)",
    axis: "oklch(0.6441 0.0137 156.83)",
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
  const clock = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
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
    <span className="flex items-center gap-1.5">
      <span aria-hidden="true" className={cn("size-2 shrink-0", tone)} />
      <Note>{label}</Note>
    </span>
  );
}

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
  // Passed explicitly rather than left to BarChart's default series, which sets
  // itemStyle.borderRadius to [4,4,0,0].
  const series = useMemo(
    () => [
      {
        name: SERIES_SERVED,
        type: "bar" as const,
        stack: "volume",
        data: served,
        barMaxWidth: 28,
        itemStyle: { borderRadius: 0, color: colors.resolved },
      },
      {
        name: SERIES_BLOCKED,
        type: "bar" as const,
        stack: "volume",
        data: blocked,
        barMaxWidth: 28,
        itemStyle: { borderRadius: 0, color: colors.blocked },
      },
      {
        name: SERIES_OTHER,
        type: "bar" as const,
        stack: "volume",
        data: other,
        barMaxWidth: 28,
        itemStyle: { borderRadius: 0, color: colors.other },
      },
    ],
    [served, blocked, other, colors],
  );

  const option = useMemo(
    () => ({
      grid: { left: 0, right: 0, top: 8, bottom: 0, containLabel: true },
      xAxis: {
        type: "category" as const,
        data: categories,
        axisTick: { show: false },
        axisLine: { lineStyle: { color: colors.gridline } },
        axisLabel: { color: colors.axis, fontSize: 10, hideOverlap: true },
        splitLine: { show: false },
      },
      yAxis: {
        type: "value" as const,
        axisTick: { show: false },
        axisLine: { show: false },
        axisLabel: { color: colors.axis, fontSize: 10 },
        // The design's chrome: hairline gridlines only, in the muted border
        // tone, so the bars are the only ink with any weight.
        splitLine: { lineStyle: { color: colors.gridline, type: "solid" as const } },
      },
      tooltip: { trigger: "axis" as const },
    }),
    [categories, colors],
  );

  return (
    // The plot needs a real pixel height — ECharts measures its container —
    // and PlotFrame is where that height is decided, so the chart fills it.
    <div className="h-full">
      <BarChart
        // `categories` + `series` supersede it; BarChart's prop type still
        // requires the field.
        data={[]}
        categories={categories}
        stacked
        height="100%"
        series={series}
        option={option}
      />
    </div>
  );
});

/** The box every state of this section renders into. */
function PlotFrame({ children }: { children: ReactNode }) {
  return (
    <div className="px-4 pb-3">
      {/* Named so the height reservation is assertable: under jsdom there is
          no layout to measure, so the test asserts that every state really
          does render into this one box. `h-52` is 208px — the nearest step
          on Tailwind's own scale to the design's 210, and worth more than
          an exact match is. */}
      <div data-slot="query-volume-plot" className="h-52">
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
        </Alert>
      </div>
    );
  } else if (timeline.data.length === 0) {
    // Deliberately not a zero-filled flat chart: an axis of empty hours
    // claims dnsaur was up and quiet, which on a fresh instance is a guess.
    body = (
      <div className="flex h-full items-center justify-center font-sans">
        <p className="text-sm text-muted-foreground">No query activity yet.</p>
      </div>
    );
  } else {
    body = <VolumeBody buckets={timeline.data} hours={hours} />;
  }

  return (
    <section aria-labelledby="query-volume-title" className="border-b border-border">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
        <SectionTitle id="query-volume-title">Query volume</SectionTitle>
        {/* Timeline data is hourly. */}
        <Note>hourly buckets · stats lag the log by up to 60s</Note>
        <div className="ml-auto flex items-center gap-4">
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

function LiveQueries({
  quickRule,
  ruleStatus,
  quickRuleDisabled,
  quickRuleDisabledReason,
}: {
  quickRule: (action: "allow" | "block", pattern: string) => void;
  ruleStatus: Record<string, RuleStatus>;
  quickRuleDisabled: boolean;
  quickRuleDisabledReason: string;
}) {
  const { entries, state } = useLiveTail(true);
  const isStreaming = state === "open" || state === "reconnecting";
  const rows = entries.slice(0, LIVE_ROWS);
  const hostnames = useClientHostnames();

  return (
    <section
      aria-labelledby="live-queries-title"
      className="min-w-0 flex-1 lg:border-r lg:border-border"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border px-4 py-3">
        {/* rnui's StatusIndicator rather than a hand-rolled dot: it already
            carries the state vocabulary (active/idle) and the halo that
            says "this is live", and the shell has no business owning a
            second implementation of a status dot. */}
        <StatusIndicator size="sm" state={isStreaming ? "active" : "idle"} />
        <SectionTitle id="live-queries-title">Live queries</SectionTitle>
        {/* Measured, not fetched — see useArrivalRate. Absent until it has
            watched long enough to mean it. */}
        <RateReadout entries={entries} />
        {/* No filters exist on this panel — that's what the query log is
            for — so the notes say what the stream *is*: where the rows come
            from, how many are held, and which end is new. */}
        <Note>SSE · {LIVE_TAIL_CAP}-row buffer</Note>
        <Note className="ml-auto">newest first</Note>
      </div>

      {rows.length === 0 ? (
        <Prose>
          <p className="text-sm text-muted-foreground">
            {isStreaming
              ? "Listening — queries appear here as dnsaur answers them."
              : "The live stream isn't connected. The query log has the full history."}
          </p>
        </Prose>
      ) : (
        <table className="w-full table-fixed">
          <caption className="sr-only">
            The most recent {rows.length} queries dnsaur answered
          </caption>
          <thead>
            <tr className="border-b border-border text-sm tracking-widest text-muted-foreground uppercase">
              <th scope="col" className={cn(HEAD_CELL, "w-24")}>
                Time
              </th>
              <th scope="col" className={HEAD_CELL}>
                Domain
              </th>
              <th scope="col" className={cn(HEAD_CELL, "w-20")}>
                Type
              </th>
              <th scope="col" className={cn(HEAD_CELL, "w-32")}>
                Client IP
              </th>
              <th scope="col" className={cn(HEAD_CELL, "w-32")}>
                Hostname
              </th>
              <th scope="col" className={cn(HEAD_CELL, "w-28")}>
                Decision
              </th>
              <th scope="col" className={cn(HEAD_CELL, "w-32")}>
                Upstream
              </th>
              <th scope="col" className={cn(HEAD_CELL, "w-16 text-right")}>
                ms
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((entry) => (
              <tr
                key={rowKey(entry)}
                className="group/row border-b border-border-muted text-xs last:border-b-0"
              >
                <td
                  className={cn(CELL_PAD, "whitespace-nowrap text-muted-foreground tabular-nums")}
                >
                  {clockTime(entry.at)}
                </td>
                <td className={cn(CELL_PAD, "truncate")}>
                  <span className="flex items-center gap-2">
                    <span className="truncate">{entry.q_name}</span>
                    {/* The design has no per-row buttons; the capability
                        that used to live on a "top domains" table this
                        layout no longer has still has to go somewhere, so
                        it is revealed on hover and on keyboard focus rather
                        than deleted. */}
                    <QuickRuleAction
                      pattern={entry.q_name}
                      action={entry.decision === "blocked" ? "allow" : "block"}
                      status={ruleStatus[entry.q_name]}
                      disabled={quickRuleDisabled}
                      disabledReason={quickRuleDisabledReason}
                      onAction={quickRule}
                    />
                  </span>
                </td>
                <td className={cn(CELL_PAD, "truncate text-muted-foreground")}>{entry.q_type}</td>
                <td className={cn(CELL_PAD, "truncate text-muted-foreground")}>
                  {entry.client_ip}
                </td>
                <td className={cn(CELL_PAD, "truncate text-muted-foreground")}>
                  {hostnames.get(entry.client_id) ?? EM_DASH}
                </td>
                <td className={cn(CELL_PAD, "truncate", decisionTone(entry.decision))}>
                  {entry.decision}
                </td>
                {/* Empty for anything the resolver answered itself — a
                    blocked, authoritative or cached query never went
                    upstream, and an em dash says that rather than leaving a
                    gap that reads as missing data. */}
                <td className={cn(CELL_PAD, "truncate text-muted-foreground")}>
                  {entry.upstream === "" ? EM_DASH : entry.upstream}
                </td>
                <td className={cn(CELL_PAD, "text-right text-muted-foreground tabular-nums")}>
                  {durationLabel(entry.duration_ms)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** Quick block/allow, as a hover- and focus-revealed affordance. */
function QuickRuleAction({
  pattern,
  action,
  status,
  disabled,
  disabledReason,
  onAction,
}: {
  pattern: string;
  action: "allow" | "block";
  status?: RuleStatus;
  disabled: boolean;
  disabledReason: string;
  onAction: (action: "allow" | "block", pattern: string) => void;
}) {
  // Confirmation is never hover-gated: the user needs to see that it worked.
  if (status?.state === "done") {
    return (
      <span className="shrink-0 text-xs tracking-widest text-primary uppercase">
        {status.action === "block" ? "Blocked" : "Allowed"}
      </span>
    );
  }

  return (
    <button
      type="button"
      disabled={status?.state === "pending" || disabled}
      title={disabled ? disabledReason : undefined}
      onClick={() => onAction(action, pattern)}
      className={cn(
        "shrink-0 text-xs tracking-widest text-muted-foreground uppercase opacity-0",
        "transition-opacity hover:text-foreground",
        "group-hover/row:opacity-100 group-focus-within/row:opacity-100 focus-visible:opacity-100",
        // Still revealed while unavailable, just visibly inert and carrying
        // the reason in its title — silently having no affordance at all is
        // how "why can't I block from here?" starts.
        "disabled:cursor-not-allowed disabled:text-muted-foreground/50 disabled:hover:text-muted-foreground/50",
        "outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
      )}
    >
      {action === "block" ? "Block" : "Allow"}
    </button>
  );
}

// --- 3b. the right rail ------------------------------------------------------

function RailPanel({
  title,
  note,
  allTo,
  allLabel,
  children,
  className,
}: {
  title: string;
  note: string;
  allTo: string;
  allLabel: string;
  children: ReactNode;
  className?: string;
}) {
  const titleId = `rail-${title.toLowerCase().replaceAll(" ", "-")}`;
  return (
    <section aria-labelledby={titleId} className={className}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3.5 py-3">
        <SectionTitle id={titleId}>{title}</SectionTitle>
        <Note>{note}</Note>
        <AllLink className="ml-auto" to={allTo} label={allLabel} />
      </div>
      {children}
    </section>
  );
}

function RailRow({
  label,
  count,
  share,
  countTone,
  action,
}: {
  label: string;
  count: number;
  share: number;
  countTone?: string;
  action?: ReactNode;
}) {
  return (
    <li className="group/row relative flex items-center gap-2 px-3.5 py-2 text-xs">
      {/* `--accent` is the theme's own tint surface — the mint the design uses for
          exactly this, a wash under text. */}
      <span
        aria-hidden="true"
        className="absolute inset-y-0 left-0 bg-accent/50"
        style={{ width: `${share}%` }}
      />
      <span className="relative min-w-0 flex-1 truncate">{label}</span>
      {action !== undefined && <span className="relative">{action}</span>}
      <span className={cn("relative shrink-0 tabular-nums", countTone)}>
        {count.toLocaleString()}
      </span>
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
  if (query.isPending) {
    return (
      <div data-slot="rail-body" className={reserve} aria-hidden="true">
        {Array.from({ length: rows }).map((_, i) => (
          <div key={i} className="px-3.5 py-2">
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
        className={cn(reserve, "px-3.5 py-3 font-sans text-sm text-muted-foreground")}
      >
        Couldn&apos;t load this list.
      </div>
    );
  }
  return (
    <>
      {query.isError && (
        <div className="px-3.5 py-3 font-sans">
          <StaleDataAlert
            what={what}
            onRetry={() => void query.refetch()}
            isRetrying={query.isFetching}
          />
        </div>
      )}
      <div data-slot="rail-body" className={reserve}>
        {query.data.length === 0 ? (
          <p className="px-3.5 py-3 font-sans text-sm text-muted-foreground">{emptyText}</p>
        ) : (
          <ul>{children(query.data)}</ul>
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
    <div className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-3">
      <Note>Quick block/allow applies to</Note>
      <Select items={items} value={String(value)} onValueChange={(v) => onChange(Number(v))}>
        <SelectTrigger aria-label="Rule group" className="w-44">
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
  const selectedGroup = availableGroups.find((g) => g.id === ruleGroupId);
  const effectiveGroupId = selectedGroup?.id ?? DEFAULT_GROUP_ID;
  // Wait for the group list before showing the picker.
  const quickRuleDisabled = groups.isPending || groups.isError;
  const quickRuleDisabledReason = groups.isError
    ? "Couldn't load groups — reload to write rules from here"
    : "Loading groups…";

  const addRule = useAddRule();
  const [ruleStatus, setRuleStatus] = useState<Record<string, RuleStatus>>({});

  function quickRule(action: "allow" | "block", pattern: string) {
    // Named in the toast only when there was a choice — on a single-group
    // instance "in default" is noise, not information.
    const scope = availableGroups.length > 1 && selectedGroup ? ` in ${selectedGroup.name}` : "";
    setRuleStatus((s) => ({ ...s, [pattern]: { state: "pending", action } }));
    addRule.mutate(
      { groupId: effectiveGroupId, action, pattern },
      {
        onSuccess: () => {
          setRuleStatus((s) => ({ ...s, [pattern]: { state: "done", action } }));
          toast.success(
            action === "block" ? `Blocked ${pattern}${scope}` : `Allowed ${pattern}${scope}`,
          );
        },
        onError: () => {
          setRuleStatus((s) => {
            const next = { ...s };
            delete next[pattern];
            return next;
          });
          toast.error(
            action === "block" ? `Couldn't block ${pattern}` : `Couldn't allow ${pattern}`,
          );
        },
      },
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto font-mono">
      {/* The design gives the page no visible title — the chrome's own tab
          already says Dashboard — but a page still needs one heading. */}
      <h1 className="sr-only">Dashboard</h1>

      <StatStrip overview={overview} hours={hours} />
      <QueryVolume timeline={timeline} hours={hours} />

      <div className="flex flex-1 flex-col lg:flex-row lg:items-stretch">
        <LiveQueries
          quickRule={quickRule}
          ruleStatus={ruleStatus}
          quickRuleDisabled={quickRuleDisabled}
          quickRuleDisabledReason={quickRuleDisabledReason}
        />

        <div className="shrink-0 max-lg:border-t max-lg:border-border lg:w-80">
          <RailPanel
            title="Top blocked"
            note="blocked only"
            // The panel counts blocks, so the log it opens counts blocks:
            // the filter is in the URL (see pages/queries.tsx's URL_FILTERS)
            // and applies on arrival.
            allTo="/queries?decision=blocked"
            allLabel="All blocked domains in the query log"
            className="border-b border-border"
          >
            <RailBody
              query={topBlocked}
              what="top blocked"
              emptyText="Nothing blocked in this window yet."
              rows={TOP_BLOCKED_N}
              reserve="min-h-48"
            >
              {(entries) => {
                const max = maxCount(entries);
                return entries.map((entry) => (
                  <RailRow
                    key={entry.key}
                    label={entry.key}
                    count={entry.count}
                    share={(entry.count / max) * 100}
                    countTone="text-chart-blocked"
                    action={
                      <QuickRuleAction
                        pattern={entry.key}
                        action="allow"
                        status={ruleStatus[entry.key]}
                        disabled={quickRuleDisabled}
                        disabledReason={quickRuleDisabledReason}
                        onAction={quickRule}
                      />
                    }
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
            note="all decisions"
            allTo="/filtering/clients"
            allLabel="All clients in Groups & Clients"
          >
            <RailBody
              query={topClients}
              what="top clients"
              emptyText="No clients have queried in this window yet."
              rows={TOP_CLIENTS_N}
              reserve="min-h-40"
            >
              {(entries) => {
                const max = maxCount(entries);
                return entries.map((entry) => (
                  <RailRow
                    key={entry.key}
                    label={clientNames.get(entry.key) ?? entry.key}
                    count={entry.count}
                    share={(entry.count / max) * 100}
                  />
                ));
              }}
            </RailBody>
          </RailPanel>
        </div>
      </div>

      {availableGroups.length > 1 && (
        <RuleGroupStrip
          groups={availableGroups}
          value={effectiveGroupId}
          onChange={setRuleGroupId}
        />
      )}
    </div>
  );
}
