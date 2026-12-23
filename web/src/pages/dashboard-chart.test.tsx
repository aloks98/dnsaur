import { expect, test } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { ErrorBoundary } from "../components/error-boundary";
import { renderWithProviders } from "../test/render";
import { Dashboard } from "./dashboard";

// Deliberately does NOT mock BarChart (unlike dashboard.test.tsx, which stubs it out
// for speed and to assert series/option without depending on chart-library
// internals).
test("the real (unmocked) volume chart mounts without tripping the ErrorBoundary", async () => {
  const { container } = renderWithProviders(
    <ErrorBoundary>
      <Dashboard />
    </ErrorBoundary>,
  );

  // Positive: the real chart actually mounted (rnui's EChart wrapper always
  // renders a `data-slot="echart"` container div once it initializes).
  await waitFor(() => expect(container.querySelector('[data-slot="echart"]')).toBeInTheDocument());
  expect(screen.getByRole("figure", { name: /query volume over/i })).toBeInTheDocument();

  // Negative: the ErrorBoundary fallback never appeared anywhere on the page.
  expect(screen.queryByText(/something went wrong/i)).not.toBeInTheDocument();
});
