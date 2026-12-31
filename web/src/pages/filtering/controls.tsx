import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Ellipsis, Plus, Search, SlidersHorizontal, type LucideIcon } from "lucide-react";
import { PageAction } from "../../components/phone-action";
import { useSharedReadOnly } from "../../hooks/use-sync";

export const COMPACT_TOOLBAR = "(max-width: 959px)";
export const toolbar = "flex items-center gap-2 px-4 py-2 sm:flex-wrap sm:gap-3 sm:px-6 sm:py-4";
export const heading =
  "hidden min-h-[38px] items-center border-b bg-card text-xs text-muted-foreground";
export const selectStyle =
  "min-w-0 w-full h-11 sm:h-9 bg-white dark:bg-card [&>select]:h-full [&>select]:rounded-none [&>select]:border-input [&>select]:bg-transparent dark:[&>select]:bg-transparent [&>select]:truncate";
export const toggleStyle =
  "data-[size=default]:w-9 data-[size=default]:h-5 border-2 data-unchecked:bg-muted-foreground dark:data-unchecked:bg-muted-foreground after:-inset-x-1 after:-inset-y-3";

export function AddButton({
  label,
  onClick,
  disabled,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  const readOnly = useSharedReadOnly();
  return (
    <PageAction>
      <Button
        type="button"
        className="h-11 w-[116px] sm:h-10 sm:w-[126px]"
        onClick={onClick}
        disabled={disabled || readOnly}
      >
        <Plus />
        {label}
      </Button>
    </PageAction>
  );
}

export function SearchField({
  label,
  placeholder,
  value,
  onChange,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="relative min-w-0 flex-1 sm:max-w-[340px] sm:basis-40">
      <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        type="search"
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="h-11 border-input bg-white pl-9 text-sm shadow-none sm:h-9 dark:bg-card"
      />
    </div>
  );
}

export function FilterButton({
  active,
  open,
  toggle,
  compact,
}: {
  active: boolean;
  open: boolean;
  toggle: () => void;
  compact?: boolean;
}) {
  return (
    <Button
      type="button"
      aria-label="Filters"
      aria-expanded={open}
      onClick={toggle}
      variant={active || open ? "default" : compact ? "ghost" : "outline"}
      className={cn("h-11 shrink-0", compact ? "w-11" : "w-11 min-[360px]:w-[100px] border-input")}
    >
      <SlidersHorizontal />
      {!compact && <span className="max-[359px]:hidden">Filters</span>}
    </Button>
  );
}

type Action = {
  icon: LucideIcon;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  destructive?: boolean;
};

export function RowActions({
  name,
  actions,
  children,
}: {
  name: string;
  actions: Action[];
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={`Actions for ${name}`}
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-11 shrink-0 text-primary"
          />
        }
      >
        <Ellipsis />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label={`Actions for ${name}`}
        className="max-h-(--available-height) max-w-[calc(100vw-2rem)] gap-0 overflow-y-auto p-2 [overflow-wrap:anywhere]"
      >
        <div className="flex flex-col gap-1 border-b px-3 py-2 text-xs text-muted-foreground">
          <p className="text-sm font-medium text-foreground">{name}</p>
          {children}
        </div>
        {actions.map(({ icon: Icon, label, onClick, disabled, destructive }) => (
          <Button
            key={label}
            type="button"
            variant="ghost"
            className={cn("min-h-11 justify-start", destructive && "text-destructive")}
            disabled={disabled}
            onClick={() => {
              setOpen(false);
              onClick();
            }}
          >
            <Icon />
            {label}
          </Button>
        ))}
      </PopoverContent>
    </Popover>
  );
}
