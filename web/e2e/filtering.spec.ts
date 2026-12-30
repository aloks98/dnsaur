import { expect, test, type Page } from "@playwright/test";

const list = {
  id: 1,
  name: "Threat hosts",
  kind: "block",
  enabled: true,
  url: "https://security.example/hosts",
  entry_count: 0,
  last_status: "failed",
  last_error: "Server returned 503",
  last_attempt: Date.now(),
  last_refreshed: 0,
};

// Exercise the real shell without changing the shared test server's filtering policy.
test.beforeEach(async ({ page }) => {
  const data: Record<string, unknown> = {
    "auth/me": { id: 1, username: "admin", role: "admin", totp_enabled: false },
    health: { status: "ok", version: "test" },
    "resolver/status": { serving: { dot: { enabled: false }, doh: { enabled: false } } },
    "sync/status": { role: "main" },
    settings: {},
    blocking: { paused_until: 0 },
    groups: [
      { id: 1, name: "Default", enabled: true },
      { id: 2, name: "Office", enabled: true },
    ],
    clients: [{ id: 3, name: "Printer", matcher: "192.0.2.11", group_id: 2 }],
    "filters/lists": [list],
    "groups/1/rules": [
      { id: 4, group_id: 1, action: "block", pattern: "ads.example.org", is_regex: false },
    ],
  };
  await page.route("**/api/v1/**", (route) => {
    const request = route.request();
    const key = new URL(request.url()).pathname.slice("/api/v1/".length);
    if (request.method() === "GET") return route.fulfill({ json: data[key] ?? [] });
    if (key === "groups/2/lists") data[key] = [list];
    if (key === "filters/lists/1/refresh") {
      const refreshed = {
        ...list,
        last_status: "ok",
        last_error: "",
        entry_count: 127,
        last_refreshed: Date.now(),
      };
      data["filters/lists"] = [refreshed];
      return route.fulfill({ json: refreshed });
    }
    return route.fulfill({ json: { id: 5 } });
  });
});

async function phoneEditor(page: Page, title: string) {
  const dialog = page.getByRole("dialog", { name: title });
  await expect(dialog).toBeVisible();
  await expect
    .poll(async () => dialog.boundingBox())
    .toMatchObject({ x: 0, y: 0, ...page.viewportSize() });
  await expect(dialog.getByRole("button", { name: title })).toBeInViewport();
  return dialog;
}

test("list controls use the shared type and spacing scale", async ({ page }) => {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto("/filtering/lists");
      const add = page.getByRole("button", { name: "Add list", exact: true });
      await expect(add).toHaveCSS("column-gap", "8px");
      await expect(add).toHaveCSS("padding-right", "12px");
      await expect(add).toHaveCSS("font-size", "14px");
      await expect(add).toHaveCSS("line-height", "20px");
      const search = page.getByRole("searchbox");
      await expect(search).toHaveCSS("padding-left", "36px");
      await expect(search).toHaveCSS("padding-right", "12px");
    }
  }
});

test("phone lists keep the source, retry and scoped add action reachable in dark mode", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/filtering/lists");
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expect(page.getByText("Threat hosts", { exact: true })).toBeInViewport();
  await page.getByRole("button", { name: "Retry Threat hosts" }).click();
  await expect(page.getByText("Active", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Filters" }).click();
  await page.getByLabel("Filter by status").selectOption("attention");
  await page.getByRole("button", { name: "Clear it" }).click();
  await page.getByRole("button", { name: "Actions for Threat hosts" }).click();
  await expect(page.getByRole("dialog")).toContainText(list.url);
  await page.getByRole("button", { name: "Rename" }).click();
  await page
    .getByRole("dialog", { name: "Rename list" })
    .getByRole("button", { name: "Close" })
    .click();
  await page.locator("main header").getByRole("button", { name: "Add list" }).click();
  const editor = await phoneEditor(page, "Add list");
  await expect(editor).toContainText("Applies to all existing groups");
  await editor.getByLabel("List URL").fill("https://privacy.example/hosts");
  const added = page.waitForRequest(
    (r) => r.method() === "POST" && r.url().endsWith("/filters/lists"),
  );
  await editor.getByRole("button", { name: "Add list" }).click();
  expect((await added).postDataJSON()).toMatchObject({
    url: "https://privacy.example/hosts",
    kind: "block",
  });
  await expect(editor).toHaveCount(0);
});

test("the same rule draft survives moving between inline and phone layouts", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/filtering/rules");
  await page.getByRole("button", { name: "Add rule" }).click();
  const editor = page.getByRole("form", { name: "Add rule" });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await editor.getByLabel("Pattern").fill("example.net");
  await editor.getByLabel("Group").selectOption("2");
  await page.setViewportSize({ width: 768, height: 900 });
  await expect(editor.getByLabel("Pattern")).toHaveValue("example.net");
  await page.setViewportSize({ width: 390, height: 844 });
  const dialog = await phoneEditor(page, "Add rule");
  await expect(dialog.getByLabel("Pattern")).toHaveValue("example.net");
  await expect(dialog.getByLabel("Group")).toHaveValue("2");
  const created = page.waitForRequest(
    (r) => r.method() === "POST" && r.url().endsWith("/groups/2/rules"),
  );
  await dialog.getByRole("button", { name: "Add rule" }).click();
  expect((await created).postDataJSON()).toMatchObject({ pattern: "example.net", action: "block" });
  await expect(dialog).toHaveCount(0);
});

test("group assignments apply immediately and phone clients inherit the selected group", async ({
  page,
}) => {
  await page.goto("/filtering/clients");
  await page.getByRole("button", { name: "Lists for Office (0)" }).click();
  await expect(page.getByText("Changes apply immediately.", { exact: false })).toBeVisible();
  const written = page.waitForRequest(
    (r) => r.method() === "PUT" && r.url().endsWith("/groups/2/lists"),
  );
  await page.getByRole("checkbox", { name: "Threat hosts" }).click();
  expect((await written).postDataJSON()).toEqual({ list_ids: [1] });
  await expect(page.getByRole("checkbox")).toBeChecked();
  await page.getByRole("button", { name: "Done" }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Lists for Office (1)" }).click();
  const dialog = page.getByRole("dialog", { name: "Lists for Office" });
  await expect(dialog.getByRole("checkbox")).toBeChecked();
  await dialog.getByRole("button", { name: "Done" }).click();
  await page.getByRole("button", { name: "Office", exact: true }).click();
  await page.getByRole("button", { name: "Add client" }).click();
  const form = await phoneEditor(page, "Add client");
  await expect(form.getByLabel("Client group")).toHaveValue("2");
  await form.getByLabel("IP, CIDR or MAC address").fill("192.0.2.20");
  const client = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/clients"));
  await form.getByRole("button", { name: "Add client" }).click();
  expect((await client).postDataJSON()).toMatchObject({ group_id: 2, matcher: "192.0.2.20" });
  await expect(form).toHaveCount(0);
});

test("phone navigation keeps Filtering actions local and opens the shared search", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/filtering/lists");
  const header = page.getByRole("main").locator("header").first();
  await expect(header.getByRole("button", { name: /Add list/i })).toBeVisible();
  await header.getByRole("link", { name: "Rules" }).click();
  await expect(header.getByRole("button", { name: /Add rule/i })).toBeVisible();
  await header.getByRole("button", { name: "Open navigation" }).click();
  await page.getByRole("button", { name: "Search pages" }).click();
  await expect(page.getByPlaceholder("Search pages")).toBeFocused();
});
