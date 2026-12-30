import { expect, test, type Page } from "@playwright/test";

const zone = {
  id: 1,
  name: "home.arpa",
  type: "primary",
  enabled: true,
  soa_serial: 2026121403,
  soa_ns: "ns.home.arpa.",
  soa_mbox: "admin.home.arpa.",
  soa_refresh: 3600,
  soa_retry: 600,
  soa_expire: 86400,
  soa_minimum: 300,
  allow_transfer: "",
  notify_to: "192.0.2.8:53",
  modified_at: Date.now(),
};
const record = {
  id: 7,
  zone_id: 1,
  name: "api",
  type: "A",
  rdata: "192.0.2.14",
  ttl: 300,
  enabled: true,
  comment: "Internal service",
};

test.beforeEach(async ({ page }) => {
  let records = [record];
  await page.route("**/api/v1/auth/me", (route) =>
    route.fulfill({ json: { id: 1, username: "admin", role: "admin" } }),
  );
  await page.route("**/api/v1/resolver/status", (route) =>
    route.fulfill({
      json: {
        sync: { role: "main" },
        serving: { dot: { enabled: false }, doh: { enabled: false } },
      },
    }),
  );
  await page.route("**/api/v1/zones", (route) => route.fulfill({ json: [zone] }));
  await page.route("**/api/v1/zones/1", (route) => route.fulfill({ json: zone }));
  await page.route("**/api/v1/zones/1/notifies", (route) =>
    route.fulfill({
      json: [
        {
          target: zone.notify_to,
          state: "retrying",
          notified_serial: 2026121402,
          notified_at: Date.now(),
          attempts: 2,
          max_attempts: 5,
          last_error: "timeout",
        },
      ],
    }),
  );
  await page.route("**/api/v1/zones/1/records", (route) => route.fulfill({ json: records }));
  await page.route("**/api/v1/zones/1/records/7", (route) => {
    const request = route.request();
    if (request.method() === "DELETE") records = [];
    else {
      expect(request.method()).toBe("PUT");
      expect(request.postDataJSON()).toMatchObject({ comment: record.comment, enabled: true });
      records = [{ ...record, ...request.postDataJSON() }];
    }
    return route.fulfill({ status: 204 });
  });
});

async function expectFullScreen(page: Page, name: string) {
  const dialog = page.getByRole("dialog", { name });
  await expect(dialog).toBeVisible();
  await expect.poll(() => dialog.boundingBox()).toEqual({ x: 0, y: 0, ...page.viewportSize() });
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
}

for (const colorScheme of ["light", "dark"] as const) {
  test(`Zones adapts the same draft across screen sizes in ${colorScheme} mode`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await page.setViewportSize({ width: 320, height: 620 });
    await page.goto("/zones");
    await page.getByRole("button", { name: "Open navigation" }).click();
    await expect(page.getByRole("link", { name: "Dashboard" })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Actions for home.arpa" }).click();
    await page.getByRole("menuitem", { name: "Clone" }).click();
    await expectFullScreen(page, "Clone this zone");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "New zone" }).click();
    await expectFullScreen(page, "New zone");
    await page.getByLabel("Zone type", { exact: true }).selectOption("secondary");
    await page.getByLabel("Zone name").fill("branch.example");
    await page.getByLabel("Primary servers").fill("192.0.2.8:53");
    await page.getByRole("button", { name: "Close" }).click();
    await page.getByRole("link", { name: "home.arpa" }).click();
    await expect(page.getByRole("heading", { name: "home.arpa" })).toBeVisible();
    await expect(page.getByText(String(zone.soa_serial))).toHaveCount(0);
    await page.getByRole("button", { name: /Transfers.*1 notification/ }).click();
    await expect(page.getByText("timeout")).toBeVisible();
    await page.getByRole("button", { name: "Edit allow transfer" }).click();
    await expectFullScreen(page, "Edit allow transfer");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Settings" }).click();
    await expect(page.getByText(String(zone.soa_serial))).toBeVisible();
    await page.getByRole("button", { name: "Records", exact: true }).click();
    const filter = page.getByRole("searchbox", { name: "Filter by name" });
    await filter.fill("api");
    await page.getByRole("button", { name: /Set TTL for 1 filtered record/ }).click();
    await expectFullScreen(page, "Set TTL");
    await page.keyboard.press("Escape");
    await page.reload();
    await expect(filter).toHaveValue("api");
    await filter.clear();
    await page.getByRole("button", { name: "Add record" }).click();
    await expectFullScreen(page, "Add record");
    await page.keyboard.press("Escape");

    for (const width of [1280, 768]) {
      await page.setViewportSize({ width, height: 800 });
      await page.getByRole("button", { name: /^Edit api A/ }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      const editor = page.getByRole("form", { name: "Edit record" });
      await expect(editor).toBeInViewport();
      expect(await editor.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
      if (width === 1280) await editor.getByRole("button", { name: /cancel/i }).click();
    }
    const data = page.getByLabel("Data", { exact: true });
    await data.fill("192.0.2.15");
    await page.setViewportSize({ width: 390, height: 844 });
    await expectFullScreen(page, "Edit record");
    await expect(data).toHaveValue("192.0.2.15");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("192.0.2.15", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: /^Edit api A/ }).click();
    await page.getByRole("button", { name: "Delete record" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
    await expectFullScreen(page, "Edit record");
    await page.getByRole("button", { name: "Delete record" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText("No records yet.")).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
}

for (const colorScheme of ["light", "dark"] as const) {
  test(`Sync replicas, manual targets and SOA settings in ${colorScheme} mode`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1280, height: 800 });
    const replicas = [12, 13, 14].map((i) => ({
      dns_addr: `10.0.1.${i}:53`,
      last_seen: Date.now(),
      stale: false,
    }));
    await page.route("**/api/v1/sync/status", (route) =>
      route.fulfill({ json: { role: "main", sync_key: "sync.", replicas } }),
    );
    await page.route("**/api/v1/tsig-keys", (route) =>
      route.fulfill({ json: [{ id: 1, name: "transfer.example." }] }),
    );
    await page.route("**/api/v1/zones/1/notifies", (route) =>
      route.fulfill({
        json: replicas.map(({ dns_addr }) => ({
          target: dns_addr,
          state: "current",
          notified_serial: zone.soa_serial,
          notified_at: Date.now() - 3 * 86_400_000,
        })),
      }),
    );
    const current = { ...zone, notify_to: "" };
    await page.route("**/api/v1/zones/1", (route) => {
      if (route.request().method() === "PATCH") {
        const payload = route.request().postDataJSON();
        expect(payload).toEqual({ notify_to: "192.0.2.25:53 key:transfer.example." });
        current.notify_to = payload.notify_to;
        return route.fulfill({ status: 204 });
      }
      return route.fulfill({ json: current });
    });
    await page.goto("/zones/1?tab=transfers");
    const rows = page.getByTestId("notify-target-row");
    await expect(rows).toHaveCount(3);
    await expect(rows.last()).toBeInViewport();
    await expect(page.getByText("3 replicas are notified automatically.")).toBeVisible();
    await expect(page.getByText("Registered replicas only")).toBeVisible();
    await page.getByRole("button", { name: "Add manual target" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const address = page.getByLabel("DNS address", { exact: true });
    await address.fill("192.0.2.25:53");
    await page.getByLabel("TSIG key", { exact: true }).selectOption("transfer.example.");
    await page.setViewportSize({ width: 390, height: 844 });
    await expectFullScreen(page, "Add manual target");
    await expect(address).toHaveValue("192.0.2.25:53");
    await expect(page.getByRole("dialog").getByText("10.0.1.14:53")).toBeInViewport();
    await page.getByRole("button", { name: "Add target", exact: true }).click();
    await expect(rows).toHaveCount(4);
    await expect(rows.first()).toContainText("acknowledged 3d ago");
    await expect(rows.first()).toContainText("Last seen in Sync just now");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const refresh = page.getByLabel("Refresh", { exact: true });
    await refresh.fill("900");
    await expect(page.getByText("15 min")).toBeVisible();
    await expect(page.getByText("1 unsaved change")).toBeVisible();
    await page.setViewportSize({ width: 320, height: 620 });
    const discard = page.getByRole("button", { name: "Discard" });
    await expect(discard).toBeInViewport();
    await discard.click();
    await expect(refresh).toHaveValue(String(zone.soa_refresh));
    await expect(page.getByRole("button", { name: "Save changes" })).toBeDisabled();
  });
}
