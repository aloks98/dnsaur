import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Spinner } from "@/components/ui/spinner";
import { Outlet, useLocation } from "react-router";
import { useResolverStatus } from "../hooks/use-settings";
import { statusFacts } from "../lib/serving";
import { CommandPalette } from "./command-palette";
import { ErrorBoundary } from "./error-boundary";
import { findActiveGroup, isNavItemActive } from "../lib/nav";
import { SystemHeader } from "./system-ui";
import { PhoneBrandHeader, TopNav } from "./top-nav";

// Toaster lives at the App level (not here) — unauthenticated screens like
// Setup and Login need toasts too, and mounting it here as well as there
// would double every toast.
export function AppShell() {
  const [paletteOpen, setPaletteOpen] = useState(false);
  const openSearch = () => setPaletteOpen(true);
  const { pathname } = useLocation();
  const group = findActiveGroup(pathname);
  const item = group?.items.find((item) => isNavItemActive(pathname, item));
  const pageName = pathname === "/account" ? "your account" : (item?.label ?? "this page");

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background">
      <TopNav onOpenCommandPalette={openSearch} />
      {/* Present server-wide status in the shell. */}
      <StatusAnnouncer />
      {/* Each screen owns its scrolling region. */}
      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* Keyed on the path: this shell is the persistent layout element, so one
            instance of the boundary outlives every sibling route change. */}
        <ErrorBoundary
          key={pathname}
          pageName={pageName}
          header={
            group?.id === "system" ? (
              <SystemHeader onOpenCommandPalette={openSearch} />
            ) : group?.id === "monitor" ? null : (
              <PhoneBrandHeader onOpenCommandPalette={openSearch} />
            )
          }
        >
          <Suspense
            fallback={
              <output aria-label="Loading page" className="flex flex-1 items-center justify-center">
                <Spinner className="size-8 text-muted-foreground" />
              </output>
            }
          >
            <Outlet context={openSearch} />
          </Suspense>
        </ErrorBoundary>
      </main>
      {/* Always mounted, open or not: it owns the ⌘K / Ctrl+K listener. */}
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
    </div>
  );
}

/**
 * Announce status changes politely without interrupting screen readers for each
 * alert.
 */
function StatusAnnouncer() {
  const status = useResolverStatus();
  // Memoised on the query's own data so the array's identity moves only
  // when the server's answer does: the effect below keys off it, and a new
  // array every render would re-run on every unrelated render in the shell.
  const facts = useMemo(() => statusFacts(status.data), [status.data]);
  const announced = useRef(new Set<string>());
  const [polite, setPolite] = useState(NOTHING_SAID);
  const [urgent, setUrgent] = useState(NOTHING_SAID);

  useEffect(() => {
    const known = announced.current;
    announced.current = new Set(facts.map((fact) => fact.id));
    const arrived = facts.filter((fact) => !known.has(fact.id));
    setPolite((said) => spoken(said, say(arrived, "amber"), holds(facts, "amber")));
    setUrgent((said) => spoken(said, say(arrived, "red"), holds(facts, "red")));
  }, [facts]);

  return (
    <>
      {/* Mounted whether or not it has anything to say: a polite region has
          to exist before its content changes, or the first change is the
          region appearing and nothing is read. The text hangs off a keyed
          node *inside* it — see `spoken` for why the region itself cannot
          be the thing that gets replaced. */}
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        <span key={polite.say}>{polite.text}</span>
      </span>
      {/* The assertive one is mounted only while it has something to say —
          appearing with content is how an alert announces, and an empty
          `role="alert"` sitting in the tree on every clear screen is a
          landmark that reports nothing. */}
      {urgent.text !== "" && (
        <span key={urgent.say} className="sr-only" role="alert">
          {urgent.text}
        </span>
      )}
    </>
  );
}

/** What a region is currently saying, and how many times it has been asked
 * to say something. */
interface Said {
  text: string;
  say: number;
}

const NOTHING_SAID: Said = { text: "", say: 0 };

/** Announce newly arrived issues without repeating existing warnings. */
function spoken(said: Said, arrived: string, stillTrue: boolean): Said {
  if (arrived !== "") return { text: arrived, say: said.say + 1 };
  if (!stillTrue && said.text !== "") return { text: "", say: said.say + 1 };
  return said;
}

/** The facts of one tone that arrived together, as one sentence — several
 * can land in a single poll, and one region cannot say them in turn. */
function say(arrived: { tone: string; text: string }[], tone: string): string {
  return arrived
    .filter((fact) => fact.tone === tone)
    .map((fact) => fact.text)
    .join(". ");
}

/** Whether anything of this tone is still true, which is what decides
 * whether its region still has anything to hold. */
function holds(facts: { tone: string }[], tone: string): boolean {
  return facts.some((fact) => fact.tone === tone);
}
