import { http, HttpResponse } from "msw";
import { toast } from "sonner";
import { afterEach, expect, test, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { server } from "../test/msw-server";
import { replicaHandlers } from "../test/msw-handlers";
import { renderWithProviders } from "../test/render";
import type { TSIGKey, Zone } from "../api/types";
import { TSIGKeys } from "./tsig-keys";

// A real 32-byte base64 secret, the shape the generator produces and the
// only shape the API accepts (it base64-decodes at write time).
const SECRET_256 = "xb10GdOUbvmqpzu1X6pbQvdmcK0Kkp2XnMKZJt/k5ZI=";
const SECRET_512 = "KrE5LmHD5Jb7wbs7qHisdwUX466I/RY5Kfj40nppDvk=";
const SECRET_OLD = "MHmDwZnh8rYuvii/VpkjOFUwrQdJgxH3xGO8ofvAItw=";

function key(overrides: Partial<TSIGKey> = {}): TSIGKey {
  return {
    id: 1,
    name: "xfer.e412.in.",
    // The wire value carries the trailing dot — these are miekg's own
    // constants (internal/api/tsigkeys_handlers.go's tsigAlgorithms).
    algorithm: "hmac-sha256.",
    secret: SECRET_256,
    created_at: Date.now() - 86_400_000,
    ...overrides,
  };
}

/** A zone that names a TSIG key — the only fields of it this screen reads
 * are tsig_key_id and allow_transfer. */
function zone(overrides: Partial<Zone> = {}): Zone {
  return {
    id: 1,
    name: "e412.in",
    type: "secondary",
    enabled: true,
    soa_ns: "ns.e412.in",
    soa_mbox: "hostadmin.e412.in",
    soa_serial: 1,
    soa_refresh: 900,
    soa_retry: 300,
    soa_expire: 604800,
    soa_minimum: 900,
    soa_ttl: 900,
    primaries: "203.0.113.9",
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

function mockZones(zones: Zone[]) {
  server.use(http.get("/api/v1/zones", () => HttpResponse.json(zones)));
}

function mockKeys(keys: TSIGKey[]) {
  server.use(http.get("/api/v1/tsig-keys", () => HttpResponse.json(keys)));
}

function rows(): HTMLElement[] {
  return screen.getAllByTestId("tsig-key-row");
}

async function openCreateRow(user: ReturnType<typeof userEvent.setup>) {
  const [button] = await screen.findAllByRole("button", { name: /new key/i });
  await user.click(button);
}

afterEach(() => vi.restoreAllMocks());

test("secrets are masked at rest and the eye reveals one row at a time", async () => {
  const user = userEvent.setup();
  mockKeys([
    key({ id: 1, name: "xfer.e412.in.", secret: SECRET_256 }),
    key({ id: 2, name: "secondary.e412.in.", algorithm: "hmac-sha512.", secret: SECRET_512 }),
  ]);
  renderWithProviders(<TSIGKeys />);
  await waitFor(() => expect(rows()).toHaveLength(2));

  expect(screen.queryByText(SECRET_512)).not.toBeInTheDocument();
  expect(within(rows()[0]).getByRole("button", { name: /show the secret/i })).toBeInTheDocument();
  expect(within(rows()[1]).getByRole("button", { name: /show the secret/i })).toBeInTheDocument();
  expect(screen.queryByText(SECRET_256)).not.toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: /show the secret for xfer\.e412\.in\./i }));
  expect(within(rows()[0]).getByText(SECRET_256)).toBeInTheDocument();
  expect(within(rows()[1]).getByRole("button", { name: /show the secret/i })).toBeInTheDocument();

  // Opening the second closes the first, rather than adding to it.
  await user.click(
    screen.getByRole("button", { name: /show the secret for secondary\.e412\.in\./i }),
  );
  expect(within(rows()[1]).getByText(SECRET_512)).toBeInTheDocument();
  expect(within(rows()[0]).getByRole("button", { name: /show the secret/i })).toBeInTheDocument();
  expect(screen.queryByText(SECRET_256)).not.toBeInTheDocument();

  // And the open one closes itself.
  await user.click(
    screen.getByRole("button", { name: /hide the secret for secondary\.e412\.in\./i }),
  );
  expect(within(rows()[1]).getByRole("button", { name: /show the secret/i })).toBeInTheDocument();
});

test("Copy puts the real secret on the clipboard while the row stays masked", async () => {
  const user = userEvent.setup();
  const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  mockKeys([key({ id: 1, name: "xfer.e412.in.", secret: SECRET_256 })]);

  renderWithProviders(<TSIGKeys />);
  await waitFor(() => expect(rows()).toHaveLength(1));

  await user.click(screen.getByRole("button", { name: /copy the secret for xfer\.e412\.in\./i }));

  await waitFor(() => expect(writeText).toHaveBeenCalledWith(SECRET_256));
  expect(within(rows()[0]).getByRole("button", { name: /show the secret/i })).toBeInTheDocument();
  expect(screen.queryByText(SECRET_256)).not.toBeInTheDocument();
});

// Generating is the default path — a hand-typed secret is usually a weak one.
test("the create row posts the generated secret exactly as displayed", async () => {
  const user = userEvent.setup();
  let body: unknown;
  mockKeys([]);
  server.use(
    http.post("/api/v1/tsig-keys", async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ id: 9 }, { status: 201 });
    }),
  );

  renderWithProviders(<TSIGKeys />);
  await openCreateRow(user);

  const secret = screen.getByLabelText(/^secret$/i) as HTMLInputElement;
  const generated = secret.value;
  // 32 bytes, base64 — 44 characters with one pad byte.
  expect(generated).toMatch(/^[A-Za-z0-9+/]{43}=$/);

  await user.type(screen.getByLabelText(/key name/i), "  XFER.e412.IN  ");
  await user.click(screen.getByRole("button", { name: /^create key$/i }));

  await waitFor(() =>
    expect(body).toEqual({
      // Trimmed but not canonicalised here — the server lowercases and adds
      // the trailing dot, and the row said so before the click.
      name: "XFER.e412.IN",
      algorithm: "hmac-sha256.",
      secret: generated,
    }),
  );
});

// The mismatch this screen exists on top of: the API's algorithm values are miekg's
// constants and carry a trailing dot; the design shows them without one.
test("the algorithm select round-trips a fetched value rather than rewriting it", async () => {
  const user = userEvent.setup();
  let body: unknown;
  mockKeys([key({ id: 4, name: "secondary.e412.in.", algorithm: "hmac-sha512." })]);
  server.use(
    http.put("/api/v1/tsig-keys/4", async ({ request }) => {
      body = await request.json();
      return new HttpResponse(null, { status: 204 });
    }),
  );

  renderWithProviders(<TSIGKeys />);
  await waitFor(() => expect(rows()).toHaveLength(1));
  // Displayed without the dot, at rest.
  expect(within(rows()[0]).getByText("hmac-sha512")).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: /actions for secondary\.e412\.in\./i }));
  await user.click(await screen.findByRole("button", { name: "Edit key" }));

  const select = screen.getByLabelText(/algorithm/i) as HTMLSelectElement;
  expect(select.value).toBe("hmac-sha512.");
  // The option is *labelled* without the dot and *valued* with it.
  expect(within(select).getByRole("option", { name: "hmac-sha512" })).toHaveProperty(
    "selected",
    true,
  );
  expect(within(select).queryByRole("option", { name: "hmac-sha512." })).not.toBeInTheDocument();

  // Saving an untouched row must put back exactly what came out.
  await user.click(screen.getByRole("button", { name: /^save changes$/i }));
  await waitFor(() =>
    expect(body).toEqual({
      name: "secondary.e412.in.",
      algorithm: "hmac-sha512.",
      secret: SECRET_256,
    }),
  );
});

test("deleting a key confirms in a dialog, then DELETEs it and drops the row", async () => {
  const user = userEvent.setup();
  let deleted = false;
  const keys = [
    key({ id: 1, name: "xfer.e412.in." }),
    key({ id: 7, name: "legacy-xfer.e412.in.", algorithm: "hmac-sha1.", secret: SECRET_OLD }),
  ];
  server.use(
    http.get("/api/v1/tsig-keys", () =>
      HttpResponse.json(deleted ? keys.filter((k) => k.id !== 7) : keys),
    ),
    http.delete("/api/v1/tsig-keys/7", () => {
      deleted = true;
      return new HttpResponse(null, { status: 204 });
    }),
  );

  renderWithProviders(<TSIGKeys />);
  await waitFor(() => expect(rows()).toHaveLength(2));

  await user.click(screen.getByRole("button", { name: /actions for legacy-xfer\.e412\.in\./i }));
  await user.click(await screen.findByRole("button", { name: "Delete key" }));
  expect(
    await screen.findByText("Delete legacy-xfer.e412.in.? No zones on this server use this key."),
  ).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: /^delete key$/i }));

  await waitFor(() => expect(deleted).toBe(true));
  await waitFor(() => expect(rows()).toHaveLength(1));
  expect(screen.queryByText("legacy-xfer.e412.in.")).not.toBeInTheDocument();
});

test("the delete confirm can be cancelled and nothing is sent", async () => {
  const user = userEvent.setup();
  let deleted = false;
  mockKeys([key({ id: 7, name: "legacy-xfer.e412.in." })]);
  server.use(
    http.delete("/api/v1/tsig-keys/7", () => {
      deleted = true;
      return new HttpResponse(null, { status: 204 });
    }),
  );

  renderWithProviders(<TSIGKeys />);
  await waitFor(() => expect(rows()).toHaveLength(1));

  await user.click(screen.getByRole("button", { name: /actions for legacy-xfer\.e412\.in\./i }));
  await user.click(await screen.findByRole("button", { name: "Delete key" }));
  await user.click(await screen.findByRole("button", { name: /^cancel$/i }));

  await waitFor(() =>
    expect(
      screen.queryByText("Delete legacy-xfer.e412.in.? No zones on this server use this key."),
    ).not.toBeInTheDocument(),
  );
  expect(deleted).toBe(false);
});

test("the create row shows what the typed name will be saved as", async () => {
  const user = userEvent.setup();
  mockKeys([]);
  renderWithProviders(<TSIGKeys />);
  await openCreateRow(user);

  // Nothing typed, nothing claimed.
  expect(screen.queryByText(/^saved as/i)).not.toBeInTheDocument();

  await user.type(screen.getByLabelText(/key name/i), "XFER.e412.IN");
  expect(await screen.findByText("Saved as xfer.e412.in.")).toBeInTheDocument();
});

test("switching to paste clears the generated secret, and generating again refills it", async () => {
  const user = userEvent.setup();
  mockKeys([]);
  renderWithProviders(<TSIGKeys />);
  await openCreateRow(user);

  const secret = screen.getByLabelText(/^secret$/i) as HTMLInputElement;
  expect(secret.value).not.toBe("");
  expect(screen.getByText("Generated automatically · 32 bytes")).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: /paste existing secret/i }));
  expect(secret.value).toBe("");
  expect(screen.getByPlaceholderText(/base64 secret from the other server/i)).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: /^generate$/i }));
  expect(secret.value).toMatch(/^[A-Za-z0-9+/]{43}=$/);
});

test("regenerate replaces the secret with a different one", async () => {
  const user = userEvent.setup();
  mockKeys([]);
  renderWithProviders(<TSIGKeys />);
  await openCreateRow(user);

  const secret = screen.getByLabelText(/^secret$/i) as HTMLInputElement;
  const first = secret.value;
  await user.click(screen.getByRole("button", { name: /regenerate/i }));

  expect(secret.value).not.toBe(first);
  expect(secret.value).toMatch(/^[A-Za-z0-9+/]{43}=$/);
});

test("a name the server would refuse is rejected client-side and never posted", async () => {
  const user = userEvent.setup();
  let posted = false;
  mockKeys([]);
  server.use(
    http.post("/api/v1/tsig-keys", () => {
      posted = true;
      return HttpResponse.json({ id: 9 }, { status: 201 });
    }),
  );

  renderWithProviders(<TSIGKeys />);
  await openCreateRow(user);
  await user.type(screen.getByLabelText(/key name/i), "has spaces.e412.in");
  await user.click(screen.getByRole("button", { name: /^create key$/i }));

  expect(await screen.findByText(/enter a domain name/i)).toBeInTheDocument();
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(posted).toBe(false);
});

test("a secret that isn't base64 is rejected client-side and never posted", async () => {
  const user = userEvent.setup();
  let posted = false;
  mockKeys([]);
  server.use(
    http.post("/api/v1/tsig-keys", () => {
      posted = true;
      return HttpResponse.json({ id: 9 }, { status: 201 });
    }),
  );

  renderWithProviders(<TSIGKeys />);
  await openCreateRow(user);
  await user.click(screen.getByRole("button", { name: /paste existing secret/i }));
  await user.type(screen.getByLabelText(/key name/i), "xfer.e412.in");
  await user.type(screen.getByLabelText(/^secret$/i), "not base64!!");
  await user.click(screen.getByRole("button", { name: /^create key$/i }));

  expect(await screen.findByText(/base64/i)).toBeInTheDocument();
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(posted).toBe(false);
});

test("shows an empty state with the artboard's copy and a New key action", async () => {
  mockKeys([]);
  renderWithProviders(<TSIGKeys />);

  expect(await screen.findByText("No TSIG keys yet.")).toBeInTheDocument();
  expect(screen.getByText("No keys")).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: /new key/i }).length).toBeGreaterThan(0);
});

test("the header counts keys and pluralises", async () => {
  mockKeys([key({ id: 1 })]);
  const one = renderWithProviders(<TSIGKeys />);
  expect(await screen.findByText("1 key")).toBeInTheDocument();
  one.unmount();

  mockKeys([key({ id: 1 }), key({ id: 2, name: "b.e412.in." })]);
  renderWithProviders(<TSIGKeys />);
  expect(await screen.findByText("2 keys")).toBeInTheDocument();
});

test("the USED BY column counts the zones that name each key", async () => {
  mockKeys([
    key({ id: 1 }),
    key({ id: 2, name: "solo.e412.in." }),
    key({ id: 3, name: "un.e412.in." }),
  ]);
  mockZones([
    zone({ id: 10, tsig_key_id: 1 }),
    zone({ id: 11, tsig_key_id: 1 }),
    zone({ id: 12, tsig_key_id: 2 }),
    zone({ id: 13, tsig_key_id: 0 }),
  ]);
  renderWithProviders(<TSIGKeys />);
  await waitFor(() => expect(rows()).toHaveLength(3));

  expect(screen.getByText("Used by")).toBeInTheDocument();
  expect(within(rows()[0]).getByText("2 zones")).toBeInTheDocument();
  expect(within(rows()[1]).getByText("1 zone")).toBeInTheDocument();
  // "—", not "0": the column answers "what depends on this", and nothing is
  // not a quantity.
  expect(within(rows()[2]).getByText("Unused")).toBeInTheDocument();
});

test("a key named only by a zone's allow_transfer counts as in use too", async () => {
  mockKeys([key({ id: 1, name: "xfer.e412.in." }), key({ id: 2, name: "solo.e412.in." })]);
  mockZones([
    // Names key 1 as its own signing key, and key 2 in its allow_transfer —
    // one zone, two different kinds of reference, two different keys.
    zone({ id: 10, tsig_key_id: 1, allow_transfer: "key:solo.e412.in." }),
  ]);
  renderWithProviders(<TSIGKeys />);
  await waitFor(() => expect(rows()).toHaveLength(2));

  expect(within(rows()[0]).getByText("1 zone")).toBeInTheDocument();
  expect(within(rows()[1]).getByText("1 zone")).toBeInTheDocument();
});

test("a key named by both tsig_key_id and allow_transfer on the same zone counts once", async () => {
  mockKeys([key({ id: 1, name: "xfer.e412.in." })]);
  mockZones([zone({ id: 10, tsig_key_id: 1, allow_transfer: "key:xfer.e412.in." })]);
  renderWithProviders(<TSIGKeys />);
  await waitFor(() => expect(rows()).toHaveLength(1));

  expect(within(rows()[0]).getByText("1 zone")).toBeInTheDocument();
});

test("a key named only by a zone's notify_to counts as in use too", async () => {
  mockKeys([key({ id: 1, name: "xfer.e412.in." }), key({ id: 2, name: "solo.e412.in." })]);
  mockZones([
    // Names key 1 as its own signing key, and key 2 in its notify_to — one
    // zone, two different kinds of reference, two different keys.
    zone({ id: 10, tsig_key_id: 1, notify_to: "10.0.0.2 key:solo.e412.in." }),
  ]);
  renderWithProviders(<TSIGKeys />);
  await waitFor(() => expect(rows()).toHaveLength(2));

  expect(within(rows()[0]).getByText("1 zone")).toBeInTheDocument();
  expect(within(rows()[1]).getByText("1 zone")).toBeInTheDocument();
});

test("a key named by both allow_transfer and notify_to on the same zone counts once", async () => {
  mockKeys([key({ id: 1, name: "xfer.e412.in." })]);
  mockZones([
    zone({
      id: 10,
      allow_transfer: "key:xfer.e412.in.",
      notify_to: "10.0.0.2 key:xfer.e412.in.",
    }),
  ]);
  renderWithProviders(<TSIGKeys />);
  await waitFor(() => expect(rows()).toHaveLength(1));

  expect(within(rows()[0]).getByText("1 zone")).toBeInTheDocument();
});

// The store refuses to delete a key an ACL names, on the same terms as one named by
// tsig_key_id — so the screen has to say so before the click, not let it 409.
test("a key an allow_transfer names cannot be deleted, and the confirm says why", async () => {
  const user = userEvent.setup();
  let deleted = false;
  mockKeys([key({ id: 5, name: "solo.e412.in." })]);
  mockZones([zone({ id: 10, allow_transfer: "key:solo.e412.in." })]);
  server.use(
    http.delete("/api/v1/tsig-keys/5", () => {
      deleted = true;
      return new HttpResponse(null, { status: 204 });
    }),
  );
  renderWithProviders(<TSIGKeys />);
  await waitFor(() => expect(rows()).toHaveLength(1));

  await user.click(screen.getByRole("button", { name: /actions for solo\.e412\.in\./i }));
  expect(await screen.findByText(/Used by 1 zone\. Remove this key/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /delete key/i })).toBeNull();
  expect(deleted).toBe(false);
});

test("a key a notify_to names cannot be deleted, and the confirm says why", async () => {
  const user = userEvent.setup();
  let deleted = false;
  mockKeys([key({ id: 5, name: "solo.e412.in." })]);
  mockZones([zone({ id: 10, notify_to: "10.0.0.2 key:solo.e412.in." })]);
  server.use(
    http.delete("/api/v1/tsig-keys/5", () => {
      deleted = true;
      return new HttpResponse(null, { status: 204 });
    }),
  );
  renderWithProviders(<TSIGKeys />);
  await waitFor(() => expect(rows()).toHaveLength(1));

  await user.click(screen.getByRole("button", { name: /actions for solo\.e412\.in\./i }));
  expect(await screen.findByText(/Used by 1 zone\. Remove this key/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /delete key/i })).toBeNull();
  expect(deleted).toBe(false);
});

test("a key a zone uses cannot be deleted, and the confirm says why", async () => {
  const user = userEvent.setup();
  let deleted = false;
  mockKeys([key({ id: 5 })]);
  mockZones([zone({ id: 10, tsig_key_id: 5 }), zone({ id: 11, tsig_key_id: 5 })]);
  server.use(
    http.delete("/api/v1/tsig-keys/5", () => {
      deleted = true;
      return new HttpResponse(null, { status: 204 });
    }),
  );
  renderWithProviders(<TSIGKeys />);
  await waitFor(() => expect(rows()).toHaveLength(1));

  await user.click(screen.getByRole("button", { name: /actions for xfer\.e412\.in\./i }));
  expect(await screen.findByText(/Used by 2 zones\. Remove this key/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /delete key/i })).toBeNull();
  expect(deleted).toBe(false);
});

test("unavailable usage blocks deletion and renaming until a successful retry", async () => {
  const user = userEvent.setup();
  mockKeys([key()]);
  server.use(
    http.get("/api/v1/zones", () => HttpResponse.json({ error: "failed" }, { status: 400 })),
  );
  renderWithProviders(<TSIGKeys />);
  await user.click(await screen.findByRole("button", { name: /actions for xfer/i }));
  expect(await screen.findByText("Usage unavailable")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Delete key" })).toBeNull();
  const retry = await screen.findByRole("button", { name: "Check again" }, { timeout: 3000 });
  mockZones([]);
  await user.click(retry);
  expect(await screen.findByRole("button", { name: "Delete key" })).toBeEnabled();
});

test("a 409 explains a key coming into use after opening the dialog", async () => {
  const user = userEvent.setup();
  mockKeys([key({ id: 5 })]);
  server.use(
    http.get("/api/v1/zones", () => HttpResponse.json([])),
    http.delete("/api/v1/tsig-keys/5", () =>
      HttpResponse.json({ error: "resource in use" }, { status: 409 }),
    ),
  );
  const errorSpy = vi.spyOn(toast, "error");
  renderWithProviders(<TSIGKeys />);
  await waitFor(() => expect(rows()).toHaveLength(1));

  await user.click(screen.getByRole("button", { name: /actions for xfer\.e412\.in\./i }));
  await user.click(await screen.findByRole("button", { name: "Delete key" }));
  const confirm = await screen.findByRole("button", { name: /^delete key$/i });
  expect(confirm).toBeEnabled();
  await user.click(confirm);

  await waitFor(() =>
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/is in use by a zone/i)),
  );
});

test("a failed delete shows a toast and leaves the key in the list", async () => {
  const user = userEvent.setup();
  mockKeys([key({ id: 7, name: "legacy-xfer.e412.in." })]);
  server.use(
    http.delete("/api/v1/tsig-keys/7", () => HttpResponse.json({ error: "boom" }, { status: 500 })),
  );
  const errorSpy = vi.spyOn(toast, "error");

  renderWithProviders(<TSIGKeys />);
  await waitFor(() => expect(rows()).toHaveLength(1));

  await user.click(screen.getByRole("button", { name: /actions for legacy-xfer\.e412\.in\./i }));
  await user.click(await screen.findByRole("button", { name: "Delete key" }));
  await user.click(await screen.findByRole("button", { name: /^delete key$/i }));

  await waitFor(() =>
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringMatching(/couldn't delete legacy-xfer\.e412\.in\./i),
    ),
  );
  expect(rows()).toHaveLength(1);
});

test("a rejected create keeps the row open and reports the server's reason", async () => {
  const user = userEvent.setup();
  mockKeys([]);
  server.use(
    http.post("/api/v1/tsig-keys", () =>
      HttpResponse.json({ error: "a TSIG key with that name already exists" }, { status: 409 }),
    ),
  );
  const errorSpy = vi.spyOn(toast, "error");

  renderWithProviders(<TSIGKeys />);
  await openCreateRow(user);
  await user.type(screen.getByLabelText(/key name/i), "xfer.e412.in");
  await user.click(screen.getByRole("button", { name: /^create key$/i }));

  await waitFor(() =>
    expect(errorSpy).toHaveBeenCalledWith("a TSIG key with that name already exists"),
  );
  expect(screen.getByLabelText(/key name/i)).toBeInTheDocument();
});

// A first load that failed has nothing to fall back to, so it says so
// instead of rendering an empty list that reads as "you have no keys".
test("a failed load says so rather than showing an empty list", async () => {
  server.use(
    http.get("/api/v1/tsig-keys", () => HttpResponse.json({ error: "boom" }, { status: 500 })),
  );
  renderWithProviders(<TSIGKeys />);

  // `timeout` because the query client retries once with a backoff before
  // the failure is final (see lib/query-client.ts).
  expect(
    await screen.findByText(/couldn't load tsig keys/i, undefined, { timeout: 3000 }),
  ).toBeInTheDocument();
  expect(screen.queryByText("No TSIG keys yet.")).not.toBeInTheDocument();
});

test("a key a zone names cannot be renamed, and the row says why", async () => {
  const user = userEvent.setup();
  mockKeys([key({ id: 5, name: "xfer.e412.in." })]);
  mockZones([zone({ id: 10, tsig_key_id: 5 })]);
  renderWithProviders(<TSIGKeys />);
  await waitFor(() => expect(rows()).toHaveLength(1));

  await user.click(screen.getByRole("button", { name: /actions for xfer\.e412\.in\./i }));
  await user.click(await screen.findByRole("button", { name: "Edit key" }));

  expect(await screen.findByLabelText(/key name/i)).toBeDisabled();
  expect(screen.getByText("Used by 1 zone. The name is locked.")).toBeInTheDocument();
  // The secret is the thing anyone edits a used key for, and it stays open.
  expect(screen.getByLabelText(/^secret$/i)).toBeEnabled();
});

test("a key nothing names can still be renamed", async () => {
  const user = userEvent.setup();
  let body: unknown;
  mockKeys([key({ id: 5, name: "solo.e412.in." })]);
  mockZones([]);
  server.use(
    http.put("/api/v1/tsig-keys/5", async ({ request }) => {
      body = await request.json();
      return new HttpResponse(null, { status: 204 });
    }),
  );
  renderWithProviders(<TSIGKeys />);
  await waitFor(() => expect(rows()).toHaveLength(1));

  await user.click(screen.getByRole("button", { name: /actions for solo\.e412\.in\./i }));
  await user.click(await screen.findByRole("button", { name: "Edit key" }));
  const name = await screen.findByLabelText(/key name/i);
  expect(name).toBeEnabled();
  await user.clear(name);
  await user.type(name, "renamed.e412.in");
  await user.click(screen.getByRole("button", { name: /^save changes$/i }));

  await waitFor(() =>
    expect(body).toEqual({
      name: "renamed.e412.in",
      algorithm: "hmac-sha256.",
      secret: SECRET_256,
    }),
  );
});

// The guard above reads the zones list, so it is blind whenever that list failed to
// load — the same hole the delete guard has.
test("a 409 on save lands on the name field in the server's own words", async () => {
  const user = userEvent.setup();
  mockKeys([key({ id: 5, name: "xfer.e412.in." })]);
  server.use(
    http.get("/api/v1/zones", () => HttpResponse.json([])),
    http.put("/api/v1/tsig-keys/5", () =>
      HttpResponse.json({ error: "renaming a key a zone names is refused" }, { status: 409 }),
    ),
  );
  renderWithProviders(<TSIGKeys />);
  await waitFor(() => expect(rows()).toHaveLength(1));

  await user.click(screen.getByRole("button", { name: /actions for xfer\.e412\.in\./i }));
  await user.click(await screen.findByRole("button", { name: "Edit key" }));
  const name = await screen.findByLabelText(/key name/i);
  await user.clear(name);
  await user.type(name, "renamed.e412.in");
  await user.click(screen.getByRole("button", { name: /^save changes$/i }));

  expect(await screen.findByText("renaming a key a zone names is refused")).toBeInTheDocument();
  // The row stays open on the attempted value, so it can be corrected.
  expect(screen.getByLabelText(/key name/i)).toHaveValue("renamed.e412.in");
});

// pointer-events-none only stops the pointer: the buttons kept their place
// in the tab order, still fired on Enter, and told assistive tech nothing.
test("editing one key disables other rows’ action buttons", async () => {
  const user = userEvent.setup();
  mockKeys([key({ id: 1, name: "xfer.e412.in." }), key({ id: 2, name: "other.e412.in." })]);
  mockZones([]);
  renderWithProviders(<TSIGKeys />);
  await waitFor(() => expect(rows()).toHaveLength(2));

  await user.click(screen.getByRole("button", { name: /actions for xfer\.e412\.in\./i }));
  await user.click(await screen.findByRole("button", { name: "Edit key" }));
  await screen.findByLabelText(/key name/i);

  const edit = screen.getByRole("button", { name: /actions for other\.e412\.in\./i });
  expect(edit).toBeDisabled();

  // Keyboard activation is what pointer-events could never stop.
  edit.focus();
  await user.keyboard("{Enter}");
  expect(screen.queryByRole("dialog")).toBeNull();
});

// --- replica mode ---------------------------------------------------------

test("a replica says who manages it, stops key edits and still reveals a secret", async () => {
  mockKeys([key({ id: 1, name: "xfer.e412.in.", secret: SECRET_256 })]);
  mockZones([]);
  server.use(...replicaHandlers("https://main.lan"));

  renderWithProviders(<TSIGKeys />);

  expect(await screen.findByText("Managed by the main")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "New key" })).toBeDisabled();
  await userEvent.setup().click(screen.getByRole("button", { name: "Actions for xfer.e412.in." }));
  expect(screen.queryByRole("button", { name: /edit key|delete key/i })).toBeNull();
  await userEvent.setup().keyboard("{Escape}");
  expect(screen.getByRole("button", { name: "Show the secret for xfer.e412.in." })).toBeEnabled();
});
