import { useState } from "react";
import { Outlet } from "react-router";
import { PhoneActionTarget } from "../../components/phone-action";
import { PhoneMenu, SectionTabs } from "../../components/top-nav";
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
          <SectionTabs group={findActiveGroup(FILTERING_BASE)} />
        </header>
      )}
      <PhoneActionTarget value={actionTarget}>
        <Outlet />
      </PhoneActionTarget>
    </>
  );
}
