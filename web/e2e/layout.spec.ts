import { expect, test } from "@playwright/test";

const displayName = "alexandra.long-username@example.org";

test.beforeEach(async ({ page }) => {
  await page.route("**/api/v1/auth/me", (route) =>
    route.fulfill({
      json: {
        id: 1,
        username: "bcebbd5a-eef1-42d0-9735-814b17fc03b9",
        display_name: displayName,
        auth_method: "oidc",
        role: "admin",
        totp_enabled: false,
      },
    }),
  );
  await page.route("**/api/v1/settings", (route) => route.fulfill({ json: {} }));
  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "Backup" })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
});

test("Settings scrolls to Backup without moving the document", async ({ page }) => {
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 660 });
    const protocol = page.getByRole("checkbox", { name: /DNS-over-HTTPS/ });
    await protocol.focus();
    await expect(page.locator("label").filter({ has: protocol })).toBeInViewport();
    const backup = page.getByRole("button", { name: "Back up now" });
    await backup.focus();
    await expect(backup).toBeInViewport();
    expect
      .soft(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight))
      .toBe(0);
  }
});

test("Search has a visible gap before the shortcut", async ({ page }) => {
  const search = page.getByRole("button", { name: /search/i });
  const gap = await search.evaluate(
    (button) =>
      button.querySelector("kbd")!.getBoundingClientRect().left -
      button.firstElementChild!.getBoundingClientRect().right,
  );
  expect(gap).toBeGreaterThanOrEqual(8);
});

test("System shows the SSO name and both theme actions without clipping", async ({ page }) => {
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 660 });
    const search = page.getByRole("button", { name: /search/i });
    expect((await search.boundingBox())!.y).toBe(0);
    await page.getByRole("button", { name: "System" }).click();
    const menu = page.getByRole("menu");
    const theme = menu.getByRole("menuitem", { name: /Switch to .* theme/ });
    for (let i = 0; i < 2; i++) {
      await expect(theme).toBeVisible();
      expect.soft(await theme.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
      await theme.click();
    }
    await expect(menu.getByText(displayName)).toBeVisible();
    await expect(menu.getByText("AL", { exact: true })).toBeVisible();
    expect(
      await menu.getByText(displayName).evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBe(0);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
  }
});
