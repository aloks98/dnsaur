import { http, HttpResponse } from "msw";
import { toast } from "sonner";
import { afterEach, expect, test, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { useForm } from "react-hook-form";
import { Form } from "@e412/rnui-react";
import { server } from "../../test/msw-server";
import { replicaHandlers } from "../../test/msw-handlers";
import { renderWithProviders } from "../../test/render";
import type { Zone, ZoneRecord } from "../../api/types";
import { TSIGKeyField, UpstreamField, ZonesList, type AddZoneValues } from "./list";

function zone(overrides: Partial<Zone> = {}): Zone {
  return {
    id: 1,
    name: "example.com",
    type: "primary",
    enabled: true,
    soa_ns: "ns.example.com",
    soa_mbox: "hostadmin.example.com",
    soa_serial: 3,
    soa_refresh: 900,
    soa_retry: 300,
    soa_expire: 604800,
    soa_minimum: 900,
    soa_ttl: 900,
    primaries: "",
    tsig_key_id: 0,
    expires_at: 0,
    refreshed_at: 0,
    last_error: "",
    last_attempt: 0,
    allow_transfer: "",
    last_xfr_at: 0,
    last_xfr_peer: "",
    last_xfr_error: "",
    notify_to: "",
    forward_to: "",
    next_attempt_at: 0,
    failures: 0,
    created_at: Date.now() - 86_400_000,
    modified_at: Date.now() - 60_000,
    ...overrides,
  };
}

function zoneRecord(zoneId: number, id: number): ZoneRecord {
  return {
    id,
    zone_id: zoneId,
    name: "@",
    type: "A",
    ttl: 300,
    rdata: "10.0.0.1",
    enabled: true,
    comment: "",
  };
}

function mockZones(zones: Zone[]) {
  server.use(http.get("/api/v1/zones", () => HttpResponse.json(zones)));
}

function mockZoneRecords(zoneId: number, records: ZoneRecord[]) {
  server.use(http.get(`/api/v1/zones/${zoneId}/records`, () => HttpResponse.json(records)));
}

function zoneRows(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-testid="zone-row"]'));
}

/** Hovers a row's status cell and returns the tooltip it opens. */
async function statusTip(
  user: ReturnType<typeof userEvent.setup>,
  row: HTMLElement,
): Promise<HTMLElement> {
  await user.hover(within(row).getByTestId("zone-status"));
  return await screen.findByTestId("zone-status-tip");
}

/** Opens a row's actions menu and returns the popup. */
async function rowMenu(row: HTMLElement, zoneName: string): Promise<HTMLElement> {
  fireEvent.click(within(row).getByRole("button", { name: `Actions for ${zoneName}` }));
  return await screen.findByRole("menu");
}

async function openCreateRow(user: ReturnType<typeof userEvent.setup>) {
  // findAllBy* rather than findBy*: an empty list shows "New zone" twice
  // (header + empty-state body), and this only needs one of them clicked.
  const [button] = await screen.findAllByRole("button", { name: /new zone/i });
  await user.click(button);
}

/**
 * Renders the three type-dependent create-row cells directly, with `type` set by the
 * caller rather than driven through the real select.
 */
function TypeAwareFieldsHarness({
  type,
  fieldError,
}: {
  type: Zone["type"];
  /**
   * A validation error to seed onto one of the two upstream fields, so the hint's
   * error branch is reachable without a schema rule to trip.
   */
  fieldError?: { name: "primaries" | "forward_to"; message: string };
}) {
  const form = useForm<AddZoneValues>({
    defaultValues: { name: "", type: "primary", primaries: "", forward_to: "", tsig_key_id: "" },
  });
  useEffect(() => {
    if (fieldError) form.setError(fieldError.name, { message: fieldError.message });
  }, [fieldError, form]);
  return (
    <Form {...form}>
      <UpstreamField type={type} control={form.control} />
      <TSIGKeyField type={type} control={form.control} />
    </Form>
  );
}

/**
 * Every path MSW served during the test — the only way to prove a *negative* about
 * the network, which the polling tests below are mostly made of.
 */
function trackFetchedPaths(): string[] {
  const paths: string[] = [];
  server.events.on("request:start", ({ request }) => {
    paths.push(new URL(request.url).pathname);
  });
  return paths;
}

/** How many times one endpoint was actually read. */
function reads(paths: string[], path: string): number {
  return paths.filter((p) => p === path).length;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  server.events.removeAllListeners();
});

// The RFC 6303 zones exist to stop junk queries reaching the roots; offering a
// delete that the API refuses is a button that lies.
test("internal zones cannot be deleted", async () => {
  const user = userEvent.setup();
  mockZones([
    zone({ id: 1, name: "e412.in", type: "primary" }),
    zone({ id: 2, name: "localhost", type: "internal" }),
  ]);
  renderWithProviders(<ZonesList />);
  await user.click(await screen.findByRole("button", { name: /built-in zone/i }));
  const rows = await screen.findAllByTestId("zone-row");

  expect(rows).toHaveLength(2);
  // The user's own zone has an actions menu, and Delete zone inside it.
  const menu = await rowMenu(rows[0], "e412.in");
  expect(within(menu).getByRole("menuitem", { name: "Delete zone" })).toBeInTheDocument();
  // The built-in has no menu for one to be in.
  expect(within(rows[1]).queryByRole("button", { name: /^actions for/i })).not.toBeInTheDocument();
});

test("an internal zone shows Built-in instead of action buttons, and a padlock beside its plain (non-link) name", async () => {
  const user = userEvent.setup();
  mockZones([zone({ id: 2, name: "localhost", type: "internal" })]);
  renderWithProviders(<ZonesList />);
  await user.click(await screen.findByRole("button", { name: /1 built-in zone/i }));
  const rows = await screen.findAllByTestId("zone-row");

  expect(within(rows[0]).getByText(/built-in/i)).toBeInTheDocument();
  expect(within(rows[0]).queryByRole("button")).not.toBeInTheDocument();
  expect(within(rows[0]).queryByRole("link", { name: "localhost" })).not.toBeInTheDocument();
  expect(within(rows[0]).getByText("localhost")).toBeInTheDocument();
});

test("the header count and the empty state ignore built-in zones — a list of only built-ins shows the empty state", async () => {
  mockZones(
    Array.from({ length: 15 }, (_, i) =>
      zone({ id: i + 1, name: `builtin${i}.arpa`, type: "internal" }),
    ),
  );
  renderWithProviders(<ZonesList />);

  expect(await screen.findByText("No custom zones configured")).toBeInTheDocument();
  expect(screen.getByText("0 zones")).toBeInTheDocument();
  expect(screen.queryByText("15 zones")).not.toBeInTheDocument();
  // The 15 built-ins still exist — just behind their own disclosure, not
  // counted as the user's own.
  expect(screen.getByRole("button", { name: /15 built-in zones/i })).toBeInTheDocument();
});

test("the built-ins disclosure is collapsed by default and its rows are not rendered", async () => {
  mockZones([
    zone({ id: 1, name: "e412.in" }),
    zone({ id: 2, name: "localhost", type: "internal" }),
  ]);
  renderWithProviders(<ZonesList />);

  const trigger = await screen.findByRole("button", { name: /built-in zone/i });
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  expect(screen.getAllByTestId("zone-row")).toHaveLength(1);
  expect(screen.queryByText("localhost")).not.toBeInTheDocument();
});

test("expanding the disclosure reveals built-in rows with a BUILT-IN cell and no actions menu", async () => {
  const user = userEvent.setup();
  mockZones([
    zone({ id: 1, name: "e412.in" }),
    zone({ id: 2, name: "localhost", type: "internal" }),
  ]);
  renderWithProviders(<ZonesList />);
  const trigger = await screen.findByRole("button", { name: /built-in zone/i });

  await user.click(trigger);

  expect(trigger).toHaveAttribute("aria-expanded", "true");
  const rows = await screen.findAllByTestId("zone-row");
  expect(rows).toHaveLength(2);
  const builtinRow = rows[1];
  expect(within(builtinRow).getByText("localhost")).toBeInTheDocument();
  expect(within(builtinRow).getByText(/built-in/i)).toBeInTheDocument();
  // Asserted against the editable row beside it, so this is a difference
  // between the two rather than a query that would match nothing anywhere.
  expect(within(rows[0]).getByRole("button", { name: "Actions for e412.in" })).toBeInTheDocument();
  expect(
    within(builtinRow).queryByRole("button", { name: /^actions for/i }),
  ).not.toBeInTheDocument();
});

test("the built-ins disclosure label pluralises the count", async () => {
  mockZones([zone({ id: 1, name: "localhost", type: "internal" })]);
  const single = renderWithProviders(<ZonesList />);
  const singleTrigger = await screen.findByRole("button", { name: /built-in zone/i });
  expect(within(singleTrigger).getByText("1 built-in zone")).toBeInTheDocument();
  single.unmount();

  mockZones(
    Array.from({ length: 15 }, (_, i) =>
      zone({ id: i + 1, name: `builtin${i}.arpa`, type: "internal" }),
    ),
  );
  renderWithProviders(<ZonesList />);
  const manyTrigger = await screen.findByRole("button", { name: /built-in zone/i });
  expect(within(manyTrigger).getByText("15 built-in zones")).toBeInTheDocument();
});

// It's a real control (role="button" from a native <button>, keyboard
// focusable) — not a clickable div that only reacts to a mouse.
test("the built-ins disclosure toggles on Enter or Space, not just click", async () => {
  const user = userEvent.setup();
  mockZones([
    zone({ id: 1, name: "e412.in" }),
    zone({ id: 2, name: "localhost", type: "internal" }),
  ]);
  renderWithProviders(<ZonesList />);
  const trigger = await screen.findByRole("button", { name: /built-in zone/i });

  trigger.focus();
  await user.keyboard("{Enter}");
  expect(trigger).toHaveAttribute("aria-expanded", "true");
  expect(await screen.findAllByTestId("zone-row")).toHaveLength(2);

  await user.keyboard(" ");
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  await waitFor(() => expect(screen.getAllByTestId("zone-row")).toHaveLength(1));
});

test("the create row posts the typed name and closes", async () => {
  const user = userEvent.setup();
  let body: unknown;
  mockZones([]);
  server.use(
    http.post("/api/v1/zones", async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ id: 9 }, { status: 201 });
    }),
  );

  renderWithProviders(<ZonesList />);
  await openCreateRow(user);
  await user.type(screen.getByLabelText(/zone name/i), "  Nexus.Example.com  ");
  await user.click(screen.getByRole("button", { name: /^create zone$/i }));

  // Trimmed, and nothing but the name — the type select defaults to
  // primary, which the server already treats a missing type as.
  await waitFor(() => expect(body).toEqual({ name: "Nexus.Example.com" }));
  // Closes on success: the create row is gone.
  await waitFor(() => expect(screen.queryByLabelText(/zone name/i)).not.toBeInTheDocument());
});

test("an invalid zone name is rejected client-side and never posted", async () => {
  const user = userEvent.setup();
  let posted = false;
  mockZones([]);
  server.use(
    http.post("/api/v1/zones", () => {
      posted = true;
      return HttpResponse.json({ id: 9 }, { status: 201 });
    }),
  );

  renderWithProviders(<ZonesList />);
  await openCreateRow(user);
  await user.type(screen.getByLabelText(/zone name/i), "has spaces.example.com");
  await user.click(screen.getByRole("button", { name: /^create zone$/i }));

  expect(await screen.findByText(/enter a domain name/i)).toBeInTheDocument();
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(posted).toBe(false);
});

test("shows an empty state with the artboard's exact copy and a New zone action", async () => {
  mockZones([]);
  renderWithProviders(<ZonesList />);

  expect(await screen.findByText("No custom zones configured")).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: /new zone/i }).length).toBeGreaterThan(0);
});

test("deleting a zone asks for confirmation, then DELETEs it", async () => {
  const user = userEvent.setup();
  let deleted = false;
  mockZones([zone({ id: 7, name: "old.example.com" })]);
  server.use(
    http.delete("/api/v1/zones/7", () => {
      deleted = true;
      return new HttpResponse(null, { status: 204 });
    }),
  );

  renderWithProviders(<ZonesList />);
  await waitFor(() => expect(zoneRows()).toHaveLength(1));

  const menu = await rowMenu(zoneRows()[0], "old.example.com");
  fireEvent.click(within(menu).getByRole("menuitem", { name: "Delete zone" }));
  const confirm = await screen.findByRole("alertdialog");
  await user.click(within(confirm).getByRole("button", { name: /^delete$/i }));

  await waitFor(() => expect(deleted).toBe(true));
});

test("a failed delete shows a toast and leaves the zone in the list", async () => {
  const user = userEvent.setup();
  mockZones([zone({ id: 7, name: "old.example.com" })]);
  server.use(
    http.delete("/api/v1/zones/7", () => HttpResponse.json({ error: "boom" }, { status: 500 })),
  );
  const errorSpy = vi.spyOn(toast, "error");

  renderWithProviders(<ZonesList />);
  await waitFor(() => expect(zoneRows()).toHaveLength(1));

  const menu = await rowMenu(zoneRows()[0], "old.example.com");
  fireEvent.click(within(menu).getByRole("menuitem", { name: "Delete zone" }));
  const confirm = await screen.findByRole("alertdialog");
  await user.click(within(confirm).getByRole("button", { name: /^delete$/i }));

  await waitFor(() =>
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringMatching(/couldn't delete old\.example\.com/i),
    ),
  );
  expect(zoneRows()).toHaveLength(1);
});

// soa_serial is how a user sees that a zone changed.
test("an editable zone's name is a link to its detail page, and its serial renders without thousands grouping", async () => {
  mockZones([
    zone({ id: 1, name: "example.com", type: "primary", soa_serial: 1234567, enabled: true }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  const link = within(rows[0]).getByRole("link", { name: "example.com" });
  expect(link).toHaveAttribute("href", "/zones/1");
  expect(within(rows[0]).getByText("primary")).toBeInTheDocument();
  expect(within(rows[0]).getByText("Enabled")).toBeInTheDocument();
  expect(within(rows[0]).getByText("1234567")).toBeInTheDocument();
  expect(within(rows[0]).queryByText("1,234,567")).not.toBeInTheDocument();
});

test("a disabled zone's status reads Disabled", async () => {
  mockZones([zone({ id: 3, name: "off.example.com", enabled: false })]);
  renderWithProviders(<ZonesList />);

  expect(await screen.findByText("Disabled")).toBeInTheDocument();
});

test("an existing zone row of each non-primary type still renders its badge, and internal also its Built-in cell", async () => {
  const user = userEvent.setup();
  mockZones([
    zone({ id: 11, name: "sec.example.com", type: "secondary" }),
    zone({ id: 12, name: "stub.example.com", type: "stub" }),
    zone({ id: 13, name: "fwd.example.com", type: "forwarder" }),
    zone({ id: 14, name: "localhost", type: "internal" }),
  ]);
  renderWithProviders(<ZonesList />);
  await user.click(await screen.findByRole("button", { name: /built-in zone/i }));
  const rows = await screen.findAllByTestId("zone-row");

  expect(rows).toHaveLength(4);
  expect(within(rows[0]).getByText("secondary")).toBeInTheDocument();
  expect(within(rows[1]).getByText("stub")).toBeInTheDocument();
  expect(within(rows[2]).getByText("forwarder")).toBeInTheDocument();
  expect(within(rows[3]).getByText("internal")).toBeInTheDocument();
  expect(within(rows[3]).getByText(/built-in/i)).toBeInTheDocument();
});

test("the records count groups with thousands separators", async () => {
  mockZones([zone({ id: 5, name: "big.example.com" })]);
  mockZoneRecords(
    5,
    Array.from({ length: 1234 }, (_, i) => zoneRecord(5, i + 1)),
  );

  renderWithProviders(<ZonesList />);
  expect(await screen.findByText("1,234")).toBeInTheDocument();
});

// The type select offers exactly what the API accepts.
test("the type select offers all four creatable types, and nothing the API would refuse", async () => {
  const user = userEvent.setup();
  mockZones([]);
  renderWithProviders(<ZonesList />);
  await openCreateRow(user);

  const select = screen.getByLabelText("Zone type");
  expect(Array.from(select.querySelectorAll("option")).map((option) => option.value)).toEqual([
    "primary",
    "secondary",
    "stub",
    "forwarder",
  ]);
});

test("creating a primary posts the name alone — no type, no transfer fields", async () => {
  const user = userEvent.setup();
  let body: unknown;
  mockZones([]);
  server.use(
    http.post("*/api/v1/zones", async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
  );
  renderWithProviders(<ZonesList />);
  await openCreateRow(user);

  const row = document.querySelector<HTMLElement>('[data-slot="add-zone-row"]')!;
  await user.type(within(row).getByPlaceholderText("home.lan"), "e412.in");
  await user.click(within(row).getByRole("button", { name: "Create zone" }));

  await waitFor(() => expect(body).toEqual({ name: "e412.in" }));
});

test("creating a secondary posts primaries and the TSIG key's id, not its name", async () => {
  const user = userEvent.setup();
  let body: unknown;
  mockZones([]);
  server.use(
    http.get("/api/v1/tsig-keys", () =>
      HttpResponse.json([
        {
          id: 4,
          name: "xfer.e412.in.",
          algorithm: "hmac-sha256.",
          secret: "Sh5ZuulpjcmcJuN6VwMQCVEhTJyUmlPTSHexvePtaWo=",
          created_at: Date.now(),
        },
      ]),
    ),
    http.post("*/api/v1/zones", async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
  );
  renderWithProviders(<ZonesList />);
  await openCreateRow(user);

  await user.selectOptions(screen.getByLabelText("Zone type"), "secondary");
  await user.type(screen.getByLabelText(/zone name/i), "e412.in");
  await user.type(screen.getByLabelText(/primary servers/i), "203.0.113.9, ns2.example.net:5353");
  await user.selectOptions(await screen.findByLabelText(/tsig key/i), "4");
  await user.click(screen.getByRole("button", { name: "Create zone" }));

  await waitFor(() =>
    expect(body).toEqual({
      name: "e412.in",
      type: "secondary",
      primaries: "203.0.113.9, ns2.example.net:5353",
      tsig_key_id: 4,
    }),
  );
});

test("a secondary with no TSIG key omits tsig_key_id entirely", async () => {
  const user = userEvent.setup();
  let body: unknown;
  mockZones([]);
  server.use(
    http.post("*/api/v1/zones", async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
  );
  renderWithProviders(<ZonesList />);
  await openCreateRow(user);

  await user.selectOptions(screen.getByLabelText("Zone type"), "secondary");
  await user.type(screen.getByLabelText(/zone name/i), "e412.in");
  await user.type(screen.getByLabelText(/primary servers/i), "203.0.113.9");
  await user.click(screen.getByRole("button", { name: "Create zone" }));

  await waitFor(() =>
    expect(body).toEqual({ name: "e412.in", type: "secondary", primaries: "203.0.113.9" }),
  );
});

// The server refuses this and is right to: a secondary with nowhere to pull from can
// never transfer, so it would answer SERVFAIL for its whole suffix forever.
test("a secondary with no primaries is rejected client-side and never posted", async () => {
  const user = userEvent.setup();
  let posted = false;
  mockZones([]);
  server.use(
    http.post("*/api/v1/zones", () => {
      posted = true;
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
  );
  renderWithProviders(<ZonesList />);
  await openCreateRow(user);

  await user.selectOptions(screen.getByLabelText("Zone type"), "secondary");
  await user.type(screen.getByLabelText(/zone name/i), "e412.in");
  await user.click(screen.getByRole("button", { name: "Create zone" }));

  expect(await screen.findByText(/where to pull from/i)).toBeInTheDocument();
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(posted).toBe(false);
});

test("the extra field's label and placeholder follow the type, and only the master-pulling types get TSIG", () => {
  // A fresh render per type rather than rerender(): rerender replaces the
  // whole tree, wrapper included, and TSIGKeyField reads a query client.
  for (const type of ["secondary", "stub"] as const) {
    const view = renderWithProviders(<TypeAwareFieldsHarness type={type} />);
    expect(screen.getByLabelText(/^primary servers$/i)).toHaveAttribute(
      "placeholder",
      "192.168.150.1:53",
    );
    expect(screen.getByLabelText(/tsig key/i)).toBeInTheDocument();
    expect(screen.getByText("Primary servers, comma separated.")).toBeInTheDocument();
    expect(screen.getByText("TSIG key (optional)")).toBeInTheDocument();
    view.unmount();
  }

  const forwarder = renderWithProviders(<TypeAwareFieldsHarness type="forwarder" />);
  expect(screen.getByLabelText(/^forward to$/i)).toHaveAttribute(
    "placeholder",
    "10.0.0.1, 10.0.0.2:5353",
  );
  expect(screen.queryByLabelText(/^primary servers$/i)).not.toBeInTheDocument();
  // A forwarder signs nothing — it sends ordinary queries, not transfers —
  // and tsig_key_id is 400ed on it (checkZoneTransferConfig).
  expect(screen.queryByLabelText(/tsig key/i)).not.toBeInTheDocument();
  expect(screen.getByText("Upstream servers, comma separated.")).toBeInTheDocument();
  forwarder.unmount();

  const internal = renderWithProviders(<TypeAwareFieldsHarness type="internal" />);
  expect(screen.queryByLabelText(/^primary servers$/i)).not.toBeInTheDocument();
  expect(screen.queryByLabelText(/^forward to$/i)).not.toBeInTheDocument();
  expect(screen.queryByLabelText(/tsig key/i)).not.toBeInTheDocument();
  internal.unmount();

  renderWithProviders(<TypeAwareFieldsHarness type="primary" />);
  expect(screen.queryByLabelText(/^primary servers$/i)).not.toBeInTheDocument();
  expect(screen.queryByLabelText(/^forward to$/i)).not.toBeInTheDocument();
  expect(screen.queryByLabelText(/tsig key/i)).not.toBeInTheDocument();
});

test("creating a stub posts primaries and the TSIG key's id, like a secondary", async () => {
  const user = userEvent.setup();
  let body: unknown;
  mockZones([]);
  server.use(
    http.get("/api/v1/tsig-keys", () =>
      HttpResponse.json([
        {
          id: 4,
          name: "xfer.e412.in.",
          algorithm: "hmac-sha256.",
          secret: "Sh5ZuulpjcmcJuN6VwMQCVEhTJyUmlPTSHexvePtaWo=",
          created_at: Date.now(),
        },
      ]),
    ),
    http.post("*/api/v1/zones", async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
  );
  renderWithProviders(<ZonesList />);
  await openCreateRow(user);

  await user.selectOptions(screen.getByLabelText("Zone type"), "stub");
  await user.type(screen.getByLabelText(/zone name/i), "ad.corp.example");
  await user.type(screen.getByLabelText(/primary servers/i), "10.0.0.9");
  await user.selectOptions(await screen.findByLabelText(/tsig key/i), "4");
  await user.click(screen.getByRole("button", { name: "Create zone" }));

  await waitFor(() =>
    expect(body).toEqual({
      name: "ad.corp.example",
      type: "stub",
      primaries: "10.0.0.9",
      tsig_key_id: 4,
    }),
  );
});

test("a stub with no primaries is rejected client-side and never posted", async () => {
  const user = userEvent.setup();
  let posted = false;
  mockZones([]);
  server.use(
    http.post("*/api/v1/zones", () => {
      posted = true;
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
  );
  renderWithProviders(<ZonesList />);
  await openCreateRow(user);

  await user.selectOptions(screen.getByLabelText("Zone type"), "stub");
  await user.type(screen.getByLabelText(/zone name/i), "ad.corp.example");
  await user.click(screen.getByRole("button", { name: "Create zone" }));

  expect(await screen.findByText(/where to pull from/i)).toBeInTheDocument();
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(posted).toBe(false);
});

test("creating a forwarder posts forward_to and never primaries", async () => {
  const user = userEvent.setup();
  let body: unknown;
  mockZones([]);
  server.use(
    http.post("*/api/v1/zones", async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
  );
  renderWithProviders(<ZonesList />);
  await openCreateRow(user);

  await user.selectOptions(screen.getByLabelText("Zone type"), "forwarder");
  await user.type(screen.getByLabelText(/zone name/i), "corp.example");
  await user.type(screen.getByLabelText(/^forward to$/i), "10.0.0.1, 10.0.0.2:5353");
  await user.click(screen.getByRole("button", { name: "Create zone" }));

  await waitFor(() =>
    expect(body).toEqual({
      name: "corp.example",
      type: "forwarder",
      forward_to: "10.0.0.1, 10.0.0.2:5353",
    }),
  );
});

// "" is a configuration and not a gap: the zone claims the suffix and SERVFAILs
// everything beneath it rather than falling through.
test("a forwarder with no upstreams is accepted and posts no forward_to at all", async () => {
  const user = userEvent.setup();
  let body: unknown;
  mockZones([]);
  server.use(
    http.post("*/api/v1/zones", async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ id: 1 }, { status: 201 });
    }),
  );
  renderWithProviders(<ZonesList />);
  await openCreateRow(user);

  await user.selectOptions(screen.getByLabelText("Zone type"), "forwarder");
  await user.type(screen.getByLabelText(/zone name/i), "corp.example");
  await user.click(screen.getByRole("button", { name: "Create zone" }));

  await waitFor(() => expect(body).toEqual({ name: "corp.example", type: "forwarder" }));
});

test("the create editor labels its fields independently of the list columns", async () => {
  const user = userEvent.setup();
  renderWithProviders(<ZonesList />);
  await user.click(await screen.findByRole("button", { name: "New zone" }));
  const form = screen.getByRole("form", { name: "New zone" });
  expect(within(form).getByText("Zone name")).toBeVisible();
  expect(within(form).getByText("Zone type")).toBeVisible();
  expect(within(form).queryByText("—")).toBeNull();
});

test("an expired secondary shows the EXPIRED sub-line and a Retry transfer item", async () => {
  const user = userEvent.setup();
  const seventeenDaysAgo = Date.now() - 17 * 86_400_000;
  mockZones([
    zone({
      id: 6,
      name: "branch.example.com",
      type: "secondary",
      enabled: true,
      primaries: "203.0.113.9",
      refreshed_at: seventeenDaysAgo,
      last_attempt: Date.now() - 2 * 3600_000,
      expires_at: Date.now() - 1000,
    }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  expect(within(rows[0]).getByText("Not answering")).toBeInTheDocument();
  // When the last attempt was, in the row; what it means, on hover.
  expect(within(rows[0]).getByTestId("zone-pull-attempt").textContent).toBe("2h ago");
  const tip = await statusTip(user, rows[0]);
  expect(tip).toHaveTextContent("Expired");
  expect(tip).toHaveTextContent(
    "Tried 2h ago. No transfer for 17 days, past the SOA expiry. Answering nothing.",
  );
  // The way to try again, now in the row's own actions menu rather than in a
  // band beneath the row.
  const menu = await rowMenu(rows[0], "branch.example.com");
  const retry = within(menu).getByRole("menuitem", { name: "Retry transfer" });
  expect(retry).toBeInTheDocument();
  expect(retry).not.toHaveAttribute("type", "submit");
  expect(retry.closest("form")).toBeNull();
});

test("a healthy secondary shows no sub-line at all, and reads when it last refreshed", async () => {
  mockZones([
    zone({
      id: 8,
      name: "ok-secondary.example.com",
      type: "secondary",
      primaries: "203.0.113.9",
      soa_refresh: 7200,
      refreshed_at: Date.now() - 2 * 3600_000,
      expires_at: Date.now() + 999_999_999,
    }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  // Not "Enabled": for a copy, when it was last confirmed current is the
  // thing worth knowing, and a plain "Enabled" hides it.
  expect(within(rows[0]).getByText("Refreshed 2h ago")).toBeInTheDocument();
  expect(within(rows[0]).queryByTestId("zone-pull-warning")).not.toBeInTheDocument();
  expect(screen.queryByText("Expired")).not.toBeInTheDocument();
  // The retry item IS offered, even though nothing is wrong.
  const menu = await rowMenu(rows[0], "ok-secondary.example.com");
  expect(within(menu).getByRole("menuitem", { name: "Disable" })).toBeInTheDocument();
  expect(within(menu).getByRole("menuitem", { name: "Delete zone" })).toBeInTheDocument();
  expect(within(menu).getByRole("menuitem", { name: "Retry transfer" })).toBeInTheDocument();

  // The pulled marker survives being healthy.
  expect(within(rows[0]).getByLabelText("Pulled from another server")).toBeInTheDocument();
});

test("a secondary that has never transferred says so, rather than reading as enabled", async () => {
  const user = userEvent.setup();
  mockZones([
    zone({
      id: 9,
      name: "new-secondary.example.com",
      type: "secondary",
      enabled: true,
      primaries: "203.0.113.9",
    }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  expect(within(rows[0]).getByText("Not answering")).toBeInTheDocument();
  expect(within(rows[0]).queryByText("Enabled")).not.toBeInTheDocument();
  // Nothing has been tried, and the row says that rather than dating a
  // failure that never happened.
  expect(within(rows[0]).getByTestId("zone-pull-attempt").textContent).toBe("never attempted");
  const tip = await statusTip(user, rows[0]);
  expect(tip).toHaveTextContent("Never transferred");
  expect(tip).toHaveTextContent("Answering nothing under new-secondary.example.com.");
});

// The whole point of persisting last_error: this zone is failing for a reason
// recorded in the database, so it reads the same after a restart as before one.
test("a failing secondary leads with the failure and keeps the whole message", async () => {
  const user = userEvent.setup();
  mockZones([
    zone({
      id: 10,
      name: "failing.example.com",
      type: "secondary",
      primaries: "203.0.113.9",
      soa_refresh: 7200,
      refreshed_at: Date.now() - 31 * 3600_000,
      expires_at: Date.now() + 999_999_999,
      last_error: "203.0.113.9:53: dial tcp: connect: connection refused",
      last_attempt: Date.now() - 60_000,
    }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  // Not "Serving, transfer failing": the sentence on hover says what is being
  // served and how old it is, which the status column cannot.
  expect(within(rows[0]).getByText("Transfer failing")).toBeInTheDocument();
  expect(within(rows[0]).getByTestId("zone-pull-attempt").textContent).toBe("1m ago");
  const cause = within(rows[0]).getByTestId("zone-pull-error");
  // Just the failure — every word this page wrote itself is somewhere else,
  // not concatenated onto the end of the server's.
  expect(cause.textContent).toBe("connection refused");
  expect(cause).not.toHaveAttribute("title");
  await user.hover(within(rows[0]).getByTestId("zone-status"));
  expect(
    within(await screen.findByTestId("zone-status-tip")).getByTestId("zone-status-tip-cause"),
  ).toHaveTextContent("203.0.113.9:53: dial tcp: connect: connection refused");
  const tip = await statusTip(user, rows[0]);
  expect(tip).toHaveTextContent("Last transfer");
  expect(tip).toHaveTextContent("Tried 1m ago. Still serving the copy from 1d ago.");
});

test("a long transfer error does not run into the note or crowd it out", async () => {
  const user = userEvent.setup();
  const longError = `zone "failing.example.com": every primary failed: ${"203.0.113.9:53: dial tcp 203.0.113.9:53: no route to host: ".repeat(8)}connection refused`;
  mockZones([
    zone({
      id: 10,
      name: "failing.example.com",
      type: "secondary",
      primaries: "203.0.113.9",
      soa_refresh: 7200,
      refreshed_at: Date.now() - 31 * 3600_000,
      expires_at: Date.now() + 999_999_999,
      last_error: longError,
      last_attempt: Date.now() - 60_000,
    }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  expect(within(rows[0]).getByTestId("zone-pull-attempt").textContent).toBe("1m ago");

  const cause = within(rows[0]).getByTestId("zone-pull-error");
  expect(cause.textContent).toBe("connection refused");
  // Nothing is lost by drawing less of it.
  expect(cause).not.toHaveAttribute("title");
  await user.hover(within(rows[0]).getByTestId("zone-status"));
  expect(
    within(await screen.findByTestId("zone-status-tip")).getByTestId("zone-status-tip-cause"),
  ).toHaveTextContent(longError);
  expect(cause).toHaveClass("truncate");

  const menu = await rowMenu(rows[0], "failing.example.com");
  expect(within(menu).getByRole("menuitem", { name: "Retry transfer" })).toBeInTheDocument();
});

test("an error older than the last success is not shown", async () => {
  mockZones([
    zone({
      id: 11,
      name: "recovered.example.com",
      type: "secondary",
      primaries: "203.0.113.9",
      soa_refresh: 7200,
      refreshed_at: Date.now() - 60_000,
      expires_at: Date.now() + 999_999_999,
      last_error: "connection refused",
      last_attempt: Date.now() - 9 * 3600_000,
    }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  expect(within(rows[0]).queryByText(/connection refused/)).not.toBeInTheDocument();
  expect(within(rows[0]).getByText(/^Refreshed /)).toBeInTheDocument();
});

test("the status tooltip carries the whole error, and no native title competes with it", async () => {
  const user = userEvent.setup();
  const full =
    'zone "corp2.lan": every primary failed: 127.0.0.1:5399: dial tcp 127.0.0.1:5399: connect: connection refused';
  mockZones([
    zone({
      id: 41,
      name: "corp2.lan",
      type: "secondary",
      enabled: true,
      refreshed_at: Date.now() - 7 * 3_600_000,
      expires_at: Date.now() + 86_400_000,
      last_error: full,
      last_attempt: Date.now() - 30_000,
    }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  // The row truncates, and says so by not carrying the whole message.
  const inline = within(rows[0]).getByTestId("zone-pull-error");
  expect(inline).not.toHaveAttribute("title");
  expect(inline.textContent).not.toBe(full);

  await user.hover(within(rows[0]).getByTestId("zone-status"));
  const tip = await screen.findByTestId("zone-status-tip");
  expect(within(tip).getByTestId("zone-status-tip-cause")).toHaveTextContent(full);
  expect(within(tip).getByText("Last transfer")).toBeInTheDocument();
});

test("the status tooltip keeps its own surface rather than the theme's", async () => {
  const user = userEvent.setup();
  mockZones([
    zone({
      id: 44,
      name: "surface.example.com",
      type: "stub",
      enabled: true,
      refreshed_at: 0,
      last_error: "i/o timeout",
      last_attempt: Date.now() - 60_000,
    }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  const tip = await statusTip(user, rows[0]);
  expect(tip).toHaveClass("bg-tooltip");
  expect(tip).toHaveClass("text-tooltip-foreground");
  expect(tip).not.toHaveClass("bg-foreground");
});

test("Retry transfer asks the server for a transfer now", async () => {
  let refreshed = 0;
  mockZones([
    zone({
      id: 12,
      name: "branch.example.com",
      type: "secondary",
      primaries: "203.0.113.9",
      refreshed_at: Date.now() - 17 * 86_400_000,
      expires_at: Date.now() - 1000,
    }),
  ]);
  server.use(
    http.post("/api/v1/zones/12/refresh", () => {
      refreshed++;
      return HttpResponse.json({
        primary: "203.0.113.9:53",
        serial: 2026080601,
        records: 17,
        refreshed_at: Date.now(),
        expires_at: Date.now() + 999_999,
      });
    }),
  );
  renderWithProviders(<ZonesList />);
  await screen.findAllByTestId("zone-row");

  const menu = await rowMenu(zoneRows()[0], "branch.example.com");
  fireEvent.click(within(menu).getByRole("menuitem", { name: "Retry transfer" }));
  await waitFor(() => expect(refreshed).toBe(1));
});

test("a long .arpa apex does not break the zones-list grid", async () => {
  const user = userEvent.setup();
  mockZones([
    zone({
      id: 1,
      name: "1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.ip6.arpa",
      type: "internal",
    }),
  ]);
  renderWithProviders(<ZonesList />);
  await user.click(await screen.findByRole("button", { name: /1 built-in zone/i }));
  const cell = await screen.findByTitle(/ip6\.arpa$/);
  expect(cell).toHaveClass("truncate");
});

// The fourth status a secondary can carry, and the one with no analogue on the
// design boards: past its refresh deadline with no failure recorded against it.
test("a secondary past its refresh deadline with nothing recorded reads overdue", async () => {
  const user = userEvent.setup();
  mockZones([
    zone({
      id: 13,
      name: "stale.example.com",
      type: "secondary",
      primaries: "203.0.113.9",
      soa_refresh: 7200,
      refreshed_at: Date.now() - 5 * 3600_000,
      last_attempt: Date.now() - 5 * 3600_000,
      expires_at: Date.now() + 999_999_999,
    }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  expect(within(rows[0]).getByText("Serving, transfer overdue")).toBeInTheDocument();
  const tip = await statusTip(user, rows[0]);
  expect(tip).toHaveTextContent("Overdue");
  expect(tip).toHaveTextContent(/nothing has transferred from 203\.0\.113\.9 since 5h ago/i);
});

// A disabled zone is skipped by the scheduler entirely, so its transfer state is a
// consequence of the switch rather than a problem of its own.
test("a disabled secondary reads Disabled, with no transfer warning of its own", async () => {
  mockZones([
    zone({
      id: 14,
      name: "off.example.com",
      type: "secondary",
      enabled: false,
      primaries: "203.0.113.9",
      refreshed_at: Date.now() - 5 * 86_400_000,
      expires_at: Date.now() - 1000,
      last_error: "connection refused",
      last_attempt: Date.now() - 4 * 86_400_000,
    }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  expect(within(rows[0]).getByText("Disabled")).toBeInTheDocument();
  expect(within(rows[0]).queryByTestId("zone-pull-warning")).not.toBeInTheDocument();
  // Enable is offered rather than Disable — and so is the retry, even though the
  // scheduler is not touching this zone.
  const menu = await rowMenu(rows[0], "off.example.com");
  expect(within(menu).getByRole("menuitem", { name: "Enable" })).toBeInTheDocument();
  expect(within(menu).getByRole("menuitem", { name: "Retry transfer" })).toBeInTheDocument();
});

test("a stub that has never fetched reads Not answering, never Enabled", async () => {
  mockZones([
    zone({
      id: 20,
      name: "ad.corp.example.net",
      type: "stub",
      enabled: true,
      primaries: "10.0.0.9",
    }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  expect(within(rows[0]).getByText("Not answering")).toBeInTheDocument();
  expect(within(rows[0]).queryByText("Enabled")).not.toBeInTheDocument();
  expect(within(rows[0]).getByTestId("zone-pull-attempt").textContent).toBe("never attempted");
});

// Five strings in this codebase have already had to be corrected for saying
// "transfer" about a type that fetches.
test("a never-fetched stub's row and tooltip say fetch, and never transfer", async () => {
  const user = userEvent.setup();
  mockZones([
    zone({
      id: 21,
      name: "dr.corp.example.net",
      type: "stub",
      enabled: true,
      primaries: "10.0.0.9",
      last_error: "i/o timeout",
      last_attempt: Date.now() - 12 * 60_000,
    }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  expect(within(rows[0]).getByTestId("zone-pull-attempt").textContent).toBe("12m ago");
  expect(within(rows[0]).getByTestId("zone-pull-error").textContent).toBe("i/o timeout");
  const tip = await statusTip(user, rows[0]);
  expect(tip).toHaveTextContent("Never fetched");
  expect(tip).toHaveTextContent("Tried 12m ago. Answering nothing under dr.corp.example.net.");

  expect(rows[0].textContent).not.toMatch(/transfer/i);
  expect(tip.textContent).not.toMatch(/transfer/i);

  const menu = await rowMenu(rows[0], "dr.corp.example.net");
  expect(within(menu).getByRole("menuitem", { name: "Fetch now" })).toBeInTheDocument();
  expect(menu.textContent).not.toMatch(/transfer/i);
});

/** The subtlest bug this row can have, and the one nothing else catches. */
test("a stub carrying a dead expires_at from a retype is not expired", async () => {
  mockZones([
    zone({
      id: 22,
      name: "vpn.example.org",
      type: "stub",
      enabled: true,
      primaries: "10.0.0.9",
      soa_refresh: 7200,
      refreshed_at: Date.now() - 4 * 3600_000,
      last_attempt: Date.now() - 4 * 3600_000,
      // The stamp the transfer left behind, a month past.
      expires_at: Date.now() - 30 * 86_400_000,
    }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  // Fetched, not Refreshed, and healthy — no warning row, no tooltip, no
  // destructive treatment of any kind.
  expect(within(rows[0]).getByText("Fetched 4h ago")).toBeInTheDocument();
  expect(within(rows[0]).queryByText("Not answering")).not.toBeInTheDocument();
  expect(within(rows[0]).queryByTestId("zone-pull-warning")).not.toBeInTheDocument();
  expect(within(rows[0]).queryByTestId("zone-status-tip")).not.toBeInTheDocument();
});

test("a stub whose last fetch failed is still routing on the set it has", async () => {
  const user = userEvent.setup();
  mockZones([
    zone({
      id: 23,
      name: "sql.corp.example.net",
      type: "stub",
      enabled: true,
      primaries: "10.0.0.9",
      soa_refresh: 7200,
      refreshed_at: Date.now() - 5 * 86_400_000,
      last_error: "10.0.0.9:53: dial tcp: connect: connection refused",
      last_attempt: Date.now() - 40 * 60_000,
    }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  expect(within(rows[0]).getByText("Fetch failing")).toBeInTheDocument();
  expect(within(rows[0]).getByTestId("zone-pull-error").textContent).toBe("connection refused");
  const tip = await statusTip(user, rows[0]);
  expect(tip).toHaveTextContent("Last fetch");
  expect(tip).toHaveTextContent("Tried 40m ago. Still routing on the NS set from 5d ago.");
  expect(rows[0].textContent).not.toMatch(/transfer/i);
});

test("Fetch now asks the server to fetch now", async () => {
  let fetched = 0;
  mockZones([zone({ id: 24, name: "ad.corp.example.net", type: "stub", primaries: "10.0.0.9" })]);
  server.use(
    http.post("/api/v1/zones/24/refresh", () => {
      fetched++;
      return HttpResponse.json({
        primary: "10.0.0.9:53",
        serial: 2026080601,
        records: 2,
        refreshed_at: Date.now(),
        // A stub is given no expiry, and the server sends none.
        expires_at: 0,
      });
    }),
  );
  renderWithProviders(<ZonesList />);
  await screen.findAllByTestId("zone-row");

  const success = vi.spyOn(toast, "success");
  const menu = await rowMenu(zoneRows()[0], "ad.corp.example.net");
  fireEvent.click(within(menu).getByRole("menuitem", { name: "Fetch now" }));
  await waitFor(() => expect(fetched).toBe(1));
  // Fetched, not transferred — the toast is the fifth string on this screen
  // that has to follow the type.
  await waitFor(() => expect(success).toHaveBeenCalledWith("ad.corp.example.net fetched"));
});

test("a stub is marked as pulled at its name, the same as a secondary", async () => {
  const user = userEvent.setup();
  mockZones([
    zone({ id: 25, name: "vpn.example.org", type: "stub", primaries: "10.0.0.9" }),
    zone({ id: 26, name: "home.lan", type: "primary" }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  const marker = within(rows[0]).getByLabelText("Pulled from another server");
  expect(within(rows[1]).queryByLabelText("Pulled from another server")).not.toBeInTheDocument();

  await user.hover(marker);
  expect(await screen.findByText("Pulled from another server")).toBeInTheDocument();
});

// ── a forwarder has no health to show ───────────────────────────────────────

/** A forwarder pulls nothing. */
test("a forwarder gets no pull treatment, whatever stamps its row carries", async () => {
  mockZones([
    zone({
      id: 27,
      name: "corp.example",
      type: "forwarder",
      enabled: true,
      forward_to: "10.0.0.1:53",
      refreshed_at: 0,
      last_error: "i/o timeout",
      last_attempt: Date.now() - 60_000,
      expires_at: Date.now() - 1000,
    }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  expect(within(rows[0]).getByText("Enabled")).toBeInTheDocument();
  expect(within(rows[0]).queryByText("Not answering")).not.toBeInTheDocument();
  expect(within(rows[0]).queryByTestId("zone-pull-warning")).not.toBeInTheDocument();
  expect(within(rows[0]).queryByLabelText("Pulled from another server")).not.toBeInTheDocument();
  const menu = await rowMenu(rows[0], "corp.example");
  expect(within(menu).getByRole("menuitem", { name: "Disable" })).toBeInTheDocument();
  expect(within(menu).getByRole("menuitem", { name: "Delete zone" })).toBeInTheDocument();
  expect(
    within(menu).queryByRole("menuitem", { name: /fetch now|retry transfer/i }),
  ).not.toBeInTheDocument();
});

// Which leaves one thing to say, and the status cell is where it belongs:
// green here means enabled, and nothing more than that.
test("a forwarder's status says outright that upstream health is not tracked", async () => {
  const user = userEvent.setup();
  mockZones([zone({ id: 28, name: "corp.example", type: "forwarder", forward_to: "10.0.0.1:53" })]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  const tip = await statusTip(user, rows[0]);
  // U+2019, not an ASCII apostrophe: the escape is deliberate, so that an editor
  // "correcting" the production string to ' fails this rather than matching it.
  expect(tip.textContent).toBe("Upstream health isn\u2019t tracked.");
});

// ── where the sub-line sits ────────────────────────────────────────────────

/** The sub-line belongs to the STATUS column, not to the row. */
test("the warning sub-line is inside the status cell, not a band under the row", async () => {
  mockZones([
    zone({
      id: 45,
      name: "failing.example.com",
      type: "secondary",
      primaries: "203.0.113.9",
      soa_refresh: 7200,
      refreshed_at: Date.now() - 31 * 3600_000,
      expires_at: Date.now() + 999_999_999,
      last_error: "203.0.113.9:53: dial tcp: connect: connection refused",
      last_attempt: Date.now() - 60_000,
    }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  const status = within(rows[0]).getByTestId("zone-status");
  expect(status).toContainElement(within(rows[0]).getByTestId("zone-pull-warning"));
  expect(status).toContainElement(within(rows[0]).getByTestId("zone-pull-attempt"));
  expect(status).toContainElement(within(rows[0]).getByTestId("zone-pull-error"));
  // Which is also what keeps the row one grid: the status word and the
  // sub-line share a cell, so nothing sits outside the seven columns.
  expect(within(rows[0]).getByTestId("zone-pull-warning").closest("[data-slot='zone-row']")).toBe(
    rows[0],
  );
  expect(status).toHaveTextContent("Transfer failing");
});

test("the row's actions are one kebab menu, and the pencil and trash are gone", async () => {
  mockZones([zone({ id: 40, name: "home.lan", type: "primary" })]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  // One control in the cell, named for its own zone rather than "Actions" —
  // in a list of forty rows the bare word is forty identical buttons.
  expect(within(rows[0]).queryByRole("button", { name: /^edit /i })).not.toBeInTheDocument();
  expect(within(rows[0]).queryByRole("button", { name: /^delete /i })).not.toBeInTheDocument();

  const menu = await rowMenu(rows[0], "home.lan");
  expect(within(menu).getByRole("menuitem", { name: "Disable" })).toBeInTheDocument();
  expect(within(menu).getByRole("menuitem", { name: "Delete zone" })).toBeInTheDocument();
  expect(within(menu).queryByRole("menuitem", { name: /rename/i })).not.toBeInTheDocument();

  // And nothing is lost by dropping the pencil: the name is the same link it
  // pointed at, and it is still the only one on the row.
  expect(within(rows[0]).getAllByRole("link")).toHaveLength(1);
  expect(within(rows[0]).getByRole("link", { name: "home.lan" })).toHaveAttribute(
    "href",
    "/zones/40",
  );
});

test("the pull item says Fetch now on a stub and Retry transfer on a secondary", async () => {
  mockZones([
    zone({ id: 41, name: "ad.corp.example.net", type: "stub", primaries: "10.0.0.9" }),
    zone({ id: 42, name: "branch.example.com", type: "secondary", primaries: "203.0.113.9" }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  const stubMenu = await rowMenu(rows[0], "ad.corp.example.net");
  expect(within(stubMenu).getByRole("menuitem", { name: "Fetch now" })).toBeInTheDocument();
  expect(within(stubMenu).queryByRole("menuitem", { name: /transfer/i })).not.toBeInTheDocument();
  fireEvent.keyDown(stubMenu, { key: "Escape" });

  const secondaryMenu = await rowMenu(rows[1], "branch.example.com");
  expect(
    within(secondaryMenu).getByRole("menuitem", { name: "Retry transfer" }),
  ).toBeInTheDocument();
  expect(within(secondaryMenu).queryByRole("menuitem", { name: /fetch/i })).not.toBeInTheDocument();
});

// Ported from the zone detail page, which is where this lived and nowhere else — so
// the list could show a zone was off but never switch it.
test("Disable PATCHes enabled:false and Enable PATCHes enabled:true", async () => {
  let body: unknown;
  server.use(
    http.patch("/api/v1/zones/43", async ({ request }) => {
      body = await request.json();
      return new HttpResponse(null, { status: 204 });
    }),
  );
  const success = vi.spyOn(toast, "success");

  mockZones([zone({ id: 43, name: "home.lan", enabled: true })]);
  const on = renderWithProviders(<ZonesList />);
  await waitFor(() => expect(zoneRows()).toHaveLength(1));

  const offMenu = await rowMenu(zoneRows()[0], "home.lan");
  // One item, not two: an enabled zone is never also offered Enable.
  expect(within(offMenu).queryByRole("menuitem", { name: "Enable" })).not.toBeInTheDocument();
  fireEvent.click(within(offMenu).getByRole("menuitem", { name: "Disable" }));
  await waitFor(() => expect(body).toEqual({ enabled: false }));
  await waitFor(() => expect(success).toHaveBeenCalledWith("Zone disabled"));
  on.unmount();

  // The same zone, off. The item flips its word, and the body it sends with
  // it — a label that flipped alone would disable an already-disabled zone.
  body = undefined;
  mockZones([zone({ id: 43, name: "home.lan", enabled: false })]);
  renderWithProviders(<ZonesList />);
  await waitFor(() => expect(zoneRows()).toHaveLength(1));

  const onMenu = await rowMenu(zoneRows()[0], "home.lan");
  expect(within(onMenu).queryByRole("menuitem", { name: "Disable" })).not.toBeInTheDocument();
  fireEvent.click(within(onMenu).getByRole("menuitem", { name: "Enable" }));
  await waitFor(() => expect(body).toEqual({ enabled: true }));
  await waitFor(() => expect(success).toHaveBeenCalledWith("Zone enabled"));
});

test("a failed disable names the zone and leaves the row enabled", async () => {
  mockZones([zone({ id: 44, name: "home.lan", enabled: true })]);
  server.use(
    http.patch("/api/v1/zones/44", () => HttpResponse.json({ error: "boom" }, { status: 500 })),
  );
  const errorSpy = vi.spyOn(toast, "error");

  renderWithProviders(<ZonesList />);
  await waitFor(() => expect(zoneRows()).toHaveLength(1));

  const menu = await rowMenu(zoneRows()[0], "home.lan");
  fireEvent.click(within(menu).getByRole("menuitem", { name: "Disable" }));

  await waitFor(() => expect(errorSpy).toHaveBeenCalledWith("Couldn't disable home.lan"));
  expect(within(zoneRows()[0]).getByText("Enabled")).toBeInTheDocument();
});

// ── the tooltip is supplementary, never the only copy ───────────────────────

// The row carries the alarm on its own — weight, colour, dot, edge mark, tint and
// the sub-line — and the tooltip carries the words that explain it.
test("the warn label and its sentence are in the tooltip and nowhere in the row", async () => {
  const user = userEvent.setup();
  mockZones([
    zone({
      id: 29,
      name: "ad.corp.example.net",
      type: "stub",
      enabled: true,
      primaries: "10.0.0.9",
    }),
  ]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  expect(rows[0].textContent).not.toMatch(/never fetched/i);
  expect(rows[0].textContent).not.toMatch(/answering nothing under/i);

  const tip = await statusTip(user, rows[0]);
  expect(tip).toHaveTextContent("Never fetched");
  expect(tip).toHaveTextContent("Answering nothing under ad.corp.example.net.");
});

// A row with nothing to explain is not a trigger at all: forty rows of tooltips that
// say nothing is how a tooltip stops being read.
test("a healthy primary's status is not a tooltip trigger", async () => {
  mockZones([zone({ id: 30, name: "home.lan", type: "primary" })]);
  renderWithProviders(<ZonesList />);
  const rows = await screen.findAllByTestId("zone-row");

  const cell = within(rows[0]).getByTestId("zone-status");
  expect(cell).toHaveTextContent("Enabled");
  expect(cell).not.toHaveAttribute("data-slot", "tooltip-trigger");
  expect(cell).not.toHaveClass("cursor-help");
});

/** A healthy secondary two hours into a seven-hour refresh. */
function watchedSecondary(overrides: Partial<Zone> = {}): Zone {
  return zone({
    id: 6,
    name: "branch.example.com",
    type: "secondary",
    primaries: "203.0.113.9",
    soa_refresh: 25_200,
    refreshed_at: Date.now() - 2 * 3600_000,
    expires_at: Date.now() + 999_999_999,
    ...overrides,
  });
}

test("a failing secondary recovers on screen, with nobody touching the page", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let failing = true;
  server.use(
    http.get("/api/v1/zones", () =>
      HttpResponse.json([
        watchedSecondary(
          failing
            ? {
                last_error: "203.0.113.9:53: dial tcp: connect: connection refused",
                last_attempt: Date.now(),
              }
            : {},
        ),
      ]),
    ),
  );

  renderWithProviders(<ZonesList />);
  expect(await screen.findByText(/connection refused/)).toBeInTheDocument();

  // The primary came back and the scheduler transferred. Nothing told this
  // page so, and nobody clicked anything.
  failing = false;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });

  await waitFor(() => expect(screen.queryByText(/connection refused/)).not.toBeInTheDocument());
  expect(screen.getByText("Refreshed 2h ago")).toBeInTheDocument();
});

// The constraint the poll is gated on: a homelab with primaries alone must
// pay nothing for a feature that can only ever report on a secondary.
test("a list of primaries alone is read once and never again", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const paths = trackFetchedPaths();
  mockZones([zone({ id: 1, name: "example.com", type: "primary" })]);
  mockZoneRecords(1, [zoneRecord(1, 1)]);

  renderWithProviders(<ZonesList />);
  await screen.findAllByTestId("zone-row");

  await act(async () => {
    await vi.advanceTimersByTimeAsync(5 * 60_000);
  });

  expect(reads(paths, "/api/v1/zones")).toBe(1);
  expect(reads(paths, "/api/v1/zones/1/records")).toBe(1);
});

test("watching a secondary for five minutes is a handful of reads, and none of its records", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const paths = trackFetchedPaths();
  mockZones([watchedSecondary()]);
  mockZoneRecords(6, [zoneRecord(6, 1)]);

  renderWithProviders(<ZonesList />);
  await screen.findAllByTestId("zone-row");

  await act(async () => {
    await vi.advanceTimersByTimeAsync(5 * 60_000);
  });

  const zonesReads = reads(paths, "/api/v1/zones");
  expect(zonesReads).toBeGreaterThan(1);
  expect(zonesReads).toBeLessThanOrEqual(11);
  expect(reads(paths, "/api/v1/zones/6/records")).toBe(1);
});

// A transfer landing is the one thing that changes a secondary's records, and
// it is the zone's own `refreshed_at` moving that says so.
test("a transfer landing re-reads that zone's records, and only that zone's", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const paths = trackFetchedPaths();
  const before = Date.now() - 2 * 3600_000;
  let refreshedAt = before;
  server.use(
    http.get("/api/v1/zones", () =>
      HttpResponse.json([
        watchedSecondary({ refreshed_at: refreshedAt }),
        zone({ id: 1, name: "example.com", type: "primary" }),
      ]),
    ),
    http.get("/api/v1/zones/6/records", () =>
      HttpResponse.json(
        refreshedAt === before ? [zoneRecord(6, 1)] : [zoneRecord(6, 1), zoneRecord(6, 2)],
      ),
    ),
  );
  mockZoneRecords(1, [zoneRecord(1, 1)]);

  renderWithProviders(<ZonesList />);
  await waitFor(() => expect(zoneRows()).toHaveLength(2));
  // Waited for, not asserted outright: the rows and their record counts come from
  // two different queries, so a row being on screen does not mean its count is.
  await waitFor(() => expect(within(zoneRows()[0]).getByText("1")).toBeInTheDocument());

  refreshedAt = Date.now();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });

  await waitFor(() => expect(within(zoneRows()[0]).getByText("2")).toBeInTheDocument());
  expect(reads(paths, "/api/v1/zones/6/records")).toBe(2);
  // The primary beside it transferred nothing, because it cannot.
  expect(reads(paths, "/api/v1/zones/1/records")).toBe(1);
});

test("a stub is watched the same way a secondary is", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const paths = trackFetchedPaths();
  const fetchedAt = Date.now();
  let fetched = false;
  server.use(
    http.get("/api/v1/zones", () =>
      HttpResponse.json([
        zone({
          id: 7,
          name: "ad.corp.example",
          type: "stub",
          primaries: "10.0.0.9:53",
          soa_refresh: 25_200,
          refreshed_at: fetched ? fetchedAt : 0,
        }),
      ]),
    ),
  );
  mockZoneRecords(7, []);

  renderWithProviders(<ZonesList />);
  await screen.findAllByTestId("zone-row");
  const before = reads(paths, "/api/v1/zones");

  // The scheduler's first fetch landed. Nothing told this page so.
  fetched = true;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5 * 60_000);
  });

  expect(reads(paths, "/api/v1/zones")).toBeGreaterThan(before);
  // …and the records that arrived with it were re-read exactly once, off
  // refreshed_at moving — the same rule that follows a transfer.
  await waitFor(() => expect(reads(paths, "/api/v1/zones/7/records")).toBe(2));
});

// The hint cell's error branch, on both fields it can carry one for.
test("the hint cell shows a validation error for whichever upstream field the type uses", () => {
  const stub = renderWithProviders(
    <TypeAwareFieldsHarness
      type="stub"
      fieldError={{ name: "primaries", message: "Where to pull from, e.g. 192.168.150.1" }}
    />,
  );
  expect(screen.getByText("Where to pull from, e.g. 192.168.150.1")).toBeInTheDocument();
  // The error takes its own column over from the hint rather than appearing
  // beside it.
  expect(screen.queryByText("Primary servers, comma separated.")).not.toBeInTheDocument();
  stub.unmount();

  renderWithProviders(
    <TypeAwareFieldsHarness
      type="forwarder"
      fieldError={{ name: "forward_to", message: "bad forward target" }}
    />,
  );
  expect(screen.getByText("bad forward target")).toBeInTheDocument();
  expect(screen.queryByText("Upstream servers, comma separated.")).not.toBeInTheDocument();
});

test("a row's record count is not requested until the row is on screen", async () => {
  // Over setup.ts's own stub, which reports everything visible at once: this
  // one hands the callback back so the test decides when a row appears.
  const shown: (() => void)[] = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        shown.push(() =>
          this.callback(
            [{ target, isIntersecting: true } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          ),
        );
      }
      unobserve() {}
      disconnect() {}
    },
  );

  const paths = trackFetchedPaths();
  mockZones([
    zone({ id: 1, name: "a.example", notify_to: "192.0.2.8:53" }),
    zone({ id: 2, name: "b.example" }),
  ]);
  server.use(
    http.get("/api/v1/zones/1/notifies", () =>
      HttpResponse.json([{ state: "retrying", target: "192.0.2.8:53" }]),
    ),
  );
  mockZoneRecords(1, [zoneRecord(1, 1), zoneRecord(1, 2)]);
  mockZoneRecords(2, [zoneRecord(2, 3)]);

  renderWithProviders(<ZonesList />);
  await screen.findByText("a.example");

  // Both rows are in the document and neither count has been asked for.
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(reads(paths, "/api/v1/zones/1/records")).toBe(0);
  expect(reads(paths, "/api/v1/zones/2/records")).toBe(0);
  expect(screen.getAllByText("—").length).toBeGreaterThan(0);

  expect(reads(paths, "/api/v1/zones/1/notifies")).toBe(0);
  // The first visible row loads its count and delivery status.
  act(() => shown[0]());
  expect(await screen.findByRole("link", { name: "1 notification behind" })).toHaveAttribute(
    "href",
    "/zones/1?tab=transfers",
  );
  await waitFor(() => expect(screen.getByText("2")).toBeInTheDocument());
  expect(reads(paths, "/api/v1/zones/1/records")).toBe(1);
  expect(reads(paths, "/api/v1/zones/2/records")).toBe(0);

  act(() => shown[1]());
  await waitFor(() => expect(reads(paths, "/api/v1/zones/2/records")).toBe(1));
});

// ── Clone ─────────────────────────────────────────────────────────────────

test("cloning a zone asks for the new name, then POSTs it", async () => {
  const user = userEvent.setup();
  let body: unknown;
  mockZones([zone({ id: 7, name: "e412.in" })]);
  server.use(
    http.post("/api/v1/zones/7/clone", async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ id: 8 }, { status: 201 });
    }),
  );

  renderWithProviders(<ZonesList />);
  await waitFor(() => expect(zoneRows()).toHaveLength(1));

  const menu = await rowMenu(zoneRows()[0], "e412.in");
  fireEvent.click(within(menu).getByRole("menuitem", { name: "Clone" }));

  const dialog = await screen.findByRole("dialog");
  // The field opens blank rather than pre-filled with the source's name: the
  // one value that cannot be reused is the one being asked for.
  const field = within(dialog).getByLabelText(/new zone name/i);
  expect(field).toHaveValue("");
  await user.type(field, "e412.dev");
  await user.click(within(dialog).getByRole("button", { name: /^clone$/i }));

  await waitFor(() => expect(body).toEqual({ name: "e412.dev" }));
});

// The server owns the name rules, so its refusal is what the dialog shows —
// not a second copy of them in the browser.
test("a refused clone keeps the dialog open and says why", async () => {
  const user = userEvent.setup();
  mockZones([zone({ id: 7, name: "e412.in" })]);
  server.use(
    http.post("/api/v1/zones/7/clone", () =>
      HttpResponse.json({ error: "a zone with that name already exists" }, { status: 409 }),
    ),
  );
  const errorSpy = vi.spyOn(toast, "error");

  renderWithProviders(<ZonesList />);
  await waitFor(() => expect(zoneRows()).toHaveLength(1));

  const menu = await rowMenu(zoneRows()[0], "e412.in");
  fireEvent.click(within(menu).getByRole("menuitem", { name: "Clone" }));
  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByLabelText(/new zone name/i), "taken.example");
  await user.click(within(dialog).getByRole("button", { name: /^clone$/i }));

  await waitFor(() =>
    expect(errorSpy).toHaveBeenCalledWith("a zone with that name already exists"),
  );
  expect(screen.getByRole("dialog")).toBeInTheDocument();
});

test("a built-in zone offers no clone", async () => {
  const user = userEvent.setup();
  mockZones([zone({ id: 2, name: "localhost", type: "internal" })]);

  renderWithProviders(<ZonesList />);
  await user.click(await screen.findByRole("button", { name: /1 built-in zone/i }));

  expect(screen.queryByRole("button", { name: /Actions for localhost/ })).not.toBeInTheDocument();
});

// --- replica mode ---------------------------------------------------------

// Zone *definitions* travel in the bundle; the records under a derived secondary
// arrive by AXFR.
test("a replica says who manages it and leaves only the pull action live", async () => {
  mockZones([zone({ id: 1, name: "e412.in", type: "secondary", primaries: "10.0.0.5:53" })]);
  server.use(...replicaHandlers("https://main.lan"));

  renderWithProviders(<ZonesList />);

  expect(await screen.findByText("Managed by the main")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /new zone/i })).not.toBeInTheDocument();

  const menu = await rowMenu(zoneRows()[0], "e412.in");
  expect(within(menu).getByRole("menuitem", { name: "Clone" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  expect(within(menu).getByRole("menuitem", { name: "Delete zone" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  expect(within(menu).getByRole("menuitem", { name: /Transfer now|Retry/ })).not.toHaveAttribute(
    "aria-disabled",
    "true",
  );
});
