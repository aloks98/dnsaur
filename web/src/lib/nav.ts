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

/**
 * The dashboard. Named because the chrome hangs that screen's own cells off
 * it (components/top-nav.tsx): the stats window selector belongs to this
 * route and to no other.
 */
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
  /** Title case in the source, uppercased by CSS in the chrome. */
  label: string;
  /**
   * Routes under this prefix belong to the group even when no leaf item
   * matches yet — `/filtering` is the redirecting index of `/filtering/lists`,
   * and the chrome must not blink back to MONITOR for that one frame.
   */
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
      // `/dhcp` *is* Scopes rather than a redirecting index: the section has
      // a first screen, and a route that only forwards would put a dead
      // entry in the back stack on every visit.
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
      // A tab of its own rather than a section inside Settings: a TSIG key
      // is a credential that another server holds a copy of, not a
      // preference of this one, and it has its own CRUD screen.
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
