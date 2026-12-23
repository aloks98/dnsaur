import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { createBrowserRouter, RouterProvider } from "react-router";

import { App } from "./app";
import { ErrorBoundary } from "./components/error-boundary";
import { makeQueryClient } from "./lib/query-client";
import "./styles/app.css";

const queryClient = makeQueryClient();

// A data router carrying one catch-all route, rather than <BrowserRouter>.
const router = createBrowserRouter([
  {
    path: "*",
    element: (
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    ),
  },
]);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
