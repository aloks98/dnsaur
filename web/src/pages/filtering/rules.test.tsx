import { http, HttpResponse } from "msw";
import { expect, test } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { server } from "../../test/msw-server";
import { replicaHandlers } from "../../test/msw-handlers";
import { renderWithProviders } from "../../test/render";
import type { Group, Rule } from "../../api/types";
import { RulesTab } from "./rules";

function group(overrides: Partial<Group> = {}): Group {
  return { id: 1, name: "Default", enabled: true, ...overrides };
}

function rule(overrides: Partial<Rule> = {}): Rule {
  return {
    id: 1,
    group_id: 1,
    action: "block",
    pattern: "ads.example.com",
    is_regex: false,
    ...overrides,
  };
}

function mockGroups(groups: Group[]) {
  server.use(http.get("/api/v1/groups", () => HttpResponse.json(groups)));
}

function mockRulesByGroup(rulesByGroup: Record<number, Rule[]>) {
  server.use(
    http.get("/api/v1/groups/:id/rules", ({ params }) => {
      const id = Number(params.id);
      return HttpResponse.json(rulesByGroup[id] ?? []);
    }),
  );
}

function rows(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-slot="rule-row"]'));
}

/** The add row is revealed by the toolbar button rather than always present. */
async function openAddRow(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: /^add rule$/i }));
  return screen.findByLabelText(/^pattern$/i);
}

test("loads the default group's rules and shows action, pattern and type", async () => {
  mockGroups([group()]);
  mockRulesByGroup({
    1: [rule({ id: 1, action: "block", pattern: "ads.example.com", is_regex: false })],
  });

  renderWithProviders(<RulesTab />);
  await screen.findByText("ads.example.com");

  const [row] = rows();
  expect(within(row).getByText("Block")).toBeInTheDocument();
  expect(within(row).getByText("ads.example.com")).toBeInTheDocument();
  expect(within(row).getByText("Domain and subdomains")).toBeInTheDocument();
});

test("switching the group loads that group's rules", async () => {
  const user = userEvent.setup();
  mockGroups([group({ id: 1, name: "Default" }), group({ id: 2, name: "Kids" })]);
  mockRulesByGroup({
    1: [rule({ id: 1, group_id: 1, pattern: "ads.example.com" })],
    2: [
      rule({ id: 2, group_id: 2, action: "allow", pattern: "school.example.com", is_regex: true }),
    ],
  });

  renderWithProviders(<RulesTab />);
  await screen.findByText("ads.example.com");

  await user.selectOptions(screen.getByLabelText(/^group$/i), "2");

  expect(await screen.findByText("school.example.com")).toBeInTheDocument();
  const [row] = rows();
  expect(within(row).getByText("Allow")).toBeInTheDocument();
  expect(within(row).getByText("Regex")).toBeInTheDocument();
  expect(screen.queryByText("ads.example.com")).not.toBeInTheDocument();
});

test("adding a rule posts /groups/{id}/rules with the trimmed pattern and refetches", async () => {
  const user = userEvent.setup();
  let requestBody: unknown;
  let rules = [rule()];
  mockGroups([group()]);
  server.use(
    http.get("/api/v1/groups/:id/rules", () => HttpResponse.json(rules)),
    http.post("/api/v1/groups/:id/rules", async ({ request }) => {
      requestBody = await request.json();
      const created = rule({ id: 2, action: "allow", pattern: "trusted.example.com" });
      rules = [...rules, created];
      return HttpResponse.json({ id: created.id }, { status: 201 });
    }),
  );

  renderWithProviders(<RulesTab />);
  await screen.findByText("ads.example.com");

  const pattern = await openAddRow(user);
  await user.selectOptions(screen.getByLabelText(/rule action/i), "allow");
  await user.type(pattern, "  trusted.example.com  ");
  await user.click(screen.getByRole("button", { name: /^add rule$/i }));

  await waitFor(() =>
    expect(requestBody).toEqual({
      action: "allow",
      pattern: "trusted.example.com",
      is_regex: false,
    }),
  );
  expect(await screen.findByText("trusted.example.com")).toBeInTheDocument();
});

// Adding one rule is usually adding several, and the action and regex mode
// are normally the same across them — so only the pattern clears.
test("a successful add clears the pattern but keeps action and regex mode", async () => {
  const user = userEvent.setup();
  mockGroups([group()]);
  server.use(
    http.get("/api/v1/groups/:id/rules", () => HttpResponse.json([rule()])),
    http.post("/api/v1/groups/:id/rules", () => HttpResponse.json({ id: 2 }, { status: 201 })),
  );

  renderWithProviders(<RulesTab />);
  await screen.findByText("ads.example.com");

  const pattern = await openAddRow(user);
  await user.selectOptions(screen.getByLabelText(/rule action/i), "allow");
  await user.selectOptions(screen.getByLabelText("Match"), "regex");
  await user.type(pattern, "^trusted");
  await user.click(screen.getByRole("button", { name: /^add rule$/i }));

  await waitFor(() => expect(screen.getByLabelText(/^pattern$/i)).toHaveValue(""));
  expect(screen.getByLabelText(/rule action/i)).toHaveValue("allow");
  expect(screen.getByLabelText("Match")).toHaveValue("regex");
});

// The server compiles with Go's regexp, and `new RegExp` is only a stand-in for it.
test.each([
  ["(?i)ads", "case-insensitive inline flag"],
  ["(?P<sub>ads)\\.example\\.com", "Go's named-capture spelling"],
  ["(?is)^ads.*", "several inline flags at once"],
])("a Go-valid pattern using %s is accepted, not rejected by the JS check", async (pattern) => {
  const user = userEvent.setup();
  let posted: unknown;
  mockGroups([group()]);
  server.use(
    http.get("/api/v1/groups/:id/rules", () => HttpResponse.json([rule()])),
    http.post("/api/v1/groups/:id/rules", async ({ request }) => {
      posted = await request.json();
      return HttpResponse.json({ id: 2 }, { status: 201 });
    }),
  );

  renderWithProviders(<RulesTab />);
  await screen.findByText("ads.example.com");

  const field = await openAddRow(user);
  await user.selectOptions(screen.getByLabelText("Match"), "regex");
  await user.type(field, pattern);
  await user.click(screen.getByRole("button", { name: /^add rule$/i }));

  // Sent verbatim: the normalisation exists only to let `new RegExp` judge
  // the syntax, never to rewrite what the server compiles.
  await waitFor(() => expect(posted).toEqual({ action: "block", pattern, is_regex: true }));
});

test("an invalid regex pattern shows an inline error and never posts", async () => {
  const user = userEvent.setup();
  let posted = false;
  mockGroups([group()]);
  server.use(
    http.get("/api/v1/groups/:id/rules", () => HttpResponse.json([rule()])),
    http.post("/api/v1/groups/:id/rules", () => {
      posted = true;
      return HttpResponse.json({ id: 99 }, { status: 201 });
    }),
  );

  renderWithProviders(<RulesTab />);
  await screen.findByText("ads.example.com");

  const pattern = await openAddRow(user);
  await user.selectOptions(screen.getByLabelText("Match"), "regex");
  await user.type(pattern, "ads(.*");
  await user.click(screen.getByRole("button", { name: /^add rule$/i }));

  expect(await screen.findByText(/invalid regular expression/i)).toBeInTheDocument();
  // Give any accidental async POST a chance to land before asserting it didn't.
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(posted).toBe(false);
});

test("a regex pattern over 512 characters shows an inline error and never posts", async () => {
  const user = userEvent.setup();
  let posted = false;
  mockGroups([group()]);
  server.use(
    http.get("/api/v1/groups/:id/rules", () => HttpResponse.json([rule()])),
    http.post("/api/v1/groups/:id/rules", () => {
      posted = true;
      return HttpResponse.json({ id: 99 }, { status: 201 });
    }),
  );

  renderWithProviders(<RulesTab />);
  await screen.findByText("ads.example.com");

  const pattern = await openAddRow(user);
  await user.selectOptions(screen.getByLabelText("Match"), "regex");
  await user.click(pattern);
  await user.paste(`a${"b".repeat(520)}`);
  await user.click(screen.getByRole("button", { name: /^add rule$/i }));

  expect(await screen.findByText(/512 characters or fewer/i)).toBeInTheDocument();
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(posted).toBe(false);
});

test("returning to domain matching clears an error the literal mode accepts", async () => {
  const user = userEvent.setup();
  mockGroups([group()]);
  server.use(http.get("/api/v1/groups/:id/rules", () => HttpResponse.json([rule()])));

  renderWithProviders(<RulesTab />);
  await screen.findByText("ads.example.com");

  const pattern = await openAddRow(user);
  await user.selectOptions(screen.getByLabelText("Match"), "regex");
  await user.type(pattern, "ads(.*");
  await user.click(screen.getByRole("button", { name: /^add rule$/i }));
  expect(await screen.findByText(/invalid regular expression/i)).toBeInTheDocument();

  await user.selectOptions(screen.getByLabelText("Match"), "domain");

  await waitFor(() =>
    expect(screen.queryByText(/invalid regular expression/i)).not.toBeInTheDocument(),
  );
});

test("the match-order popover states the order, and that rules outrank lists", async () => {
  const user = userEvent.setup();
  mockGroups([group()]);
  mockRulesByGroup({ 1: [rule()] });

  renderWithProviders(<RulesTab />);
  await screen.findByText("ads.example.com");

  // Not on the page until asked for.
  expect(screen.queryByText(/first match wins/i)).not.toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: /match order/i }));

  expect(await screen.findByText(/first match wins/i)).toBeInTheDocument();
  const stages = [
    "literal allow",
    "regex allow",
    "literal block",
    "regex block",
    "allowlists",
    "blocklists",
  ];
  for (const stage of stages) {
    expect(screen.getByText(stage)).toBeInTheDocument();
  }
  // The order is the claim, so assert the sequence rather than presence.
  const listed = screen.getAllByRole("listitem").map((li) => li.textContent);
  expect(listed).toEqual(stages.map((s, i) => `${i + 1}.${s}`));
});

test("the action filter narrows the rows, and can be cleared", async () => {
  const user = userEvent.setup();
  mockGroups([group()]);
  mockRulesByGroup({
    1: [
      rule({ id: 1, action: "block", pattern: "ads.example.com" }),
      rule({ id: 2, action: "allow", pattern: "good.example.com" }),
    ],
  });

  renderWithProviders(<RulesTab />);
  await screen.findByText("ads.example.com");
  expect(rows()).toHaveLength(2);

  await user.selectOptions(screen.getByLabelText(/filter by action/i), "allow");
  await waitFor(() => expect(rows()).toHaveLength(1));
  expect(screen.getByText("good.example.com")).toBeInTheDocument();

  await user.selectOptions(screen.getByLabelText(/filter by action/i), "");
  await waitFor(() => expect(rows()).toHaveLength(2));
});

test("deleting a rule asks for confirmation, then DELETEs /filters/rules/{id}", async () => {
  const user = userEvent.setup();
  let deleted = false;
  mockGroups([group()]);
  server.use(
    http.get("/api/v1/groups/:id/rules", () => HttpResponse.json([rule()])),
    http.delete("/api/v1/filters/rules/1", () => {
      deleted = true;
      return new HttpResponse(null, { status: 204 });
    }),
  );

  renderWithProviders(<RulesTab />);
  await screen.findByText("ads.example.com");

  await user.click(screen.getByRole("button", { name: "Actions for ads.example.com" }));
  await user.click(screen.getByRole("button", { name: "Delete rule" }));
  const confirmDialog = await screen.findByRole("alertdialog");
  await user.click(within(confirmDialog).getByRole("button", { name: "Delete rule" }));

  await waitFor(() => expect(deleted).toBe(true));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
});

// An empty rules tab does not mean the group filters nothing — the lists on the
// neighbouring tab still apply.
test("an empty group says lists still apply, and offers to add a rule", async () => {
  mockGroups([group()]);
  mockRulesByGroup({ 1: [] });

  renderWithProviders(<RulesTab />);

  expect(await screen.findByText(/no rules in default/i)).toBeInTheDocument();
  expect(screen.getByText(/lists still apply/i)).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: /^add rule$/i })).toHaveLength(1);
});

test("changing the target group keeps the pattern and posts to the selected group", async () => {
  const user = userEvent.setup();
  mockGroups([group(), group({ id: 2, name: "Office" })]);
  mockRulesByGroup({ 1: [rule()], 2: [] });
  let target: string | undefined;
  server.use(
    http.post("/api/v1/groups/:id/rules", ({ params }) => {
      target = String(params.id);
      return HttpResponse.json({ id: 2 }, { status: 201 });
    }),
  );
  renderWithProviders(<RulesTab />);
  await screen.findByText("ads.example.com");
  const input = await openAddRow(user);
  await user.type(input, "draft.example");
  await user.selectOptions(screen.getByLabelText("Group"), "2");
  expect(input).toHaveValue("draft.example");
  await user.click(screen.getByRole("button", { name: "Add rule" }));
  await waitFor(() => expect(target).toBe("2"));
});

// --- replica mode ---------------------------------------------------------

test("a replica says who manages it and won't offer to add or delete a rule", async () => {
  mockGroups([group()]);
  mockRulesByGroup({ 1: [rule({ pattern: "ads.example" })] });
  server.use(...replicaHandlers("https://main.lan"));

  renderWithProviders(<RulesTab />);

  expect(await screen.findByText("Managed by the main")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Add rule" })).toBeDisabled();
  await userEvent
    .setup()
    .click(await screen.findByRole("button", { name: "Actions for ads.example" }));
  expect(screen.getByRole("button", { name: "Delete rule" })).toBeDisabled();
});
