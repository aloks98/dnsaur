import { expect, test } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { ErrorBoundary } from "../components/error-boundary";
import { renderWithProviders } from "../test/render";
import { Dashboard } from "./dashboard";

// Exercise real ECharts initialization separately from the option tests.
test("the real (unmocked) volume chart mounts without tripping the ErrorBoundary", async () => {
  const { container } = renderWithProviders(
    <ErrorBoundary>
      <Dashboard />
    </ErrorBoundary>,
  );

  await waitFor(() =>
    expect(container.querySelector('[data-slot="echart"] canvas')).toBeInTheDocument(),
  );
  expect(screen.getByRole("figure", { name: /query volume over/i })).toBeInTheDocument();

  // Negative: the ErrorBoundary fallback never appeared anywhere on the page.
  expect(screen.queryByText(/something went wrong/i)).not.toBeInTheDocument();
});
