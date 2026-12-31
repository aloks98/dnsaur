import { useEffect, useState } from "react";
import type { LucideIcon } from "lucide-react";
import { ChevronDown, ChevronRight, CircleAlert, Pause, Play, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useBlockingStatus, usePauseBlocking, useResumeBlocking } from "../hooks/use-blocking";
import { useSharedReadOnly } from "../hooks/use-sync";
import { formatCountdown } from "../lib/format";

const pauseTime = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

interface PauseControlProps {
  /** 0 = global (every group) — the shell top bar's instance. The Filtering
   * page's group rows pass a real group id to reuse this same control. */
  groupId?: number;
  /** A client row's alternative to `groupId`: this one device, not its
   * group. Never both — the server refuses a pause that names two scopes. */
  clientId?: number;
  scopeName?: string;
  variant?: "button" | "monitor" | "menu" | "warning" | "inline" | "paused";
}

/** Show the current blocking state and pause or resume action in one control. */
export function PauseControl({
  groupId = 0,
  clientId = 0,
  scopeName,
  variant = "button",
}: PauseControlProps) {
  const status = useBlockingStatus({ groupId, clientId });
  const pauseBlocking = usePauseBlocking();
  const resumeBlocking = useResumeBlocking();
  const sharedReadOnly = useSharedReadOnly();

  const pausedUntil = status.data?.paused_until ?? 0;

  // The clock is state, never a Date.now() read while rendering: render has
  // to be pure, and one that reads the clock can print two different seconds
  // for the same frame.
  const [menuOpen, setMenuOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // …floored at the moment this answer arrived.
  const asOf = Math.max(now, status.dataUpdatedAt);
  const isPaused = pausedUntil > asOf;

  useEffect(() => {
    if (!isPaused && !menuOpen) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [isPaused, menuOpen]);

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

  const target = scopeName || (clientId ? "this device" : groupId ? "this group" : "everyone");
  const source = inherited ? (status.data?.scope === "global" ? "everyone" : "this group") : target;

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
    const until = pauseTime.format(pausedUntil);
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
  const menu = variant === "menu";
  const Icon = (menu || variant === "monitor") && healthy ? ShieldCheck : StateIcon;
  const compact = variant === "inline" || variant === "paused";
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        setMenuOpen(open);
        if (open) setNow(Date.now());
      }}
    >
      <DropdownMenuTrigger
        disabled={busy || sharedReadOnly}
        className={
          compact
            ? cn(
                "flex min-h-10 max-w-full items-center gap-1 text-left text-sm font-medium text-primary hover:underline",
                !healthy && "text-foreground",
              )
            : variant === "button"
              ? undefined
              : cn(
                  "flex shrink-0 items-center text-sm font-medium",
                  menu
                    ? "h-14 w-full gap-2 px-3 text-base"
                    : "h-9 justify-center gap-2 px-2 max-sm:min-h-11",
                  variant === "monitor" &&
                    "min-w-[174px] whitespace-nowrap max-lg:min-w-[136px] max-lg:gap-1 max-lg:px-1 max-lg:text-xs",
                  chromeTone,
                )
        }
        render={
          variant !== "button" ? undefined : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={cn("text-sm", buttonTone)}
            />
          )
        }
      >
        {!compact && (
          <Icon
            className={cn(
              menu ? "size-[19px]" : "size-4",
              healthy && variant !== "button" && "text-success",
            )}
          />
        )}
        {menu && isPaused ? (
          <>
            Blocking paused
            <span className="ml-auto font-mono text-base">{formatCountdown(remainingMs)}</span>
          </>
        ) : (
          <span className="tabular-nums">{compact && healthy ? "Active" : label}</span>
        )}
        {/* The visible text is the state; the accessible name still has to
            say what activating the control does. */}
        <span className="sr-only">, open blocking controls</span>
        {menu ? (
          <ChevronRight className={cn("size-4", !isPaused && "ml-auto")} />
        ) : (
          <ChevronDown className={cn("opacity-60", compact ? "size-3" : "size-3.5")} />
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-[390px] max-w-[calc(100vw-1.5rem)] border bg-background p-0 text-sm shadow-lg ring-0"
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel className="flex min-h-16 items-center gap-3 px-4 py-3 text-base text-foreground">
            {isPaused ? (
              <CircleAlert className="shrink-0 text-warning-foreground" size={18} />
            ) : (
              <ShieldCheck className="shrink-0 text-primary" size={18} />
            )}
            <span className="min-w-0 flex-1 wrap-anywhere">
              <span className="block font-bold">
                {isPaused ? `Paused for ${source}` : "Pause blocking"}
              </span>
              {!isPaused && (
                <span className="block text-sm font-normal text-muted-foreground">
                  For {target}
                </span>
              )}
            </span>
            {isPaused && <span className="font-mono text-sm">{formatCountdown(remainingMs)}</span>}
          </DropdownMenuLabel>
          {inherited && (
            <p className="px-4 pb-3 text-sm text-muted-foreground">
              Resume blocking from the {status.data?.scope === "global" ? "server" : "group"} menu.
              You can still set a pause for {target}.
            </p>
          )}
          {!inherited && (isPaused || !stateKnown) && (
            <DropdownMenuItem
              className="mx-4 mb-3 min-h-11 justify-center bg-primary text-primary-foreground focus:bg-primary/90 focus:text-primary-foreground"
              disabled={busy}
              onClick={onResume}
            >
              <Play />
              Resume blocking
            </DropdownMenuItem>
          )}
          {isPaused && !inherited && (
            <DropdownMenuLabel className="px-4 pb-2 text-sm font-normal">
              Set a new duration
            </DropdownMenuLabel>
          )}
          {[5, 30, 60].map((minutes) => (
            <DropdownMenuItem
              key={minutes}
              className="min-h-12 justify-between border-t px-4 text-sm font-medium"
              disabled={busy}
              onClick={() => onPause(minutes)}
            >
              <span>{minutes} minutes</span>
              <span className="text-sm font-normal text-muted-foreground">
                Until {pauseTime.format(asOf + minutes * 60000)}
              </span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface TriggerView {
  icon: LucideIcon;
  label: string;
  /** Extra classes for the `"button"` variant — amber while paused, since a
   * pause is temporary and about to end (the tone the old StatusIndicator's
   * "fixing" carried). */
  buttonTone?: string;
  chromeTone: string;
}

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
      chromeTone: "bg-paused text-paused-foreground hover:bg-paused/80",
    };
  return {
    icon: Pause,
    label: "Blocking active",
    chromeTone: "bg-soft text-primary hover:bg-accent",
  };
}
