import { expect, test } from "@playwright/test";

// Keep the real first-run account available to the stateful smoke suite.
for (const colorScheme of ["light", "dark"] as const) {
  test(`responsive sign-in and setup in ${colorScheme} mode`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await page.route("**/api/v1/auth/me", (route) => route.fulfill({ status: 401, json: {} }));
    let firstRun = true;
    await page.route("**/api/v1/setup", (route) =>
      route.fulfill({ json: { setup_required: firstRun, local_enabled: true } }),
    );
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      for (const setup of [true, false]) {
        firstRun = setup;
        await page.goto("/");
        if (setup) await page.getByRole("button", { name: "Set up admin account" }).click();
        const title = page.getByRole("heading", {
          name: setup ? "Create an admin account" : "Sign in",
        });
        await expect(title).toBeVisible();
        await expect(title).toHaveCSS("font-size", "28px");
        await expect(title).toHaveCSS("line-height", "36px");
        const panel = page.locator("main > div");
        await expect(panel).toHaveCSS("row-gap", "24px");
        await expect(page.getByLabel("Username")).toHaveCSS("font-size", "16px");
        await expect(page.getByLabel("Username")).toHaveCSS("line-height", "24px");
        await expect(panel).toHaveCSS("padding-left", width === 1280 ? "32px" : "0px");
        await expect(page.getByLabel("Username")).toHaveCSS(
          "width",
          width === 1280 ? "400px" : "342px",
        );
        expect(await page.locator("html").evaluate((el) => el.classList.contains("dark"))).toBe(
          colorScheme === "dark",
        );
        expect(
          await panel.evaluate((el) => getComputedStyle(el).backgroundColor === "rgba(0, 0, 0, 0)"),
        ).toBe(width === 390);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      }
    }
  });
}
