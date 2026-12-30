import { expect, test, type Page } from "@playwright/test";

const secret = "example_" + "a".repeat(64);
const device = "Studio laptop";

test.beforeEach(async ({ page }) => {
  await page.route("**/api/v1/auth/me", (route) =>
    route.fulfill({ json: { id: 1, username: "alex", role: "admin", auth_method: "local" } }),
  );
  await page.route("**/api/v1/resolver/status", (route) =>
    route.fulfill({
      json: {
        sync: { role: "main" },
        serving: { dot: { enabled: false }, doh: { enabled: false } },
      },
    }),
  );
  await page.route("**/api/v1/sync/status", (route) => route.fulfill({ json: { role: "main" } }));
  await page.route("**/api/v1/settings", (route) => route.fulfill({ json: {} }));
  await page.route("**/api/v1/settings/passkeys", (route) =>
    route.fulfill({
      json: {
        values: { enabled: "true", origin: new URL(route.request().url()).origin },
        locked: [],
      },
    }),
  );
  await page.route("**/api/v1/auth/passkeys", (route) =>
    route.fulfill({ json: [{ id: 1, name: device, created_at: Date.now(), last_used: 0 }] }),
  );
  await page.route("**/api/v1/tsig-keys", (route) =>
    route.fulfill({
      json: [{ id: 5, name: "transfer.example.", secret: "ZG5zYXVy", algorithm: "hmac-sha256." }],
    }),
  );
  await page.route("**/api/v1/zones", (route) => route.fulfill({ json: [] }));
  let created = false;
  await page.route("**/api/v1/tokens", (route) => {
    if (route.request().method() === "POST") {
      created = true;
      return route.fulfill({ status: 201, json: { id: 10, token: secret } });
    }
    return route.fulfill({
      json: created
        ? [
            {
              id: 10,
              name: "Home Assistant",
              scope: "read",
              created_at: Date.now(),
              last_used: 0,
              expires_at: 0,
            },
          ]
        : [],
    });
  });
});

async function checkWidth(page: Page) {
  const overflow = await page
    .locator("main, main > div, [role=dialog]")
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
  test(`System at ${width}px in ${theme} mode`, async ({ page }) => {
    await page.setViewportSize({ width, height: 710 });
    await page.emulateMedia({ colorScheme: theme });
    const phone = width < 640;
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await page.goto("/settings");
    if (!phone) {
      const blocking = button("Blocking");
      await blocking.click();
      await expect(blocking).toHaveAttribute("aria-current", "page");
      const color = await blocking.evaluate((el) => getComputedStyle(el).color);
      await expect(blocking.locator("svg").first()).toHaveCSS("color", color);
    }
    await button("Upstreams").click();
    const address = page.getByLabel("Address", { exact: true }).first();
    const border = theme === "dark" ? "rgb(41, 48, 44)" : "rgb(201, 216, 207)";
    await expect(address).toHaveCSS("border-top-color", border);
    await expect(page.getByLabel("Transport", { exact: true })).toHaveCSS(
      "border-top-color",
      border,
    );
    await address.fill("1.1.1.2:53");
    if (phone) await button("Back to settings").click();
    await button("Protocols").click();
    await expect(page.getByText("1 unsaved change")).toBeVisible();
    const tls = page.getByRole("group", { name: "DNS-over-TLS" });
    const heading = (await tls.getByRole("heading").boundingBox())!;
    const toggle = (await tls.getByText("Enable listener").boundingBox())!;
    expect(toggle.x).toBe(heading.x);
    expect(toggle.y).toBeGreaterThanOrEqual(heading.y + heading.height);
    await checkWidth(page);
    if (phone) await button("Back to settings").click();
    await button("Upstreams").click();
    await expect(page.getByLabel("Address", { exact: true }).first()).toHaveValue("1.1.1.2:53");
    await button("Discard").click();
    if (phone) await button("Back to settings").click();
    await page.getByRole("link", { name: "TSIG keys", exact: true }).click();
    await button("Actions for transfer.example.").click();
    await button("Edit key").click();
    await expect(page.getByLabel("Secret", { exact: true })).toHaveAttribute("type", "password");
    await expect(button("Save changes")).toBeInViewport();
    await checkWidth(page);
    await button("Cancel").click();
    await page.getByRole("link", { name: "Account", exact: true }).click();
    await button("Manage").click();
    await expect(
      page.getByRole("dialog", { name: "Your passkeys" }).getByText(device),
    ).toBeVisible();
    await checkWidth(page);
    await button("Done").click();
    await expect(page.getByText(device)).toHaveCount(0);
    await button("New token").click();
    await page.getByLabel("Token name").fill("Home Assistant");
    await button("Create token").click();
    await expect(page.getByText(secret)).toBeVisible();
    await checkWidth(page);
    await page.keyboard.press("Escape");
    await button("Back to token").click();
    await expect(page.getByText(secret)).toBeVisible();
    await page.getByRole("button", { name: /saved it/ }).click();
    await expect(page.getByText(secret)).toHaveCount(0);
    await expect(page.getByText("Home Assistant")).toBeVisible();
    if (phone) {
      await button("Details for Home Assistant").click();
      await button("Revoke token").click();
    } else await button("Revoke Home Assistant").click();
    await expect(page.getByRole("alertdialog")).toContainText("Home Assistant");
  });
}

test("encrypted resolver fields line up on desktop and stack at phone width", async ({ page }) => {
  await page.goto("/settings#upstreams");
  await page.getByLabel("Transport", { exact: true }).selectOption("https");
  await page.getByRole("button", { name: "Cloudflare" }).click();
  const address = page.getByLabel("Address", { exact: true }).first();
  const server = page.getByLabel("Server name", { exact: true }).first();
  const path = page.getByLabel("Path", { exact: true }).first();
  await expect(path).toHaveValue("/dns-query");
  expect((await address.boundingBox())!.y).toBe((await server.boundingBox())!.y);

  await page.setViewportSize({ width: 320, height: 710 });
  await expect(page.getByRole("button", { name: "Back to settings" })).toBeVisible();
  const field = (await address.boundingBox())!;
  const name = (await server.boundingBox())!;
  const endpoint = (await path.boundingBox())!;
  expect(name.y).toBeGreaterThan(field.y);
  expect(endpoint.y).toBeGreaterThan(name.y);
  expect(endpoint.width).toBe(field.width);
  await checkWidth(page);
});

test("phone sign-in and agent settings keep their drafts through review", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 660 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.route("**/api/v1/settings/oidc", (route) =>
    route.fulfill({
      json: {
        values: {
          enabled: "true",
          issuer: "https://id.example.org",
          dashboard_url: "https://dns.example.org",
          client_id: "dnsaur",
          admin_groups: "operators",
        },
        locked: ["issuer"],
        has_secret: true,
        has_local_admin: true,
      },
    }),
  );
  await page.route("**/api/v1/settings/mcp", (route) =>
    route.fulfill({
      json: {
        values: { enabled: true, allow_oauth: true, allow_writes: false, allow_logs: false },
        locked: [],
        logging: true,
        oidc_ready: true,
        replica: false,
        tools: { read: ["get_status"], write: ["create_rule"], logs: [] },
      },
    }),
  );
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const tab = (name: string) => page.getByRole("tab", { name, exact: true });
  await page.goto("/settings");
  await button("Single sign-on").click();
  await page.getByLabel("Client ID").fill("test-client");
  await button("Copy redirect URI").scrollIntoViewIfNeeded();
  await expect(button("Copy redirect URI")).toBeInViewport();
  await expect(tab("Provider")).toBeInViewport();
  await tab("Access rules").click();
  await page.getByLabel("Admin subjects").fill("example-id");
  await expect(button("Review changes")).toBeInViewport();
  await checkWidth(page);
  await button("Review changes").click();
  await expect(page.getByText("test-client")).toBeVisible();
  await expect(page.getByText("example-id")).toBeVisible();
  await button("Back").click();
  await expect(page.getByLabel("Admin subjects")).toHaveValue("example-id");
  await button("Cancel").click();

  await button("MCP server").click();
  await page.getByRole("switch", { name: "Allow changes", exact: true }).click();
  await tab("Client setup").click();
  await page.getByLabel("MCP authentication").selectOption("oauth");
  await expect(page.getByText("codex mcp login dnsaur")).toBeVisible();
  await expect(page.locator("pre")).not.toContainText("DNSAUR_API_TOKEN");
  await checkWidth(page);
  await button("Review changes").click();
  await expect(page.getByLabel("Current password")).toBeVisible();
  await expect(page.getByLabel("Authenticator code")).toHaveCount(0);
  await button("Back").click();
  await expect(page.getByLabel("MCP authentication")).toHaveValue("oauth");
  await tab("Permissions").click();
  await expect(page.getByRole("switch", { name: "Allow changes", exact: true })).toBeChecked();
  await checkWidth(page);
});

test("the missing page keeps phone navigation and search recovery", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/missing");
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to dashboard" })).toHaveAttribute("href", "/");
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByRole("button", { name: "Search pages" }).click();
  const input = page.getByPlaceholder("Search pages");
  await expect(input).toBeFocused();
  const position = await input.boundingBox();
  await input.fill("Billing");
  await page.getByRole("button", { name: "Clear search" }).click();
  await expect(input).toHaveValue("");
  await expect(input).toBeFocused();
  expect((await input.boundingBox())?.y).toBe(position?.y);
  await input.fill("TSIG");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/tsig-keys$/);
});
