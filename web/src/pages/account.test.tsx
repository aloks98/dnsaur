import { MemoryRouter } from "react-router";
import { delay, http, HttpResponse } from "msw";
import { toast } from "sonner";
import { expect, test, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { server } from "../test/msw-server";
import { renderWithProviders } from "../test/render";
import { makeQueryClient } from "../lib/query-client";
import type { ApiToken, MeResponse } from "../api/types";
import { Account } from "./account";

const TOTP_SECRET = "JBSWY3DPEHPK3PXP";
const TOTP_QR_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function renderWithQueryClient(ui: ReactElement): { client: QueryClient } {
  const client = makeQueryClient();
  const defaults = client.getDefaultOptions();
  client.setDefaultOptions({ ...defaults, mutations: { ...defaults.mutations, gcTime: 0 } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
  return { client };
}

/** Every value any mutation on the page is still holding onto — results and
 * the variables they were called with alike. */
function mutationStateJson(client: QueryClient): string {
  return JSON.stringify(
    client
      .getMutationCache()
      .getAll()
      .map((m) => ({ variables: m.state.variables, data: m.state.data })),
  );
}

function mockMe(overrides: Partial<MeResponse> = {}) {
  const me: MeResponse = { id: 1, username: "admin", totp_enabled: false, ...overrides };
  server.use(http.get("/api/v1/auth/me", () => HttpResponse.json(me)));
}

function mockTokens(tokens: ApiToken[]) {
  server.use(http.get("/api/v1/tokens", () => HttpResponse.json(tokens)));
}

function sampleToken(overrides: Partial<ApiToken> = {}): ApiToken {
  return {
    id: 1,
    user_id: 1,
    kind: "api",
    name: "Home Assistant",
    scope: "read",
    created_at: Date.now() - 5 * 24 * 60 * 60 * 1000,
    // Every API token is non-expiring; only sessions carry an expiry.
    expires_at: 0,
    last_used: 0,
    ...overrides,
  };
}

test("shows a loading skeleton, then both sections, once account data arrives", async () => {
  server.use(
    http.get("/api/v1/auth/me", async () => {
      await delay(30);
      return HttpResponse.json({ id: 1, username: "admin", totp_enabled: false });
    }),
  );
  mockTokens([]);

  renderWithProviders(<Account />);

  expect(screen.queryByText("Two-factor authentication")).not.toBeInTheDocument();
  expect(await screen.findByText("Two-factor authentication")).toBeInTheDocument();
  expect(screen.getByText("API tokens")).toBeInTheDocument();
});

test("shows an alert when the account fails to load", async () => {
  server.use(
    http.get("/api/v1/auth/me", () => HttpResponse.json({ error: "boom" }, { status: 500 })),
  );

  renderWithProviders(<Account />);

  expect(
    await screen.findByText(/couldn't load your account/i, undefined, { timeout: 3000 }),
  ).toBeInTheDocument();
});

test("changes the password, sending the current one with it", async () => {
  mockMe();
  mockTokens([]);
  let sent: unknown;
  server.use(
    http.post("/api/v1/auth/password", async ({ request }) => {
      sent = await request.json();
      return new HttpResponse(null, { status: 204 });
    }),
  );
  const success = vi.spyOn(toast, "success");

  renderWithProviders(<Account />);
  await screen.findByText("Two-factor authentication");

  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Change" }));
  await user.type(screen.getByLabelText(/current password/i), "password123");
  await user.type(screen.getByLabelText(/^new password$/i), "new-password1");
  await user.type(screen.getByLabelText(/confirm new password/i), "new-password1");
  await user.click(screen.getByRole("button", { name: /change password/i }));

  await waitFor(() =>
    expect(sent).toEqual({ current_password: "password123", new_password: "new-password1" }),
  );
  // The toast says the other sessions went with it: the server revokes them
  // and nothing else on screen would tell the admin that happened.
  await waitFor(() => expect(success).toHaveBeenCalledWith(expect.stringMatching(/signed out/i)));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

test("a mistyped confirmation never reaches the server", async () => {
  mockMe();
  mockTokens([]);
  let calls = 0;
  server.use(
    http.post("/api/v1/auth/password", () => {
      calls++;
      return new HttpResponse(null, { status: 204 });
    }),
  );

  renderWithProviders(<Account />);
  await screen.findByText("Two-factor authentication");

  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Change" }));
  await user.type(screen.getByLabelText(/current password/i), "password123");
  await user.type(screen.getByLabelText(/^new password$/i), "new-password1");
  await user.type(screen.getByLabelText(/confirm new password/i), "new-passwordX");
  await user.click(screen.getByRole("button", { name: /change password/i }));

  expect(await screen.findByText(/passwords don't match/i)).toBeInTheDocument();
  expect(calls).toBe(0);
});

// A wrong current password is a 400, not a 401, so it must land on the field
// that was wrong rather than as a toast about a session that is still fine.
test("a wrong current password is shown on the field", async () => {
  mockMe();
  mockTokens([]);
  server.use(
    http.post("/api/v1/auth/password", () =>
      HttpResponse.json({ error: "current password is wrong" }, { status: 400 }),
    ),
  );

  renderWithProviders(<Account />);
  await screen.findByText("Two-factor authentication");

  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Change" }));
  await user.type(screen.getByLabelText(/current password/i), "wrong-password");
  await user.type(screen.getByLabelText(/^new password$/i), "new-password1");
  await user.type(screen.getByLabelText(/confirm new password/i), "new-password1");
  await user.click(screen.getByRole("button", { name: /change password/i }));

  expect(await screen.findByText(/current password is wrong/i)).toBeInTheDocument();
});

test("logs every other session out", async () => {
  mockMe();
  mockTokens([]);
  let called = 0;
  server.use(
    http.delete("/api/v1/auth/sessions", () => {
      called++;
      return new HttpResponse(null, { status: 204 });
    }),
  );
  const success = vi.spyOn(toast, "success");

  renderWithProviders(<Account />);
  await screen.findByText("Two-factor authentication");

  await userEvent.setup().click(screen.getByRole("button", { name: /sign out others/i }));

  await waitFor(() => expect(called).toBe(1));
  await waitFor(() => expect(success).toHaveBeenCalledWith("Other sessions signed out"));
});

test("two-factor status and setup action match the current account", async () => {
  mockMe({ totp_enabled: false });
  mockTokens([]);
  const off = renderWithProviders(<Account />);
  await screen.findByText("Two-factor authentication");
  expect(screen.getByRole("button", { name: /^set up 2fa$/i })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /^disable 2fa$/i })).not.toBeInTheDocument();
  expect(screen.getByText(/^off$/i)).toBeInTheDocument();
  off.unmount();

  mockMe({ totp_enabled: true });
  renderWithProviders(<Account />);
  await screen.findByText("Two-factor authentication");
  expect(screen.getByRole("button", { name: /^disable 2fa$/i })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /^set up 2fa$/i })).not.toBeInTheDocument();
  expect(screen.getByText(/^on$/i)).toBeInTheDocument();
});

// Required test (c): start -> confirm with a code -> `me` refetches and the
// card reflects the newly-enabled state.
test("TOTP enable: start then confirm with a code refetches me and flips the card to enabled", async () => {
  const user = userEvent.setup();
  let totpEnabled = false;
  let confirmBody: unknown;
  server.use(
    http.get("/api/v1/auth/me", () =>
      HttpResponse.json({ id: 1, username: "admin", totp_enabled: totpEnabled }),
    ),
    http.post("/api/v1/auth/totp/start", () =>
      HttpResponse.json({
        secret: "JBSWY3DPEHPK3PXP",
        otpauth_url: "otpauth://totp/dnsaur:admin?secret=JBSWY3DPEHPK3PXP&issuer=dnsaur",
        qr_png: TOTP_QR_PNG,
      }),
    ),
    http.post("/api/v1/auth/totp/confirm", async ({ request }) => {
      confirmBody = await request.json();
      totpEnabled = true;
      return new HttpResponse(null, { status: 204 });
    }),
  );
  mockTokens([]);
  const successSpy = vi.spyOn(toast, "success");

  renderWithProviders(<Account />);
  await screen.findByText("Two-factor authentication");

  await user.click(screen.getByRole("button", { name: /^set up 2fa$/i }));

  expect(await screen.findByRole("dialog", { name: /set up two-factor/i })).toBeInTheDocument();
  expect(await screen.findByText("JBSWY3DPEHPK3PXP")).toBeInTheDocument();
  // The QR is whatever the server drew, shown as-is — nothing in the bundle
  // re-encodes the otpauth:// URL.
  expect(await screen.findByRole("img", { name: /qr code/i })).toHaveAttribute(
    "src",
    `data:image/png;base64,${TOTP_QR_PNG}`,
  );
  expect(screen.getByText(/setting up/i)).toBeInTheDocument();

  await user.type(screen.getByLabelText("Confirm current password"), "password123");
  await user.type(screen.getByLabelText(/verification code/i), "123456");
  await user.click(screen.getByRole("button", { name: /^turn on 2fa$/i }));

  await waitFor(() =>
    expect(confirmBody).toEqual({
      current_password: "password123",
      secret: "JBSWY3DPEHPK3PXP",
      code: "123456",
    }),
  );
  await waitFor(() => expect(successSpy).toHaveBeenCalledWith("Two-factor authentication enabled"));

  // me was invalidated and refetched — the card now shows the enabled state.
  expect(await screen.findByRole("button", { name: /^disable 2fa$/i })).toBeInTheDocument();
});

test("TOTP enable: dismissing without confirming clears the setup key and QR from the DOM", async () => {
  const user = userEvent.setup();
  mockMe({ totp_enabled: false });
  server.use(
    http.post("/api/v1/auth/totp/start", () =>
      HttpResponse.json({
        secret: "JBSWY3DPEHPK3PXP",
        otpauth_url: "otpauth://totp/dnsaur:admin?secret=JBSWY3DPEHPK3PXP&issuer=dnsaur",
        qr_png: TOTP_QR_PNG,
      }),
    ),
  );
  mockTokens([]);

  renderWithProviders(<Account />);
  await screen.findByText("Two-factor authentication");

  await user.click(screen.getByRole("button", { name: /^set up 2fa$/i }));
  expect(await screen.findByText("JBSWY3DPEHPK3PXP")).toBeInTheDocument();
  expect(await screen.findByRole("img", { name: /qr code/i })).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: /^cancel$/i }));

  await waitFor(() => expect(screen.queryByText("JBSWY3DPEHPK3PXP")).not.toBeInTheDocument());
  expect(screen.queryByRole("img", { name: /qr code/i })).not.toBeInTheDocument();
  // Still off — nothing was confirmed.
  expect(screen.getByRole("button", { name: /^set up 2fa$/i })).toBeInTheDocument();
});

// The leak the DOM assertions above can't see.
test("TOTP enable: the shared secret is gone from mutation state once enrollment finishes", async () => {
  const user = userEvent.setup();
  let totpEnabled = false;
  server.use(
    http.get("/api/v1/auth/me", () =>
      HttpResponse.json({ id: 1, username: "admin", totp_enabled: totpEnabled }),
    ),
    http.post("/api/v1/auth/totp/start", () =>
      HttpResponse.json({
        secret: TOTP_SECRET,
        otpauth_url: `otpauth://totp/dnsaur:admin?secret=${TOTP_SECRET}&issuer=dnsaur`,
        qr_png: TOTP_QR_PNG,
      }),
    ),
    http.post("/api/v1/auth/totp/confirm", () => {
      totpEnabled = true;
      return new HttpResponse(null, { status: 204 });
    }),
  );
  mockTokens([]);

  const { client } = renderWithQueryClient(<Account />);
  await screen.findByText("Two-factor authentication");

  await user.click(screen.getByRole("button", { name: /^set up 2fa$/i }));
  await screen.findByText(TOTP_SECRET);
  // Sanity check: while the flow is open the secret genuinely is in
  // mutation state, so the assertion below is testing something.
  expect(mutationStateJson(client)).toContain(TOTP_SECRET);

  await user.type(screen.getByLabelText("Confirm current password"), "password123");
  await user.type(screen.getByLabelText(/verification code/i), "123456");
  await user.click(screen.getByRole("button", { name: /^turn on 2fa$/i }));

  await waitFor(() => expect(mutationStateJson(client)).not.toContain(TOTP_SECRET));
  expect(screen.queryByText(TOTP_SECRET)).not.toBeInTheDocument();
});

test("TOTP disable: a valid code disables 2FA, me refetches, and the code doesn't linger", async () => {
  const user = userEvent.setup();
  let totpEnabled = true;
  let disableBody: unknown;
  server.use(
    http.get("/api/v1/auth/me", () =>
      HttpResponse.json({ id: 1, username: "admin", totp_enabled: totpEnabled }),
    ),
    http.post("/api/v1/auth/totp/disable", async ({ request }) => {
      disableBody = await request.json();
      totpEnabled = false;
      return new HttpResponse(null, { status: 204 });
    }),
  );
  mockTokens([]);

  const { client } = renderWithQueryClient(<Account />);
  await screen.findByText("Two-factor authentication");
  await user.click(screen.getByRole("button", { name: /^disable 2fa$/i }));

  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByLabelText("Confirm current password"), "password123");
  await user.type(within(dialog).getByLabelText(/verification code/i), "654321");
  await user.click(within(dialog).getByRole("button", { name: /^disable 2fa$/i }));

  await waitFor(() =>
    expect(disableBody).toEqual({ current_password: "password123", code: "654321" }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(await screen.findByRole("button", { name: /^set up 2fa$/i })).toBeInTheDocument();
  // Lower stakes than the shared secret (single-use, time-limited) but the
  // same lingering-variables leak, closed the same way.
  await waitFor(() => expect(mutationStateJson(client)).not.toContain("654321"));
  expect(mutationStateJson(client)).not.toContain("password123");
});

test("TOTP disable: an invalid code shows an inline error and keeps the dialog open", async () => {
  const user = userEvent.setup();
  mockMe({ totp_enabled: true });
  server.use(
    http.post("/api/v1/auth/totp/disable", () =>
      HttpResponse.json({ error: "invalid code" }, { status: 400 }),
    ),
  );
  mockTokens([]);

  renderWithProviders(<Account />);
  await screen.findByText("Two-factor authentication");
  await user.click(screen.getByRole("button", { name: /^disable 2fa$/i }));

  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByLabelText("Confirm current password"), "password123");
  await user.type(within(dialog).getByLabelText(/verification code/i), "000000");
  await user.click(within(dialog).getByRole("button", { name: /^disable 2fa$/i }));

  expect(await within(dialog).findByText(/invalid code/i)).toBeInTheDocument();
  expect(screen.getByRole("dialog")).toBeInTheDocument();
});

test("shows an EmptyState with a New token action when there are no tokens", async () => {
  mockMe();
  mockTokens([]);

  renderWithProviders(<Account />);

  expect(await screen.findByText("No API tokens yet")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /new token/i })).toBeInTheDocument();
});

test("the empty state opens the token dialog and stays available on cancel", async () => {
  mockMe();
  mockTokens([]);

  const user = userEvent.setup();
  renderWithProviders(<Account />);
  await screen.findByText(/no api tokens yet/i);
  await user.click(screen.getByRole("button", { name: /new token/i }));

  const dialog = await screen.findByRole("dialog", { name: "New API token" });
  expect(within(dialog).getByLabelText("Scope")).toHaveValue("read");
  expect(within(dialog).getByLabelText("Expires")).toHaveValue("never");
  await user.click(within(dialog).getByText("Cancel"));
  expect(await screen.findByRole("button", { name: "New token" })).toBeInTheDocument();
});

test("renders the tokens table with name, scope, and relative created/last-used times", async () => {
  mockMe();
  mockTokens([
    sampleToken({ id: 1, name: "Home Assistant", scope: "read", last_used: Date.now() - 60_000 }),
    sampleToken({ id: 2, name: "CI script", scope: "write", last_used: 0 }),
    sampleToken({ id: 3, name: "monitor", scope: "mcp:read" }),
    sampleToken({ id: 4, name: "editor", scope: "mcp:write" }),
  ]);

  renderWithProviders(<Account />);
  await screen.findByText("Home Assistant");

  for (const label of [
    "REST read-only",
    "REST read & write",
    "MCP read-only",
    "MCP read & write",
  ]) {
    expect(screen.getByText(label)).toBeInTheDocument();
  }
  expect(screen.getByText("CI script")).toBeInTheDocument();

  // last_used: 0 reads as "never" (relativeTime's sentinel), not an epoch date.
  const rows = document.querySelectorAll<HTMLElement>('[data-slot="token-row"]');
  expect(within(rows[1]).getAllByText("Never").length).toBeGreaterThanOrEqual(1);
});

test("shows how long a token with an expiry has left", async () => {
  mockMe();
  mockTokens([
    sampleToken({ id: 1, name: "Expiring", expires_at: Date.now() + 30 * 24 * 60 * 60 * 1000 }),
    sampleToken({ id: 2, name: "Forever", expires_at: 0 }),
  ]);

  renderWithProviders(<Account />);
  await screen.findByText("Expiring");

  const rows = document.querySelectorAll<HTMLElement>('[data-slot="token-row"]');
  expect(within(rows[0]).getByText(/in 29d|in 30d/)).toBeInTheDocument();
  expect(within(rows[1]).getAllByText("Never").length).toBeGreaterThanOrEqual(1);
});

test("the create dialog sends the chosen expiry as a unix-ms stamp", async () => {
  mockMe();
  mockTokens([]);
  let sent: { name: string; scope: string; expires_at?: number } | undefined;
  server.use(
    http.post("/api/v1/tokens", async ({ request }) => {
      sent = (await request.json()) as typeof sent;
      return HttpResponse.json({ id: 7, token: "plaintext-once" }, { status: 201 });
    }),
  );

  renderWithProviders(<Account />);
  await screen.findByText("No API tokens yet");

  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /new token/i }));
  await user.type(screen.getByLabelText("Token name"), "ci");
  await user.selectOptions(screen.getByLabelText("Expires"), "90");
  await user.click(screen.getByRole("button", { name: /^create token$/i }));

  const ninetyDays = 90 * 24 * 60 * 60 * 1000;
  await waitFor(() => expect(sent).toBeDefined());
  expect(sent?.expires_at).toBeGreaterThan(Date.now() + ninetyDays - 60_000);
  expect(sent?.expires_at).toBeLessThan(Date.now() + ninetyDays + 60_000);
});

test("the create dialog omits expires_at when the token should never expire", async () => {
  mockMe();
  mockTokens([]);
  let sent: Record<string, unknown> | undefined;
  server.use(
    http.post("/api/v1/tokens", async ({ request }) => {
      sent = (await request.json()) as Record<string, unknown>;
      return HttpResponse.json({ id: 8, token: "plaintext-once" }, { status: 201 });
    }),
  );

  renderWithProviders(<Account />);
  await screen.findByText("No API tokens yet");

  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /new token/i }));
  await user.type(screen.getByLabelText("Token name"), "forever");
  await user.click(screen.getByRole("button", { name: /^create token$/i }));

  await waitFor(() => expect(sent).toBeDefined());
  // Absent, not 0: the server reads a missing field as "never" and would
  // refuse an explicit stamp that is not in the future.
  expect(sent).not.toHaveProperty("expires_at");
});

// Required test (d): the API omits token_hash, and the table must never
// render it even if a future server bug leaks it into the response.
test("the tokens table never renders a token_hash, even if the server response includes one", async () => {
  mockMe();
  server.use(
    http.get("/api/v1/tokens", () =>
      HttpResponse.json([
        {
          id: 1,
          user_id: 1,
          kind: "api",
          name: "Home Assistant",
          token_hash: "sha256:super-secret-hash-should-never-render",
          scope: "read",
          created_at: Date.now(),
          expires_at: 0,
          last_used: 0,
        },
      ]),
    ),
  );

  renderWithProviders(<Account />);
  await screen.findByText("Home Assistant");

  expect(screen.queryByText(/super-secret-hash-should-never-render/i)).not.toBeInTheDocument();
  expect(screen.queryByText(/token_hash/i)).not.toBeInTheDocument();
});

test.each([
  ["write", "REST read & write"],
  ["mcp:read", "MCP read-only"],
  ["mcp:write", "MCP read & write"],
])("the new-token dialog posts the selected %s scope", async (scope, label) => {
  const user = userEvent.setup();
  let body: unknown;
  mockMe();
  mockTokens([]);
  server.use(
    http.post("/api/v1/tokens", async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ id: 1, token: "dnsaur_pat_abcdef123456" }, { status: 201 });
    }),
  );

  renderWithProviders(<Account />);
  await screen.findByText(/no api tokens yet/i);
  await user.click(screen.getByRole("button", { name: /new token/i }));

  const row = await screen.findByRole("dialog", { name: "New API token" });
  await user.type(within(row).getByLabelText(/^token name$/i), "grafana");
  await user.selectOptions(
    within(row).getByLabelText(/^scope$/i),
    within(row).getByRole("option", { name: label }),
  );
  await user.click(within(row).getByRole("button", { name: /^create token$/i }));

  await waitFor(() => expect(body).toEqual({ name: "grafana", scope }));
});

test("creating a token reveals the plaintext exactly once, then it's gone", async () => {
  const user = userEvent.setup();
  mockMe();
  let tokensState: ApiToken[] = [];
  let createBody: unknown;
  server.use(
    http.get("/api/v1/tokens", () => HttpResponse.json(tokensState)),
    http.post("/api/v1/tokens", async ({ request }) => {
      createBody = await request.json();
      const created = sampleToken({ id: 7, name: "Home Assistant", scope: "read" });
      tokensState = [...tokensState, created];
      return HttpResponse.json({ id: 7, token: "dnsaur_pat_abcdef123456" }, { status: 201 });
    }),
  );
  renderWithProviders(<Account />);
  await screen.findByText("No API tokens yet");

  await user.click(screen.getByRole("button", { name: /new token/i }));
  const createDialog = await screen.findByRole("dialog", { name: "New API token" });
  await user.type(within(createDialog).getByLabelText(/^token name$/i), "Home Assistant");
  await user.click(within(createDialog).getByRole("button", { name: /^create token$/i }));

  await waitFor(() => expect(createBody).toEqual({ name: "Home Assistant", scope: "read" }));
  expect(await screen.findByRole("dialog", { name: "API token created" })).toBeInTheDocument();
  expect(screen.getByText("dnsaur_pat_abcdef123456")).toBeInTheDocument();
  await user.keyboard("{Escape}");
  expect(await screen.findByRole("dialog", { name: /have you saved/i })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Back to token" }));
  expect(screen.getByText("dnsaur_pat_abcdef123456")).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: /i.ve saved it/i }));

  await waitFor(() =>
    expect(screen.queryByText("dnsaur_pat_abcdef123456")).not.toBeInTheDocument(),
  );

  // The row now exists, but only its name/scope show — never the plaintext.
  expect(await screen.findByText("Home Assistant")).toBeInTheDocument();
  expect(screen.queryByText("dnsaur_pat_abcdef123456")).not.toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: /new token/i }));
  expect(await screen.findByLabelText(/^token name$/i)).toBeInTheDocument();
  expect(screen.queryByText("dnsaur_pat_abcdef123456")).not.toBeInTheDocument();
});

/** Reveal a freshly created token and hand back the banner's Copy button. */
async function revealToken(user: ReturnType<typeof userEvent.setup>) {
  mockMe();
  server.use(
    http.get("/api/v1/tokens", () => HttpResponse.json([])),
    http.post("/api/v1/tokens", () =>
      HttpResponse.json({ id: 7, token: "dnsaur_pat_abcdef123456" }, { status: 201 }),
    ),
  );

  renderWithProviders(<Account />);
  await screen.findByText("No API tokens yet");
  await user.click(screen.getByRole("button", { name: /new token/i }));
  const row = await screen.findByRole("dialog", { name: "New API token" });
  await user.type(within(row).getByLabelText(/^token name$/i), "Home Assistant");
  await user.click(within(row).getByRole("button", { name: /^create token$/i }));

  await screen.findByText("dnsaur_pat_abcdef123456");
  return screen.getByRole("button", { name: /copy token/i });
}

// `navigator.clipboard` is undefined outside a secure context, which is exactly
// where a homelab instance reached over plain HTTP lives.
test("a clipboard the browser won't hand over is reported, not toasted as success", async () => {
  const user = userEvent.setup();
  const successSpy = vi.spyOn(toast, "success");
  const errorSpy = vi.spyOn(toast, "error");
  vi.spyOn(navigator, "clipboard", "get").mockReturnValue(
    undefined as unknown as Navigator["clipboard"],
  );

  await user.click(await revealToken(user));

  await waitFor(() => expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/couldn't/i)));
  expect(successSpy).not.toHaveBeenCalledWith("Token copied");
  // And the token is still on screen to copy by hand.
  expect(screen.getByText("dnsaur_pat_abcdef123456")).toBeInTheDocument();
});

test("a clipboard write that fails is reported too, not assumed to have worked", async () => {
  const user = userEvent.setup();
  const successSpy = vi.spyOn(toast, "success");
  const errorSpy = vi.spyOn(toast, "error");
  vi.spyOn(navigator, "clipboard", "get").mockReturnValue({
    writeText: () => Promise.reject(new Error("denied")),
  } as unknown as Navigator["clipboard"]);

  await user.click(await revealToken(user));

  await waitFor(() => expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/couldn't/i)));
  expect(successSpy).not.toHaveBeenCalledWith("Token copied");
});

test("a clipboard write that lands says so", async () => {
  const user = userEvent.setup();
  const successSpy = vi.spyOn(toast, "success");
  const written: string[] = [];
  vi.spyOn(navigator, "clipboard", "get").mockReturnValue({
    writeText: (text: string) => {
      written.push(text);
      return Promise.resolve();
    },
  } as unknown as Navigator["clipboard"]);

  await user.click(await revealToken(user));

  await waitFor(() => expect(successSpy).toHaveBeenCalledWith("Token copied"));
  expect(written).toEqual(["dnsaur_pat_abcdef123456"]);
});

test("token details lead to a named revoke confirmation", async () => {
  mockMe();
  mockTokens([sampleToken({ id: 3, name: "CI script" })]);

  renderWithProviders(<Account />);
  await screen.findByText("CI script");

  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Details for CI script" }));
  const details = await screen.findByRole("dialog", { name: "CI script" });
  await user.click(within(details).getByText("Revoke token"));
  expect(within(await screen.findByRole("alertdialog")).getByText("CI script")).toBeInTheDocument();
});

// Required test (b): revoke DELETEs the token and its row disappears.
test("revoking a token DELETEs it and the row disappears", async () => {
  const user = userEvent.setup();
  mockMe();
  let tokensState: ApiToken[] = [sampleToken({ id: 3, name: "CI script" })];
  let deletedId: number | null = null;
  server.use(
    http.get("/api/v1/tokens", () => HttpResponse.json(tokensState)),
    http.delete("/api/v1/tokens/:id", ({ params }) => {
      deletedId = Number(params.id);
      tokensState = tokensState.filter((t) => t.id !== deletedId);
      return new HttpResponse(null, { status: 204 });
    }),
  );
  const successSpy = vi.spyOn(toast, "success");

  renderWithProviders(<Account />);
  await screen.findByText("CI script");

  await user.click(screen.getByRole("button", { name: /revoke ci script/i }));
  // The revoke confirmation is an AlertDialog (role="alertdialog"), not a
  // plain Dialog — distinct from the create/enable/disable dialogs below.
  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).getByText(/revoke this token/i)).toBeInTheDocument();
  await user.click(within(dialog).getByRole("button", { name: /^revoke$/i }));

  await waitFor(() => expect(deletedId).toBe(3));
  await waitFor(() => expect(screen.queryByText("CI script")).not.toBeInTheDocument());
  await waitFor(() => expect(successSpy).toHaveBeenCalledWith("Token revoked"));
  expect(await screen.findByText("No API tokens yet")).toBeInTheDocument();
});

test("a failed token creation surfaces the server's error in the dialog and keeps the values", async () => {
  const user = userEvent.setup();
  mockMe();
  mockTokens([]);
  server.use(
    http.post("/api/v1/tokens", () =>
      HttpResponse.json({ error: "name required" }, { status: 400 }),
    ),
  );

  renderWithProviders(<Account />);
  await screen.findByText("No API tokens yet");
  await user.click(screen.getByRole("button", { name: /new token/i }));
  const row = await screen.findByRole("dialog", { name: "New API token" });
  await user.type(within(row).getByLabelText(/^token name$/i), "Anything");
  await user.click(within(row).getByRole("button", { name: /^create token$/i }));

  expect(await within(row).findByRole("alert")).toHaveTextContent("name required");
  // Keep the draft available for correction.
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  expect(within(row).getByLabelText(/^token name$/i)).toHaveValue("Anything");
});

test("a server with passkeys off links to configuration without listing devices", async () => {
  mockMe();
  mockTokens([]);
  server.use(
    http.get("/api/v1/settings/passkeys", () =>
      HttpResponse.json({ values: { enabled: "false" }, locked: [] }),
    ),
    http.get("/api/v1/auth/passkeys", () => HttpResponse.json([])),
  );
  renderWithProviders(<Account />);
  expect(await screen.findByRole("link", { name: "Open settings" })).toHaveAttribute(
    "href",
    "/settings#passkeys",
  );
  expect(screen.queryByRole("button", { name: "Add passkey" })).toBeNull();
});

test("passkey management keeps devices out of the account summary and returns after cancel", async () => {
  const user = userEvent.setup();
  mockMe();
  mockTokens([]);
  server.use(
    http.get("/api/v1/auth/passkeys", () =>
      HttpResponse.json([
        { id: 11, name: "Kitchen tablet", created_at: Date.now(), last_used: 0, rp_id: "local" },
      ]),
    ),
  );
  renderWithProviders(<Account />);
  const manage = await screen.findByRole("button", { name: "Manage" });
  expect(screen.queryByText("Kitchen tablet")).toBeNull();
  await user.click(manage);
  await user.click(screen.getByRole("button", { name: "Remove Kitchen tablet" }));
  const confirm = await screen.findByRole("dialog", { name: "Remove passkey" });
  expect(within(confirm).getByLabelText("Current password")).toBeRequired();
  await user.click(within(confirm).getByText("Cancel"));
  expect(await screen.findByRole("dialog", { name: "Your passkeys" })).toHaveTextContent(
    "Kitchen tablet",
  );
  await user.click(screen.getByRole("button", { name: "Done" }));
  expect(screen.queryByText("Kitchen tablet")).toBeNull();
});
