import { expect, test } from "@playwright/test";

// Intercept Monitor's requests so these flows also run against a fresh installation.
test.beforeEach(async ({ page }) => {
  const query = {
    id: 1,
    at: Date.now(),
    q_name: "ads.metrics.example",
    q_type: "A",
    decision: "blocked",
    client_id: 0,
    client_ip: "192.0.2.1",
    list_id: 1,
    matched: "metrics.example",
    rule_id: 0,
    duration_ms: 0,
    upstream: "",
    r_code: "NOERROR",
  };
  const data: Record<string, unknown> = {
    "auth/me": { id: 1, username: "admin", role: "admin", totp_enabled: false },
    health: { status: "ok", version: "test" },
    "resolver/status": { serving: { dot: { enabled: false }, doh: { enabled: false } } },
    "sync/status": { role: "main" },
    settings: {},
    blocking: { paused_until: 0 },
    "stats/overview": { total: 1, blocked: 1, cached: 0, forwarded: 0, clients: 1 },
    "stats/timeline": [
      { bucket: Math.floor(query.at / 3600000) * 3600, decisions: { blocked: 1 } },
    ],
    groups: [{ id: 1, name: "Default", enabled: true }],
    queries: [query],
  };
  await page.route("**/api/v1/**", (route) => {
    const key = new URL(route.request().url()).pathname.slice("/api/v1/".length);
    return route.fulfill({ json: data[key] ?? [] });
  });
  await page.addInitScript(() => {
    // Let the real page seed its tail over HTTP without a live DNS source.
    class Stream extends EventTarget {
      onopen?: () => void;
      constructor() {
        super();
        setTimeout(() => this.onopen?.(), 10);
      }
      close() {}
    }
    Object.defineProperty(window, "EventSource", { value: Stream });
  });
});

test("phone navigation keeps global actions in the menu and the active view control in reach", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const header = page.locator('[data-slot="top-nav"]');
  await expect(header.getByRole("button")).toHaveCount(1);
  await header.getByLabel("Time window").selectOption("7d");
  await expect(page).toHaveURL(/window=7d/);
  await page.getByRole("button", { name: "Actions for ads.metrics.example" }).click();
  await expect(page.getByRole("button", { name: "Allow domain" })).toBeEnabled();
  await page.keyboard.press("Escape");
  await header.getByRole("button", { name: "Open navigation" }).click();
  await page.getByRole("button", { name: /appearance/i }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.getByRole("link", { name: "Query Log", exact: true }).click();
  await header.getByRole("button", { name: "Live, Pause" }).click();
  await expect(page.getByText("Updates paused")).toBeVisible();
  await page.getByRole("button", { name: "Filters" }).click();
  await page.getByRole("combobox", { name: "Decision" }).selectOption("blocked");
  await page.getByRole("button", { name: "Show results" }).click();
  await expect(page).toHaveURL(/decision=blocked/);
  await header.getByRole("button", { name: /Go live/ }).click();
  await expect(page).toHaveURL(/\/queries$/);
  await expect(header.getByRole("button", { name: "Live, Pause" })).toBeVisible();
});

test("details use a sheet on smaller screens and a rail on desktop", async ({ page }) => {
  for (const width of [320, 390, 768, 1024, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/queries?decision=blocked");
    const row = page.getByRole("button", { name: /Why was ads/ });
    await row.focus();
    await page.keyboard.press("Enter");
    const inspector = page.getByRole(width < 1280 ? "dialog" : "complementary", {
      name: "Query details",
    });
    await expect(inspector).toBeVisible();
    await expect(inspector.getByRole("button", { name: "Allow entry" })).toBeEnabled();
    expect(await inspector.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
    await inspector.getByRole("button", { name: /Back to query log|Close the inspector/ }).click();
    await expect(inspector).toBeHidden();
    await expect(row).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
  }
});

test("a global blocking pause stays visible and can be resumed outside the phone menu", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let paused = true;
  await page.route("**/api/v1/blocking**", (route) => {
    if (route.request().method() === "DELETE") {
      expect(new URL(route.request().url()).searchParams.get("group_id")).toBe("0");
      paused = false;
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ json: { paused_until: paused ? Date.now() + 60000 : 0 } });
  });
  await page.goto("/");
  const warning = page.getByText(/Blocking paused until/);
  await expect(warning).toBeVisible();
  const openMenu = page.getByRole("button", { name: "Open navigation" });
  await openMenu.click();
  const control = page.getByRole("dialog").getByRole("button", { name: /open blocking controls/i });
  await expect(control).toHaveText(/Blocking paused.*[01]:[0-5]\d/);
  const pausedWidth = await control.evaluate((el) => el.clientWidth);
  expect(pausedWidth).toBeGreaterThan(340);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Resume blocking" }).click();
  await expect(warning).toBeHidden();
  await openMenu.click();
  await expect(control).toHaveText(/Blocking active/);
  expect(await control.evaluate((el) => el.clientWidth)).toBe(pausedWidth);
  await page.getByRole("button", { name: "Search pages" }).click();
  await expect(page.getByPlaceholder("Search pages")).toBeFocused();
});
