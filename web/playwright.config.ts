import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false, // a single spec against a single, stateful server
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: "line",
  use: {
    baseURL: "http://127.0.0.1:8381",
    trace: "on-first-retry",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "bash e2e/run-server.sh",
    url: "http://127.0.0.1:8381/api/v1/health",
    // Every run needs a genuinely fresh instance (no admin account yet) —
    // the smoke test starts from the first-run setup wizard — so an
    // already-running server on this port must never be reused.
    reuseExistingServer: false,
    // go build + a cold sqlite/goose migration can take a while on a
    // loaded CI runner; the health check above still short-circuits as
    // soon as the server is actually up.
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
  },
});
