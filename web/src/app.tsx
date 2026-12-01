import { lazy, Suspense, type ComponentType } from "react";
import { Navigate, Route, Routes } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { Spinner, Toaster, TooltipProvider } from "@e412/rnui-react";
import { ApiUnreachableBanner } from "./components/api-unreachable-banner";
import { ErrorBoundary, PageLoadError } from "./components/error-boundary";
import { authKeys, isUnauthorized, useMe, useSetupState } from "./hooks/use-auth";
import { useTheme } from "./lib/theme";
import { TOOLTIP_DELAY_MS } from "./lib/tooltip";
import { FilteringLayout } from "./pages/filtering";
import { Login } from "./pages/login";
import { NotFound } from "./pages/not-found";

function lazyPage(load: () => Promise<ComponentType>) {
  return lazy(async () => {
    try {
      return { default: await load() };
    } catch (cause) {
      throw new PageLoadError("Reload to fetch the current version of this page.", { cause });
    }
  });
}

const AppShell = lazyPage(() => import("./components/app-shell").then((m) => m.AppShell));
const Account = lazyPage(() => import("./pages/account").then((m) => m.Account));
const Dashboard = lazyPage(() => import("./pages/dashboard").then((m) => m.Dashboard));
const DHCPClasses = lazyPage(() => import("./pages/dhcp/classes").then((m) => m.DHCPClasses));
const DHCPLeases = lazyPage(() => import("./pages/dhcp/leases").then((m) => m.DHCPLeases));
const DHCPReservations = lazyPage(() =>
  import("./pages/dhcp/reservations").then((m) => m.DHCPReservations),
);
const DHCPScopes = lazyPage(() => import("./pages/dhcp/scopes").then((m) => m.DHCPScopes));
const GroupsClientsTab = lazyPage(() =>
  import("./pages/filtering/groups-clients").then((m) => m.GroupsClientsTab),
);
const ListsTab = lazyPage(() => import("./pages/filtering/lists").then((m) => m.ListsTab));
const RulesTab = lazyPage(() => import("./pages/filtering/rules").then((m) => m.RulesTab));
const QueryLog = lazyPage(() => import("./pages/queries").then((m) => m.QueryLog));
const SettingsPage = lazyPage(() => import("./pages/settings").then((m) => m.SettingsPage));
const Setup = lazyPage(() => import("./pages/setup").then((m) => m.Setup));
const TSIGKeys = lazyPage(() => import("./pages/tsig-keys").then((m) => m.TSIGKeys));
const ZoneDetail = lazyPage(() => import("./pages/zones/detail").then((m) => m.ZoneDetail));
const ZonesList = lazyPage(() => import("./pages/zones/list").then((m) => m.ZonesList));

function FullPageSpinner() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background">
      <Spinner className="size-8 text-muted-foreground" />
    </div>
  );
}

/**
 * Rendered once useMe() has failed. Distinguishes a real "please sign in"
 * state from "the API is unreachable" two ways: `me` failing with anything
 * but a 401 is itself an unreachable server (a 401 is the only answer that
 * says the session is gone), and a 401 whose `setup` fetch also fails is a
 * backend that can't be reached at all.
 *
 * Retry re-asks both. Refetching `setup` alone left the operator wherever
 * that answer put them — the login form, with a session cookie that was
 * valid the whole time.
 */
function UnauthenticatedGate({ apiUnreachable }: { apiUnreachable: boolean }) {
  const qc = useQueryClient();
  const setupState = useSetupState();

  function retry() {
    void qc.invalidateQueries({ queryKey: authKeys.me, exact: true });
    void setupState.refetch();
  }

  if (apiUnreachable || setupState.isError) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background p-6">
        <div className="w-full max-w-md">
          <ApiUnreachableBanner onRetry={retry} />
        </div>
      </main>
    );
  }

  if (setupState.isPending) {
    return <FullPageSpinner />;
  }

  return setupState.data.setup_required ? <Setup /> : <Login />;
}

export function App() {
  const me = useMe();
  const { theme } = useTheme();

  return (
    // Wraps the tree rather than sitting beside the Toaster below, which is
    // the one thing about this provider that is not a formality: it hands
    // its delay down through context, so one mounted as a sibling of the
    // routes would be inert and every tooltip in the app would quietly keep
    // Base UI's own default.
    <TooltipProvider delay={TOOLTIP_DELAY_MS}>
      {/* The outer net. AppShell has its own per-route boundary (so one
          broken page keeps the chrome usable), but that one covers only the
          Outlet: the always-mounted top nav and command palette, and the
          entire unauthenticated branch below, sit outside it. React 19
          unmounts the whole root on an uncaught render error, so without
          this any throw in those places is a white page with no way back. */}
      <ErrorBoundary>
        <Suspense fallback={<FullPageSpinner />}>
          {me.isPending ? (
            <FullPageSpinner />
          ) : me.isError ? (
            <UnauthenticatedGate apiUnreachable={!isUnauthorized(me.error)} />
          ) : (
            <Routes>
              <Route element={<AppShell />}>
                <Route index element={<Dashboard />} />
                <Route path="queries" element={<QueryLog />} />
                {/* Filtering's three panels are routes, not local tab state,
                  so each is deep-linkable and survives a reload. `/filtering`
                  itself is only an entry point — it forwards to the first
                  panel rather than rendering a fourth, empty thing. */}
                <Route path="filtering" element={<FilteringLayout />}>
                  <Route index element={<Navigate to="/filtering/lists" replace />} />
                  <Route path="lists" element={<ListsTab />} />
                  <Route path="rules" element={<RulesTab />} />
                  <Route path="clients" element={<GroupsClientsTab />} />
                </Route>
                <Route path="zones">
                  <Route index element={<ZonesList />} />
                  <Route path=":id" element={<ZoneDetail />} />
                </Route>
                {/* DHCP's four screens. `/dhcp` is Scopes itself rather
                  than a redirecting index — the section has a first screen,
                  and the nav hides the whole group on a box with no engine
                  (lib/nav.ts). The routes stay mounted either way: an
                  operator who follows an old link to one gets the screen
                  saying the engine is gone, not the not-found page. */}
                <Route path="dhcp">
                  <Route index element={<DHCPScopes />} />
                  <Route path="leases" element={<DHCPLeases />} />
                  <Route path="reservations" element={<DHCPReservations />} />
                  <Route path="classes" element={<DHCPClasses />} />
                </Route>
                <Route path="settings" element={<SettingsPage />} />
                {/* System's second tab (see lib/nav.ts): the keys that
                  authenticate zone transfers, not a Settings section. */}
                <Route path="tsig-keys" element={<TSIGKeys />} />
                <Route path="account" element={<Account />} />
                {/* A real screen, not a redirect. Silently rewriting an
                  unknown URL to `/` meant a broken link and a working one
                  looked identical — the page you asked for never existed and
                  nothing said so. */}
                <Route path="*" element={<NotFound />} />
              </Route>
            </Routes>
          )}
        </Suspense>
      </ErrorBoundary>
      {/* One Toaster for the whole app — mounted here (not per-shell) so
          unauthenticated screens (Setup, Login) can toast too. */}
      <Toaster theme={theme} />
    </TooltipProvider>
  );
}
