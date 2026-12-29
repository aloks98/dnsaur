import type { ReactNode } from "react";
import { NavLink } from "react-router";
import { cn } from "@e412/rnui-react";
import type { LucideIcon } from "lucide-react";
import { PHONE, useMediaQuery } from "../hooks/use-media-query";
import { findActiveGroup } from "../lib/nav";
import { PhoneMenu } from "./top-nav";

export function SystemHeader({
  action,
  onOpenCommandPalette,
}: {
  action?: ReactNode;
  onOpenCommandPalette?: () => void;
}) {
  const phone = useMediaQuery(PHONE);
  if (!phone) return null;
  return (
    <header className="shrink-0">
      <div className="flex h-16 items-center gap-1 px-2.5">
        <PhoneMenu onOpenCommandPalette={onOpenCommandPalette} />
        <h1 className="flex-1 text-[22px] font-bold tracking-tight">System</h1>
        {action}
      </div>
      <nav aria-label="System" className="grid h-11.5 grid-cols-3 border-b bg-card">
        {findActiveGroup("/settings")?.items.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            className={({ isActive }) =>
              cn(
                "flex items-center justify-center border-b-2 text-sm font-medium",
                isActive
                  ? "border-b-primary font-bold text-primary"
                  : "border-b-transparent text-muted-foreground",
              )
            }
          >
            {item.label}
          </NavLink>
        ))}
      </nav>
    </header>
  );
}

export function SignInRow({
  icon: Icon,
  title,
  status,
  children,
}: {
  icon: LucideIcon;
  title: string;
  status?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "grid grid-cols-[1fr_auto] items-center gap-x-3 border-b px-4.5 sm:min-h-11 sm:grid-cols-[minmax(250px,28%)_1fr_auto] sm:px-[5%] sm:py-0",
        status ? "min-h-17 py-2.5" : "min-h-13.5",
      )}
    >
      <h3 className="flex items-center gap-3 font-medium">
        <Icon size={18} aria-hidden className="hidden text-muted-foreground sm:block" />
        {title}
      </h3>
      {status && (
        <div className="col-start-1 text-sm text-muted-foreground sm:col-start-2">{status}</div>
      )}
      <div
        className={cn(
          "col-start-2 row-start-1 -mr-3 flex items-center justify-end sm:col-start-3",
          status && "row-span-2 sm:row-span-1",
        )}
      >
        {children}
      </div>
    </div>
  );
}

export const rowAction =
  "min-h-11 px-3 text-sm font-medium text-primary hover:underline disabled:opacity-60";
export const systemDialog =
  "system-form system-dialog max-h-[calc(100dvh-2rem)] grid-cols-1 gap-5 overflow-y-auto border bg-background p-5 text-[15px] sm:max-w-[448px] sm:p-6";
export const dialogActions =
  "flex flex-wrap items-center justify-end gap-3 pt-2 max-sm:[&>button]:grow";
export const settingsRow =
  "grid min-w-0 items-start gap-2 lg:grid-cols-[minmax(0,32%)_minmax(0,1fr)] lg:gap-[4.5%]";
