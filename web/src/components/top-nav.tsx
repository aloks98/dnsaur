import { useMemo, useState } from "react";
import { PHONE, useMediaQuery } from "../hooks/use-media-query";
import { useTheme } from "../lib/theme";
import {
  Menu,
  Search,
  ChevronDown,
  ChevronRight,
  X,
  Check,
  Sun,
  Pause,
  Play,
  RefreshCw,
  LogOut,
} from "lucide-react";
import { useOutletContext, Link, NavLink, useLocation, useSearchParams } from "react-router";
import { toast } from "sonner";
import {
  Avatar,
  AvatarFallback,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Kbd,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Sheet,
  SheetContent,
  SheetTrigger,
  SheetTitle,
} from "@e412/rnui-react";
import type { SseState } from "../api/sse";
import { isAlreadyLoggedOut, useLogout, useMe, useMeInitials } from "../hooks/use-auth";
import { useResolverStatus } from "../hooks/use-settings";
import { FACT_TARGETS, factBand, statusFacts, type StatusFact } from "../lib/serving";
import { useHealth } from "../hooks/use-stats";
import {
  DASHBOARD_PATH,
  DHCP_BASE,
  DHCP_CLASSES_PATH,
  DHCP_LEASES_PATH,
  DHCP_RESERVATIONS_PATH,
  FILTERING_BASE,
  findActiveGroup,
  isNavItemActive,
  navGroups,
  QUERY_LOG_PATH,
  type NavGroup,
} from "../lib/nav";
import { useLists } from "../hooks/use-filters";
import {
  useClasses,
  useDHCPEnabled,
  useDHCPStatus,
  useLeasePollMs,
  useReservations,
  useScopes,
} from "../hooks/use-dhcp";
import { useManagedBy } from "../hooks/use-sync";
import { useLiveTailStatus } from "../lib/live-tail";
import { paletteShortcut } from "../lib/platform";
import { parseWindow, WINDOW_PARAM, WINDOWS } from "../lib/stats-window";
import { DnsaurLogo } from "./dnsaur-logo";
import { PauseControl } from "./pause-control";
import { ThemeToggle } from "./theme-toggle";

interface TopNavProps {
  onOpenCommandPalette: () => void;
}

/** Shared by every cell in both rows: mono, uppercase, tracked, one type step. */
const CELL =
  "flex shrink-0 items-center whitespace-nowrap px-4 font-mono text-xs font-normal " +
  "tracking-widest uppercase transition-colors " +
  // Every cell carries the active-marker border at all times, transparent until it's
  // the one you're on, so marking a cell never moves its text.
  "border-b-2 border-b-transparent " +
  "outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

/** The DHCP section's four row-2 readouts. */
const DHCP_CELL =
  "ml-auto border-l border-l-border tracking-wider normal-case text-muted-foreground";

/** Every cell that can be "the one you're on" marks it the same way. */
const CELL_ACTIVE = "font-semibold text-foreground border-b-primary";
const CELL_QUIET = "text-muted-foreground hover:text-foreground";

/**
 * The first row shows global status. The second holds navigation and page actions.
 */
export function TopNav({ onOpenCommandPalette }: TopNavProps) {
  const { pathname } = useLocation();
  const activeGroup = findActiveGroup(pathname);
  const onDashboard = pathname === DASHBOARD_PATH;
  const onQueryLog = pathname === QUERY_LOG_PATH;
  const onFilterLists = pathname === `${FILTERING_BASE}/lists`;
  const groups = navGroups(useDHCPEnabled());
  const zones = activeGroup?.id === "network";
  const monitor = onDashboard || onQueryLog;
  const system = activeGroup?.id === "system";
  const compact = monitor || zones || system;
  const phone = useMediaQuery(PHONE);
  if (compact && phone) {
    // Zones and System supply their own phone titles and contextual actions.
    const warnings = (
      <div className="flex shrink-0 flex-wrap justify-center empty:hidden [&>*]:min-h-11">
        <PauseControl variant="warning" />
        <StatusCell compact warningsOnly />
      </div>
    );
    if (zones || system) return warnings;
    return (
      <header data-slot="top-nav" className="shrink-0 bg-background">
        <div className="flex h-16 items-center gap-1 px-1">
          <PhoneMenu onOpenCommandPalette={onOpenCommandPalette} />
          <h1 className="text-[22px] font-bold tracking-tight">
            {onDashboard ? "Dashboard" : "Query Log"}
          </h1>
          {onDashboard ? <WindowCells phone /> : <QueryLogCells phone />}
        </div>
        {warnings}
      </header>
    );
  }
  return (
    <header
      data-slot="top-nav"
      className="sticky top-0 z-20 shrink-0 bg-background text-foreground"
    >
      {/* ---- Row 1: identity, groups, global readouts ------------------- */}
      <div
        className={
          compact
            ? "flex h-14 items-stretch border-b px-3 lg:px-6"
            : "grid grid-cols-[auto_minmax(0,1fr)] items-stretch border-b border-border sm:flex sm:h-11"
        }
      >
        <div
          className={
            compact
              ? "mr-3 flex items-center gap-2 lg:mr-6"
              : cn(CELL, "gap-2 border-r border-r-border")
          }
        >
          <DnsaurLogo size={compact ? 28 : 22} />
          {/* Below `sm` the tile carries the identity on its own and the
              wordmark's ~55px go to the nav strip instead — `sr-only`, not
              `hidden`, so it stays in the accessible name and the DOM. */}
          <span
            className={
              compact
                ? "text-xl font-bold tracking-tight max-md:hidden"
                : "font-heading text-sm font-bold tracking-tight normal-case max-sm:sr-only"
            }
          >
            dnsaur
          </span>
        </div>

        <nav
          aria-label="Primary"
          className="dnsaur-scroll-x flex min-w-0 flex-1 items-stretch max-sm:order-last max-sm:col-span-2 max-sm:h-10 max-sm:border-t max-sm:border-border"
        >
          {groups.map((group) => (
            <NavGroupMenu
              compact={compact}
              key={group.id}
              group={group}
              active={group.id === activeGroup?.id}
            />
          ))}
        </nav>

        <div className="dnsaur-scroll-x ml-auto flex min-w-0 items-stretch max-sm:h-11 max-sm:[&>*]:px-2 sm:max-w-[calc(100%-15rem)]">
          <button
            type="button"
            onClick={onOpenCommandPalette}
            aria-label={compact ? "Search " + paletteShortcut() : undefined}
            className={
              compact
                ? "my-auto flex h-[34px] shrink-0 items-center gap-2 px-3 text-sm text-muted-foreground hover:text-foreground lg:w-[194px] lg:border lg:bg-white dark:lg:bg-card"
                : cn(CELL, "gap-2 border-l border-l-border", CELL_QUIET)
            }
          >
            {compact ? (
              <>
                <Search size={16} />
                <span className="max-lg:sr-only">Search</span>
                <kbd className="ml-auto text-xs max-lg:hidden">{paletteShortcut()}</kbd>
              </>
            ) : (
              <>
                <span className="max-lg:sr-only">search</span> <Kbd>{paletteShortcut()}</Kbd>
              </>
            )}
          </button>
          {/* Global blocking (group 0). */}
          <PauseControl variant={compact ? "monitor" : "chrome"} />
          {/* Resolver liveness sits next to blocking rather than in row 2: they are
              the shell's two "is this thing working" readouts and read as a pair. */}
          <StatusCell compact={compact} />
          <RoleChip />
        </div>
      </div>

      {/* ---- Row 2: the active group's pages ----------------------------
          Omitted entirely when the path is in no group (the not-found
          screen). A row of tabs there would offer a section the current page
          does not belong to, and an empty strip would just be a stray
          hairline under the bar. */}
      {activeGroup && !zones && (
        <div
          className={cn(
            "flex items-stretch border-b border-border bg-card",
            monitor ? "h-11 pl-3 pr-6" : system ? "h-12.5 pl-4" : "h-10",
          )}
        >
          <nav
            aria-label={activeGroup.label}
            className="dnsaur-scroll-x flex min-w-0 items-stretch"
          >
            {activeGroup.items.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className={cn(
                  system
                    ? "flex min-w-29.5 items-center justify-center border-b-2 border-b-transparent text-sm font-medium"
                    : monitor
                      ? COMPACT_TAB
                      : CELL,
                  CELL_QUIET,
                  isNavItemActive(pathname, item) && CELL_ACTIVE,
                )}
              >
                {item.label}
              </NavLink>
            ))}
          </nav>

          {onDashboard && <WindowCells />}
          {onQueryLog && <QueryLogCells />}

          {onFilterLists && <FilterListsCell />}

          {/* DHCP's four screens each get their own readout, on the same
              terms as Filtering › Lists above: the page below already has
              the query, so this is a subscription rather than a second
              fetch, and no other screen pays for it. */}
          {pathname === DHCP_BASE && <ScopesCell />}
          {pathname === DHCP_LEASES_PATH && <LeasesPollCell />}
          {pathname === DHCP_RESERVATIONS_PATH && <ReservationsCell />}
          {pathname === DHCP_CLASSES_PATH && <ClassesCell />}
        </div>
      )}
    </header>
  );
}

/**
 * Row 1's third readout, and the only one that is not about health: this box takes
 * its configuration from another one.
 */
function RoleChip() {
  const peer = useManagedBy();
  if (peer === "") return null;

  return (
    <Link
      to="/settings#sync"
      title="Open Settings › Sync"
      // Not uppercased like the rest of the bar: this cell carries a
      // hostname, and a hostname shouted is a hostname misread.
      className={cn(CELL, "gap-2 border-l border-l-border tracking-wider normal-case", CELL_QUIET)}
    >
      <span aria-hidden className="size-[7px] shrink-0 border border-muted-foreground" />
      Replica · <span className="text-foreground">{peerHost(peer)}</span>
    </Link>
  );
}

/** The peer URL's hostname, or the URL verbatim when it will not parse —
 * the value came from a settings box, and a chip is no place to discover
 * that it is malformed. */
function peerHost(peer: string): string {
  try {
    return new URL(peer).hostname;
  } catch {
    return peer;
  }
}

/**
 * Share the live state and action between phone and desktop.
 */
function QueryLogCells({ phone = false }: { phone?: boolean }) {
  const { paused, setPaused, filtered, streamState, reconnect, clearFilters } = useLiveTailStatus();
  const failed = !filtered && !paused && streamState === "failed";
  const { tone, label } = tailMode(filtered, paused, streamState);
  const action = filtered ? "Go live" : failed ? "Reconnect" : paused ? "Resume" : "Pause";
  const Icon = failed ? RefreshCw : filtered || paused ? Play : Pause;
  function toggle() {
    if (failed) return reconnect();
    if (filtered) clearFilters?.();
    setPaused(!filtered && !paused);
  }
  return (
    <div className="ml-auto flex items-center gap-4 text-sm font-medium">
      {!phone && (
        <output aria-label="Query log" className="flex items-center gap-2">
          <span aria-hidden className={cn("size-2", tone)} />
          {label}
        </output>
      )}
      <button
        type="button"
        aria-label={phone ? label + ", " + action : action}
        onClick={toggle}
        className="flex h-11 items-center gap-2 px-3 text-primary hover:bg-accent sm:h-8 sm:border sm:bg-background"
      >
        {phone && (
          <>
            {!filtered && !paused && !failed && <span aria-hidden className={cn("size-2", tone)} />}
            {filtered || failed || paused ? action : label}
          </>
        )}
        <Icon size={16} />
        {!phone && action}
      </button>
    </div>
  );
}

/**
 * Filtering › Lists' row-2 readout: how many lists exist, and how many domains they
 * are actually enforcing between them.
 */
function FilterListsCell() {
  const lists = useLists();
  if (!lists.data) return null;

  const total = lists.data.length;
  const entries = lists.data
    .filter((l) => l.enabled && (l.last_status === "ok" || l.last_status === "stale"))
    .reduce((sum, l) => sum + l.entry_count, 0);

  return (
    <output
      aria-label="Filter lists"
      className={cn(CELL, "ml-auto border-l border-l-border text-muted-foreground")}
    >
      {total} {total === 1 ? "list" : "lists"} · {entries.toLocaleString()} enforcing
    </output>
  );
}

/**
 * DHCP › Scopes' row-2 readout: how many subnets this box hands out on, and how much
 * of their pools is actually in use.
 */
function ScopesCell() {
  const scopes = useScopes();
  const status = useDHCPStatus();
  if (!scopes.data || !status.data) return null;

  const total = scopes.data.length;
  const leased = status.data.scopes.reduce((sum, s) => sum + s.leased, 0);
  const pool = status.data.scopes.reduce((sum, s) => sum + s.pool_size, 0);

  return (
    <output aria-label="Scopes" className={cn(CELL, DHCP_CELL)}>
      {total} {total === 1 ? "scope" : "scopes"} · {leased} leased of {pool}
    </output>
  );
}

/** DHCP › Leases' row-2 readout: this table is live, and on whose schedule. */
function LeasesPollCell() {
  const seconds = Math.round(useLeasePollMs() / 1000);

  return (
    <output aria-label="Lease table" className={cn(CELL, DHCP_CELL, "gap-2")}>
      <span aria-hidden="true" className="size-1.5 shrink-0 bg-primary" />
      LIVE · every {seconds} s
    </output>
  );
}

/** DHCP › Reservations' row-2 readout: how many fixed addresses exist, and
 * across how many scopes — the second number being what makes the page's
 * scope filter worth reaching for. */
function ReservationsCell() {
  const reservations = useReservations();
  if (!reservations.data) return null;

  const total = reservations.data.length;
  const scopes = new Set(reservations.data.map((r) => r.scope_id)).size;

  return (
    <output aria-label="Reservations" className={cn(CELL, DHCP_CELL)}>
      {total} {total === 1 ? "reservation" : "reservations"} · {scopes}{" "}
      {scopes === 1 ? "scope" : "scopes"}
    </output>
  );
}

/** DHCP › Classes' row-2 readout: how many classes exist. */
function ClassesCell() {
  const classes = useClasses();
  if (!classes.data) return null;

  const total = classes.data.length;
  return (
    <output aria-label="Classes" className={cn(CELL, DHCP_CELL)}>
      {total} {total === 1 ? "class" : "classes"}
    </output>
  );
}

function tailMode(
  filtered: boolean,
  paused: boolean,
  streamState: SseState,
): { tone: string; label: string } {
  if (filtered) return { tone: "bg-muted-foreground", label: "History" };
  if (paused) return { tone: "bg-muted-foreground", label: "Paused" };
  if (streamState === "failed") return { tone: "bg-destructive", label: "Disconnected" };
  if (streamState === "open") return { tone: "bg-success", label: "Live" };
  return { tone: "bg-warn", label: "Reconnecting…" };
}

function WindowCells({ phone = false }: { phone?: boolean }) {
  const [params, setParams] = useSearchParams();
  const active = parseWindow(params.get(WINDOW_PARAM));
  function change(value: string) {
    const next = new URLSearchParams(params);
    next.set(WINDOW_PARAM, value);
    setParams(next, { replace: true });
  }
  if (phone)
    return (
      <label className="relative ml-auto flex h-11 items-center gap-2 pr-3 text-sm font-medium text-primary focus-within:outline">
        {WINDOWS.find((w) => w.value === active)?.label}
        <ChevronDown size={14} />
        <select
          aria-label="Time window"
          className="absolute inset-0 w-full opacity-0"
          value={active}
          onChange={(e) => change(e.target.value)}
        >
          {WINDOWS.map((w) => (
            <option key={w.value} value={w.value}>
              {w.label}
            </option>
          ))}
        </select>
      </label>
    );
  return (
    <fieldset
      aria-label="Time window"
      className="my-auto ml-auto flex h-8 border bg-background text-sm font-medium"
    >
      {WINDOWS.map((w) => (
        <button
          key={w.value}
          type="button"
          aria-label={w.label}
          aria-pressed={w.value === active}
          onClick={() => change(w.value)}
          className="w-14 hover:bg-accent aria-pressed:bg-primary aria-pressed:text-primary-foreground"
        >
          {w.short}
        </button>
      ))}
    </fieldset>
  );
}

/** The phone page owns the title and its primary action. */
export function PhoneMenu({ onOpenCommandPalette }: Partial<TopNavProps>) {
  const groups = navGroups(useDHCPEnabled());
  const openFromOutlet = useOutletContext<() => void>();
  const [open, setOpen] = useState(false);
  const { theme, toggleTheme } = useTheme();
  const logout = useLogout();
  const me = useMe();
  const row = "flex min-h-13 w-full items-center gap-3 px-3 font-medium hover:bg-accent";
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger
        aria-label="Open navigation"
        className="grid size-11 place-items-center text-primary"
      >
        <Menu size={21} />
      </SheetTrigger>
      <SheetContent
        side="left"
        showCloseButton={false}
        className="gap-0 overflow-y-auto bg-background data-[side=left]:w-full"
      >
        <div className="flex min-h-16 items-center gap-2 border-b px-4">
          <DnsaurLogo size={28} />
          <SheetTitle className="text-xl font-bold">dnsaur</SheetTitle>
          <button
            className="ml-auto flex h-11 items-center gap-2 text-sm"
            onClick={() => setOpen(false)}
          >
            Close <X size={16} />
          </button>
        </div>
        <nav aria-label="Primary" className="flex-1 p-4">
          <button
            className="mb-6 flex h-11 w-full items-center gap-2 border bg-white px-3 text-sm text-muted-foreground dark:bg-card"
            onClick={() => {
              setOpen(false);
              (onOpenCommandPalette ?? openFromOutlet)();
            }}
          >
            <Search size={16} />
            Search pages and actions
          </button>
          {groups.map((group) => {
            const links = group.items.map(({ to, label, end, icon: Icon }) => (
              <NavLink
                key={to}
                to={to}
                end={end}
                onClick={() => setOpen(false)}
                className={cn(row, "aria-[current=page]:bg-accent aria-[current=page]:font-bold")}
              >
                {({ isActive }) => (
                  <>
                    <Icon size={18} />
                    {label}
                    {isActive && <Check className="ml-auto" size={16} />}
                  </>
                )}
              </NavLink>
            ));
            if (group.id === "monitor")
              return (
                <div key={group.id}>
                  <p className="mb-2 text-sm text-muted-foreground">{group.label}</p>
                  {links}
                </div>
              );
            if (group.items.length === 1)
              return (
                <Link
                  key={group.id}
                  className={row}
                  onClick={() => setOpen(false)}
                  to={group.items[0].to}
                >
                  {group.label}
                  <ChevronRight className="ml-auto" size={16} />
                </Link>
              );
            return (
              <details key={group.id} className="group">
                <summary className={row}>
                  {group.label}
                  <ChevronRight className="ml-auto group-open:rotate-90" size={16} />
                </summary>
                {links}
              </details>
            );
          })}
        </nav>
        <div className="flex flex-col items-start border-y p-4">
          <p className="mb-2 text-sm text-muted-foreground">Server</p>
          <PauseControl variant="monitor" />
          <StatusCell compact />
          <RoleChip />
        </div>
        <div className="p-4">
          <button className={row} onClick={toggleTheme}>
            <Sun size={18} />
            Appearance
            <span className="ml-auto text-sm text-muted-foreground capitalize">{theme}</span>
          </button>
          <Link className={row} to="/account" onClick={() => setOpen(false)}>
            Account{" "}
            <span className="ml-auto text-right text-sm wrap-anywhere text-muted-foreground">
              {me.data?.displayName} {me.data?.role === "read" && "(Read-only)"}
            </span>
            <ChevronRight size={16} />
          </Link>
          <button
            className={row}
            disabled={logout.isPending}
            onClick={() =>
              logout.mutate(undefined, {
                onError: (error) => {
                  if (!isAlreadyLoggedOut(error)) toast.error("Couldn't sign out — try again");
                },
              })
            }
          >
            <LogOut size={18} />
            Log out
          </button>
        </div>
      </SheetContent>
    </Sheet>
  );
}
const COMPACT_TAB =
  "flex shrink-0 items-center border-b-2 border-b-transparent px-1.5 text-[15px] md:px-2 font-medium lg:px-4";
function NavGroupMenu({
  group,
  active,
  compact,
}: {
  group: NavGroup;
  active: boolean;
  compact: boolean;
}) {
  const { pathname } = useLocation();
  const isSystem = group.id === "system";

  return (
    <DropdownMenu>
      {/* No disclosure chevron. Four of them in a row, at 12px and 60%
          opacity, added a column of visual noise to say something the row
          below already answers — whichever group is marked, its pages are
          on screen. The one chevron the bar keeps is on the blocking cell,
          where the menu is the only way to reach the actions. */}
      <DropdownMenuTrigger
        data-active={active}
        className={cn(
          compact
            ? COMPACT_TAB
            : cn(CELL, "border-r border-r-border max-sm:flex-1 max-sm:justify-center max-sm:px-2"),
          CELL_QUIET,
          active && CELL_ACTIVE,
        )}
      >
        {group.label}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        sideOffset={0}
        className={isSystem ? "w-60 max-w-(--available-width)" : undefined}
      >
        {isSystem && <AccountIdentity />}
        <DropdownMenuGroup>
          {group.items.map((item) => {
            const Icon = item.icon;
            return (
              <DropdownMenuItem
                key={item.to}
                // The active page is still listed (jumping to where you
                // already are is harmless) but marked, so the menu agrees
                // with the row-2 tabs about where you are.
                render={<NavLink to={item.to} end={item.end} />}
              >
                <Icon />
                {item.label}
                {isNavItemActive(pathname, item) && <span className="sr-only">, current page</span>}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuGroup>
        {isSystem && (
          <>
            <DropdownMenuSeparator />
            <ThemeToggle />
            <DropdownMenuSeparator />
            <LogOutItem />
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Who you're signed in as. */
function AccountIdentity() {
  const me = useMe();
  const initials = useMeInitials();
  const name = me.data?.displayName;

  return (
    <>
      <DropdownMenuGroup>
        <DropdownMenuLabel className="flex items-center gap-2">
          <Avatar size="sm">
            <AvatarFallback>{initials}</AvatarFallback>
          </Avatar>
          <bdi className="min-w-0 whitespace-normal wrap-anywhere">{name ?? "Account"}</bdi>
          {me.data?.role === "read" && (
            <span className="shrink-0 text-xs text-muted-foreground">Read-only</span>
          )}
        </DropdownMenuLabel>
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
    </>
  );
}

function LogOutItem() {
  const logout = useLogout();

  return (
    <DropdownMenuItem
      variant="destructive"
      onClick={() =>
        logout.mutate(undefined, {
          // A 401 is the session already being gone, which useLogout treats
          // as a completed logout (see hooks/use-auth.ts) — it navigates, so
          // there is nothing to apologise for.
          onError: (error) => {
            if (!isAlreadyLoggedOut(error)) toast.error("Couldn't sign out — try again");
          },
        })
      }
    >
      <LogOut />
      Log out
    </DropdownMenuItem>
  );
}

/** Group active server warnings behind a single status indicator. */
function StatusCell({
  compact = false,
  warningsOnly = false,
}: {
  compact?: boolean;
  warningsOnly?: boolean;
}) {
  const health = useHealth();
  const { facts, markSeen } = useStatusFacts();
  const [open, setOpen] = useState(false);
  const phone = useMediaQuery(PHONE);

  function onOpenChange(next: boolean) {
    setOpen(next);
    // Mark rows seen on close so new arrivals stay highlighted while the panel is open.
    if (!next) markSeen();
  }

  if (facts.length === 0) {
    // Close the panel when its last warning clears.
    if (open) onOpenChange(false);
    return warningsOnly && !health.isError ? null : <ResolverReadout compact={compact} />;
  }

  const issues = `${facts.length} ${facts.length === 1 ? "issue" : "issues"}`;
  const down = health.isError;
  const tone = down || facts.some((fact) => fact.tone === "red") ? TONE.red : TONE.amber;

  // Same button either way — only what it opens changes with the width.
  // `children` as a prop because both triggers render the element for us.
  const cell = {
    // Uppercased by CSS like every other cell, so the accessible name stays
    // "3 issues" rather than being spelled out letter by letter.
    "aria-label": down ? `DNS down, ${issues}` : issues,
    className: cn(CELL, "gap-2 border-l border-l-border font-medium tracking-wider", tone.cell),
    children: (
      <>
        <span aria-hidden className={cn("size-[7px] shrink-0", tone.dot)} />
        {down ? "DNS down" : issues}
        <span aria-hidden className="opacity-70">
          ▾
        </span>
      </>
    ),
  };

  if (phone) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetTrigger {...cell} />
        <SheetContent
          side="bottom"
          // The panel's own header carries the ESC hint at the right, which
          // is exactly where rnui floats its close button.
          showCloseButton={false}
          aria-labelledby={PANEL_TITLE_ID}
          className="max-h-[80svh] gap-0 overflow-y-auto rounded-none p-0"
        >
          <StatusPanel facts={facts} onNavigate={() => onOpenChange(false)} />
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      {/* base-ui's trigger carries aria-haspopup="dialog", aria-expanded and
          aria-controls itself, and returns focus here when the panel closes
          — including on Esc. */}
      <PopoverTrigger {...cell} />
      <PopoverContent
        align="end"
        sideOffset={0}
        aria-labelledby={PANEL_TITLE_ID}
        className={cn(
          "w-[460px] max-w-[calc(100vw-0.5rem)] gap-0 rounded-none border border-border p-0",
          "max-h-[70vh] overflow-y-auto shadow-[0_14px_40px_rgba(0,0,0,0.18)] ring-0",
        )}
      >
        <StatusPanel facts={facts} onNavigate={() => onOpenChange(false)} />
      </PopoverContent>
    </Popover>
  );
}

const PANEL_TITLE_ID = "status-panel-title";

/** The panel: a header that counts what is open, then one row per fact. */
function StatusPanel({ facts, onNavigate }: { facts: PanelFact[]; onNavigate: () => void }) {
  const red = facts.filter((fact) => fact.tone === "red").length;

  return (
    <>
      <div className="flex items-center gap-2.5 border-b border-border px-3.5 py-2.5">
        <span
          id={PANEL_TITLE_ID}
          className="font-mono text-[9.5px] leading-none font-semibold tracking-[0.14em] text-muted-foreground uppercase"
        >
          Status
        </span>
        <span className="font-mono text-[11px] leading-none text-muted-foreground">
          {facts.length} open{red > 0 && ` · ${red} red`}
        </span>
        <span className="ml-auto font-mono text-[9.5px] leading-none tracking-[0.1em] text-muted-foreground">
          ESC
        </span>
      </div>
      {facts.map((fact) => {
        const tone = TONE[fact.tone];
        return (
          <Link
            key={fact.id}
            to={fact.target}
            onClick={onNavigate}
            className={cn(
              "grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-1",
              "border-b border-border-muted py-2.5 pr-3.5 pl-[17px] no-underline",
              tone.row,
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              <span className="font-mono text-[12.5px] leading-[1.35] break-words">
                {fact.text}
              </span>
              {fact.isNew && (
                <span
                  className={cn(
                    "shrink-0 border px-1 py-0.5 font-mono text-[9px] leading-none font-semibold",
                    "tracking-[0.12em]",
                    tone.tag,
                  )}
                >
                  NEW
                </span>
              )}
            </span>
            <span className="pt-0.5 font-mono text-[9.5px] leading-[1.35] tracking-[0.1em] whitespace-nowrap text-muted-foreground uppercase">
              {FACT_TARGETS[fact.target]} <span aria-hidden>→</span>
            </span>
            {/* The listener's error, under the fact it belongs to rather
                than appended to it: the fact is one sentence an operator
                recognises, and the bind error is three lines of Go. */}
            {fact.sub !== undefined && fact.sub !== "" && (
              <span className="col-span-full font-mono text-[11.5px] leading-[1.35] break-words text-muted-foreground">
                {fact.sub}
              </span>
            )}
          </Link>
        );
      })}
    </>
  );
}

const TONE = {
  amber: {
    cell: "border-b-warning bg-warning/7 text-warning-foreground dark:bg-warning/9",
    row: "bg-warning/7 text-warning-foreground shadow-[inset_3px_0_0_var(--warning)] dark:bg-warning/9",
    dot: "bg-warning",
    tag: "border-warning",
  },
  red: {
    cell: "border-b-destructive bg-destructive/5 text-destructive-foreground dark:bg-destructive/7",
    row: "bg-destructive/5 text-destructive-foreground shadow-[inset_3px_0_0_var(--destructive)] dark:bg-destructive/7",
    dot: "bg-destructive",
    tag: "border-destructive",
  },
} as const;

type PanelFact = StatusFact & { isNew: boolean };

/**
 * The facts in the order the panel lists them, each knowing whether it arrived since
 * the panel was last opened.
 */
function useStatusFacts(): { facts: PanelFact[]; markSeen: () => void } {
  const status = useResolverStatus();
  // Memoised on the query's own data so the facts move only when the server's answer
  // does.
  const facts = useMemo(() => statusFacts(status.data), [status.data]);

  // Preserve first-seen order within each warning group.
  const [order, setOrder] = useState(NO_ORDER);
  const numbered = reorder(order, facts);
  if (numbered !== order) setOrder(numbered);

  // Mark warnings as seen when the panel closes.
  const [seen, setSeen] = useState(NOTHING_SEEN);
  const remembered = prune(seen, facts);
  if (remembered !== seen) setSeen(remembered);

  return {
    facts: facts
      .slice()
      .sort((a, b) => factBand(a) - factBand(b) || num(numbered, a) - num(numbered, b))
      .map((fact) => ({ ...fact, isNew: !remembered.has(fact.id) })),
    markSeen: () => setSeen(new Set(facts.map((fact) => fact.id))),
  };
}

const NO_ORDER: ReadonlyMap<string, number> = new Map();
const NOTHING_SEEN: ReadonlySet<string> = new Set();

/** `reorder` numbers every fact that is currently true, so this cannot
 * miss; the fallback says what an unnumbered fact would be — the newest
 * one there is, which is where it would sort anyway. */
function num(order: ReadonlyMap<string, number>, fact: StatusFact): number {
  return order.get(fact.id) ?? Number.MAX_SAFE_INTEGER;
}

function reorder(
  order: ReadonlyMap<string, number>,
  facts: StatusFact[],
): ReadonlyMap<string, number> {
  const live = new Set(facts.map((fact) => fact.id));
  const kept = [...order].filter(([id]) => live.has(id));
  const arrived = facts.filter((fact) => !order.has(fact.id));
  if (kept.length === order.size && arrived.length === 0) return order;
  let next = kept.length === 0 ? 0 : Math.max(...kept.map(([, n]) => n)) + 1;
  return new Map([...kept, ...arrived.map((fact) => [fact.id, next++] as const)]);
}

/** Is the *resolver* answering (GET /health)? */
function ResolverReadout({ compact = false }: { compact?: boolean }) {
  const health = useHealth();
  const label = health.isPending ? "Checking DNS…" : health.isError ? "DNS down" : "DNS OK";

  return (
    // <output> rather than a div with role="status": same implicit role,
    // same polite live region, one fewer ARIA attribute to keep honest.
    <output
      // The build that is answering, from the same /health poll — no second request,
      // and no second fact in a label the eye skims for one word.
      title={health.data ? `dnsaur ${health.data.version}` : undefined}
      className={cn(
        compact
          ? "flex shrink-0 items-center gap-2 px-3 text-sm font-medium max-sm:min-h-11 max-sm:text-base"
          : cn(CELL, "gap-2 border-l border-l-border text-xs font-medium tracking-wider"),
        health.isError
          ? "text-destructive"
          : health.isPending
            ? "text-muted-foreground"
            : "text-primary",
      )}
    >
      {/* The boards' 7px square. */}
      <span
        aria-hidden
        className={cn(
          "size-[7px] shrink-0",
          compact && health.data && !health.isError ? "bg-success" : "bg-current",
        )}
      />
      <span className="sr-only">Resolver: </span>
      {label}
    </output>
  );
}

/** Forgets what the panel has shown about facts that have since cleared, so
 * one that comes back is new again — the rule `reorder` applies to a row's
 * position, applied to its tag. Returns `seen` itself when nothing went. */
function prune(seen: ReadonlySet<string>, facts: StatusFact[]): ReadonlySet<string> {
  const live = facts.filter((fact) => seen.has(fact.id)).map((fact) => fact.id);
  if (live.length === seen.size) return seen;
  return new Set(live);
}
