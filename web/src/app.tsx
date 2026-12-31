import { lazy, Suspense, type ComponentType } from "react";
import { Navigate, Route, Routes } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AuthLayout, primaryAction } from "./components/auth-layout";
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

/** Rendered once useMe() has failed. */
function UnauthenticatedGate({ apiUnreachable }: { apiUnreachable: boolean }) {
  const qc = useQueryClient();
  const setupState = useSetupState();

  function retry() {
    void qc.invalidateQueries({ queryKey: authKeys.me, exact: true });
    void setupState.refetch();
  }

  if (apiUnreachable || setupState.isError) {
    return (
      <AuthLayout
        title="Can’t reach dnsaur"
        description="Check that the dnsaur server is running, then try again."
      >
        <Button className={primaryAction} onClick={retry} disabled={setupState.isFetching}>
          Try again
        </Button>
      </AuthLayout>
    );
  }

  if (setupState.isPending) {
    return <FullPageSpinner />;
  }

  return setupState.data.setup_required ? (
    <Setup />
  ) : (
    <Login
      oidcEnabled={setupState.data.oidc_enabled}
      passkeyEnabled={setupState.data.passkey_enabled}
      localEnabled={setupState.data.local_enabled}
    />
  );
}

export function App() {
  const me = useMe();
  const { theme } = useTheme();

  return (
    <TooltipProvider delay={TOOLTIP_DELAY_MS}>
      {/* Catch failures outside the shell's per-route error boundary. */}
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
                {/* Filtering's three panels are routes, not local tab state, so each
                    is deep-linkable and survives a reload. */}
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
                {/* DHCP's four screens. */}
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
                {/* A real screen, not a redirect. */}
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
