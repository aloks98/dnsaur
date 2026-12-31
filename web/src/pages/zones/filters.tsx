import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { cn } from "@/lib/utils";
import { Search } from "lucide-react";
import type { Ref } from "react";
import { useSearchParams } from "react-router";
import { PHONE, useMediaQuery } from "../../hooks/use-media-query";
import { fieldStyle, selectStyle } from "./editor";

export function useZoneFilters(types: readonly string[]) {
  const [params, setParams] = useSearchParams();
  const name = params.get("name") ?? "";
  const requested = params.get("type") ?? "";
  const type = types.includes(requested) ? requested : "";
  function change(key: "name" | "type" | "tab", value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: key !== "tab" });
  }
  return { name, type, types, tab: params.get("tab"), change };
}

export function ZoneFilters({
  filters,
  record = false,
  inputRef,
  onChange,
}: {
  filters: ReturnType<typeof useZoneFilters>;
  record?: boolean;
  inputRef?: Ref<HTMLInputElement>;
  onChange?: () => void;
}) {
  const phone = useMediaQuery(PHONE);
  const label = record ? "Filter by name" : "Find a zone";
  return (
    <>
      <div className={cn("relative min-w-0 flex-1", record ? "sm:max-w-[408px]" : "sm:max-w-80")}>
        <Search
          className={cn(
            "pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground",
            record && "max-[360px]:hidden",
          )}
          aria-hidden
        />
        <Input
          type="search"
          ref={inputRef}
          aria-label={label}
          placeholder={record && phone ? "Name" : label}
          value={filters.name}
          onChange={(e) => {
            filters.change("name", e.target.value);
            onChange?.();
          }}
          className={cn(fieldStyle, "h-11 pl-9 text-sm sm:h-9", record && "max-[360px]:pl-2")}
        />
      </div>
      <div
        className={cn(
          "shrink-0",
          record ? "w-20 sm:w-[132px]" : "w-[110px] sm:w-36",
          record && filters.type && "w-[94px]",
        )}
      >
        <NativeSelect
          aria-label={record ? "Filter by record type" : "Filter by zone type"}
          value={filters.type}
          onChange={(e) => {
            filters.change("type", e.target.value);
            onChange?.();
          }}
          className={cn(
            selectStyle,
            "h-11 sm:h-9 max-sm:[&>select]:text-sm [&>select]:pr-7",
            !record && filters.type && "[&>select]:capitalize",
          )}
        >
          <NativeSelectOption value="">{record && phone ? "Type" : "All types"}</NativeSelectOption>
          {filters.types.map((t) => (
            <NativeSelectOption key={t} value={t}>
              {record ? t : t[0].toUpperCase() + t.slice(1)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
    </>
  );
}
