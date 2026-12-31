import { configDefaults, defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  resolve: { alias: { "@": import.meta.dirname + "/src" } },
  plugins: [react()],
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    // Exclude Playwright specs from Vitest discovery.
    exclude: [...configDefaults.exclude, "e2e/**"],
  },
});
