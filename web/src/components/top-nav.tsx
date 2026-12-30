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
  TriangleAlert,
  CircleAlert,
  ArrowRight,
  LogOut,
  UserRound,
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
  KbdGroup,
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
  findActiveGroup,
  isNavItemActive,
  navGroups,
  QUERY_LOG_PATH,
  type NavGroup,
} from "../lib/nav";
import { useDHCPEnabled } from "../hooks/use-dhcp";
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

const TAB =
  "flex items-center justify-center whitespace-nowrap text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";
const ACTIVE_TAB = "border-b-2 border-b-primary font-bold text-primary";
const QUIET_TAB = "border-b-2 border-b-transparent text-muted-foreground hover:text-foreground";

export function SectionTabs({ group }: { group: NavGroup | null }) {
  if (!group) return null;
  return (
    <nav
      aria-label={group.label}
      className="dnsaur-scroll-x flex min-w-0 items-stretch max-sm:h-11.5 max-sm:border-b max-sm:bg-card"
    >
      {group.items.map((item) => (
        <NavLink
          key={item.to}
          to={item.to}
          end={item.end}
          className={({ isActive }) =>
            cn(
              TAB,
              "flex-auto sm:flex-none sm:px-4",
              group.id === "monitor" && "text-[15px]",
              group.id === "dhcp" && "max-[360px]:text-[13px]",
              isActive ? ACTIVE_TAB : QUIET_TAB,
            )
          }
        >
          {item.label}
        </NavLink>
      ))}
    </nav>
  );
}

export function TopNav({ onOpenCommandPalette }: TopNavProps) {
  const { pathname, search } = useLocation();
  const activeGroup = findActiveGroup(pathname);
  const onDashboard = pathname === DASHBOARD_PATH;
  const onQueryLog = pathname === QUERY_LOG_PATH;
  const shortcut = paletteShortcut();
  const groups = navGroups(useDHCPEnabled());
  const zones = activeGroup?.id === "network";
  const monitor = onDashboard || onQueryLog;
  const dhcp = activeGroup?.id === "dhcp";
  const editor =
    (pathname === DHCP_BASE || pathname === DHCP_CLASSES_PATH) &&
    new URLSearchParams(search).has("edit");
  const phone = useMediaQuery(PHONE);
  if (phone) {
    // Outside Monitor, each page supplies its own phone title and actions.
    const warnings = (
      <div className="flex shrink-0 flex-wrap justify-center empty:hidden [&>*]:min-h-11">
        <PauseControl variant="warning" />
        <StatusCell warningsOnly />
      </div>
    );
    if (!monitor) return warnings;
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
      <div className="flex h-14 items-stretch border-b px-3 lg:px-6">
        <div className="mr-3 flex items-center gap-2 lg:mr-4">
          <DnsaurLogo size={28} />
          <span className="text-xl font-bold tracking-tight text-primary max-md:hidden">
            dnsaur
          </span>
        </div>

        <nav
          aria-label="Primary"
          className="dnsaur-scroll-x @container mr-3 flex min-w-0 flex-1 items-stretch"
        >
          {groups.map((group) => (
            <NavGroupMenu key={group.id} group={group} active={group.id === activeGroup?.id} />
          ))}
        </nav>

        <div className="dnsaur-scroll-x ml-auto flex max-w-[calc(100%-15rem)] items-center gap-3">
          <button
            type="button"
            onClick={onOpenCommandPalette}
            aria-label={"Search " + shortcut.label}
            className="flex h-9 shrink-0 items-center gap-2 border-input px-2 text-sm text-muted-foreground hover:text-foreground lg:w-48 lg:border lg:bg-white lg:pl-[11px] dark:lg:bg-card"
          >
            <Search size={16} />
            <span className="max-lg:sr-only">Search</span>
            <KbdGroup aria-hidden className="ml-auto max-lg:hidden">
              <Kbd
                className={cn(
                  "rounded-[3px] border bg-card",
                  shortcut.modifier === "⌘" ? "w-[22px] text-sm" : "w-[34px] font-mono text-[11px]",
                )}
              >
                {shortcut.modifier}
              </Kbd>
              <Kbd className="w-[22px] rounded-[3px] border bg-card font-mono">K</Kbd>
            </KbdGroup>
          </button>
          <PauseControl variant="monitor" />
          <StatusCell />
          <RoleChip />
        </div>
      </div>

      {/* ---- Row 2: the active group's pages ----------------------------
          Omitted entirely when the path is in no group (the not-found
          screen). A row of tabs there would offer a section the current page
          does not belong to, and an empty strip would just be a stray
          hairline under the bar. */}
      {activeGroup && !zones && !editor && (
        <div
          className={cn(
            "flex items-stretch border-b border-border bg-card pl-2",
            monitor ? "h-11 pr-6" : dhcp ? "h-12" : "h-12.5",
          )}
        >
          <SectionTabs group={activeGroup} />
          {onDashboard && <WindowCells />}
          {onQueryLog && <QueryLogCells />}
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
      className="flex min-w-0 items-center gap-2 border-l pl-3 font-mono text-xs tracking-wider whitespace-nowrap text-muted-foreground hover:text-foreground max-sm:border-0 max-sm:pl-0"
    >
      <span aria-hidden className="size-[7px] shrink-0 border border-muted-foreground" />
      Replica <span className="truncate text-foreground sm:max-lg:sr-only">· {peerHost(peer)}</span>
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

/** Basic navigation when the route has no usable page header. */
export function PhoneBrandHeader({ onOpenCommandPalette }: Partial<TopNavProps>) {
  const phone = useMediaQuery(PHONE);
  if (!phone) return null;
  return (
    <header className="flex h-16 shrink-0 items-center gap-2.5 border-b px-4.5">
      <DnsaurLogo size={28} />
      <span className="text-xl font-bold tracking-tight">dnsaur</span>
      <PhoneMenu labelled onOpenCommandPalette={onOpenCommandPalette} />
    </header>
  );
}

/** The phone page owns the title and its primary action. */
export function PhoneMenu({
  onOpenCommandPalette,
  labelled,
}: Partial<TopNavProps> & { labelled?: boolean }) {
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
        className={cn(
          "flex h-11 items-center justify-center gap-2 text-primary",
          labelled ? "ml-auto px-2" : "w-11",
        )}
      >
        <Menu size={21} />
        {labelled && "Menu"}
      </SheetTrigger>
      <SheetContent
        side="left"
        showCloseButton={false}
        className="gap-0 overflow-y-auto bg-background data-[side=left]:w-full"
      >
        <div className="flex min-h-16 items-center gap-2 border-b px-4">
          <DnsaurLogo size={28} />
          <SheetTitle className="text-xl font-bold text-primary">dnsaur</SheetTitle>
          <button
            className="ml-auto flex h-11 items-center gap-2 text-sm text-primary"
            onClick={() => setOpen(false)}
          >
            Close <X size={16} />
          </button>
        </div>
        <nav aria-label="Primary" className="flex-1 p-4">
          <button
            className="mb-6 flex h-11 w-full items-center gap-2 border border-input bg-white px-3 text-sm text-muted-foreground dark:bg-card"
            onClick={() => {
              setOpen(false);
              (onOpenCommandPalette ?? openFromOutlet)();
            }}
          >
            <Search size={16} />
            Search pages
          </button>
          {groups.map((group) => {
            const links = group.items.map(({ to, label, end, icon: Icon }) => (
              <NavLink
                key={to}
                to={to}
                end={end}
                onClick={() => setOpen(false)}
                className={cn(
                  row,
                  group.id === "monitor" && "text-primary",
                  "aria-[current=page]:bg-soft aria-[current=page]:font-bold aria-[current=page]:text-primary",
                )}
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
            if (group.items.length === 1) return links;
            const Icon = group.items[0].icon;
            return (
              <details key={group.id} className="group">
                <summary className={row}>
                  <Icon size={18} />
                  {group.label}
                  <ChevronRight className="ml-auto group-open:rotate-90" size={16} />
                </summary>
                {links}
              </details>
            );
          })}
        </nav>
        <div className="space-y-3 border-y px-4 py-5">
          <div className="flex items-center justify-between text-sm text-muted-foreground">
            Server
            <StatusCell />
          </div>
          <PauseControl variant="menu" />
          <RoleChip />
        </div>
        <div className="p-4">
          <button className={row} onClick={toggleTheme}>
            <Sun size={18} className="text-muted-foreground" />
            Appearance
            <span className="ml-auto text-sm text-muted-foreground capitalize">{theme}</span>
            <ChevronRight size={16} />
          </button>
          <Link className={row} to="/account" onClick={() => setOpen(false)}>
            <UserRound size={18} className="shrink-0 text-muted-foreground" />
            Account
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
            <LogOut size={18} className="text-muted-foreground" />
            Log out
          </button>
        </div>
      </SheetContent>
    </Sheet>
  );
}

function NavGroupMenu({ group, active }: { group: NavGroup; active: boolean }) {
  const { pathname } = useLocation();
  const isSystem = group.id === "system";
  const tab = cn(
    TAB,
    "shrink-0 border-l last:border-r px-1 @min-[350px]:px-2 @min-[350px]:text-[15px] @min-[430px]:px-4 hover:bg-soft aria-expanded:bg-background aria-expanded:text-foreground",
    active ? ACTIVE_TAB : QUIET_TAB,
  );
  if (group.items.length === 1) {
    const item = group.items[0];
    return (
      <NavLink to={item.to} end={item.end} data-active={active} className={tab}>
        {group.label}
      </NavLink>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger data-active={active} className={tab}>
        {group.label}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        sideOffset={1}
        className={cn(
          "max-w-(--available-width) rounded-none border border-t-0 bg-white p-0 shadow-none ring-0 data-open:animate-none data-closed:animate-none dark:bg-card",
          isSystem ? "w-60" : "w-[226px]",
        )}
      >
        {isSystem && <AccountIdentity />}
        <DropdownMenuGroup className={isSystem ? "py-1" : "px-1.5 py-2"}>
          {group.items.map((item) => {
            const Icon = item.icon;
            return (
              <DropdownMenuItem
                key={item.to}
                className={cn("gap-2.5 font-medium", isSystem ? "min-h-9 px-4" : "min-h-10 px-2.5")}
                // The active page is still listed (jumping to where you
                // already are is harmless) but marked, so the menu agrees
                // with the row-2 tabs about where you are.
                render={<NavLink to={item.to} end={item.end} />}
              >
                <Icon className={cn("size-[17px]", !isSystem && "text-muted-foreground")} />
                {item.label}
                {isNavItemActive(pathname, item) && <span className="sr-only">, current page</span>}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuGroup>
        {isSystem && (
          <>
            <DropdownMenuSeparator className="m-0" />
            <ThemeToggle />
            <DropdownMenuSeparator className="m-0" />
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
        <DropdownMenuLabel className="flex min-h-12 items-center gap-2.5 px-3.5 text-sm">
          <Avatar size="sm">
            <AvatarFallback className="bg-soft text-xs text-muted-foreground">
              {initials}
            </AvatarFallback>
          </Avatar>
          <bdi className="min-w-0 whitespace-normal wrap-anywhere">{name ?? "Account"}</bdi>
          {me.data?.role === "read" && (
            <span className="shrink-0 text-xs text-muted-foreground">Read-only</span>
          )}
        </DropdownMenuLabel>
      </DropdownMenuGroup>
      <DropdownMenuSeparator className="m-0" />
    </>
  );
}

function LogOutItem() {
  const logout = useLogout();

  return (
    <DropdownMenuItem
      variant="destructive"
      className="min-h-10.5 gap-2.5 px-4 font-medium"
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
function StatusCell({ warningsOnly = false }: { warningsOnly?: boolean }) {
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
    return warningsOnly && !health.isError ? null : <ResolverReadout />;
  }

  const issues = `${facts.length} ${phone ? "DNS " : ""}${facts.length === 1 ? "issue" : "issues"}`;
  const down = health.isError;
  const critical = down || facts.some((fact) => fact.tone === "red");
  const cell = {
    "aria-label": down ? `DNS down, ${issues}` : issues,
    className: cn(
      "flex shrink-0 items-center justify-center gap-2 px-3 text-sm font-medium hover:bg-accent max-sm:min-h-11",
      critical ? "text-destructive-foreground" : "text-warning-foreground",
    ),
    children: (
      <>
        <TriangleAlert size={17} aria-hidden />
        {down ? "DNS down" : issues}
        {phone && <ChevronDown size={15} aria-hidden />}
      </>
    ),
  };

  if (phone) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetTrigger {...cell} />
        <SheetContent
          side="bottom"
          showCloseButton={false}
          aria-labelledby={PANEL_TITLE_ID}
          className="dns-issues max-h-[85dvh] gap-0 overflow-y-auto rounded-none bg-background p-0"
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
          "w-[448px] max-w-[calc(100vw-0.5rem)] gap-0 rounded-none border border-border p-0",
          "max-h-[70vh] overflow-y-auto shadow-[0_14px_40px_rgba(0,0,0,0.18)] ring-0",
        )}
      >
        <StatusPanel facts={facts} onNavigate={() => onOpenChange(false)} />
      </PopoverContent>
    </Popover>
  );
}

const PANEL_TITLE_ID = "status-panel-title";

function StatusPanel({ facts, onNavigate }: { facts: PanelFact[]; onNavigate: () => void }) {
  return (
    <>
      <div className="sticky top-0 z-10 flex min-h-16 items-center justify-between border-b bg-background pl-4.5 pr-2 sm:pl-5">
        <h2 id={PANEL_TITLE_ID} className="text-xl font-bold tracking-tight">
          DNS issues
        </h2>
        <button
          aria-label="Close DNS issues"
          className="grid size-11 place-items-center text-primary hover:bg-accent"
          onClick={onNavigate}
        >
          <X size={18} />
        </button>
      </div>
      {facts.map((fact) => (
        <Link
          key={fact.id}
          to={fact.target}
          onClick={onNavigate}
          className="block min-w-0 border-b px-4.5 pt-4 pb-1 text-sm wrap-anywhere last:border-0 hover:bg-accent/50 focus-visible:-outline-offset-2 sm:px-5"
        >
          <span className="flex items-start gap-2 text-base font-bold">
            {fact.tone === "red" ? (
              <CircleAlert
                size={18}
                aria-label="Critical"
                className="mt-0.5 shrink-0 text-destructive"
              />
            ) : (
              <TriangleAlert
                size={18}
                aria-label="Warning"
                className="mt-0.5 shrink-0 text-warning-foreground"
              />
            )}
            {fact.title ?? fact.text}
            {fact.isNew && (
              <span className="ml-auto text-xs leading-6 font-medium text-primary">New</span>
            )}
          </span>
          {fact.explanation && <span className="mt-1.5 block">{fact.explanation}</span>}
          {fact.sub && (
            <code className="mt-1.5 block text-[13px] text-muted-foreground select-text">
              {fact.sub}
            </code>
          )}
          <span className="flex min-h-11 items-center gap-2 font-medium text-primary">
            {FACT_TARGETS[fact.target]} <ArrowRight size={15} aria-hidden />
          </span>
        </Link>
      ))}
    </>
  );
}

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
function ResolverReadout() {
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
        "flex shrink-0 items-center gap-1.5 text-sm font-medium lg:min-w-[74px]",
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
          health.data && !health.isError ? "bg-success" : "bg-current",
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
