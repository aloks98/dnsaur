import { expect, test, type Page } from "@playwright/test";

const options = {
  dns_servers: "",
  domain: "",
  domain_search: "",
  ntp_servers: "",
  static_routes: [],
  options: [],
  next_server: "",
  server_hostname: "",
  boot_file: "",
};
const scope = {
  ...options,
  id: 1,
  name: "Studio",
  cidr: "10.20.10.0/24",
  gateway: "10.20.10.1",
  enabled: true,
  lease_seconds: 86400,
  match_client_id: true,
  reservations_only: false,
  pools: [
    { id: 1, start: "10.20.10.100", end: "10.20.10.179", class_id: 0 },
    { id: 2, start: "10.20.10.180", end: "10.20.10.199", class_id: 1 },
  ],
};
const client = { scope_id: 1, ip: "10.20.10.181", mac: "02:1a:53:08:3f:12", hostname: "plotter" };

test.beforeEach(async ({ page }) => {
  const dhcp = {
    enabled: true,
    engine: "ok",
    engine_version: "2.6.3",
    table_age_seconds: 5,
    scopes: [{ id: 1, leased: 92, pool_size: 100 }],
  };
  const fixtures: Record<string, unknown> = {
    "auth/me": { id: 1, username: "alex", role: "admin", auth_method: "local" },
    "resolver/status": {
      dhcp,
      sync: { role: "main" },
      serving: { dot: { enabled: false }, doh: { enabled: false } },
    },
    "sync/status": { role: "main" },
    "blocking*": { paused_until: 0 },
    settings: {},
    "dhcp/status": dhcp,
    "dhcp/scopes": [scope],
    "dhcp/classes": [
      { ...options, id: 1, name: "printers", matchers: ["vendor:HP JetDirect", "mac:02:1a:53"] },
    ],
    "dhcp/reservations": [{ ...client, id: 1, comment: "Wide format" }],
    "dhcp/leases": [{ ...client, reserved: true, expires_at: Date.now() + 3600000 }],
  };
  for (const [path, json] of Object.entries(fixtures)) {
    await page.route("**/api/v1/" + path, (route) => route.fulfill({ json }));
  }
  await page.route("**/api/v1/dhcp/scopes/1", (route) => route.fulfill({ status: 204 }));
});

async function checkWidth(page: Page) {
  const overflow = await page
    .locator("main, main > div, [role=dialog], [role=tabpanel], fieldset")
    .evaluateAll((nodes) =>
      nodes.filter((node) => node.scrollWidth > node.clientWidth + 1).map((node) => node.className),
    );
  expect(overflow).toEqual([]);
}

for (const [width, theme] of [
  [320, "dark"],
  [390, "light"],
  [768, "light"],
  [1280, "dark"],
] as const) {
  test("DHCP editors at " + width + "px in " + theme + " mode", async ({ page }) => {
    const phone = width < 640;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const tab = (name: string) => page.getByRole("tab", { name, exact: true });
    const go = (name: string) => page.getByRole("link", { name, exact: true }).click();
    const edit = (name: string) =>
      phone ? page.getByText(name, { exact: true }).first().click() : button("Edit").click();
    await page.setViewportSize({ width, height: 730 });
    await page.emulateMedia({ colorScheme: theme });
    await page.goto("/dhcp");
    await expect(page.getByText("Studio", { exact: true })).toBeVisible();
    await checkWidth(page);
    await edit("Studio");
    await page.getByLabel("Name", { exact: true }).fill("Workshop");
    if (phone) await tab("Pools").click();
    const start = page.getByLabel("Pool 2 start");
    await start.fill("10.20.10.170");
    await expect(page.getByText(/Overlaps/)).toBeVisible();
    await expect(button("Save scope")).toBeDisabled();
    await checkWidth(page);
    await start.fill("10.20.10.181");
    await tab("Client options").click();
    await page.getByLabel("NTP servers").fill("10.20.10.5");
    await expect(button("Save scope")).toBeInViewport();
    const patch = page.waitForRequest(
      (req) => req.url().endsWith("/dhcp/scopes/1") && req.method() === "PATCH",
    );
    await button("Save scope").click();
    expect((await patch).postDataJSON()).toMatchObject({
      name: "Workshop",
      ntp_servers: "10.20.10.5",
      pools: [{ class_id: 0 }, { start: "10.20.10.181", class_id: 1 }],
    });
    await go("Classes");
    await edit("printers");
    await expect(page.getByRole("link", { name: "View scope" })).toHaveAttribute(
      "href",
      "/dhcp?edit=1",
    );
    await page.getByLabel("Matcher 2 value").fill("01:02:03");
    await tab("Client options").click();
    await expect(button("Save class")).toBeInViewport();
    await checkWidth(page);
    await button("Cancel").click();
    await button("Discard").click();
    await go("Reservations");
    await edit("plotter");
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Edit reservation" })).toBeVisible();
    await expect(dialog.getByLabel("MAC address")).toHaveValue(client.mac);
    await expect(button("Save reservation")).toBeInViewport();
    await checkWidth(page);
    await expect(dialog).toHaveCSS("width", phone ? width + "px" : "552px");
    await button("Cancel").click();
    await go("Leases");
    await expect(page).toHaveURL(/\/dhcp\/leases$/);
    await expect(page.getByText("Reserved", { exact: true })).toBeVisible();
    await page.getByRole("searchbox").fill("plot");
    if (phone) await page.getByText("plotter").click();
    else await button("Lease details for " + client.ip).click();
    await button("Release lease…").click();
    await expect(dialog.getByText(/stays reserved/)).toBeVisible();
    await checkWidth(page);
    await button("Cancel").click();
    await expect(dialog.getByText(client.mac)).toBeVisible();
  });
}
