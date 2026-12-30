import { useFormContext } from "react-hook-form";
import {
  Children,
  type ReactElement,
  useId,
  useEffect,
  useRef,
  type ReactNode,
  type FormEventHandler,
} from "react";
import { useBlocker, useLocation, useNavigate, useSearchParams } from "react-router";
import { Plus, Trash2, ArrowLeft, TriangleAlert } from "lucide-react";
import {
  cn,
  FormControl,
  FormItem,
  FormLabel,
  FormMessage,
  Button,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@e412/rnui-react";
import { PHONE, useMediaQuery } from "../../hooks/use-media-query";
import { ManagedNotice } from "../../components/managed-notice";
import { ConfirmDestructiveDialog } from "../dialogs";

export function useEditorRoute() {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  function open(id: number | "new") {
    const next = new URLSearchParams(params);
    next.set("edit", String(id));
    setParams(next, { state: { fromList: true } });
  }
  function close() {
    if (location.state?.fromList) {
      void navigate(-1);
      return;
    }
    const next = new URLSearchParams(params);
    next.delete("edit");
    setParams(next, { replace: true });
  }
  return { edit: params.get("edit"), open, close };
}

export function EditorUnavailable({ pending, close }: { pending: boolean; close: () => void }) {
  return (
    <div className="flex items-center gap-4 p-6">
      <Button variant="outline" onClick={close}>
        <ArrowLeft />
        Back
      </Button>
      <output>{pending ? "Loading…" : "This item is unavailable."}</output>
    </div>
  );
}

export function useEditorExit(dirty: boolean, close: () => void) {
  const saved = useRef(false);
  const blocker = useBlocker(() => dirty && !saved.current);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  return {
    onSaved: () => {
      saved.current = true;
      close();
    },
    prompt: blocker.state === "blocked" && (
      <ConfirmDestructiveDialog
        open
        onOpenChange={(open) => {
          if (!open) blocker.reset();
        }}
        title="Discard changes?"
        description="You’ll lose your unsaved changes."
        isPending={false}
        confirmLabel="Discard"
        onConfirm={blocker.proceed}
      />
    ),
  };
}

export function Editor({
  noun,
  name,
  summary,
  tabs,
  tab,
  onTab,
  onSubmit,
  close,
  pending,
  invalid,
  managed,
  extra,
}: {
  noun: "scope" | "class";
  name?: string;
  summary?: ReactNode;
  tabs: { id: string; label: string; content: ReactNode; invalid?: boolean }[];
  tab: string;
  onTab: (next: string) => void;
  onSubmit: FormEventHandler<HTMLFormElement>;
  close: () => void;
  pending: boolean;
  invalid: boolean;
  managed: boolean;
  extra?: ReactNode;
}) {
  const phone = useMediaQuery(PHONE);
  const title = name ? (managed ? "View " : "Edit ") + noun : "New " + noun;
  const actions = managed ? (
    <ManagedNotice />
  ) : (
    <>
      <Button variant="outline" type="button" className="px-6" onClick={close} disabled={pending}>
        Cancel
      </Button>
      <Button type="submit" className="px-7" disabled={pending || invalid}>
        {pending ? "Saving…" : "Save " + noun}
      </Button>
    </>
  );
  return (
    <form
      aria-label={title}
      onSubmit={managed || pending ? (event) => event.preventDefault() : onSubmit}
      noValidate
      className="dhcp-form mx-auto flex min-h-0 w-full max-w-[1072px] flex-1 flex-col sm:px-6"
    >
      <div className="flex min-h-16 shrink-0 items-center gap-2.5 px-2 sm:h-24 sm:px-0">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Back"
          className="size-11"
          disabled={pending}
          onClick={close}
        >
          <ArrowLeft />
        </Button>
        <h1 className="min-w-0 flex-1 truncate text-[22px] font-bold tracking-tight sm:text-[26px]">
          {phone && name && noun === "scope" ? (managed ? "" : "Edit ") + name : title}
        </h1>
        {!phone && actions}
      </div>
      <Tabs value={tab} onValueChange={onTab} className="min-h-0 flex-1 gap-0">
        <div className="flex shrink-0 items-center justify-between border-b max-sm:bg-card">
          <TabsList variant="line" className="min-h-11.5 gap-0 p-0 max-sm:w-full sm:min-h-12">
            {tabs.map((t) => (
              <TabsTrigger
                key={t.id}
                value={t.id}
                className="h-full px-2 text-muted-foreground after:bg-primary data-active:font-bold data-active:text-primary group-data-[orientation=horizontal]/tabs:after:-bottom-px dark:data-active:text-primary flex-auto sm:flex-none sm:px-4"
              >
                {t.label}
                {t.invalid && (
                  <TriangleAlert aria-label="Needs attention" className="text-destructive" />
                )}
              </TabsTrigger>
            ))}
          </TabsList>
          {summary && (
            <span className="hidden min-w-0 truncate pl-4 text-sm text-muted-foreground sm:block">
              {summary}
            </span>
          )}
        </div>
        {tabs.map((t) => (
          <TabsContent value={t.id} key={t.id} className="min-h-0 overflow-y-auto px-4.5 sm:px-0">
            <fieldset disabled={pending} className="min-w-0">
              {t.content}
            </fieldset>
            {phone && extra}
          </TabsContent>
        ))}
      </Tabs>
      {phone && (
        <div className="flex shrink-0 items-center justify-end gap-3 border-t bg-card p-4 [&>button:last-child]:grow">
          {actions}
        </div>
      )}
    </form>
  );
}

export function Section({
  head,
  compact = false,
  aside,
  children,
}: {
  head: string;
  compact?: boolean;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="grid gap-4 border-b py-5 last:border-b-0 sm:py-6 lg:grid-cols-[25%_minmax(0,1fr)] lg:gap-0">
      <div
        className={cn(
          "flex flex-col gap-2 lg:gap-3 lg:pr-10",
          compact && !aside && "max-sm:hidden",
        )}
      >
        <h2 className={cn("text-lg font-bold tracking-tight", compact && "max-sm:hidden")}>
          {head}
        </h2>
        {aside}
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <FormItem className="min-w-0 gap-1.5">
      <FormLabel className="text-sm font-medium">{label}</FormLabel>
      <FormControl>{children}</FormControl>
      <FormMessage />
    </FormItem>
  );
}

/** The repeating lists — Pools on Network, routes and options on Client
 * options — which are the same table with different columns. */
export function MiniTable({
  columns,
  template,
  noun,
  rows,
  rowError,
  errorId,
  onRemove,
  onAdd,
  addLabel,
}: {
  columns: string[];
  template: string;
  /** Names the row in its Remove button, so a panel with four of them does
   * not offer four controls all called "Remove". */
  noun: string;
  rows: ReactElement<{ children: ReactNode }>[];
  /** What the form refused about row `index`, if anything. A half-filled row
   * has to say so where it is, or Save reads as dead. */
  rowError: (index: number) => string | undefined;
  /** The id row `index`'s refusal renders under, for the row's inputs to
   * name in aria-describedby; see describedBy. */
  errorId?: (index: number) => string;
  onRemove: (index: number) => void;
  onAdd: () => void;
  addLabel: string;
}) {
  const {
    formState: { disabled },
  } = useFormContext();
  return (
    <div className="grid min-w-0 gap-1 sm:gap-3">
      {rows.length > 0 && (
        <div className={cn(template, "hidden gap-4 font-medium sm:grid")}>
          {columns.map((label) => (
            <span key={label}>{label}</span>
          ))}
        </div>
      )}
      {rows.map((item, index) => {
        const error = rowError(index);
        return (
          <div key={item.key} className="min-w-0 max-sm:border-b max-sm:pb-3">
            <div
              className={cn(
                template,
                "grid items-center gap-x-4 gap-y-3",
                noun === "pool" && "min-[380px]:max-sm:grid-cols-2",
              )}
            >
              <strong className="col-span-full row-start-1 flex min-h-11 items-center capitalize sm:hidden">
                {noun} {index + 1}
              </strong>
              {Children.toArray(item.props.children).map((control, i) => (
                <div key={columns[i]} className={cn("min-w-0", i === 2 && "max-sm:col-span-full")}>
                  <span
                    className={cn(
                      "mb-1.5 block font-medium sm:hidden",
                      noun === "matcher" && "hidden",
                    )}
                    aria-hidden
                  >
                    {columns[i]}
                  </span>
                  {control}
                </div>
              ))}
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="size-11 justify-self-end text-muted-foreground max-sm:col-span-full max-sm:row-start-1"
                aria-label={"Remove " + noun + " " + (index + 1)}
                disabled={disabled}
                onClick={() => onRemove(index)}
              >
                <Trash2 />
              </Button>
            </div>
            {error && (
              <p
                role="alert"
                id={errorId?.(index)}
                className="mt-2 text-sm text-destructive-foreground"
              >
                {error}
              </p>
            )}
          </div>
        );
      })}
      <Button
        type="button"
        variant="outline"
        className="px-5 max-sm:mt-3 sm:justify-self-start"
        disabled={disabled}
        onClick={onAdd}
      >
        <Plus />
        {addLabel}
      </Button>
    </div>
  );
}

/** MiniTable's errorId and the aria-describedby its rows' inputs carry:
 * the row's refusal, when there is one, describes every input in the row. */
export function useRowErrorIds(rowError: (index: number) => string | undefined) {
  const base = useId();
  const errorId = (index: number) => `${base}-row-${index}-error`;
  const describedBy = (index: number) =>
    rowError(index) === undefined ? undefined : errorId(index);
  return { errorId, describedBy };
}
