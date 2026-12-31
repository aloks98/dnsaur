import { useState } from "react";
import {
  addMonths,
  addYears,
  endOfDay,
  endOfMonth,
  format,
  isValid,
  parseISO,
  startOfDay,
  startOfMonth,
} from "date-fns";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

const operators = ["is", "before", "after", "between"] as const;
type Period = "day" | "month";
export interface QueryRange {
  operator: (typeof operators)[number];
  period: Period;
  start?: Date;
  end?: Date;
}

export const emptyRange: QueryRange = { operator: "is", period: "day" };

// The query API accepts inclusive timestamps. Local calendar boundaries
// handle midnight offsets and daylight saving transitions.
export function queryBounds({ operator, period, start, end }: QueryRange) {
  if (!start) return {};
  const first = period === "day" ? startOfDay : startOfMonth;
  const last = period === "day" ? endOfDay : endOfMonth;
  const until = operator === "between" ? end : start;
  return {
    from: operator === "before" ? undefined : first(start).getTime(),
    to: operator === "after" || !until ? undefined : last(until).getTime(),
  };
}

function dateText(date: Date | undefined, period: Period) {
  return date ? format(date, period === "day" ? "yyyy-MM-dd" : "yyyy-MM") : "";
}

export function rangeSummary({ operator, period, start, end }: QueryRange) {
  if (!start) return "";
  const suffix = end ? " – " + dateText(end, period) : "";
  return operator + " " + dateText(start, period) + suffix;
}

export function QueryTimeRange({
  range,
  onChange,
  compact,
}: {
  range: QueryRange;
  onChange: (next: QueryRange) => void;
  compact: boolean;
}) {
  const { period, operator, start, end } = range;
  const [view, setView] = useState(() => start ?? new Date());
  const [draft, setDraft] = useState<{ edge: "start" | "end"; text: string } | null>(null);
  const day = period === "day";
  const between = operator === "between";
  const year = new Date().getFullYear();
  const move = day ? addMonths : addYears;
  const hint = day ? "YYYY-MM-DD" : "YYYY-MM";

  function reset(next: QueryRange) {
    setDraft(null);
    onChange(next);
  }

  function select(date: Date, edge?: "start" | "end") {
    setView(date);
    const finish = between && start && (edge === "end" || (!edge && !end));
    const a = finish ? start : date;
    const b = finish ? date : edge === "start" ? end : undefined;
    const reverse = b && b < a;
    reset({ operator, period, start: reverse ? b : a, end: reverse ? a : b });
  }

  function dateInput(edge: "start" | "end") {
    const editing = draft?.edge === edge;
    const label = edge === "end" ? "End date" : between ? "Start date" : "Select date";
    return (
      <Input
        aria-label={label + " (" + hint + ")"}
        placeholder={edge === "end" ? "End date…" : "Select date…"}
        disabled={edge === "end" && !start}
        value={editing ? draft.text : dateText(range[edge], period)}
        aria-invalid={editing && draft.text.length >= hint.length}
        onBlur={() => setDraft(null)}
        onChange={(event) => {
          const text = event.target.value;
          if (!text) {
            reset(edge === "end" ? { operator, period, start } : { operator, period });
            return;
          }
          const date = parseISO(text);
          if (
            isValid(date) &&
            dateText(date, period) === text &&
            date.getFullYear() >= year - 1 &&
            date.getFullYear() <= year
          ) {
            select(date, edge);
          } else {
            setDraft({ edge, text });
          }
        }}
      />
    );
  }

  return (
    <div className="flex w-full flex-col gap-4 lg:w-80">
      <div className="flex items-center justify-between gap-2">
        {!compact && <span className="text-sm font-medium">Time range</span>}
        <Tabs
          value={operator}
          onValueChange={(value) => reset({ period, operator: value as QueryRange["operator"] })}
        >
          <TabsList aria-label="Date comparison">
            {operators.map((op) => (
              <TabsTrigger key={op} value={op}>
                {op}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>
      <div className="flex gap-2">
        {dateInput("start")}
        {between && dateInput("end")}
      </div>
      <div className="flex items-center justify-between">
        <Tabs
          value={period}
          onValueChange={(value) => reset({ operator, period: value as Period })}
        >
          <TabsList aria-label="Period">
            <TabsTrigger value="day" className="px-3">
              Day
            </TabsTrigger>
            <TabsTrigger value="month" className="px-3">
              Month
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="flex">
          <Button
            variant="ghost"
            size="icon"
            aria-label={day ? "Previous month" : "Previous year"}
            disabled={move(view, -1).getFullYear() < year - 1}
            onClick={() => setView(move(view, -1))}
          >
            <ChevronLeft />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label={day ? "Next month" : "Next year"}
            disabled={move(view, 1).getFullYear() > year}
            onClick={() => setView(move(view, 1))}
          >
            <ChevronRight />
          </Button>
        </div>
      </div>
      {day ? (
        <Calendar
          className="mx-auto p-0"
          classNames={{
            month: "flex flex-col",
            month_caption: "flex h-7 items-center justify-center",
          }}
          hideNavigation
          month={view}
          onMonthChange={setView}
          startMonth={new Date(year - 1, 0)}
          endMonth={new Date(year, 11)}
          disabled={{ before: new Date(year - 1, 0), after: new Date(year, 11, 31) }}
          {...(between
            ? {
                mode: "range" as const,
                selected: start ? { from: start, to: end } : undefined,
                onSelect: (_: unknown, date: Date) => select(date),
              }
            : {
                mode: "single" as const,
                selected: start,
                onSelect: (date: Date | undefined) =>
                  date ? select(date) : reset({ operator, period }),
              })}
        />
      ) : (
        <div className="grid grid-cols-3 gap-2">
          <span className="col-span-full text-center font-medium">{view.getFullYear()}</span>
          {Array.from({ length: 12 }, (_, i) => {
            const date = new Date(view.getFullYear(), i, 1);
            const selected = start && date >= start && date <= (end ?? start);
            return (
              <Button
                key={i}
                aria-pressed={!!selected}
                variant={selected ? "default" : "ghost"}
                onClick={() => select(date)}
              >
                {format(date, "MMM")}
              </Button>
            );
          })}
        </div>
      )}
    </div>
  );
}
