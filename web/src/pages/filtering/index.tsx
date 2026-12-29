import { useState } from "react";
import { NavLink, Outlet } from "react-router";
import { cn } from "@e412/rnui-react";
import { PhoneActionTarget } from "../../components/phone-action";
import { PhoneMenu } from "../../components/top-nav";
import { PHONE, useMediaQuery } from "../../hooks/use-media-query";
import { FILTERING_BASE, findActiveGroup } from "../../lib/nav";

export function FilteringLayout() {
  const phone = useMediaQuery(PHONE);
  const [actionTarget, setActionTarget] = useState<HTMLDivElement | null>(null);
  return (
    <>
      {phone && (
        <header className="shrink-0">
          <div className="flex h-16 items-center gap-1 px-2.5">
            <PhoneMenu />
            <h1 className="text-[22px] font-bold tracking-tight">Filtering</h1>
            <div className="ml-auto" ref={setActionTarget} />
          </div>
          <nav
            aria-label="Filtering"
            className="grid h-11.5 grid-cols-[1fr_1fr_1.85fr] border-b bg-card"
          >
            {findActiveGroup(FILTERING_BASE)?.items.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                className={({ isActive }) =>
                  cn(
                    "flex items-center justify-center border-b-2 text-sm font-medium",
                    isActive
                      ? "border-b-primary font-semibold text-primary"
                      : "border-b-transparent text-muted-foreground",
                  )
                }
              >
                {item.label}
              </NavLink>
            ))}
          </nav>
        </header>
      )}
      <PhoneActionTarget value={actionTarget}>
        <Outlet />
      </PhoneActionTarget>
    </>
  );
}
