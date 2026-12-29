import { expect, test } from "@playwright/test";

const USERNAME = "e2e-admin";
const PASSWORD = "correct horse battery staple";

test("first-run setup, login, create a zone and add a record, dark mode persists across reload, create a TSIG key, pull a secondary, route a forwarder", async ({
  page,
}) => {
  // --- first-run setup: create the admin account -----------------------
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Set up dnsaur" })).toBeVisible();

  // The wizard opens on a welcome screen; the account form is behind it.
  await page.getByRole("button", { name: "Set up admin account" }).click();
  await expect(page.getByRole("heading", { name: "Create an admin account" })).toBeVisible();

  await page.getByLabel("Username").fill(USERNAME);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByLabel("Confirm password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();

  await page.getByRole("button", { name: "Skip for now" }).click();
  await expect(page.getByRole("heading", { name: "Account ready" })).toBeVisible();
  await page.getByRole("button", { name: /open dashboard/i }).click();
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();

  const statStrip = page.getByRole("region", { name: /^Query stats/ });
  for (const stat of ["Queries", "Blocked", "Cached + stale", "Client IPs"]) {
    // `exact` because each title is also a substring of its own
    // description ("Blocked" / "0 blocked").
    await expect(statStrip.getByText(stat, { exact: true })).toBeVisible();
  }
  await expect(
    page.getByRole("heading", { name: "No queries in the last 24 hours" }),
  ).toBeVisible();

  // The shell is two chrome rows, not a sidebar (see src/components/top-nav.tsx):
  // row 1 holds the four nav *group* menus, row 2 the active group's pages as tabs.
  const topNav = page.locator('[data-slot="top-nav"]');
  const systemMenu = topNav.getByRole("button", { name: "System" });

  await systemMenu.click();
  // The signed-in account is named in the menu, not in the (avatar-less) bar.
  await expect(page.getByRole("menu").getByText(USERNAME)).toBeVisible();
  await page.getByRole("menuitem", { name: "Log out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();

  await page.getByLabel("Username").fill(USERNAME);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();

  const search = topNav.getByRole("button", { name: /search/i });
  await expect(search.locator("kbd")).toHaveText(process.platform === "darwin" ? "⌘K" : "Ctrl+K");
  await search.click();
  await expect(page.getByPlaceholder("Jump to a page…")).toBeVisible();
  await page.keyboard.press("Escape");

  await topNav.getByRole("navigation", { name: "Monitor" }).getByText("Query Log").click();
  const modeCell = topNav.getByRole("status", { name: "Query log" });
  await expect(modeCell).toHaveText(/live|reconnecting/i);
  const tailToggle = topNav.getByRole("button", { name: /pause/i });
  await tailToggle.click();
  await expect(modeCell).toHaveText(/paused/i);
  await expect(topNav.getByRole("button", { name: /resume/i })).toBeVisible();
  await topNav.getByRole("button", { name: /resume/i }).click();
  await expect(topNav.getByRole("button", { name: /pause/i })).toBeVisible();

  await topNav.getByRole("button", { name: "Zones", exact: true }).click();
  await page.getByRole("menuitem", { name: "Zones" }).click();
  await expect(page.getByRole("heading", { name: "Zones" })).toBeVisible();
  await page.getByRole("button", { name: "New zone" }).first().click();
  await page.getByLabel("Zone name").fill("home.lan");
  await page.getByRole("button", { name: "Create zone", exact: true }).click();

  await page.getByRole("link", { name: "home.lan", exact: true }).click();

  // The 15 built-ins stay behind their collapsed disclosure (never expanded in this
  // test), so the list page shows exactly one row — home.lan — at this point.
  const zoneName = page.getByText("home.lan", { exact: true });
  await expect(zoneName).toBeVisible();
  const zoneEntry = zoneName.locator("xpath=..");
  await expect(zoneEntry.getByText("Enabled", { exact: true })).toBeVisible();

  // The add form is the records grid's own row, not a dialog — but it is closed
  // until Add record opens it, so that comes first.
  await page.getByRole("button", { name: "Add record" }).click();
  await page.getByLabel("Zone record name").fill("bifrost");
  await page.getByLabel("Data", { exact: true }).fill("10.0.0.9");
  await page.getByRole("button", { name: "Add record", exact: true }).click();

  // Rows are a CSS grid rather than a table, so they are found by the slot
  // the page marks them with.
  const row = page.locator('[data-testid="zone-record-row"]', { hasText: "bifrost" });
  await expect(row).toBeVisible();
  await expect(row.getByText("10.0.0.9")).toBeVisible();
  // Adding leaves the row empty and ready for the next record.
  await expect(page.getByLabel("Zone record name")).toHaveValue("");

  await page.getByRole("button", { name: /^Transfers/i }).click();
  await expect(page.getByText("No peer may transfer this zone.")).toBeVisible();
  await page.getByRole("button", { name: "Edit allow transfer" }).click();
  await page.getByLabel("Allow transfer", { exact: true }).fill("10.0.0.0/24");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("No peer may transfer this zone.")).toBeHidden();
  await expect(page.getByText("10.0.0.0/24")).toBeVisible();

  await expect(page.getByText("No targets are notified.")).toBeVisible();
  await page.getByRole("button", { name: "Edit notify targets" }).click();
  await page.getByLabel("Notify to", { exact: true }).fill("10.0.0.6:5353");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("No targets are notified.")).toBeHidden();
  await expect(page.getByText("10.0.0.6:5353", { exact: true }).first()).toBeVisible();
  await expect(
    page.getByText(
      /^(no targets|all 1 current|1 notification is behind|1 of 1 behind|0 of 1 current, 1 never notified)$/,
    ),
  ).toBeVisible();

  await page.getByRole("button", { name: "Zone actions" }).click();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("menuitem", { name: "Export" }).click(),
  ]);
  expect(download.suggestedFilename()).toBe("home.lan.zone");
  const exported = await download.path();

  await page.getByRole("button", { name: "Zone actions" }).click();
  const [picker] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("menuitem", { name: "Import" }).click(),
  ]);
  await picker.setFiles(exported);
  const importDialog = page.getByRole("dialog");
  await expect(importDialog).toBeVisible();

  // The file *is* the zone, so the diff is empty in all three buckets.
  await expect(importDialog.getByText(/this file matches the zone/i)).toBeVisible();

  const panel = await importDialog.boundingBox();
  expect(panel?.width).toBe(900);

  await importDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(importDialog).toBeHidden();

  // --- dark mode toggles and persists across a reload -------------------
  // Also under System: the design's bar carries no standalone theme control.
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await systemMenu.click();
  await page.getByRole("menuitem", { name: /switch to dark theme/i }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.keyboard.press("Escape"); // the toggle deliberately stays open

  await page.reload();
  await expect(page.getByRole("heading", { name: "home.lan" })).toBeVisible();
  await page.getByRole("button", { name: /^Records$/i }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.route("**/assets/*.js", (route) => route.abort());
  await page.reload({ waitUntil: "commit" });
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.unroute("**/assets/*.js");
  await page.reload();
  await expect(page.locator("html")).toHaveClass(/dark/);

  await expect(row).toBeVisible(); // the record survived the reload too
  await page.getByRole("button", { name: /^Transfers/i }).click();
  await expect(page.getByText("10.0.0.0/24")).toBeVisible();
  // …and the notify target too, on the same terms.
  await expect(page.getByText("10.0.0.6:5353", { exact: true }).first()).toBeVisible();

  await systemMenu.click();
  await page.getByRole("menuitem", { name: "TSIG keys" }).click();
  await expect(
    topNav.getByRole("navigation", { name: "System" }).getByRole("link", { name: "TSIG keys" }),
  ).toHaveAttribute("aria-current", "page");

  await page.getByRole("button", { name: "New key" }).click();
  // Generated, not typed — the field opens pre-filled from
  // crypto.getRandomValues (see src/lib/tsig.ts).
  const generatedSecret = await page.getByLabel("Secret", { exact: true }).inputValue();
  expect(generatedSecret).toMatch(/^[A-Za-z0-9+/]{43}=$/);
  await page.getByLabel("Key name").fill("XFER.e412.IN");
  await expect(page.getByText("Saved as xfer.e412.in.")).toBeVisible();
  // Picked **by label** — by what the design shows — so what reaches the server is
  // whatever the option was valued with.
  await page.getByLabel("Algorithm").selectOption({ label: "hmac-sha512" });
  await page.getByRole("button", { name: "Create key", exact: true }).click();

  const keyRow = page.locator('[data-testid="tsig-key-row"]', { hasText: "xfer.e412.in." });
  await expect(keyRow).toBeVisible();
  await expect(keyRow.getByText("hmac-sha512", { exact: true })).toBeVisible();
  await expect(keyRow.getByText(generatedSecret)).toHaveCount(0);
  await keyRow.getByRole("button", { name: "Show the secret for xfer.e412.in." }).click();
  await expect(keyRow.getByText(generatedSecret, { exact: true })).toBeVisible();
  // Nothing uses it yet, so it is deletable — the other half is asserted
  // once a zone references it, below.
  await expect(keyRow.getByText("Unused", { exact: true })).toBeVisible();

  await topNav.getByRole("button", { name: "Zones", exact: true }).click();
  await page.getByRole("menuitem", { name: "Zones" }).click();
  await page.getByRole("button", { name: "New zone" }).first().click();
  await page.getByLabel("Zone type", { exact: true }).selectOption("secondary");
  await page.getByLabel("Zone name").fill("branch.e412.in");
  await page.getByLabel("Primary servers").fill("127.0.0.1:1");
  // By label, like the algorithm above: what reaches the server is whatever
  // the option was valued with, and only an id is accepted there.
  await page.getByLabel("TSIG key").selectOption({ label: "xfer.e412.in." });
  await page.getByRole("button", { name: "Create zone", exact: true }).click();

  const secondaryRow = page.locator('[data-testid="zone-row"]', { hasText: "branch.e412.in" });
  await expect(secondaryRow).toBeVisible();
  // Enabled in the database and answering nothing, because it holds nothing it may
  // speak for.
  await expect(secondaryRow.getByText("Not answering")).toBeVisible();
  // Nothing has been tried yet, and the row says exactly that rather than
  // dating a failure that never happened.
  await expect(secondaryRow.getByTestId("zone-pull-attempt")).toHaveText("never attempted");
  await secondaryRow.getByTestId("zone-status").hover();
  const secondaryTip = page.getByTestId("zone-status-tip");
  await expect(secondaryTip).toContainText("Never transferred");
  await expect(secondaryTip).toContainText("Answering nothing under branch.e412.in.");

  await page.getByRole("link", { name: "branch.e412.in", exact: true }).click();
  await expect(page.getByText("127.0.0.1:1", { exact: true })).toBeVisible();
  // The id round-tripped: the band resolves it back to the name the peer
  // knows the key by. A wrong id would render "#N (missing)".
  await expect(page.getByText("xfer.e412.in.", { exact: true })).toBeVisible();
  // Read-only, because every write route answers 409 for a secondary.
  await expect(page.getByRole("button", { name: /add record/i })).toHaveCount(0);
  await page.getByRole("button", { name: "Zone actions" }).click();
  const secondaryMenu = page.getByRole("menu", { name: "Zone actions" });
  await expect(secondaryMenu.getByRole("menuitem", { name: "Export" })).toBeVisible();
  await expect(secondaryMenu.getByRole("menuitem", { name: /^import$/i })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(secondaryMenu).toBeHidden();

  await page.getByRole("button", { name: "Refresh now" }).click();
  // The transfer's own error, from the server, in the band — on two lines: what
  // actually failed, and the whole message under it.
  const rawError = page.getByTestId("transfer-error-raw");
  await expect(rawError).toContainText("127.0.0.1:1");
  await page.reload();
  await expect(page.getByTestId("transfer-error-raw")).toContainText("127.0.0.1:1");

  // The one place a REAL transfer error is checked rather than a fixture, and so the
  // only one that can say the first line is genuinely part of the second.
  const leadText = (await page.getByTestId("transfer-error").textContent()) ?? "";
  const rawText = (await rawError.textContent()) ?? "";
  expect(leadText.length).toBeGreaterThan(0);
  expect(leadText.length).toBeLessThan(rawText.length);
  expect(rawText.endsWith(leadText)).toBe(true);

  await topNav.getByRole("button", { name: "Zones", exact: true }).click();
  await page.getByRole("menuitem", { name: "Zones" }).click();
  await page.getByRole("button", { name: "New zone" }).first().click();
  await page.getByLabel("Zone type", { exact: true }).selectOption("stub");
  await page.getByLabel("Zone name").fill("ad.corp.e412.in");
  await page.getByLabel("Primary servers").fill("127.0.0.1:1");
  await page.getByRole("button", { name: "Create zone", exact: true }).click();

  const stubRow = page.locator('[data-testid="zone-row"]', { hasText: "ad.corp.e412.in" });
  await expect(stubRow).toBeVisible();
  await expect(stubRow.getByText("Not answering")).toBeVisible();
  await expect(stubRow.getByText("Enabled")).toHaveCount(0);
  await expect(stubRow.getByTestId("zone-pull-attempt")).toHaveText("never attempted");

  // A stub fetches an NS set; it does not transfer, and it never expires.
  await stubRow.getByRole("button", { name: "Actions for ad.corp.e412.in" }).click();
  const stubMenu = page.getByRole("menu");
  await expect(stubMenu.getByRole("menuitem", { name: "Fetch now" })).toBeVisible();
  await expect(stubMenu.getByRole("menuitem", { name: "Disable" })).toBeVisible();
  await expect(stubMenu.getByRole("menuitem", { name: "Delete zone" })).toBeVisible();
  await expect(stubMenu.getByRole("menuitem", { name: "Rename" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(stubMenu).toHaveCount(0);

  await stubRow.getByTestId("zone-status").hover();
  await expect(page.getByTestId("zone-status-tip")).toContainText("Never fetched");

  await topNav.getByRole("button", { name: "Zones", exact: true }).click();
  await page.getByRole("menuitem", { name: "Zones" }).click();
  await page.getByRole("button", { name: "New zone" }).first().click();
  await page.getByLabel("Zone type", { exact: true }).selectOption("forwarder");
  await page.getByLabel("Zone name").fill("corp.example");
  await page.getByLabel("Forward to").fill("10.0.0.1, 10.0.0.2:5353");
  await page.getByRole("button", { name: "Create zone", exact: true }).click();

  const forwarderRow = page.locator('[data-testid="zone-row"]', { hasText: "corp.example" });
  await expect(forwarderRow).toBeVisible();

  await page.getByRole("link", { name: "corp.example", exact: true }).click();
  // Canonical, not as typed: the port is explicit on both entries because
  // the server wrote it back that way.
  await expect(page.getByText("10.0.0.1:53, 10.0.0.2:5353")).toBeVisible();
  await expect(page.getByText("2 upstreams")).toBeVisible();
  // The line that stops a page with a header, one row and two buttons
  // reading as one that failed to load.
  await expect(page.getByText(/queries for it get SERVFAIL/)).toBeVisible();
  // Nothing that assumes authored data: no SOA form, no records grid, and no Export
  // (there is nothing under the apex to render into a file).
  await expect(page.getByRole("button", { name: "Settings", exact: true })).toHaveCount(0);
  await expect(page.getByTestId("zone-record-list")).toHaveCount(0);
  await page.getByRole("button", { name: "Zone actions" }).click();
  const forwarderMenu = page.getByRole("menu", { name: "Zone actions" });
  await expect(forwarderMenu.getByRole("menuitem", { name: "Delete zone" })).toBeVisible();
  await expect(forwarderMenu.getByRole("menuitem", { name: "Export" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(forwarderMenu).toBeHidden();
  await expect(page.getByRole("button", { name: "Refresh now" })).toHaveCount(0);

  await page.getByRole("button", { name: "Edit upstreams" }).click();
  await page.getByLabel("Forward to", { exact: true }).fill("10.0.0.7:5353");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("1 upstream")).toBeVisible();

  await page.reload();
  await expect(page.getByText("10.0.0.7:5353")).toBeVisible();
  await expect(page.getByText("1 upstream")).toBeVisible();

  // And the key it names cannot now be deleted out from under it.
  await systemMenu.click();
  await page.getByRole("menuitem", { name: "TSIG keys" }).click();
  await expect(keyRow.getByText("1 zone", { exact: true })).toBeVisible();
  await keyRow.getByRole("button", { name: "Actions for xfer.e412.in." }).click();
  await expect(page.getByText(/Used by 1 zone. Remove this key/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete key" })).toHaveCount(0);

  // An open tab can request a chunk that a new deployment has removed.
  // Reloading from the error screen must recover the same deep link.
  const accountChunk = "**/assets/account-*.js";
  await page.route(accountChunk, (route) => route.abort());
  await page.goto("/account");
  const reloadPage = page.getByRole("button", { name: "Reload page" });
  await expect(reloadPage).toBeVisible();
  await page.unroute(accountChunk);
  await reloadPage.click();
  await expect(page.getByRole("heading", { name: "Password", exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/account$/);

  // The password section must not cover the token picker on short screens.
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole("button", { name: "New token" }).click();
  const tokenRow = page.getByRole("dialog", { name: "New API token" });
  await tokenRow.getByLabel("Token name").fill("agent");
  await tokenRow.getByLabel("Scope").selectOption({ label: "MCP read-only" });
  await tokenRow.getByRole("button", { name: "Create token", exact: true }).click();
  await page.getByRole("button", { name: /saved it/i }).click();
  await expect(page.getByText("MCP read-only", { exact: true })).toBeVisible();
});

test("local passkey registration, passwordless login and revocation", async ({ page }) => {
  const origin = "http://localhost:8381";
  const api = origin + "/api/v1";
  const creds = { username: USERNAME, password: PASSWORD };
  if ((await (await page.request.get(api + "/setup")).json()).setup_required) {
    expect((await page.request.post(api + "/setup", { data: creds })).ok()).toBeTruthy();
  }
  expect((await page.request.post(api + "/auth/login", { data: creds })).ok()).toBeTruthy();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await page.goto(origin + "/settings");
  await page.getByRole("button", { name: "Passkeys", exact: true }).click();
  await page.getByLabel("Enable passkeys").check();
  await page.getByLabel("Dashboard origin").fill(origin);
  await page.getByLabel("Current password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Save passkeys" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.goto(origin + "/account");
  await page.getByRole("button", { name: "Add passkey" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Passkey name").fill("Laptop");
  await dialog.getByLabel("Current password", { exact: true }).fill(PASSWORD);
  await dialog.getByRole("button", { name: "Register passkey" }).click();
  await expect(page.getByText("1 passkey", { exact: true })).toBeVisible();
  await expect(page.getByText("Laptop", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Manage", exact: true }).click();
  await expect(dialog.getByText("Laptop", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Rename Laptop" }).click();
  await dialog.getByLabel("Passkey name").fill("Home key");
  await dialog.getByRole("button", { name: "Save name" }).click();
  await expect(page.getByText("Home key", { exact: true })).toBeVisible();
  const passwordSession = await page.context().cookies();
  await page.context().clearCookies();
  const signInWithKey = async () => {
    await page.goto(origin);
    await page.getByRole("button", { name: "Sign in with a passkey" }).click();
    await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  };
  await signInWithKey();
  await page.goto(origin + "/settings");
  await page.getByRole("button", { name: "Passkeys", exact: true }).click();
  await page.getByLabel("Enable passkeys").uncheck();
  await dialog.getByLabel("Current password", { exact: true }).fill(PASSWORD);
  await dialog.getByRole("button", { name: "Save passkeys" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toHaveCount(0);

  await page.context().addCookies(passwordSession);
  const enabled = await page.request.put(api + "/settings/passkeys", {
    data: { current_password: PASSWORD, values: { enabled: "true" } },
  });
  expect(enabled.status()).toBe(204);
  await page.request.post(api + "/auth/logout");
  await signInWithKey();
  await page.goto(origin + "/account");
  const session = (await page.context().cookies()).find((c) => c.name === "dnsaur_session")!;
  await page.getByRole("button", { name: "Manage", exact: true }).click();
  await page.getByRole("button", { name: "Remove Home key" }).click();
  await dialog.getByLabel("Current password", { exact: true }).fill(PASSWORD);
  await dialog.getByRole("button", { name: "Remove passkey" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toHaveCount(0);
  expect(
    (
      await page.request.get(api + "/auth/me", {
        headers: { Authorization: "Bearer " + session.value },
      })
    ).status(),
  ).toBe(401);
  // The device still has the credential after server-side removal.
  const revoked = await page.evaluate(async () => {
    const url = "/api/v1/auth/passkeys/login/";
    const options = await (await fetch(url + "start", { method: "POST" })).json();
    const credential = await navigator.credentials.get({
      publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options.publicKey),
    });
    if (!(credential instanceof PublicKeyCredential)) throw new Error("No credential returned");
    return (
      await fetch(url + "finish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(credential.toJSON()),
      })
    ).status;
  });
  expect(revoked).toBe(401);
  expect((await page.request.post(api + "/auth/login", { data: creds })).ok()).toBeTruthy();
});
