import type { LucideIcon } from "lucide-react";
import {
  CircleUserRound,
  Globe,
  KeyRound,
  LayoutDashboard,
  ListFilter,
  Network,
  Router,
  ScrollText,
  Settings,
  Shapes,
  ShieldBan,
  Tag,
  Users,
} from "lucide-react";

export const DASHBOARD_PATH = "/";

export const QUERY_LOG_PATH = "/queries";

/** The Filtering section's base. `/filtering` itself only redirects to
 * Lists; the chrome uses this to recognise the section and its tabs. */
export const FILTERING_BASE = "/filtering";

/** The DHCP section's base, which is also its first screen (Scopes). */
export const DHCP_BASE = "/dhcp";
export const DHCP_LEASES_PATH = "/dhcp/leases";
export const DHCP_RESERVATIONS_PATH = "/dhcp/reservations";
export const DHCP_CLASSES_PATH = "/dhcp/classes";

interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  /** Match the route exactly rather than as a prefix (like index routes). */
  end?: boolean;
}

export interface NavGroup {
  /** Stable handle for keys, `data-*` hooks and tests. */
  id: string;
  label: string;
  /** Keep the group active during redirects such as /filtering to /filtering/lists. */
  basePath?: string;
  items: NavItem[];
}

/** The shell's two-level nav. */
const ALL_NAV_GROUPS: NavGroup[] = [
  {
    id: "monitor",
    label: "Monitor",
    items: [
      { to: "/", label: "Dashboard", icon: LayoutDashboard, end: true },
      { to: "/queries", label: "Query Log", icon: ScrollText },
    ],
  },
  {
    id: "filtering",
    label: "Filtering",
    basePath: FILTERING_BASE,
    items: [
      { to: "/filtering/lists", label: "Lists", icon: ListFilter },
      { to: "/filtering/rules", label: "Rules", icon: ShieldBan },
      { to: "/filtering/clients", label: "Groups & Clients", icon: Users },
    ],
  },
  {
    id: "network",
    // The group is named for what it actually holds.
    label: "Zones",
    items: [{ to: "/zones", label: "Zones", icon: Globe }],
  },
  {
    id: "dhcp",
    label: "DHCP",
    items: [
      // Render Scopes directly at /dhcp to avoid a redundant history entry.
      { to: DHCP_BASE, label: "Scopes", icon: Network, end: true },
      { to: DHCP_LEASES_PATH, label: "Leases", icon: Router },
      { to: DHCP_RESERVATIONS_PATH, label: "Reservations", icon: Tag },
      { to: DHCP_CLASSES_PATH, label: "Classes", icon: Shapes },
    ],
  },
  {
    id: "system",
    label: "System",
    items: [
      { to: "/settings", label: "Settings", icon: Settings },
      { to: "/tsig-keys", label: "TSIG keys", icon: KeyRound },
      { to: "/account", label: "Account", icon: CircleUserRound },
    ],
  },
];

/**
 * The groups this instance actually has, which is every group except DHCP on a box
 * with no engine.
 */
export function navGroups(dhcpEnabled: boolean): NavGroup[] {
  return dhcpEnabled ? ALL_NAV_GROUPS : ALL_NAV_GROUPS.filter((group) => group.id !== "dhcp");
}

export function isNavItemActive(pathname: string, item: NavItem): boolean {
  if (item.end) return pathname === item.to;
  return pathname === item.to || pathname.startsWith(`${item.to}/`);
}

/**
 * Select the navigation group by route, returning null outside the grouped screens.
 */
export function findActiveGroup(pathname: string): NavGroup | null {
  return (
    ALL_NAV_GROUPS.find((group) => group.items.some((item) => isNavItemActive(pathname, item))) ??
    ALL_NAV_GROUPS.find(
      (group) =>
        group.basePath !== undefined &&
        (pathname === group.basePath || pathname.startsWith(`${group.basePath}/`)),
    ) ??
    null
  );
}
