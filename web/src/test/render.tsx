import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { render, type RenderResult } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import type { ReactElement } from "react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { makeQueryClient } from "../lib/query-client";
import { TOOLTIP_DELAY_MS } from "../lib/tooltip";

/** Expose the QueryClient so tests can wait for requests to settle before asserting
 * absence. */
export function renderWithProviders(
  ui: ReactElement,
  { route = "/" } = {},
): RenderResult & { queryClient: QueryClient } {
  const client = makeQueryClient();
  // Use a data router to support useBlocker in nested routes.
  const router = createMemoryRouter([{ path: "*", element: ui }], { initialEntries: [route] });
  return Object.assign(
    render(
      <QueryClientProvider client={client}>
        {/* Use the app's tooltip delay for timing assertions. */}
        <TooltipProvider delay={TOOLTIP_DELAY_MS}>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>,
    ),
    { queryClient: client },
  );
}
