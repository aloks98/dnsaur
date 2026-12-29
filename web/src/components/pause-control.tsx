import { useEffect, useState } from "react";
import type { LucideIcon } from "lucide-react";
import { ChevronDown, CircleAlert, Pause, Play, ShieldCheck, Timer } from "lucide-react";
import { toast } from "sonner";
import {
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@e412/rnui-react";
import {
  useBlockingStatus,
  usePauseBlocking,
  useResumeBlocking,
  type BlockingStatus,
} from "../hooks/use-blocking";
import { useSharedReadOnly } from "../hooks/use-sync";
import { formatCountdown } from "../lib/format";

const PAUSE_OPTIONS = [
  { minutes: 5, label: "Pause 5 minutes" },
  { minutes: 30, label: "Pause 30 minutes" },
  { minutes: 60, label: "Pause 60 minutes" },
] as const;

interface PauseControlProps {
  /** 0 = global (every group) — the shell top bar's instance. The Filtering
   * page's group rows pass a real group id to reuse this same control. */
  groupId?: number;
  /** A client row's alternative to `groupId`: this one device, not its
   * group. Never both — the server refuses a pause that names two scopes. */
  clientId?: number;
  /**
   * `"chrome"` is the top bar's row-1 cell: a square-edged, hairline-divided strip
   * of uppercase mono, not a button with a border and a radius.
   */
  variant?: "button" | "chrome" | "monitor" | "warning" | "inline" | "paused";
}

/** Show the current blocking state and pause or resume action in one control. */
export function PauseControl({ groupId = 0, clientId = 0, variant = "button" }: PauseControlProps) {
  const status = useBlockingStatus({ groupId, clientId });
  const pauseBlocking = usePauseBlocking();
  const resumeBlocking = useResumeBlocking();
  const sharedReadOnly = useSharedReadOnly();

  const pausedUntil = status.data?.paused_until ?? 0;

  // The clock is state, never a Date.now() read while rendering: render has
  // to be pure, and one that reads the clock can print two different seconds
  // for the same frame.
  const [now, setNow] = useState(() => Date.now());
  // …floored at the moment this answer arrived.
  const asOf = Math.max(now, status.dataUpdatedAt);
  const isPaused = pausedUntil > asOf;

  useEffect(() => {
    if (!isPaused) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [isPaused]);

  const remainingMs = Math.max(0, pausedUntil - asOf);
  const busy = pauseBlocking.isPending || resumeBlocking.isPending;

  // A failed or not-yet-answered GET /blocking must not render as a
  // confident "Blocking active" — that's the one state this control can't
  // honestly claim without having read it. It stays operable either way:
  // pause/resume are still worth attempting, and the mutations carry their
  // own error toasts.
  const {
    icon: StateIcon,
    label,
    buttonTone,
    chromeTone,
  } = triggerView(status, isPaused, remainingMs);
  // Having read the state once is what counts, not whether the *latest* poll
  // succeeded: a 30s poll that blips must not un-grey Resume under a pause
  // this control already knows about.
  const stateKnown = status.data !== undefined;
  // Resume only ever clears this control's own scope.
  const ownScope = clientId ? "client" : groupId ? "group" : "global";
  const inherited = isPaused && status.data?.scope !== undefined && status.data.scope !== ownScope;

  function onPause(minutes: number) {
    pauseBlocking.mutate(
      { groupId, clientId, minutes },
      {
        onSuccess: () =>
          toast.success(`Blocking paused for ${minutes} minute${minutes === 1 ? "" : "s"}`),
        onError: () => toast.error("Couldn't pause blocking — try again"),
      },
    );
  }

  function onResume() {
    resumeBlocking.mutate(
      { groupId, clientId },
      {
        onSuccess: () => toast.success("Blocking resumed"),
        onError: () => toast.error("Couldn't resume blocking — try again"),
      },
    );
  }

  if (variant === "warning" && !isPaused && (!status.isError || stateKnown)) return null;
  if (variant === "warning" && isPaused) {
    const until = new Date(pausedUntil).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    return (
      <div className="flex min-h-13 w-full items-center gap-2 border-b bg-card px-4 text-sm font-medium">
        <CircleAlert size={16} className="text-destructive" />
        Blocking paused until {until}
        {!sharedReadOnly && (
          <button
            type="button"
            aria-label="Resume blocking"
            className="ml-auto min-h-11 px-2 text-primary"
            disabled={busy}
            onClick={onResume}
          >
            Resume
          </button>
        )}
      </div>
    );
  }
  const healthy = stateKnown && !isPaused;
  if (variant === "paused" && !isPaused) return null;
  const compact = variant === "inline" || variant === "paused";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={busy || sharedReadOnly}
        className={
          compact
            ? cn(
                "flex min-h-10 max-w-full items-center gap-1 text-left text-sm font-medium text-primary hover:underline",
                !healthy && "text-foreground",
              )
            : variant === "chrome"
              ? cn(CHROME_CELL, chromeTone)
              : variant === "button"
                ? undefined
                : cn(
                    "flex shrink-0 items-center gap-2 px-3 text-sm font-medium hover:bg-accent max-sm:min-h-11 max-sm:text-base",
                    !healthy && chromeTone,
                  )
        }
        render={
          variant !== "button" ? undefined : (
            <Button type="button" variant="outline" size="sm" className={buttonTone} />
          )
        }
      >
        {compact ? null : variant === "monitor" && healthy ? (
          <ShieldCheck className="size-4 text-success" />
        ) : (
          <StateIcon className={variant === "chrome" ? "size-3" : "size-4"} />
        )}
        <span className="tabular-nums">{compact && healthy ? "Active" : label}</span>
        {/* The visible text is the state; the accessible name still has to
            say what activating the control does. */}
        <span className="sr-only">, open blocking controls</span>
        <ChevronDown className={variant === "button" ? "opacity-60" : "size-3 opacity-60"} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {/* Menu.GroupLabel (rnui's DropdownMenuLabel) requires a
            Menu.Group ancestor even for a single ungrouped label. */}
        <DropdownMenuGroup>
          <DropdownMenuLabel>
            {menuLabel(isPaused, inherited, status.data?.scope)}
          </DropdownMenuLabel>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        {PAUSE_OPTIONS.map((opt) => (
          <DropdownMenuItem key={opt.minutes} disabled={busy} onClick={() => onPause(opt.minutes)}>
            <Timer />
            {opt.label}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        {/* Only greyed out when we *know* there is nothing to resume. */}
        <DropdownMenuItem
          disabled={busy || (stateKnown && (!isPaused || inherited))}
          onClick={onResume}
        >
          <Play />
          Resume blocking
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The menu's heading: what is going on, and — when the pause came from a
 * wider scope than this control covers — where it came from, which is the
 * only place that fact has to be said. */
function menuLabel(isPaused: boolean, inherited: boolean, scope: BlockingStatus["scope"]) {
  if (!isPaused) return "Pause blocking";
  if (!inherited) return "Blocking is paused";
  return scope === "global" ? "Paused for everyone" : "Paused for this group";
}

const CHROME_CELL =
  "flex h-full shrink-0 items-center gap-1.5 whitespace-nowrap border-l border-border " +
  "px-4 font-mono text-xs font-medium tracking-wider uppercase transition-colors " +
  "disabled:opacity-60 " +
  "outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

interface TriggerView {
  icon: LucideIcon;
  label: string;
  /** Extra classes for the `"button"` variant — amber while paused, since a
   * pause is temporary and about to end (the tone the old StatusIndicator's
   * "fixing" carried). */
  buttonTone?: string;
  chromeTone: string;
}

/** The paused fill's ink. */
const ON_WARNING = "text-warning-solid-foreground";

function triggerView(
  status: ReturnType<typeof useBlockingStatus>,
  isPaused: boolean,
  remainingMs: number,
): TriggerView {
  if (status.isPending)
    return {
      icon: Pause,
      label: "Checking…",
      buttonTone: "text-muted-foreground",
      // Unfilled: there is nothing to be confident about yet.
      chromeTone: "text-muted-foreground hover:bg-accent/60",
    };
  // Only when there is nothing to show.
  if (status.isError && status.data === undefined)
    return {
      icon: CircleAlert,
      label: "Status unavailable",
      buttonTone: "text-muted-foreground",
      // Loud enough not to be skimmed past in a one-row bar, and — by not
      // being a fill at all — impossible to mistake for the filled cell
      // that means "blocking is on".
      chromeTone: "text-destructive hover:bg-accent/60",
    };
  if (isPaused)
    return {
      icon: Play,
      label: `Paused · ${formatCountdown(remainingMs)}`,
      buttonTone:
        "border-warning/40 bg-warning/10 text-warning-foreground hover:bg-warning/20 dark:bg-warning/20",
      chromeTone: `bg-warning ${ON_WARNING} hover:bg-warning/90`,
    };
  return {
    icon: Pause,
    label: "Blocking active",
    chromeTone: "bg-primary text-primary-foreground hover:bg-primary/90",
  };
}
