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
  await expect(page.getByRole("button", { name: "Backup" })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
});

test("Settings scrolls to Backup without moving the document", async ({ page }) => {
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 660 });
    await page.goto("/settings");
    await page.getByRole("button", { name: "Protocols" }).click();
    const protocol = page.getByRole("checkbox", { name: /DNS-over-HTTPS/ });
    await protocol.focus();
    await expect(page.locator("label").filter({ has: protocol })).toBeInViewport();
    if (width < 640) await page.getByRole("button", { name: "Back to settings" }).click();
    await page.getByRole("button", { name: "Backup" }).click();
    const backup = page.getByRole("button", { name: "Back up now" });
    await backup.focus();
    await expect(backup).toBeInViewport();
    expect
      .soft(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight))
      .toBe(0);
  }
});

test("primary menus align with their separators and leave room for search and blocking", async ({
  page,
}) => {
  await page.route("**/api/v1/resolver/status", (route) =>
    route.fulfill({
      json: {
        serving: { dot: { enabled: false }, doh: { enabled: false } },
        dhcp: { enabled: true },
      },
    }),
  );
  await page.route("**/api/v1/blocking**", (route) =>
    route.fulfill({
      json: { paused_until: Date.now() + 300_000 },
    }),
  );
  await page.reload();
  const primary = page.getByRole("navigation", { name: "Primary" });
  await expect(primary.getByRole("button", { name: "DHCP" })).toBeVisible();
  const search = page.getByRole("button", { name: /Search (Ctrl|⌘)/ });
  const paused = page.getByRole("button", { name: /Paused .*open blocking controls/i });
  await expect(paused).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  for (const width of [640, 768, 1024, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await primary.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    const box = (await search.boundingBox())!;
    const blocking = (await paused.boundingBox())!;
    expect(blocking.x - box.x - box.width).toBeCloseTo(12, 0);
    expect(blocking.height).toBe(box.height);
    if (width >= 1024) {
      const gap = await search.evaluate(
        (button) =>
          button.querySelector("kbd")!.getBoundingClientRect().left -
          button.querySelector("span")!.getBoundingClientRect().right,
      );
      expect(gap).toBeGreaterThanOrEqual(8);
    }
  }

  for (const name of ["Filtering", "System"]) {
    const trigger = primary.getByRole("button", { name });
    await expect(trigger).toHaveCSS("border-left-width", "1px");
    await trigger.click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    const tab = (await trigger.boundingBox())!;
    const panel = (await menu.boundingBox())!;
    expect(Math.abs(panel.x - tab.x)).toBeLessThan(1);
    expect(panel.y - tab.y - tab.height).toBeLessThanOrEqual(1);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
  }
});

test("System shows the SSO name and both theme actions without clipping", async ({ page }) => {
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 660 });
    const phone = width < 640;
    await page
      .getByRole("button", { name: phone ? "Open navigation" : "System", exact: true })
      .click();
    const menu = phone ? page.getByRole("dialog") : page.getByRole("menu");
    const theme = phone
      ? menu.getByRole("button", { name: /Appearance/ })
      : menu.getByRole("menuitem", { name: /Switch to .* theme/ });
    for (let i = 0; i < 2; i++) {
      await expect(theme).toBeVisible();
      expect.soft(await theme.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
      await theme.click();
    }
    await expect(menu.getByText(displayName)).toBeVisible();
    if (!phone) await expect(menu.getByText("AL", { exact: true })).toBeVisible();
    expect(
      await menu.getByText(displayName).evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBe(0);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
  }
});
