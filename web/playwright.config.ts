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
    // First-run tests require a fresh server with no admin account.
    reuseExistingServer: false,
    // Allow for a cold Go build and database migration on CI.
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
  },
});
