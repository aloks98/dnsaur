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
    await button("Upstreams").click();
    await page.getByLabel("Address", { exact: true }).first().fill("1.1.1.2:53");
    if (phone) await button("Back to settings").click();
    await button("Protocols").click();
    await expect(page.getByText("1 unsaved change")).toBeVisible();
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
