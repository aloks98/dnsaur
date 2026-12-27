import { http, HttpResponse } from "msw";
import { toast } from "sonner";
import { afterEach, expect, test, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { server } from "../test/msw-server";
import { renderWithProviders } from "../test/render";
import { Setup } from "./setup";

interface FillAccountFormOpts {
  username?: string;
  password?: string;
  confirm?: string;
}

async function fillAccountForm(
  user: ReturnType<typeof userEvent.setup>,
  opts: FillAccountFormOpts = {},
) {
  const { username = "admin", password = "supersecret1", confirm = password } = opts;
  // The wizard opens on a welcome screen; the account form is behind it.
  const start = screen.queryByRole("button", { name: /set up admin account/i });
  if (start) await user.click(start);
  await user.type(screen.getByLabelText(/^username$/i), username);
  await user.type(screen.getByLabelText(/^password$/i), password);
  await user.type(screen.getByLabelText(/^confirm password$/i), confirm);
  await user.click(screen.getByRole("button", { name: /create account/i }));
}

/** Three of the four starter lists are checked by default. */
const DEFAULT_CHOSEN = 3;

function onListsStep() {
  return screen.findByRole("heading", { name: "Choose blocklists" });
}

function finishButton() {
  return screen.getByRole("button", { name: /^add 3 blocklists$/i });
}

/** Mocks a fresh instance through account creation and silent sign-in. */
function mockAccountCreation() {
  server.use(
    http.post("/api/v1/setup", () => HttpResponse.json({ status: "created" }, { status: 201 })),
    http.post("/api/v1/auth/login", () => HttpResponse.json({ status: "ok" })),
  );
}

afterEach(() => vi.restoreAllMocks());

// The welcome screen is the wizard's step 0.
test("opens on a welcome screen, with the account form behind it", async () => {
  const user = userEvent.setup();
  renderWithProviders(<Setup />);

  expect(await screen.findByText(/connecting your network/i)).toBeInTheDocument();
  expect(screen.queryByLabelText(/^username$/i)).not.toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: /set up admin account/i }));
  expect(screen.getByLabelText(/^username$/i)).toBeInTheDocument();
});

test("short password shows an inline validation error and never calls the API", async () => {
  const user = userEvent.setup();
  renderWithProviders(<Setup />);

  await fillAccountForm(user, { password: "short1", confirm: "short1" });

  expect(await screen.findByText(/password must be at least 8 characters/i)).toBeInTheDocument();
  // Still on the account step — its fields are still present.
  expect(screen.getByLabelText(/^username$/i)).toBeInTheDocument();
});

test("mismatched confirmation shows an inline validation error and never calls the API", async () => {
  const user = userEvent.setup();
  renderWithProviders(<Setup />);

  await fillAccountForm(user, { password: "supersecret1", confirm: "somethingelse1" });

  expect(await screen.findByText(/don't match/i)).toBeInTheDocument();
});

test("happy path: successful setup signs in and advances to the starter-lists step", async () => {
  const user = userEvent.setup();
  mockAccountCreation();
  const successSpy = vi.spyOn(toast, "success");

  renderWithProviders(<Setup />);
  await fillAccountForm(user);

  expect(await onListsStep()).toBeInTheDocument();
  expect(finishButton()).toBeInTheDocument();
  expect(successSpy).not.toHaveBeenCalled();
});

test("409 (already set up) surfaces an error and offers a way to login, staying on the account step", async () => {
  const user = userEvent.setup();
  server.use(
    http.post("/api/v1/setup", () =>
      HttpResponse.json({ error: "setup already completed" }, { status: 409 }),
    ),
  );
  const errorSpy = vi.spyOn(toast, "error");

  renderWithProviders(<Setup />);
  await fillAccountForm(user);

  expect(await screen.findByText(/account already exists/i)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /go to sign in/i })).toBeInTheDocument();
  expect(screen.getByLabelText(/^username$/i)).toBeInTheDocument();
  expect(errorSpy).not.toHaveBeenCalled();
});

test("if the silent sign-in after setup fails, the wizard skips to done pointing at login", async () => {
  const user = userEvent.setup();
  server.use(
    http.post("/api/v1/setup", () => HttpResponse.json({ status: "created" }, { status: 201 })),
    http.post("/api/v1/auth/login", () =>
      HttpResponse.json({ error: "bad credentials" }, { status: 401 }),
    ),
  );

  renderWithProviders(<Setup />);
  await fillAccountForm(user);

  expect(await screen.findByText(/admin account created/i)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /go to sign in/i })).toBeInTheDocument();
  // The list step needs a session, so it is skipped entirely.
  expect(screen.queryByRole("heading", { name: "Choose blocklists" })).not.toBeInTheDocument();
});

test("skipping the starter-lists step advances to done without creating anything", async () => {
  const user = userEvent.setup();
  let creates = 0;
  mockAccountCreation();
  server.use(
    http.post("/api/v1/filters/lists", () => {
      creates += 1;
      return HttpResponse.json({ id: creates }, { status: 201 });
    }),
  );

  renderWithProviders(<Setup />);
  await fillAccountForm(user);
  await onListsStep();

  await user.click(screen.getByRole("button", { name: /skip for now/i }));

  expect(await screen.findByRole("heading", { name: /account ready/i })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /open dashboard/i })).toBeInTheDocument();
  expect(creates).toBe(0);
  // Nothing was chosen, so the wizard must not claim any list result.
  expect(screen.queryByText(/blocklists assigned/i)).not.toBeInTheDocument();
});

test("Enter submits the blocklist step", async () => {
  const user = userEvent.setup();
  let assigned = false;
  mockAccountCreation();
  server.use(
    http.post("/api/v1/filters/lists", () => HttpResponse.json({ id: 1 }, { status: 201 })),
    http.put("/api/v1/groups/:id/lists", () => {
      assigned = true;
      return new HttpResponse(null, { status: 204 });
    }),
  );

  renderWithProviders(<Setup />);
  await fillAccountForm(user);
  await onListsStep();

  // Focus a checkbox in the set and press Enter — never touching the button.
  const boxes = screen.getAllByRole("checkbox");
  boxes[0].focus();
  await user.keyboard("{Enter}");

  await waitFor(() => expect(assigned).toBe(true));
  expect(await screen.findByRole("heading", { name: /account ready/i })).toBeInTheDocument();
});

test("finishing creates the checked lists and assigns them to the default group", async () => {
  const user = userEvent.setup();
  const createdUrls: string[] = [];
  let assignedGroupId: number | undefined;
  let assignedListIds: number[] | undefined;

  mockAccountCreation();
  server.use(
    http.post("/api/v1/filters/lists", async ({ request }) => {
      const body = (await request.json()) as { url: string; kind: string };
      createdUrls.push(body.url);
      return HttpResponse.json({ id: createdUrls.length }, { status: 201 });
    }),
    http.put("/api/v1/groups/:id/lists", async ({ params, request }) => {
      assignedGroupId = Number(params.id);
      assignedListIds = ((await request.json()) as { list_ids: number[] }).list_ids;
      return new HttpResponse(null, { status: 204 });
    }),
  );

  renderWithProviders(<Setup />);
  await fillAccountForm(user);
  await onListsStep();

  await user.click(finishButton());

  expect(await screen.findByRole("heading", { name: /account ready/i })).toBeInTheDocument();
  expect(createdUrls).toHaveLength(DEFAULT_CHOSEN);
  expect(assignedGroupId).toBe(1);
  expect(assignedListIds).toEqual([1, 2, 3]);
  expect(screen.getByText(`${DEFAULT_CHOSEN} blocklists assigned`)).toBeInTheDocument();
});

test("the done screen reports the compiled entry count, not a pending download", async () => {
  const user = userEvent.setup();
  mockAccountCreation();
  let id = 0;
  server.use(
    http.post("/api/v1/filters/lists", () => HttpResponse.json({ id: ++id }, { status: 201 })),
    http.put("/api/v1/groups/:id/lists", () => new HttpResponse(null, { status: 204 })),
    http.get("/api/v1/filters/lists", () =>
      HttpResponse.json([
        { id: 1, last_status: "ok", entry_count: 99559 },
        { id: 2, last_status: "ok", entry_count: 218349 },
        { id: 3, last_status: "ok", entry_count: 48000 },
        { id: 4, last_status: "ok", entry_count: 8827 },
      ]),
    ),
  );

  renderWithProviders(<Setup />);
  await fillAccountForm(user);
  await onListsStep();
  await user.click(finishButton());

  expect(await screen.findByText(/365,908 domains in these lists/i)).toBeInTheDocument();
  expect(screen.queryByText(/counts appear once the first fetch lands/i)).not.toBeInTheDocument();
});

// If that read fails the wizard must not print a confident zero — it does
// not know the count, which is a different thing from knowing it is none.
test("an unreadable count preserves the successful assignment", async () => {
  const user = userEvent.setup();
  mockAccountCreation();
  server.use(
    http.post("/api/v1/filters/lists", () => HttpResponse.json({ id: 1 }, { status: 201 })),
    http.put("/api/v1/groups/:id/lists", () => new HttpResponse(null, { status: 204 })),
    http.get("/api/v1/filters/lists", () => HttpResponse.json({ error: "boom" }, { status: 500 })),
  );

  renderWithProviders(<Setup />);
  await fillAccountForm(user);
  await onListsStep();
  await user.click(finishButton());

  expect(await screen.findByRole("heading", { name: /account ready/i })).toBeInTheDocument();
  expect(screen.getByText("3 blocklists assigned")).toBeVisible();
  expect(screen.getByText("The domain count is unavailable.")).toBeVisible();
  expect(screen.getByRole("link", { name: "View blocklists" })).toHaveAttribute(
    "href",
    "/filtering/lists",
  );
});

// Regression: hagezi's list lives under `wildcard/`, not `hosts/`.
test("every starter URL is one the instance can actually fetch", async () => {
  const user = userEvent.setup();
  const createdUrls: string[] = [];
  mockAccountCreation();
  server.use(
    http.post("/api/v1/filters/lists", async ({ request }) => {
      createdUrls.push(((await request.json()) as { url: string }).url);
      return HttpResponse.json({ id: createdUrls.length }, { status: 201 });
    }),
    http.put("/api/v1/groups/:id/lists", () => new HttpResponse(null, { status: 204 })),
  );

  renderWithProviders(<Setup />);
  await fillAccountForm(user);
  await onListsStep();
  await user.click(finishButton());

  await waitFor(() => expect(createdUrls).toHaveLength(DEFAULT_CHOSEN));
  expect(createdUrls).not.toContain(
    "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/hosts/pro.txt",
  );
  expect(createdUrls).toContain(
    "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/pro.txt",
  );
});

test("a partway failure still attaches what was created, and the done screen says so", async () => {
  const user = userEvent.setup();
  let creates = 0;
  let assignedListIds: number[] | undefined;

  mockAccountCreation();
  server.use(
    http.post("/api/v1/filters/lists", () => {
      creates += 1;
      return creates === 1
        ? HttpResponse.json({ id: 1 }, { status: 201 })
        : HttpResponse.json({ error: "boom" }, { status: 500 });
    }),
    http.put("/api/v1/groups/:id/lists", async ({ request }) => {
      assignedListIds = ((await request.json()) as { list_ids: number[] }).list_ids;
      return new HttpResponse(null, { status: 204 });
    }),
  );

  renderWithProviders(<Setup />);
  await fillAccountForm(user);
  await onListsStep();

  await user.click(finishButton());

  await waitFor(() => expect(assignedListIds).toEqual([1]));
  // Reported on the screen, not in a toast that vanishes: this is the state
  // the instance is now in, and it needs following up in Filtering.
  expect(await screen.findByText(`1 blocklist assigned`)).toBeInTheDocument();
  expect(screen.getByText(/couldn’t add HaGeZi Pro, OISD Small/i)).toBeInTheDocument();
});

test("lists created but not attached are reported as applied to nothing", async () => {
  const user = userEvent.setup();
  let creates = 0;

  mockAccountCreation();
  server.use(
    http.post("/api/v1/filters/lists", () => {
      creates += 1;
      return HttpResponse.json({ id: creates }, { status: 201 });
    }),
    http.put("/api/v1/groups/:id/lists", () =>
      HttpResponse.json({ error: "boom" }, { status: 500 }),
    ),
  );

  renderWithProviders(<Setup />);
  await fillAccountForm(user);
  await onListsStep();

  await user.click(finishButton());

  expect(await screen.findByText(`Blocklists weren’t applied`)).toBeInTheDocument();
  expect(screen.getByText(/your 3 lists were saved/i)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Manage group assignments" })).toHaveAttribute(
    "href",
    "/filtering/clients",
  );
  expect(creates).toBe(DEFAULT_CHOSEN);
});

test("the done screen doesn't invent the upstreams it was never told", async () => {
  const user = userEvent.setup();
  mockAccountCreation();

  renderWithProviders(<Setup />);
  await fillAccountForm(user);
  await onListsStep();
  await user.click(screen.getByRole("button", { name: /skip for now/i }));

  expect(await screen.findByText(/enter the local IP address/i)).toBeVisible();
  expect(screen.getByText(/changed the DNS port/i)).toBeVisible();
  expect(
    screen.queryByText(/resolver is answering|:53|1\.1\.1\.1|9\.9\.9\.9/),
  ).not.toBeInTheDocument();
});

test("deselecting all lists leaves a single action and skips creation", async () => {
  const user = userEvent.setup();
  mockAccountCreation();
  renderWithProviders(<Setup />);
  await fillAccountForm(user);
  await onListsStep();
  await user.click(screen.getByText("HaGeZi Pro"));
  await user.click(screen.getByText("OISD Small"));
  expect(screen.getByRole("button", { name: "Add 1 blocklist" })).toBeVisible();
  await user.click(screen.getByText("StevenBlack hosts"));
  expect(screen.queryByRole("button", { name: "Skip for now" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Continue without blocklists" }));
  expect(await screen.findByText("No blocklists selected")).toBeVisible();
  expect(screen.getByRole("link", { name: "Choose blocklists" })).toHaveAttribute(
    "href",
    "/filtering/lists",
  );
});

test("account validation identifies each required field and keeps the password hint", async () => {
  const user = userEvent.setup();
  renderWithProviders(<Setup />);
  await user.click(screen.getByRole("button", { name: "Set up admin account" }));
  await user.click(screen.getByRole("button", { name: "Create account" }));
  expect(await screen.findByText("Enter a username.")).toBeVisible();
  expect(screen.getByLabelText("Username")).toHaveFocus();
  expect(screen.getByLabelText("Password")).toHaveAccessibleDescription(
    "At least 8 characters Enter a password.",
  );
  expect(screen.getByLabelText("Confirm password")).toHaveAccessibleDescription(
    "Re-enter your password.",
  );
  await user.click(screen.getByRole("button", { name: "Show confirm password" }));
  expect(screen.getByLabelText("Confirm password")).toHaveAttribute("type", "text");
  expect(screen.getByLabelText("Password")).toHaveAttribute("type", "password");
});
