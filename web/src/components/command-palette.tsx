import { useEffect, useRef, useState, type RefObject } from "react";
import { ArrowDown, ArrowUp, Check, CornerDownLeft, X } from "lucide-react";
import { useLocation, useNavigate } from "react-router";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Dialog, DialogContent, DialogTitle, DialogClose } from "@/components/ui/dialog";
import { Kbd } from "@/components/ui/kbd";
import { isNavItemActive, navGroups } from "../lib/nav";
import { useDHCPEnabled } from "../hooks/use-dhcp";

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function CommandPalette({ open, onOpenChange }: CommandPaletteProps) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        if (
          !open &&
          document.querySelector(
            '[aria-modal="true"],[data-slot="dialog-content"],[role="alertdialog"]',
          )
        )
          return;
        onOpenChange(!open);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onOpenChange]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        initialFocus={input}
        showCloseButton={false}
        className="system-dialog page-search flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden border bg-background p-0 max-sm:h-dvh max-sm:max-h-none max-sm:max-w-none max-sm:border-0 sm:max-w-[550px]"
      >
        <PageSearch input={input} close={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function PageSearch({
  close,
  input,
}: {
  close: () => void;
  input: RefObject<HTMLInputElement | null>;
}) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const groups = navGroups(useDHCPEnabled());
  const [query, setQuery] = useState("");
  return (
    <>
      <div className="flex h-17 shrink-0 items-center justify-between px-4 sm:sr-only">
        <DialogTitle>Search pages</DialogTitle>
        <DialogClose className="h-11 text-sm text-muted-foreground sm:hidden">Cancel</DialogClose>
      </div>
      <Command label="Search pages" className="min-h-0 bg-background p-0">
        <div className="mx-4 flex shrink-0 items-center border px-3 focus-within:border-primary sm:mx-0 sm:border-0 sm:border-b-2 sm:pr-2 sm:pl-4">
          <CommandInput
            ref={input}
            value={query}
            onValueChange={setQuery}
            placeholder="Search pages"
            className="text-base"
          />
          <DialogClose
            aria-label="Close search"
            className="grid size-11 place-items-center text-primary hover:bg-accent max-sm:hidden"
          >
            <X size={18} />
          </DialogClose>
        </div>
        <CommandList className="min-h-0 max-h-none flex-1 pt-2">
          <CommandEmpty className="pt-16">
            <output className="text-xl font-bold">No matching pages</output>
            <p className="mt-2 text-muted-foreground">Try another page name or clear the search.</p>
            <button
              type="button"
              className="mt-2 h-11 px-3 text-sm font-medium text-primary hover:underline"
              onClick={() => {
                setQuery("");
                input.current?.focus();
              }}
            >
              Clear search
            </button>
          </CommandEmpty>
          {groups.map((group) => (
            <CommandGroup key={group.id} heading={group.label} className="p-0">
              {group.items.map((item) => (
                <CommandItem
                  key={item.to}
                  value={item.label}
                  aria-current={isNavItemActive(pathname, item) ? "page" : undefined}
                  className="group h-12 cursor-pointer gap-3 px-5 text-sm font-medium data-[selected=true]:font-bold data-[selected=true]:text-primary sm:h-[43px]"
                  onSelect={() => {
                    close();
                    navigate(item.to);
                  }}
                >
                  <item.icon className="size-4.5 text-muted-foreground group-data-[selected=true]:text-primary" />
                  {item.label}
                  <span
                    aria-hidden
                    className="ml-auto flex items-center gap-3 text-sm font-normal text-muted-foreground"
                  >
                    {group.label !== item.label && (
                      <span className="hidden group-first:block">{group.label}</span>
                    )}
                    {isNavItemActive(pathname, item) && <Check className="text-primary" />}
                    <CornerDownLeft className="hidden text-primary sm:group-data-[selected=true]:block" />
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          ))}
        </CommandList>
        <div
          aria-hidden
          className="flex h-14 shrink-0 items-center gap-2 border-t bg-card px-5 text-muted-foreground max-sm:hidden"
        >
          <ArrowUp size={15} />
          <ArrowDown size={15} />
          Move
          <CornerDownLeft className="ml-10" size={15} />
          Open
          <Kbd className="ml-10 rounded-[3px] border bg-background">Esc</Kbd> Close
        </div>
      </Command>
    </>
  );
}
