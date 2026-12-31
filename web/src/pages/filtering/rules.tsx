import { useMemo, useState, type ReactNode } from "react";
import { Info, Trash2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { useForm, useWatch, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Field, FieldLabel, FieldError } from "@/components/ui/field";
import { controlProps } from "@/lib/field";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { PHONE, useMediaQuery } from "../../hooks/use-media-query";
import {
  COMPACT_TOOLBAR,
  AddButton,
  FilterButton,
  heading,
  RowActions,
  SearchField,
  selectStyle,
  toolbar,
} from "./controls";
import { Editor, inputStyle, editorSelect } from "./editor";
import { ApiError } from "../../api/client";
import type { Rule } from "../../api/types";
import { useAddRule, useDeleteRule, useRules } from "../../hooks/use-filters";
import { useGroups } from "../../hooks/use-groups";
import { useSharedReadOnly } from "../../hooks/use-sync";
import { ManagedNotice } from "../../components/managed-notice";
import { StaleDataAlert } from "../../components/stale-data-alert";
import { DEFAULT_GROUP_ID } from "../../lib/query-rows";
import { ConfirmDestructiveDialog } from "../dialogs";

// The browser catches common typos. The server enforces Go regexp syntax and the 512 limit.
const MAX_REGEX_PATTERN_LENGTH = 512;

/**
 * The pattern rewritten into V8's spelling of the constructs Go's regexp has and V8
 * does not — used only to let `new RegExp` judge the *syntax*.
 */
function inV8Spelling(pattern: string): string {
  return pattern
    .replaceAll(/\(\?[imsU-]+\)/g, "")
    .replaceAll(/\(\?[imsU-]+:/g, "(?:")
    .replaceAll("(?P<", "(?<");
}

/** Evaluation order, which is the thing people get wrong about this screen. */
const EVAL_ORDER = [
  { label: "literal allow", rule: true },
  { label: "regex allow", rule: true },
  { label: "literal block", rule: true },
  { label: "regex block", rule: true },
  { label: "allowlists", rule: false },
  { label: "blocklists", rule: false },
] as const;

/** The order, on demand. */
function MatchOrderPopover() {
  return (
    <Popover>
      <PopoverTrigger
        render={<Button type="button" className="h-10 text-primary" variant="ghost" />}
      >
        <Info />
        Match order
      </PopoverTrigger>
      <PopoverContent align="end" className="w-88 max-w-[calc(100vw-2rem)] p-0">
        <p className="border-b border-border px-3 py-2 font-mono text-xs font-semibold tracking-widest text-muted-foreground uppercase">
          First match wins
        </p>
        <ol className="flex flex-col">
          {EVAL_ORDER.map((stage, i) => (
            <li
              key={stage.label}
              className={cn(
                "grid grid-cols-[22px_1fr] items-center gap-2 border-b border-border-muted px-3 py-2",
                stage.rule && "bg-accent",
              )}
            >
              <span className="font-mono text-xs text-muted-foreground">{i + 1}.</span>
              <span
                className={cn(
                  "font-mono text-sm",
                  stage.rule ? "font-semibold text-foreground" : "text-muted-foreground",
                )}
              >
                {stage.label}
              </span>
            </li>
          ))}
        </ol>
      </PopoverContent>
    </Popover>
  );
}

/**
 * The pattern's rules depend on the chosen match type, so the check lives at
 * the object level (with an explicit `path`) where the refinement can see both
 * fields at once.
 */
const addRuleSchema = z
  .object({
    action: z.enum(["block", "allow"]),
    pattern: z.string(),
    is_regex: z.boolean(),
  })
  .superRefine(({ pattern, is_regex }, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message, path: ["pattern"] });
    if (!pattern.trim()) return fail("Pattern is required");
    if (!is_regex) return;
    if (pattern.length > MAX_REGEX_PATTERN_LENGTH) {
      return fail(`Regex pattern must be ${MAX_REGEX_PATTERN_LENGTH} characters or fewer`);
    }
    try {
      // eslint-disable-next-line no-new -- constructed only to validate syntax
      new RegExp(inV8Spelling(pattern));
    } catch (err) {
      fail(`Invalid regular expression: ${err instanceof Error ? err.message : "syntax error"}`);
    }
  });

type AddRuleValues = z.infer<typeof addRuleSchema>;
const ADD_RULE_DEFAULTS: AddRuleValues = { action: "block", pattern: "", is_regex: false };

const grid =
  "sm:grid sm:grid-cols-[minmax(0,2fr)_minmax(178px,1fr)_minmax(64px,0.7fr)_44px] items-center sm:gap-4 px-4 sm:px-6";

function AddRuleRow({
  groupId,
  groupPicker,
  onClose,
  disabled,
}: {
  groupId: number;
  groupPicker: ReactNode;
  onClose: () => void;
  disabled: boolean;
}) {
  const phone = useMediaQuery(PHONE);
  const addRule = useAddRule();
  const form = useForm<AddRuleValues>({
    resolver: zodResolver(addRuleSchema),
    defaultValues: ADD_RULE_DEFAULTS,
  });
  const isRegex = useWatch({ control: form.control, name: "is_regex" });

  const pattern = useWatch({ control: form.control, name: "pattern" }).trim();

  function onSubmit(values: AddRuleValues) {
    addRule.mutate(
      { groupId, action: values.action, pattern: values.pattern.trim(), is_regex: values.is_regex },
      {
        onSuccess: () => {
          toast.success("Rule added");
          if (phone) return onClose();
          // Stays open, cleared: adding one rule is usually adding several,
          // and the action/regex choice is normally the same for each — so
          // only the pattern resets.
          form.reset({ ...form.getValues(), pattern: "" });
          form.setFocus("pattern");
        },
        onError: (err) =>
          toast.error(err instanceof ApiError ? err.message : "Couldn't add the rule"),
      },
    );
  }

  return (
    <Editor
      title="Add rule"
      columns="sm:max-lg:[&>div:last-child]:col-span-2 sm:max-lg:[&>div:last-child]:pt-0 lg:grid-cols-[minmax(110px,0.8fr)_minmax(96px,0.63fr)_minmax(210px,1.1fr)_minmax(0,1.8fr)_214px]"
      pending={addRule.isPending}
      onClose={onClose}
      onSubmit={form.handleSubmit(onSubmit)}
      disabled={disabled}
      hint={
        isRegex
          ? "RE2 syntax, unanchored, matched against the lowercased query name. Max 512 bytes."
          : `Matches ${pattern || "this domain"} and all its subdomains.`
      }
    >
      <label className="grid gap-1 font-medium">Group{groupPicker}</label>
      <Controller
        control={form.control}
        name="action"
        render={({ field, fieldState }) => (
          <Field data-invalid={fieldState.invalid}>
            <FieldLabel htmlFor={field.name}>Action</FieldLabel>

            <NativeSelect
              {...field}
              {...controlProps(field.name, fieldState)}
              aria-label="Rule action"
              className={editorSelect}
            >
              <option value="block">Block</option>
              <option value="allow">Allow</option>
            </NativeSelect>
          </Field>
        )}
      />
      <Controller
        control={form.control}
        name="is_regex"
        render={({ field, fieldState }) => (
          <Field data-invalid={fieldState.invalid}>
            <FieldLabel htmlFor={field.name}>Match</FieldLabel>

            <NativeSelect
              {...field}
              {...controlProps(field.name, fieldState)}
              value={field.value ? "regex" : "domain"}
              className={editorSelect}
              onChange={(e) => {
                field.onChange(e.target.value === "regex");
                if (form.getFieldState("pattern").invalid) void form.trigger("pattern");
              }}
            >
              <option value="domain">Domain and subdomains</option>
              <option value="regex">Regex</option>
            </NativeSelect>
          </Field>
        )}
      />
      <Controller
        control={form.control}
        name="pattern"
        render={({ field, fieldState }) => (
          <Field data-invalid={fieldState.invalid}>
            <FieldLabel htmlFor={field.name}>Pattern</FieldLabel>

            <Input
              {...field}
              {...controlProps(field.name, fieldState)}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder={isRegex ? "^ads?[0-9]*\\." : "example.net"}
              className={cn(inputStyle, "font-mono")}
            />

            {fieldState.error && (
              <FieldError id={field.name + "-error"} errors={[fieldState.error]} />
            )}
          </Field>
        )}
      />
    </Editor>
  );
}

/**
 * Filtering › Rules — per-domain and regex allow/block rules, scoped to one group at
 * a time.
 */
export function RulesTab() {
  const phone = useMediaQuery(PHONE);
  const compact = useMediaQuery(COMPACT_TOOLBAR);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const groups = useGroups();
  const [selectedId, setSelectedId] = useState<number>(DEFAULT_GROUP_ID);

  // Fall back to whatever group actually exists once groups load, in the unlikely
  // case the seeded default (id 1) isn't among them.
  const known = groups.data;
  const groupId =
    known && known.length > 0 && !known.some((g) => g.id === selectedId) ? known[0].id : selectedId;

  const rules = useRules(groupId);
  const deleteRule = useDeleteRule();
  const sharedReadOnly = useSharedReadOnly();
  const [deleteTarget, setDeleteTarget] = useState<Rule | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [actionFilter, setActionFilter] = useState<"" | Rule["action"]>("");

  const groupName = groups.data?.find((g) => g.id === groupId)?.name ?? "this group";
  const all = useMemo(() => rules.data ?? [], [rules.data]);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return all.filter(
      (r) =>
        (actionFilter === "" || r.action === actionFilter) &&
        (q === "" || r.pattern.toLowerCase().includes(q)),
    );
  }, [all, search, actionFilter]);

  function onConfirmDelete() {
    if (!deleteTarget) return;
    const target = deleteTarget;
    deleteRule.mutate(
      { id: target.id, groupId },
      {
        onSuccess: () => {
          toast.success("Rule deleted");
          setDeleteTarget(null);
        },
        onError: () => toast.error(`Couldn't delete the rule for ${target.pattern}`),
      },
    );
  }

  let body: ReactNode;
  if (rules.isPending) {
    body = (
      <div className="flex flex-col gap-2 p-4" aria-hidden="true">
        {Array.from({ length: 5 }).map((_, i) => (
          <Skeleton key={i} className="h-8 w-full" />
        ))}
      </div>
    );
  } else if (rules.data === undefined) {
    body = (
      <div className="p-4">
        <Alert variant="destructive">
          <TriangleAlert />
          <AlertTitle>Couldn&apos;t load rules</AlertTitle>
          <AlertDescription>Try refreshing the page.</AlertDescription>
        </Alert>
      </div>
    );
  } else if (all.length === 0) {
    body = (
      <div className="flex flex-col items-center gap-3 p-10 text-center">
        <p className="font-heading text-base font-semibold">No rules in {groupName}</p>
        {/* The one thing empty does not mean here: that the group filters
            nothing. */}
        <p className="text-sm text-muted-foreground">Lists still apply.</p>
      </div>
    );
  } else if (shown.length === 0) {
    body = (
      <p className="p-10 text-center text-sm text-muted-foreground">
        No rules match this filter.{" "}
        <Button
          type="button"
          variant="link"
          size="sm"
          className="text-sm"
          onClick={() => {
            setSearch("");
            setActionFilter("");
          }}
        >
          Clear it
        </Button>
      </p>
    );
  } else {
    body = shown.map((rule) => {
      const match = rule.is_regex ? "Regex" : "Domain and subdomains";
      return (
        <div
          key={rule.id}
          data-slot="rule-row"
          className={cn(
            grid,
            "grid min-h-[74px] grid-cols-[auto_minmax(0,1fr)_44px] gap-x-3 gap-y-1 border-b py-3 text-sm sm:min-h-[58px] sm:py-2",
          )}
        >
          <span className="font-mono text-sm [overflow-wrap:anywhere] max-sm:col-span-2 max-sm:self-end">
            {rule.pattern}
          </span>
          <span className="text-muted-foreground max-sm:col-start-2 max-sm:row-start-2 max-sm:self-start">
            {match}
          </span>
          <span
            className={cn(
              "font-medium max-sm:col-start-1 max-sm:row-start-2 max-sm:self-start",
              rule.action === "allow" && "text-primary",
            )}
          >
            {rule.action === "allow" ? "Allow" : "Block"}
          </span>
          <div className="max-sm:col-start-3 max-sm:row-span-2 max-sm:row-start-1">
            <RowActions
              name={rule.pattern}
              actions={[
                {
                  icon: Trash2,
                  label: "Delete rule",
                  destructive: true,
                  disabled: sharedReadOnly,
                  onClick: () => setDeleteTarget(rule),
                },
              ]}
            >
              <span>
                {groupName} · {match}
              </span>
            </RowActions>
          </div>
        </div>
      );
    });
  }
  const noGroups = !known?.length || groups.isError;
  const groupPicker = (
    <NativeSelect
      aria-label="Group"
      disabled={noGroups || deleteRule.isPending}
      value={String(groupId)}
      className={addOpen ? editorSelect : cn(selectStyle, "w-[32%] shrink-0 sm:w-[156px]")}
      onChange={(e) => setSelectedId(Number(e.target.value))}
    >
      {known?.map((g) => (
        <option key={g.id} value={g.id}>
          {g.name}
        </option>
      ))}
    </NativeSelect>
  );
  const actions = (
    <NativeSelect
      value={actionFilter}
      className={cn(selectStyle, "sm:w-[139px]")}
      aria-label="Filter by action"
      onChange={(e) => setActionFilter(e.target.value as "" | Rule["action"])}
    >
      <option value="">All actions</option>
      <option value="allow">Allow</option>
      <option value="block">Block</option>
    </NativeSelect>
  );

  return (
    <div className="min-h-0 flex-1 overflow-y-auto text-sm">
      {groups.isError && (
        <StaleDataAlert
          what="groups"
          onRetry={() => void groups.refetch()}
          isRetrying={groups.isFetching}
        />
      )}
      {addOpen ? (
        <AddRuleRow
          groupId={groupId}
          groupPicker={groupPicker}
          disabled={noGroups}
          onClose={() => setAddOpen(false)}
        />
      ) : (
        <>
          <div className={toolbar}>
            {!compact && <span className="font-medium">Group</span>}
            {groupPicker}
            <SearchField
              label="Search patterns"
              placeholder={phone ? "Find pattern" : "Search patterns"}
              value={search}
              onChange={setSearch}
            />
            {compact ? (
              <FilterButton
                compact
                active={!!actionFilter}
                open={filtersOpen}
                toggle={() => setFiltersOpen(!filtersOpen)}
              />
            ) : (
              <>
                {actions}
                <div className="ml-auto">
                  <MatchOrderPopover />
                </div>
                {sharedReadOnly && <ManagedNotice />}
              </>
            )}
            <div className={cn(compact && "ml-auto", "empty:hidden")}>
              <AddButton label="Add rule" disabled={noGroups} onClick={() => setAddOpen(true)} />
            </div>
          </div>
          {compact && filtersOpen && (
            <div className="flex items-center gap-2 px-4 pb-3">
              {actions}
              <MatchOrderPopover />
            </div>
          )}
          {compact && sharedReadOnly && (
            <div className="px-4 pb-2">
              <ManagedNotice />
            </div>
          )}
        </>
      )}
      {rules.isError && rules.data !== undefined && (
        <StaleDataAlert
          what="rules"
          onRetry={() => void rules.refetch()}
          isRetrying={rules.isFetching}
        />
      )}
      <div className={cn(grid, heading, "sticky top-0 z-10")}>
        <span>Pattern</span>
        <span>Match</span>
        <span>Action</span>
      </div>
      {body}

      <ConfirmDestructiveDialog
        confirmLabel="Delete rule"
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title={`Delete ${deleteTarget?.action ?? "filtering"} rule?`}
        description={
          deleteTarget && (
            <>
              This rule will stop {deleteTarget.action === "block" ? "blocking" : "allowing"} the
              domain for the {groupName} group.
              <code className="mt-3 block font-mono break-all">{deleteTarget.pattern}</code>
            </>
          )
        }
        isPending={deleteRule.isPending}
        onConfirm={onConfirmDelete}
      />
    </div>
  );
}
