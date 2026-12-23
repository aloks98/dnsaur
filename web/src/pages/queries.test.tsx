import { act } from "react";
import { http, HttpResponse } from "msw";
import { toast } from "sonner";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLocation } from "react-router";
import { server } from "../test/msw-server";
import { renderWithProviders } from "../test/render";
import { FakeEventSource } from "../test/fake-event-source";
import type { QueryEntry } from "../api/types";
import { getLiveTailStatus, setLiveTailPaused } from "../lib/live-tail";
import { QueryLog, renderCounts } from "./queries";

beforeAll(() => {
  for (const prop of [
    "offsetHeight",
    "offsetWidth",
    "clientHeight",
    "clientWidth",
    "scrollHeight",
    "scrollWidth",
  ] as const) {
    Object.defineProperty(HTMLElement.prototype, prop, {
      configurable: true,
      get: () => (prop.endsWith("Width") ? 1000 : prop === "scrollHeight" ? 20_000 : 800),
    });
  }
  HTMLElement.prototype.getBoundingClientRect = () =>
    ({
      width: 1000,
      height: 800,
      top: 0,
      left: 0,
      right: 1000,
      bottom: 800,
      x: 0,
      y: 0,
      toJSON() {},
    }) as DOMRect;
});

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  // The pause flag is module state shared with the chrome (lib/live-tail.ts),
  // so it outlives any one test case and has to be put back by hand.
  setLiveTailPaused(false);
});

// Toast spies are per-test; without this they accumulate calls across the
// whole file and "was never called" assertions can never fail.
afterEach(() => vi.restoreAllMocks());

/** The page alone — deliberately not mounted alongside components/top-nav.tsx. */
function renderQueryLog(route = "/queries") {
  return renderWithProviders(
    <>
      <QueryLog />
      <LocationSearch />
    </>,
    { route },
  );
}

/** The router's current query string, so a test can read what the page wrote
 * back into the URL. */
function LocationSearch() {
  return <span data-testid="search">{useLocation().search}</span>;
}

function urlSearch() {
  return screen.getByTestId("search").textContent;
}

/**
 * A row as it arrives on the *stream*: `id` 0, because internal/qlog/qlog.go
 * publishes to the SSE hub before the batched insert assigns a primary key.
 */
function entry(overrides: Partial<QueryEntry> = {}): QueryEntry {
  return {
    id: 0,
    at: Date.now(),
    instance_id: "i1",
    client_ip: "192.168.1.10",
    client_id: 1,
    q_name: "example.com",
    q_type: "A",
    decision: "cached",
    rule_id: 0,
    list_id: 0,
    upstream: "1.1.1.1",
    r_code: "NOERROR",
    duration_ms: 12,
    matched: "",
    ...overrides,
  };
}

async function firstSource() {
  await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));
  return FakeEventSource.instances[0]!;
}

/** The rail on the right — the inspector that replaced the "why?" drawer. */
function inspector(): HTMLElement {
  return screen.getByRole("complementary", { name: /why this decision/i });
}

/** Selecting a row is what opens the inspector on it. */
async function selectRow(user: ReturnType<typeof userEvent.setup>, domain: string | RegExp) {
  await user.click(
    await screen.findByRole("button", { name: new RegExp(`why was ${domain}`, "i") }),
  );
}

/** Type a domain substring and let the 300ms debounce land. */
async function searchDomains(text: string) {
  fireEvent.change(screen.getByRole("textbox", { name: /search domains/i }), {
    target: { value: text },
  });
}

/** Pick a value in one of the three filter selects. */
function selectFilter(label: RegExp, value: string) {
  fireEvent.change(screen.getByRole("combobox", { name: label }), { target: { value } });
}

/** The default filter used by tests that only need *some* filter active:
 * the type select, because it needs nothing else to have loaded first. */
function filterByType(type = "AAAA") {
  selectFilter(/type/i, type);
}

/** The row the given domain is rendered in. */
function rowFor(domain: string): HTMLElement {
  return screen.getByText(domain).closest("tr")!;
}

// --- the live tail -----------------------------------------------------------

// Every row on the stream carries id 0 (see `entry`).
test("live rows keep separate identities even though they all arrive with id 0", async () => {
  const user = userEvent.setup();
  renderQueryLog();

  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry({ q_name: "one.example.com" })));
  expect(await screen.findByText("one.example.com")).toBeInTheDocument();

  act(() => source.emit(entry({ q_name: "two.example.com" })));
  act(() => source.emit(entry({ q_name: "three.example.com" })));

  expect(await screen.findByText("three.example.com")).toBeInTheDocument();
  expect(screen.getByText("two.example.com")).toBeInTheDocument();
  expect(screen.getByText("one.example.com")).toBeInTheDocument();
  // Three distinct rows, not one row rendered three times.
  expect(screen.getAllByText(/^(one|two|three)\.example\.com$/)).toHaveLength(3);

  // And they are three distinct *rows*: selecting one marks exactly one.
  await selectRow(user, "two\\.example\\.com");
  await waitFor(() => expect(document.querySelectorAll("[data-selected]")).toHaveLength(1));
  expect(
    screen
      .getByRole("button", { name: /why was two\.example\.com/i })
      .closest("tr")!
      .querySelector("[data-selected]"),
  ).not.toBeNull();
});

test("pausing holds the stream without dropping what's on screen, and resuming doesn't duplicate it", async () => {
  renderQueryLog();

  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry({ q_name: "kept.example.com" })));
  expect(await screen.findByText("kept.example.com")).toBeInTheDocument();

  // The design's one filled control on this screen, labelled with what it will do
  // rather than with the state it is in.
  act(() => setLiveTailPaused(true));
  await waitFor(() => expect(getLiveTailStatus().paused).toBe(true));

  // The old stream is torn down on pause; emitting on it must not append.
  act(() => source.emit(entry({ q_name: "dropped.example.com" })));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.queryByText("dropped.example.com")).not.toBeInTheDocument();
  expect(screen.getByText("kept.example.com")).toBeInTheDocument();

  // Resuming reopens a *new* stream and prepends only what arrives next —
  // the buffered row is neither lost nor replayed.
  act(() => setLiveTailPaused(false));
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2));
  const resumed = FakeEventSource.instances[1]!;
  act(() => resumed.emitOpen());
  act(() => resumed.emit(entry({ q_name: "after.example.com" })));

  expect(await screen.findByText("after.example.com")).toBeInTheDocument();
  expect(screen.getAllByText("kept.example.com")).toHaveLength(1);
});

// The flag lives in a module-level store precisely so the chrome's own cell and this
// page observe one value (lib/live-tail.ts).
test("a pause set from outside the page (the chrome's cell) stops the tail here too", async () => {
  renderQueryLog();

  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry({ q_name: "kept.example.com" })));
  expect(await screen.findByText("kept.example.com")).toBeInTheDocument();

  act(() => setLiveTailPaused(true));

  await waitFor(() => expect(getLiveTailStatus().paused).toBe(true));
  act(() => source.emit(entry({ q_name: "dropped.example.com" })));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.queryByText("dropped.example.com")).not.toBeInTheDocument();
});

test("a dropped stream is reported as reconnecting", async () => {
  renderQueryLog();

  const source = await firstSource();
  act(() => source.emitOpen());
  await waitFor(() => expect(getLiveTailStatus().streamState).toBe("open"));

  act(() => source.emitError());
  await waitFor(() => expect(getLiveTailStatus().streamState).toBe("reconnecting"));
});

test("a stream that gives up says so and offers a manual reconnect", async () => {
  vi.useFakeTimers();
  try {
    renderQueryLog();
    await vi.waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThan(0));

    // Errors 1..5 each schedule a retry at a doubling backoff; the sixth is
    // terminal.
    for (const backoff of [1_000, 2_000, 4_000, 8_000, 16_000]) {
      const source = FakeEventSource.instances.at(-1)!;
      act(() => source.emitError());
      act(() => void vi.advanceTimersByTime(backoff));
    }
    act(() => FakeEventSource.instances.at(-1)!.emitError());

    // The label and the button live in the chrome now; what this page owes
    // it is the terminal state and a working reconnect callback.
    await vi.waitFor(() => expect(getLiveTailStatus().streamState).toBe("failed"));
    const opened = FakeEventSource.instances.length;

    act(() => getLiveTailStatus().reconnect());
    expect(FakeEventSource.instances.length).toBe(opened + 1);
  } finally {
    vi.useRealTimers();
  }
});

test("unmounting the page closes the live stream", async () => {
  const { unmount } = renderQueryLog();

  const source = await firstSource();
  act(() => source.emitOpen());
  expect(source.closed).toBe(false);

  unmount();

  expect(source.closed).toBe(true);
});

test("a fresh install is told the tail is waiting rather than shown an empty table", async () => {
  renderQueryLog();

  const source = await firstSource();
  act(() => source.emitOpen());

  // DataGridTableVirtual has its own empty branch, separate from the plain
  // grid's — the exact path that regressed twice on this branch.
  expect(await screen.findByText(/waiting for traffic/i)).toBeInTheDocument();
});

// --- seeding the tail with real history --------------------------------------

test("opening in live mode shows the recent history instead of an empty tail", async () => {
  const urls: string[] = [];
  server.use(
    http.get("/api/v1/queries", ({ request }) => {
      urls.push(request.url);
      return HttpResponse.json([
        entry({ id: 900, q_name: "history-newest.example.com" }),
        entry({ id: 899, q_name: "history-older.example.com" }),
      ]);
    }),
  );

  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());

  expect(await screen.findByText("history-newest.example.com")).toBeInTheDocument();
  expect(screen.getByText("history-older.example.com")).toBeInTheDocument();
  // Seeded, not filtered: one page of the tail's own size, and the footer
  // still describes the live tail rather than a paged search.
  expect(urls.at(-1)).toContain("limit=100");
  expect(screen.getByText(/live tail · 500 row buffer/i)).toBeInTheDocument();
  await waitFor(() => expect(getLiveTailStatus().filtered).toBe(false));

  // And the stream still prepends on top of the seeded history.
  act(() => source.emit(entry({ q_name: "arrived-live.example.com" })));
  expect(await screen.findByText("arrived-live.example.com")).toBeInTheDocument();
  expect(screen.getByText("history-newest.example.com")).toBeInTheDocument();
});

test("a query the stream already delivered is not repeated by the seed", async () => {
  const overlapping = entry({ q_name: "overlap.example.com", at: 1_700_000_000_000 });
  let release: () => void = () => {};
  const seedArrived = new Promise<void>((resolve) => {
    release = resolve;
  });

  server.use(
    http.get("/api/v1/queries", async () => {
      // Hold the seed open until the stream has delivered the row, so the
      // two genuinely race the way they do against a real server.
      await seedArrived;
      return HttpResponse.json([
        // The database's copy of the very same query: same everything, but
        // with the primary key the stream's copy could not have had.
        { ...overlapping, id: 4242 },
        entry({ id: 4241, q_name: "only-in-history.example.com" }),
      ]);
    }),
  );

  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(overlapping));
  expect(await screen.findByText("overlap.example.com")).toBeInTheDocument();

  release();

  expect(await screen.findByText("only-in-history.example.com")).toBeInTheDocument();
  // One row for the overlapping query, not one per source.
  expect(screen.getAllByText("overlap.example.com")).toHaveLength(1);
});

// Seeding is once per mount, not once per `enabled` edge.
test("resuming after a pause does not seed a second copy of the history", async () => {
  let seedRequests = 0;
  server.use(
    http.get("/api/v1/queries", () => {
      seedRequests += 1;
      return HttpResponse.json([entry({ id: 700, q_name: "seeded-once.example.com" })]);
    }),
  );

  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  expect(await screen.findByText("seeded-once.example.com")).toBeInTheDocument();

  act(() => setLiveTailPaused(true));
  await waitFor(() => expect(getLiveTailStatus().paused).toBe(true));
  // Pausing keeps what's on screen.
  expect(screen.getByText("seeded-once.example.com")).toBeInTheDocument();

  act(() => setLiveTailPaused(false));
  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2));
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect(seedRequests).toBe(1);
  expect(screen.getAllByText("seeded-once.example.com")).toHaveLength(1);
});

test("a failed seed leaves the live tail working", async () => {
  server.use(
    http.get("/api/v1/queries", () => HttpResponse.json({ error: "boom" }, { status: 500 })),
  );

  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry({ q_name: "still-streaming.example.com" })));

  expect(await screen.findByText("still-streaming.example.com")).toBeInTheDocument();
});

// --- the mode readout --------------------------------------------------------

// The two modes are not interchangeable: the live tail is the SSE stream and carries
// rows with no id at all, the filtered view is `GET /queries` paged by id.
test("the page publishes which mode is running, and switches when a filter takes over", async () => {
  renderQueryLog();
  await firstSource();

  await waitFor(() => expect(getLiveTailStatus().filtered).toBe(false));

  filterByType();

  await waitFor(() => expect(getLiveTailStatus().filtered).toBe(true));
});

// --- the table ---------------------------------------------------------------

test("the table carries the eight columns the log is read by", async () => {
  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry()));

  await screen.findByText("example.com");
  expect(screen.getAllByRole("columnheader").map((h) => h.textContent)).toEqual([
    "Time",
    "Domain",
    "Type",
    "Client IP",
    "Hostname",
    "Decision",
    "Upstream",
    "ms",
  ]);
});

test("hostname resolves through client_id, and says nothing rather than guessing when it can't", async () => {
  server.use(
    http.get("/api/v1/clients", () =>
      HttpResponse.json([{ id: 7, name: "kids-ipad", matcher: "192.168.1.42", group_id: 1 }]),
    ),
  );

  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() =>
    source.emit(entry({ q_name: "known.example.com", client_id: 7, client_ip: "192.168.1.42" })),
  );
  // client_id 99 belongs to no client this instance knows about; client_id 0
  // means the query matched no client entry at all.
  act(() =>
    source.emit(entry({ q_name: "gone.example.com", client_id: 99, client_ip: "192.168.11.63" })),
  );
  act(() =>
    source.emit(entry({ q_name: "anon.example.com", client_id: 0, client_ip: "192.168.11.64" })),
  );

  await screen.findByText("anon.example.com");
  await waitFor(() =>
    expect(within(rowFor("known.example.com")).getByText("kids-ipad")).toBeInTheDocument(),
  );
  // The row still shows its IP — only the *name* is unknown. (upstream is
  // non-empty on these fixtures, so the em dash can only be the hostname.)
  expect(within(rowFor("gone.example.com")).getByText("192.168.11.63")).toBeInTheDocument();
  expect(within(rowFor("gone.example.com")).getByText("—")).toBeInTheDocument();
  expect(within(rowFor("anon.example.com")).getByText("—")).toBeInTheDocument();
});

test("a lease hostname fills the column, and a registered client name outranks it", async () => {
  server.use(
    http.get("/api/v1/clients", () =>
      HttpResponse.json([{ id: 7, name: "Kitchen display", matcher: "192.168.1.42", group_id: 1 }]),
    ),
  );

  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() =>
    source.emit(
      entry({
        q_name: "registered.example.com",
        client_id: 7,
        client_ip: "192.168.1.42",
        hostname: "esp32-7f2a",
      }),
    ),
  );
  // client_id 0: nobody registered this device, and the lease table is the
  // only thing that knows what it calls itself.
  act(() =>
    source.emit(
      entry({
        q_name: "leased.example.com",
        client_id: 0,
        client_ip: "192.168.150.31",
        hostname: "attic-pi",
      }),
    ),
  );

  await screen.findByText("leased.example.com");
  await waitFor(() =>
    expect(
      within(rowFor("registered.example.com")).getByText("Kitchen display"),
    ).toBeInTheDocument(),
  );
  expect(
    within(rowFor("registered.example.com")).queryByText("esp32-7f2a"),
  ).not.toBeInTheDocument();
  expect(within(rowFor("leased.example.com")).getByText("attic-pi")).toBeInTheDocument();
});

test("a client with an empty name leaves the hostname unknown, not blank", async () => {
  server.use(
    http.get("/api/v1/clients", () =>
      HttpResponse.json([{ id: 7, name: "", matcher: "192.168.1.42", group_id: 1 }]),
    ),
  );

  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() =>
    source.emit(entry({ q_name: "nameless.example.com", client_id: 7, client_ip: "192.168.1.42" })),
  );

  await screen.findByText("nameless.example.com");
  expect(within(rowFor("nameless.example.com")).getByText("—")).toBeInTheDocument();
});

test("a row with no question name says so and offers no rule to write", async () => {
  const user = userEvent.setup();
  let posted = false;
  server.use(
    http.post("/api/v1/groups/:id/rules", () => {
      posted = true;
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
  );

  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry({ q_name: "", decision: "error", r_code: "SERVFAIL" })));

  const cell = await screen.findByRole("button", { name: /why was an unnamed query/i });
  expect(cell).toHaveTextContent("—");

  await user.click(cell);
  const action = within(inspector()).getByRole("button", { name: /block domain/i });
  expect(action).toBeDisabled();
  await user.click(action);
  expect(posted).toBe(false);
});

// duration_ms is time.Duration.Milliseconds() — truncated whole milliseconds — so a
// sub-millisecond cache hit is logged as 0.
test("a sub-millisecond query renders as <1, not 0", async () => {
  const user = userEvent.setup();
  renderQueryLog();

  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry({ q_name: "fast.example.com", duration_ms: 0 })));

  const row = (await screen.findByText("fast.example.com")).closest("tr")!;
  expect(within(row).getByText("<1")).toBeInTheDocument();
  expect(within(row).queryByText("0")).not.toBeInTheDocument();

  await selectRow(user, "fast.example.com");
  expect(within(inspector()).getByText(/A · NOERROR · <1 ms/)).toBeInTheDocument();
});

test("the selected row is marked, and clearing the selection unmarks it", async () => {
  const user = userEvent.setup();
  renderQueryLog();

  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry({ q_name: "picked.example.com" })));

  const row = () =>
    screen.getByRole("button", { name: /why was picked\.example\.com/i }).closest("tr")!;
  await waitFor(() => expect(row()).toBeInTheDocument());
  expect(row().querySelector("[data-selected]")).toBeNull();

  await selectRow(user, "picked\\.example\\.com");
  // The marker is one element doing two jobs: the 2px leading edge, and the
  // hook `has-data-selected:bg-card` on the row tints itself from.
  await waitFor(() => expect(row().querySelector("[data-selected]")).not.toBeNull());
  expect(row().className).toContain("has-data-selected:bg-card");

  await user.click(within(inspector()).getByRole("button", { name: /clear the selected row/i }));
  await waitFor(() => expect(row().querySelector("[data-selected]")).toBeNull());
});

test("the table is virtualized: rows far past the scroll window aren't mounted until scrolled into view", async () => {
  const many = Array.from({ length: 50 }, (_, i) =>
    entry({ id: i + 1, q_name: `host-${i}.example.com`, q_type: "AAAA" }),
  );
  server.use(
    http.get("/api/v1/queries", ({ request }) => {
      const url = new URL(request.url);
      return HttpResponse.json(url.searchParams.get("type") === "AAAA" ? many : []);
    }),
  );

  renderQueryLog();
  await firstSource();
  filterByType();

  expect(await screen.findByText("host-0.example.com")).toBeInTheDocument();
  expect(screen.queryByText("host-49.example.com")).not.toBeInTheDocument();

  const viewport = document.querySelector('[data-slot="scroll-area-viewport"]');
  if (!viewport) throw new Error("scroll viewport not found");
  fireEvent.scroll(viewport, { target: { scrollTop: 5000 } });

  await waitFor(() => expect(screen.getByText("host-49.example.com")).toBeInTheDocument());
});

// --- the bounded scroll box --------------------------------------------------

// This one is a class-name assertion on purpose, and it is the only kind available:
// the bug it guards is pure layout, and jsdom computes none.
test("the rows scroll inside a bounded box rather than growing the box to fit them", async () => {
  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry({ q_name: "bounded.example.com" })));
  await screen.findByText("bounded.example.com");

  // The container rnui renders as a plain block div has to be made to take
  // the height its parent chain resolves...
  const container = document.querySelector('[data-slot="data-grid"]');
  expect(container).not.toBeNull();
  expect(container!.className).toContain("flex-1");
  expect(container!.className).toContain("min-h-0");

  const root = document.querySelector('[data-slot="data-grid-scroll-area"]');
  expect(root).not.toBeNull();
  expect(root!.className).toContain("h-full");

  const bounding = root!.parentElement!.parentElement!;
  expect(bounding.className).toContain("flex");
  expect(bounding.className).toContain("min-h-0");
  expect(bounding.className).toContain("flex-1");
});

// The runaway's second half.
test("asking for more repeatedly while a page is in flight fetches it once", async () => {
  const urls: string[] = [];
  server.use(pagedHandler((offset) => (offset === 0 ? page(0, 100) : page(100, 12)), urls));

  renderQueryLog();
  await firstSource();
  filterByType();
  expect(await screen.findByText("hit-0.example.com")).toBeInTheDocument();

  const older = screen.getByRole("button", { name: /older/i });
  // Synchronously, in one tick — exactly the window react-query's own flags
  // cannot close, because none of them have re-rendered yet.
  for (let i = 0; i < 6; i += 1) fireEvent.click(older);

  await waitFor(() => expect(urls.some((u) => u.includes("offset=100"))).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(urls.filter((u) => u.includes("offset=100"))).toHaveLength(1);
  // And it stops at the end of the results rather than asking past them.
  expect(urls.some((u) => u.includes("offset=112"))).toBe(false);
});

test("no further pages are requested once the results are exhausted", async () => {
  const urls: string[] = [];
  // A short first page is the end of the results straight away.
  server.use(pagedHandler(() => page(0, 12), urls));

  renderQueryLog();
  await firstSource();
  filterByType();
  expect(await screen.findByText("hit-0.example.com")).toBeInTheDocument();
  expect(await screen.findByText(/all matching queries loaded/i)).toBeInTheDocument();

  const viewport = document.querySelector('[data-slot="scroll-area-viewport"]');
  if (!viewport) throw new Error("scroll viewport not found");
  for (const top of [500, 1_000, 2_000, 4_000]) {
    fireEvent.scroll(viewport, { target: { scrollTop: top } });
  }
  await new Promise((resolve) => setTimeout(resolve, 300));

  expect(urls.filter((u) => u.includes("type=AAAA"))).toHaveLength(1);
});

// --- filters -----------------------------------------------------------------

test("typing a domain substring searches on q and renders the matches", async () => {
  const urls: string[] = [];
  server.use(
    http.get("/api/v1/queries", ({ request }) => {
      urls.push(request.url);
      const url = new URL(request.url);
      if (url.searchParams.get("q") === "ads") {
        return HttpResponse.json([entry({ id: 9, q_name: "ads.example", decision: "blocked" })]);
      }
      return HttpResponse.json([]);
    }),
  );

  renderQueryLog();
  await firstSource();
  await searchDomains("ads");

  await waitFor(() => expect(urls.at(-1)).toContain("q=ads"));
  expect(await screen.findByText("ads.example")).toBeInTheDocument();
});

test("the search box says what the server actually does with % and _", async () => {
  renderQueryLog();
  await firstSource();

  const box = screen.getByRole("textbox", { name: /search domains/i });
  expect(box).toHaveAttribute("placeholder", "search q_name…");
  const hint = screen.getByText(/% and _ are ignored/i);
  expect(box).toHaveAttribute("aria-describedby", hint.id);
  expect(hint).toHaveTextContent("substring of q_name — % and _ are ignored");
});

test("the decision filter offers the six decisions the resolver writes, and never 'allowed'", async () => {
  renderQueryLog();
  await firstSource();

  const select = screen.getByRole("combobox", { name: /decision/i });
  expect(
    within(select)
      .getAllByRole("option")
      .map((o) => o.textContent),
  ).toEqual(["All decisions", "blocked", "forwarded", "cached", "stale", "authoritative", "error"]);
});

test("picking a decision calls GET /queries?decision=… and renders the results", async () => {
  const user = userEvent.setup();
  const urls: string[] = [];
  server.use(
    http.get("/api/v1/queries", ({ request }) => {
      urls.push(request.url);
      const url = new URL(request.url);
      if (url.searchParams.get("decision") === "blocked") {
        return HttpResponse.json([
          entry({ id: 9, q_name: "blocked-domain.example", decision: "blocked", rule_id: 5 }),
        ]);
      }
      return HttpResponse.json([]);
    }),
  );

  renderQueryLog();
  await firstSource();

  await user.selectOptions(screen.getByRole("combobox", { name: /decision/i }), "blocked");

  await waitFor(() => expect(urls.at(-1) ?? "").toContain("decision=blocked"));
  expect(await screen.findByText("blocked-domain.example")).toBeInTheDocument();
});

test("the type filter offers the record types the resolver answers in bulk", async () => {
  const urls: string[] = [];
  server.use(
    http.get("/api/v1/queries", ({ request }) => {
      urls.push(request.url);
      const url = new URL(request.url);
      return HttpResponse.json(
        url.searchParams.get("type") === "HTTPS"
          ? [entry({ id: 3, q_name: "svc.example", q_type: "HTTPS" })]
          : [],
      );
    }),
  );

  renderQueryLog();
  await firstSource();

  const select = screen.getByRole("combobox", { name: /type/i });
  expect(
    within(select)
      .getAllByRole("option")
      .map((o) => o.textContent),
  ).toEqual(["All types", "A", "AAAA", "HTTPS", "PTR", "TXT"]);

  selectFilter(/type/i, "HTTPS");
  await waitFor(() => expect(urls.at(-1) ?? "").toContain("type=HTTPS"));
  expect(await screen.findByText("svc.example")).toBeInTheDocument();
});

test("the client filter lists exact-IP clients as '<ip> <name>' and filters on the IP", async () => {
  const urls: string[] = [];
  server.use(
    http.get("/api/v1/clients", () =>
      HttpResponse.json([
        { id: 7, name: "kids-ipad", matcher: "192.168.1.42", group_id: 1 },
        { id: 8, name: "iot-vlan", matcher: "192.168.30.0/24", group_id: 1 },
      ]),
    ),
    http.get("/api/v1/queries", ({ request }) => {
      urls.push(request.url);
      const url = new URL(request.url);
      return HttpResponse.json(
        url.searchParams.get("client") === "192.168.1.42"
          ? [entry({ id: 4, q_name: "tablet.example", client_id: 7 })]
          : [],
      );
    }),
  );

  renderQueryLog();
  await firstSource();

  const select = screen.getByRole("combobox", { name: /client/i });
  await waitFor(() =>
    expect(
      within(select)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["Any client IP", "192.168.1.42 kids-ipad"]),
  );

  selectFilter(/client/i, "192.168.1.42");
  await waitFor(() => expect(urls.at(-1) ?? "").toContain("client=192.168.1.42"));
  expect(await screen.findByText("tablet.example")).toBeInTheDocument();
});

test("the client filter is closed and says why when client IPs are masked", async () => {
  server.use(
    http.get("/api/v1/settings", () => HttpResponse.json({ "qlog.privacy": "anon" })),
    http.get("/api/v1/clients", () =>
      HttpResponse.json([{ id: 7, name: "kids-ipad", matcher: "192.168.1.42", group_id: 1 }]),
    ),
  );

  renderQueryLog();
  await firstSource();

  const select = screen.getByRole("combobox", { name: /client/i });
  await waitFor(() => expect(select).toBeDisabled());
  expect(
    within(select)
      .getAllByRole("option")
      .map((o) => o.textContent),
  ).toEqual(["Client IPs masked"]);
});

test("the client filter stays open on the default privacy setting", async () => {
  server.use(
    http.get("/api/v1/settings", () => HttpResponse.json({ "qlog.privacy": "full" })),
    http.get("/api/v1/clients", () =>
      HttpResponse.json([{ id: 7, name: "kids-ipad", matcher: "192.168.1.42", group_id: 1 }]),
    ),
  );

  renderQueryLog();
  await firstSource();

  const select = screen.getByRole("combobox", { name: /client/i });
  await waitFor(() =>
    expect(
      within(select)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["Any client IP", "192.168.1.42 kids-ipad"]),
  );
  expect(select).toBeEnabled();
});

// --- the time range ----------------------------------------------------------

/** Local-midnight bounds of a day, the way the page computes them. */
function dayRange(year: number, monthIndex: number, day: number): [number, number] {
  return [
    new Date(year, monthIndex, day).getTime(),
    new Date(year, monthIndex, day + 1).getTime() - 1,
  ];
}

/** Open the range popover and hand back its date box — typeable, and ISO,
 * because `03/04` names two different days depending on where you are. */
async function openTimeRange(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: /time range/i }));
  const input = await screen.findByPlaceholderText(/select date/i);
  expect(input).not.toHaveAttribute("readonly");
  return input;
}

// `from`/`to` are inclusive unix-millisecond bounds applied only when > 0
// (internal/store/search.go).
test("picking a day filters on that whole day and switches the page to paged mode", async () => {
  const user = userEvent.setup();
  const urls: string[] = [];
  server.use(
    http.get("/api/v1/queries", ({ request }) => {
      urls.push(request.url);
      return HttpResponse.json([entry({ id: 5, q_name: "dated.example" })]);
    }),
  );

  renderQueryLog();
  await firstSource();

  const input = await openTimeRange(user);
  fireEvent.change(input, { target: { value: "2026-03-15" } });

  const [start, end] = dayRange(2026, 2, 15);
  await waitFor(() => expect(urls.at(-1) ?? "").toContain(`from=${start}`));
  expect(urls.at(-1)).toContain(`to=${end}`);
  await waitFor(() => expect(getLiveTailStatus().filtered).toBe(true));
});

// "after the 15th" is an open-ended bound. Sending a `to` as well would turn
// it into "on the 15th" — the operator would be decoration.
test("the 'after' operator sends only a lower bound", async () => {
  const user = userEvent.setup();
  const urls: string[] = [];
  server.use(
    http.get("/api/v1/queries", ({ request }) => {
      urls.push(request.url);
      return HttpResponse.json([]);
    }),
  );

  renderQueryLog();
  await firstSource();

  const input = await openTimeRange(user);
  await user.click(screen.getByRole("tab", { name: "after" }));
  fireEvent.change(input, { target: { value: "2026-03-15" } });

  const [start] = dayRange(2026, 2, 15);
  await waitFor(() => expect(urls.at(-1) ?? "").toContain(`from=${start}`));
  expect(urls.at(-1)).not.toContain("to=");
});

/** Run a body with the process in a known zone, so millisecond bounds can be
 * asserted as literals. Node re-reads process.env.TZ per Date construction,
 * and every Date in this page's range arithmetic is built after this runs. */
async function inTimeZone(tz: string, body: () => Promise<void>) {
  const original = process.env.TZ;
  process.env.TZ = tz;
  try {
    await body();
  } finally {
    process.env.TZ = original;
  }
}

/** The `from`/`to` of the most recent search that actually carried a range. */
function lastRange(urls: string[]): URLSearchParams | null {
  const url = urls.filter((u) => u.includes("from=") || u.includes("to=")).at(-1);
  return url === undefined ? null : new URL(url).searchParams;
}

function collectQueryUrls(urls: string[], rows: QueryEntry[] = []) {
  server.use(
    http.get("/api/v1/queries", ({ request }) => {
      urls.push(request.url);
      return HttpResponse.json(rows);
    }),
  );
}

// The exact arithmetic, pinned to the millisecond in a named zone — a day is local
// midnight to local 23:59:59.999, and `from`/`to` are inclusive
// (internal/store/search.go applies `at >= from AND at <= to`).
test("a picked day is exactly local midnight to the last millisecond of that day", async () => {
  await inTimeZone("Asia/Kolkata", async () => {
    const user = userEvent.setup();
    const urls: string[] = [];
    collectQueryUrls(urls);

    renderQueryLog();
    await firstSource();
    const input = await openTimeRange(user);
    fireEvent.change(input, { target: { value: "2026-03-15" } });

    await waitFor(() => expect(lastRange(urls)).not.toBeNull());
    const params = lastRange(urls)!;
    // 2026-03-15T00:00:00.000+05:30 and 2026-03-15T23:59:59.999+05:30.
    expect(params.get("from")).toBe("1773513000000");
    expect(params.get("to")).toBe("1773599399999");
    // Inclusive bounds over exactly one day, with no millisecond of the day
    // outside them and no millisecond of the next day inside them.
    expect(Number(params.get("to")) - Number(params.get("from")) + 1).toBe(86_400_000);
    expect(new Date(Number(params.get("from"))).getDate()).toBe(15);
    expect(new Date(Number(params.get("to"))).getDate()).toBe(15);
    expect(new Date(Number(params.get("to")) + 1).getDate()).toBe(16);
  });
});

test("the day bounds follow the browser's own zone, not UTC", async () => {
  await inTimeZone("America/New_York", async () => {
    const user = userEvent.setup();
    const urls: string[] = [];
    collectQueryUrls(urls);

    renderQueryLog();
    await firstSource();
    const input = await openTimeRange(user);
    fireEvent.change(input, { target: { value: "2026-03-15" } });

    await waitFor(() => expect(lastRange(urls)).not.toBeNull());
    const params = lastRange(urls)!;
    // 2026-03-15T00:00:00.000-04:00 — four hours later than IST's answer is
    // early, and nine and a half hours from it in total.
    expect(params.get("from")).toBe("1773547200000");
    expect(params.get("to")).toBe("1773633599999");
    expect(Number(params.get("to")) - Number(params.get("from")) + 1).toBe(86_400_000);
  });
});

// "before Tuesday" is an open-ended lower bound, the mirror of the `after` case
// above.
test("the 'before' operator sends only an upper bound", async () => {
  const user = userEvent.setup();
  const urls: string[] = [];
  collectQueryUrls(urls);

  renderQueryLog();
  await firstSource();

  const input = await openTimeRange(user);
  await user.click(screen.getByRole("tab", { name: "before" }));
  fireEvent.change(input, { target: { value: "2026-03-15" } });

  const [, end] = dayRange(2026, 2, 15);
  await waitFor(() => expect(lastRange(urls)?.get("to")).toBe(String(end)));
  expect(lastRange(urls)?.has("from")).toBe(false);
});

// `between` is emitted mid-selection too, with only the first end picked.
test("a half-finished 'between' is an open-ended range, not the previous one", async () => {
  const user = userEvent.setup();
  const urls: string[] = [];
  collectQueryUrls(urls);

  renderQueryLog();
  await firstSource();

  const input = await openTimeRange(user);
  // Pick a whole day first, so there is a `to` in the page's state to leak.
  fireEvent.change(input, { target: { value: "2026-03-20" } });
  const [, march20End] = dayRange(2026, 2, 20);
  await waitFor(() => expect(lastRange(urls)?.get("to")).toBe(String(march20End)));

  await user.click(screen.getByRole("tab", { name: "between" }));
  urls.length = 0;
  fireEvent.change(screen.getByPlaceholderText(/select date/i), {
    target: { value: "2026-03-15" },
  });

  const [start] = dayRange(2026, 2, 15);
  await waitFor(() => expect(lastRange(urls)?.get("from")).toBe(String(start)));
  expect(lastRange(urls)?.has("to")).toBe(false);
});

// The defect behind "if I select the time filter, I see only few rows". rnui's
// useDateSelector calls clearSelection() from setFilterType, so changing the
// operator tells this page "nothing is picked".
test("changing the operator releases the bounds instead of applying them invisibly", async () => {
  const user = userEvent.setup();
  const urls: string[] = [];
  collectQueryUrls(urls, [entry({ id: 5, q_name: "dated.example" })]);

  renderQueryLog();
  await firstSource();

  const input = await openTimeRange(user);
  fireEvent.change(input, { target: { value: "2026-03-15" } });

  const [, end] = dayRange(2026, 2, 15);
  await waitFor(() => expect(lastRange(urls)?.get("to")).toBe(String(end)));
  await waitFor(() => expect(getLiveTailStatus().filtered).toBe(true));

  await user.click(screen.getByRole("tab", { name: "after" }));

  // Nothing is picked any more, so nothing is filtered — the page is back on
  // the live tail rather than quietly still showing one day.
  await waitFor(() => expect(getLiveTailStatus().filtered).toBe(false));
  expect(screen.queryByRole("button", { name: /is 2026-03-15/i })).not.toBeInTheDocument();

  urls.length = 0;
  fireEvent.change(screen.getByPlaceholderText(/select date/i), {
    target: { value: "2026-03-16" },
  });

  const [afterStart] = dayRange(2026, 2, 16);
  await waitFor(() => expect(lastRange(urls)?.get("from")).toBe(String(afterStart)));
  expect(lastRange(urls)?.has("to")).toBe(false);
});

test("the period and year choices stay inside what retention can actually hold", async () => {
  const user = userEvent.setup();
  renderQueryLog();
  await firstSource();

  await openTimeRange(user);
  const periods = screen
    .getAllByRole("tab")
    .map((t) => t.textContent)
    .filter((t) => t !== null);
  expect(periods).toContain("Day");
  expect(periods).toContain("Month");
  expect(periods).not.toContain("Quarter");
  expect(periods).not.toContain("Half-year");
  expect(periods).not.toContain("Year");
});

test("clearing filters returns to the live tail and forgets the picked range", async () => {
  const user = userEvent.setup();
  server.use(
    // Only the *filtered* search answers with the paged row.
    http.get("/api/v1/queries", ({ request }) => {
      const url = new URL(request.url);
      return HttpResponse.json(
        url.searchParams.has("from") ? [entry({ id: 99, q_name: "paged-result.example.com" })] : [],
      );
    }),
  );

  renderQueryLog();
  await firstSource();
  expect(FakeEventSource.instances).toHaveLength(1);

  const input = await openTimeRange(user);
  fireEvent.change(input, { target: { value: "2026-03-15" } });
  expect(await screen.findByText("paged-result.example.com")).toBeInTheDocument();
  await waitFor(() => expect(getLiveTailStatus().filtered).toBe(true));
  // The trigger says what it's filtering on, operator included.
  expect(screen.getByRole("button", { name: /is 2026-03-15/i })).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: /clear filters/i }));

  // A cleared range must not be left showing on the trigger — the picker
  // keeps its own selection, so it is remounted rather than trusted.
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: /is 2026-03-15/i })).not.toBeInTheDocument(),
  );
  expect(screen.getByRole("button", { name: /time range/i })).toBeInTheDocument();

  await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2));
  expect(screen.queryByText("paged-result.example.com")).not.toBeInTheDocument();
  await waitFor(() => expect(getLiveTailStatus().filtered).toBe(false));

  const resumed = FakeEventSource.instances[1]!;
  act(() => resumed.emitOpen());
  act(() => resumed.emit(entry({ q_name: "resumed-live.example.com" })));

  expect(await screen.findByText("resumed-live.example.com")).toBeInTheDocument();
});

// --- paging ------------------------------------------------------------------

function pagedHandler(pageFor: (offset: number) => QueryEntry[], urls: string[]) {
  return http.get("/api/v1/queries", ({ request }) => {
    const url = new URL(request.url);
    urls.push(request.url);
    if (url.searchParams.get("type") !== "AAAA") return HttpResponse.json([]);
    return HttpResponse.json(pageFor(Number(url.searchParams.get("offset") ?? 0)));
  });
}

function page(start: number, count: number): QueryEntry[] {
  return Array.from({ length: count }, (_, i) =>
    entry({ id: start + i, q_name: `hit-${start + i}.example.com`, q_type: "AAAA" }),
  );
}

test("filtered results page past the first 100 matches instead of stopping there", async () => {
  const urls: string[] = [];
  // A full first page (== limit) means "there may be more"; the short second
  // page is the end of the results.
  server.use(pagedHandler((offset) => (offset === 0 ? page(0, 100) : page(100, 12)), urls));

  renderQueryLog();
  await firstSource();
  filterByType();

  expect(await screen.findByText("hit-0.example.com")).toBeInTheDocument();
  // A full first page must not be presented as the whole result set.
  expect(screen.queryByText(/all matching queries loaded/i)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: /older/i })).toBeEnabled();

  const viewport = document.querySelector('[data-slot="scroll-area-viewport"]');
  if (!viewport) throw new Error("scroll viewport not found");
  fireEvent.scroll(viewport, { target: { scrollTop: 4_000 } });

  await waitFor(() => expect(urls.some((u) => u.includes("offset=100"))).toBe(true));
  expect(await screen.findByText(/all matching queries loaded/i)).toBeInTheDocument();
});

test("the footer's OLDER button fetches the next page and the footer states the real offset", async () => {
  const urls: string[] = [];
  server.use(pagedHandler((offset) => (offset === 0 ? page(0, 100) : page(100, 12)), urls));

  renderQueryLog();
  await firstSource();
  filterByType();

  expect(await screen.findByText("hit-0.example.com")).toBeInTheDocument();
  expect(screen.getByText(/100 rows · limit 100 · offset 0/i)).toBeInTheDocument();
  // The endpoint orders by id, and id order is the logger's batched flush
  // order — close enough to look like `at`, wrong often enough to say so.
  expect(screen.getByText(/ordered by id, not by at/i)).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: /older/i }));

  await waitFor(() => expect(urls.some((u) => u.includes("offset=100"))).toBe(true));
  await waitFor(() =>
    expect(screen.getByText(/112 rows · limit 100 · offset 100/i)).toBeInTheDocument(),
  );
  expect(screen.getByRole("button", { name: /older/i })).toBeDisabled();
});

test("the footer describes the live tail rather than a page while streaming", async () => {
  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry({ q_name: "one.example.com" })));

  await screen.findByText("one.example.com");
  expect(screen.getByText(/1 rows · live tail · 500 row buffer/i)).toBeInTheDocument();
  // Stream order is not id order — live rows have no id at all yet.
  expect(screen.queryByText(/ordered by id/i)).not.toBeInTheDocument();
});

test("rows re-returned by an offset shift render once, not twice", async () => {
  const urls: string[] = [];
  // Page 1: ids 0-99.
  server.use(pagedHandler((offset) => (offset === 0 ? page(0, 100) : page(95, 12)), urls));

  renderQueryLog();
  await firstSource();
  filterByType();

  expect(await screen.findByText("hit-0.example.com")).toBeInTheDocument();

  const viewport = document.querySelector('[data-slot="scroll-area-viewport"]');
  if (!viewport) throw new Error("scroll viewport not found");
  fireEvent.scroll(viewport, { target: { scrollTop: 4_000 } });
  await waitFor(() => expect(urls.some((u) => u.includes("offset=100"))).toBe(true));

  // Bring the page boundary into the virtualizer's window and count the
  // overlapping ids: each must be mounted exactly once.
  fireEvent.scroll(viewport, { target: { scrollTop: 2_650 } });
  await waitFor(() => expect(screen.getAllByText("hit-99.example.com")).toHaveLength(1));
  expect(screen.getAllByText("hit-95.example.com")).toHaveLength(1);
  // The rows that were genuinely new in page 2 are still there — deduping
  // must not drop them along with the overlap.
  fireEvent.scroll(viewport, { target: { scrollTop: 2_900 } });
  expect(await screen.findByText("hit-106.example.com")).toBeInTheDocument();
});

// query-core flips `status` to "error" on a failed *background* refetch even though
// `data` is intact.
test("a failed next-page fetch keeps the rows already in hand and says they may be stale", async () => {
  const user = userEvent.setup();
  let failNextPage = true;
  server.use(
    http.get("/api/v1/queries", ({ request }) => {
      const url = new URL(request.url);
      if (url.searchParams.get("type") !== "AAAA") return HttpResponse.json([]);
      // A full first page, so there is a second one to ask for — and asking
      // for it is what fails.
      if (Number(url.searchParams.get("offset") ?? 0) === 0) return HttpResponse.json(page(0, 100));
      if (failNextPage) return HttpResponse.json({ error: "boom" }, { status: 500 });
      return HttpResponse.json(page(100, 4));
    }),
  );

  renderQueryLog();
  await firstSource();
  filterByType();
  expect(await screen.findByText("hit-0.example.com")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: /older/i }));

  // `retry: 1` (lib/query-client.ts) means the failure only lands after the
  // retry's own backoff, so this waits past the default 1s.
  expect(
    await screen.findByText(/couldn't refresh the query log/i, undefined, { timeout: 5000 }),
  ).toBeInTheDocument();
  // The whole point of the banner is that the rows underneath it stay.
  expect(screen.getByText("hit-0.example.com")).toBeInTheDocument();

  failNextPage = false;
  await user.click(screen.getByRole("button", { name: /try again/i }));
  await waitFor(() =>
    expect(screen.queryByText(/couldn't refresh the query log/i)).not.toBeInTheDocument(),
  );
});

// --- the inspector -----------------------------------------------------------

test("selecting a row explains the decision and shows the raw record", async () => {
  const user = userEvent.setup();
  server.use(
    http.get("/api/v1/groups/:id/rules", () =>
      HttpResponse.json([
        { id: 5, group_id: 1, action: "block", pattern: "ads.example", is_regex: false },
      ]),
    ),
  );

  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() =>
    source.emit(
      entry({
        q_name: "ads.example",
        decision: "blocked",
        rule_id: 5,
        upstream: "",
        duration_ms: 0,
      }),
    ),
  );

  await screen.findByText("ads.example");
  await selectRow(user, "ads.example");

  const rail = inspector();
  // The decision is a chip beside the one-line summary, not a word in a tint
  // — the rail shows one row at a time, so it can afford the weight.
  const chip = rail.querySelector('[data-slot="badge"]');
  expect(chip).toHaveTextContent("blocked");
  expect(within(rail).getByText(/A · NOERROR · <1 ms/)).toBeInTheDocument();

  // The alert names *which* rule, in which group — "rule #5" alone says
  // nothing, because rules are per-group (see groupForEntry).
  const alert = within(rail).getByRole("alert");
  expect(alert).toHaveTextContent("Matched rule #5 in group default");
  await waitFor(() => expect(within(alert).getByText(/matched a block rule for/i)).toBeVisible());
  expect(within(alert).getByText("ads.example", { selector: "code" })).toBeInTheDocument();

  // The raw row is the contract, annotated where its zero values mean
  // something other than "missing".
  const listId = within(rail).getByText("list_id").nextElementSibling!;
  expect(listId).toHaveTextContent("0 not attributed");
  const upstream = within(rail).getByText("upstream").nextElementSibling!;
  expect(upstream).toHaveTextContent("— never left the box");
  const duration = within(rail).getByText("duration_ms").nextElementSibling!;
  expect(duration).toHaveTextContent("0 under 1 ms, truncated");
  // rule_id 5 matched, so it carries no "nothing matched" annotation.
  expect(within(rail).getByText("rule_id").nextElementSibling).toHaveTextContent(/^5$/);
});

// The rules query exists to explain a *selected* row, and which group's rules to ask
// for is a property of that row.
test("no ruleset is fetched until a row is selected", async () => {
  const asked: string[] = [];
  server.use(
    http.get("/api/v1/groups/:id/rules", ({ request }) => {
      asked.push(request.url);
      return HttpResponse.json([]);
    }),
  );

  const { queryClient } = renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry({ q_name: "quiet.example" })));
  await screen.findByText("quiet.example");
  // Let every query the page did start settle, so "nothing asked" can't
  // merely mean "the request hasn't gone out yet".
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));

  expect(asked).toEqual([]);

  const user = userEvent.setup();
  await selectRow(user, "quiet.example");
  await waitFor(() => expect(asked).toHaveLength(1));
});

test("a rule that no longer exists is reported as such, not silently omitted", async () => {
  const user = userEvent.setup();
  server.use(http.get("/api/v1/groups/:id/rules", () => HttpResponse.json([])));

  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry({ q_name: "orphaned.example", decision: "blocked", rule_id: 42 })));

  await screen.findByText("orphaned.example");
  await selectRow(user, "orphaned.example");

  const alert = within(inspector()).getByRole("alert");
  await waitFor(() =>
    expect(alert).toHaveTextContent(
      /Matched rule #42, which isn't available right now \(it may have been deleted\)\./i,
    ),
  );
});

test("the inspector resolves rules from the row's own group, not group 1", async () => {
  const user = userEvent.setup();
  const ruleRequests: string[] = [];
  server.use(
    http.get("/api/v1/groups", () =>
      HttpResponse.json([
        { id: 1, name: "default", enabled: true },
        { id: 3, name: "kids", enabled: true },
      ]),
    ),
    http.get("/api/v1/clients", () =>
      HttpResponse.json([{ id: 7, name: "Kids tablet", matcher: "192.168.1.40", group_id: 3 }]),
    ),
    http.get("/api/v1/groups/:id/rules", ({ params }) => {
      ruleRequests.push(String(params.id));
      return HttpResponse.json(
        params.id === "3"
          ? [{ id: 5, group_id: 3, action: "block", pattern: "ads.kids.example", is_regex: false }]
          : [],
      );
    }),
  );

  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() =>
    source.emit(
      entry({ client_id: 7, q_name: "ads.kids.example", decision: "blocked", rule_id: 5 }),
    ),
  );

  await screen.findByText("ads.kids.example");
  await selectRow(user, "ads.kids.example");

  // Resolved out of group 3 — group 1's rules would have rendered the
  // "isn't available right now" fallback for every non-default group.
  const alert = within(inspector()).getByRole("alert");
  await waitFor(() =>
    expect(within(alert).getByText(/matched a block rule for/i)).toBeInTheDocument(),
  );
  expect(alert).toHaveTextContent("Matched rule #5 in group kids");
  expect(ruleRequests).toContain("3");
});

test("picking another row replaces what the inspector shows", async () => {
  const user = userEvent.setup();
  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry({ q_name: "first.example.com" })));
  act(() => source.emit(entry({ q_name: "second.example.com", decision: "blocked" })));

  await screen.findByText("second.example.com");
  await selectRow(user, "first.example.com");
  await waitFor(() =>
    expect(within(inspector()).getByText("first.example.com")).toBeInTheDocument(),
  );

  await selectRow(user, "second.example.com");
  await waitFor(() =>
    expect(within(inspector()).getByText("second.example.com")).toBeInTheDocument(),
  );
  expect(within(inspector()).queryByText("first.example.com")).not.toBeInTheDocument();
});

test("the primary action blocks a resolved row and writes into that row's client group", async () => {
  const user = userEvent.setup();
  const posted: { groupId: string; body: unknown }[] = [];
  server.use(
    http.get("/api/v1/clients", () =>
      HttpResponse.json([{ id: 7, name: "Kids tablet", matcher: "192.168.1.40", group_id: 3 }]),
    ),
    http.post("/api/v1/groups/:id/rules", async ({ params, request }) => {
      posted.push({ groupId: String(params.id), body: await request.json() });
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
  );
  const successSpy = vi.spyOn(toast, "success");

  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry({ client_id: 7, q_name: "ads.kids.example" })));

  await screen.findByText("ads.kids.example");
  await selectRow(user, "ads.kids.example");

  const block = await within(inspector()).findByRole("button", { name: /block domain/i });
  await waitFor(() => expect(block).toBeEnabled());
  await user.click(block);

  await waitFor(() => expect(posted).toHaveLength(1));
  expect(posted[0]).toEqual({
    groupId: "3",
    body: { action: "block", pattern: "ads.kids.example" },
  });
  expect(successSpy).toHaveBeenCalledWith("Blocked ads.kids.example");
  expect(await within(inspector()).findByText("Blocked")).toBeInTheDocument();
});

test("the primary action offers an allow for a blocked row", async () => {
  const user = userEvent.setup();
  let body: unknown;
  server.use(
    http.post("/api/v1/groups/1/rules", async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ id: 2 }, { status: 201 });
    }),
  );
  const successSpy = vi.spyOn(toast, "success");

  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry({ q_name: "false-positive.example", decision: "blocked" })));

  await screen.findByText("false-positive.example");
  await selectRow(user, "false-positive.example");

  const allow = await within(inspector()).findByRole("button", { name: /allow domain/i });
  await waitFor(() => expect(allow).toBeEnabled());
  await user.click(allow);

  await waitFor(() => expect(body).toEqual({ action: "allow", pattern: "false-positive.example" }));
  expect(successSpy).toHaveBeenCalledWith("Allowed false-positive.example");
});

test("a failed rule write shows an error toast and leaves the action usable", async () => {
  const user = userEvent.setup();
  server.use(
    http.post("/api/v1/groups/:id/rules", () =>
      HttpResponse.json({ error: "boom" }, { status: 500 }),
    ),
  );
  const errorSpy = vi.spyOn(toast, "error");

  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry({ q_name: "fails.example.com" })));

  await screen.findByText("fails.example.com");
  await selectRow(user, "fails.example.com");

  const block = await within(inspector()).findByRole("button", { name: /block domain/i });
  await waitFor(() => expect(block).toBeEnabled());
  await user.click(block);

  await waitFor(() => expect(errorSpy).toHaveBeenCalledWith("Couldn't block fails.example.com"));
  expect(within(inspector()).getByRole("button", { name: /block domain/i })).toBeEnabled();
});

test("a row whose client can't be resolved refuses the action instead of faking success", async () => {
  const user = userEvent.setup();
  const posted: string[] = [];
  server.use(
    http.post("/api/v1/groups/:id/rules", ({ params }) => {
      posted.push(String(params.id));
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
  );
  const errorSpy = vi.spyOn(toast, "error");
  const successSpy = vi.spyOn(toast, "success");

  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  // client_id 999 belongs to no client this instance knows about (deleted
  // since the query was logged) — there is no group to write a rule into.
  act(() => source.emit(entry({ client_id: 999, q_name: "orphan.example" })));

  await screen.findByText("orphan.example");
  await selectRow(user, "orphan.example");

  const block = await within(inspector()).findByRole("button", { name: /block domain/i });
  await waitFor(() => expect(block).toBeEnabled());
  await user.click(block);

  await waitFor(() =>
    expect(errorSpy).toHaveBeenCalledWith(
      "Couldn't block orphan.example — this client's group is unknown",
    ),
  );
  expect(posted).toHaveLength(0);
  expect(successSpy).not.toHaveBeenCalled();
});

// groupForEntry answers null both for a client this instance no longer knows about
// *and* for a /clients request that hasn't landed.
test("the quick rule is held closed while the client list is unavailable", async () => {
  const posted: string[] = [];
  server.use(
    http.get("/api/v1/clients", () => HttpResponse.json({ error: "boom" }, { status: 500 })),
    http.post("/api/v1/groups/:id/rules", ({ params }) => {
      posted.push(String(params.id));
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
  );
  const errorSpy = vi.spyOn(toast, "error");
  const user = userEvent.setup();

  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry({ client_id: 7, q_name: "pending.example" })));

  await screen.findByText("pending.example");
  await selectRow(user, "pending.example");

  const block = await within(inspector()).findByRole("button", { name: /block domain/i });
  expect(block).toBeDisabled();
  // Pending and errored both hold it closed; the reason has to distinguish
  // them, so wait for the request to actually give up before asserting.
  await waitFor(
    () =>
      expect(block).toHaveAttribute(
        "title",
        "Couldn't load clients — reload to write rules from here",
      ),
    { timeout: 5000 },
  );

  fireEvent.click(block);
  expect(posted).toHaveLength(0);
  expect(errorSpy).not.toHaveBeenCalledWith(
    expect.stringMatching(/this client's group is unknown/i),
  );
});

test("copy row json puts the whole record on the clipboard", async () => {
  const user = userEvent.setup();
  const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  const successSpy = vi.spyOn(toast, "success");

  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry({ q_name: "copy.example.com" })));

  await screen.findByText("copy.example.com");
  await selectRow(user, "copy.example.com");
  await user.click(within(inspector()).getByRole("button", { name: /copy row json/i }));

  await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
  expect(JSON.parse(writeText.mock.calls[0]![0]) as QueryEntry).toMatchObject({
    q_name: "copy.example.com",
    decision: "cached",
  });
  expect(successSpy).toHaveBeenCalledWith("Row JSON copied");
});

// --- the memo boundary -------------------------------------------------------

// The tail commits a batch up to ten times a second.
test("live tail traffic re-renders neither the filter bar nor the inspector", async () => {
  const user = userEvent.setup();
  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry({ q_name: "watched.example.com" })));

  await screen.findByText("watched.example.com");
  // Select a row first, so the inspector is rendering its full contents
  // rather than its one-paragraph empty state.
  await selectRow(user, "watched.example.com");
  await waitFor(() =>
    expect(within(inspector()).getByText("watched.example.com")).toBeInTheDocument(),
  );
  // Let anything else still settling (clients, groups, rules, lists) land
  // first — including the date picker's own on-mount value emission.
  await new Promise((resolve) => setTimeout(resolve, 150));

  const before = { ...renderCounts };
  for (let i = 0; i < 20; i += 1) {
    act(() => source.emit(entry({ q_name: `noise-${i}.example.com` })));
  }
  expect(await screen.findByText("noise-19.example.com")).toBeInTheDocument();

  expect(renderCounts.filterBar).toBe(before.filterBar);
  expect(renderCounts.inspector).toBe(before.inspector);
});

test("changing a filter does re-render the filter bar", async () => {
  renderQueryLog();
  await firstSource();
  await new Promise((resolve) => setTimeout(resolve, 150));

  const before = renderCounts.filterBar;
  filterByType();

  await waitFor(() => expect(renderCounts.filterBar).toBeGreaterThan(before));
});

test("the inspector rail closes, and picking a row brings it back", async () => {
  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() => source.emit(entry({ q_name: "closable.example.com" })));

  // Nothing is selected on arrival, so the rail isn't there: the table is
  // the page's subject and an inspector with no row is 384px of nothing.
  expect(screen.queryByRole("heading", { name: /why this decision/i })).not.toBeInTheDocument();

  const user = userEvent.setup();
  await user.click(await screen.findByText("closable.example.com"));
  expect(await screen.findByRole("heading", { name: /why this decision/i })).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: /close the inspector/i }));
  await waitFor(() =>
    expect(screen.queryByRole("heading", { name: /why this decision/i })).not.toBeInTheDocument(),
  );

  await user.click(await screen.findByText("closable.example.com"));
  expect(await screen.findByRole("heading", { name: /why this decision/i })).toBeInTheDocument();
});

// Response.Upstream is the canonical entry, which for DoT is `tls://<addr>#<name>` —
// 37 characters into a 128px truncating cell.
test("the Upstream column shows the address and keeps the canonical entry on hover", async () => {
  renderQueryLog();
  const source = await firstSource();

  act(() =>
    source.emit(
      entry({ q_name: "one.example.com", upstream: "tls://1.1.1.1:853#cloudflare-dns.com" }),
    ),
  );
  act(() =>
    source.emit(
      entry({ q_name: "two.example.com", upstream: "tls://1.0.0.1:853#cloudflare-dns.com" }),
    ),
  );

  await screen.findByText("two.example.com");
  const one = within(rowFor("one.example.com")).getByText("1.1.1.1:853");
  const two = within(rowFor("two.example.com")).getByText("1.0.0.1:853");
  expect(one).toHaveAttribute("title", "tls://1.1.1.1:853#cloudflare-dns.com");
  expect(two).toHaveAttribute("title", "tls://1.0.0.1:853#cloudflare-dns.com");
});

// A blocklist is a hundred thousand names; "Matched example.com hosts" says which
// file, not which line of it.
test("the rail names the list entry that matched, not just the list", async () => {
  const user = userEvent.setup();
  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() =>
    source.emit(
      entry({
        q_name: "tracker.ads.example",
        decision: "blocked",
        list_id: 1,
        matched: "ads.example",
      }),
    ),
  );

  await screen.findByText("tracker.ads.example");
  await selectRow(user, "tracker.ads.example");

  const alert = within(inspector()).getByRole("alert");
  await waitFor(() => expect(alert).toHaveTextContent("Matched example.com hosts"));
  expect(within(alert).getByText("ads.example", { selector: "code" })).toBeInTheDocument();
});

// Allowing the *domain* leaves every sibling under the over-matching entry blocked,
// and the operator has to come back for each one.
test("allowing the matched entry writes a rule for the entry, not the domain", async () => {
  const user = userEvent.setup();
  const posted: unknown[] = [];
  server.use(
    http.post("/api/v1/groups/1/rules", async ({ request }) => {
      posted.push(await request.json());
      return HttpResponse.json({ id: 3 }, { status: 201 });
    }),
  );
  const successSpy = vi.spyOn(toast, "success");

  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() =>
    source.emit(
      entry({
        q_name: "tracker.ads.example",
        decision: "blocked",
        list_id: 1,
        matched: "ads.example",
      }),
    ),
  );

  await screen.findByText("tracker.ads.example");
  await selectRow(user, "tracker.ads.example");

  const allowEntry = await within(inspector()).findByRole("button", { name: /allow this entry/i });
  await waitFor(() => expect(allowEntry).toBeEnabled());
  await user.click(allowEntry);

  await waitFor(() => expect(posted).toEqual([{ action: "allow", pattern: "ads.example" }]));
  expect(successSpy).toHaveBeenCalledWith("Allowed ads.example");
});

test("no entry action when the matched entry is the queried name itself", async () => {
  const user = userEvent.setup();
  renderQueryLog();
  const source = await firstSource();
  act(() => source.emitOpen());
  act(() =>
    source.emit(
      entry({ q_name: "ads.example", decision: "blocked", list_id: 1, matched: "ads.example" }),
    ),
  );

  await screen.findByText("ads.example");
  await selectRow(user, "ads.example");

  expect(await within(inspector()).findByRole("button", { name: /allow domain/i })).toBeVisible();
  expect(
    within(inspector()).queryByRole("button", { name: /allow this entry/i }),
  ).not.toBeInTheDocument();
});

test("a filter named in the URL is applied on arrival", async () => {
  const urls: string[] = [];
  server.use(
    http.get("/api/v1/queries", ({ request }) => {
      urls.push(request.url);
      return HttpResponse.json([
        entry({ id: 12, q_name: "ads.example", decision: "blocked", rule_id: 5 }),
      ]);
    }),
  );

  renderQueryLog("/queries?decision=blocked");

  expect(await screen.findByText("ads.example")).toBeInTheDocument();
  expect(screen.getByRole("combobox", { name: /decision/i })).toHaveValue("blocked");
  expect(urls.at(-1) ?? "").toContain("decision=blocked");
});

// And the other direction: a filter applied here is a link. `replace`, so
// Back leaves the screen instead of walking one filter change at a time.
test("changing a filter writes it to the URL", async () => {
  const user = userEvent.setup();
  server.use(http.get("/api/v1/queries", () => HttpResponse.json([])));

  renderQueryLog();
  await firstSource();

  await user.selectOptions(screen.getByRole("combobox", { name: /decision/i }), "blocked");
  await waitFor(() => expect(urlSearch()).toContain("decision=blocked"));

  await user.selectOptions(screen.getByRole("combobox", { name: /^type/i }), "AAAA");
  await waitFor(() => expect(urlSearch()).toContain("type=AAAA"));
  expect(urlSearch()).toContain("decision=blocked");

  await user.click(screen.getByRole("button", { name: /clear filters/i }));
  await waitFor(() => expect(urlSearch()).toBe(""));
});
