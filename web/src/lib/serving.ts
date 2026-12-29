import type { CertificateStatus, ProtocolStatus, ResolverStatus } from "../api/types";
import { formatDuration } from "./format";
import { DHCP_BASE } from "./nav";

/** Distinguish a disabled protocol from a listener that failed to start. */
type ServingState = "off" | "listening" | "failed";

export function servingState(status: ProtocolStatus): ServingState {
  if (!status.enabled) return "off";
  return status.listening ? "listening" : "failed";
}

export interface StatusFact {
  id: string;
  tone: "amber" | "red";
  /** The whole fact, in the server's own words wherever they are its own. */
  text: string;
  /** Short visible title and impact for facts with a longer spoken message. */
  title?: string;
  explanation?: string;
  /** The original diagnostic, if the server returned one. */
  sub?: string;
  /** Where it is fixed: a Settings band anchor, or the DHCP section. */
  target: string;
  waitsOnOperator: boolean;
}

// The Settings bands' own fragments — `settings.tsx` gives every band an id
// from its title (lowercased, spaces hyphenated) and scrolls to the one the
// hash names, which is how the top bar's replica chip already reaches Sync.
const SETTINGS_UPSTREAMS = "/settings#upstreams";
const SETTINGS_PROTOCOLS = "/settings#protocols";
const SETTINGS_SYNC = "/settings#sync";

export const FACT_TARGETS: Record<string, string> = {
  [SETTINGS_UPSTREAMS]: "Settings › Upstreams",
  [SETTINGS_PROTOCOLS]: "Settings › Protocols",
  [SETTINGS_SYNC]: "Settings › Sync",
  [DHCP_BASE]: "DHCP › Scopes",
};

/** Derive the active warnings from the resolver status response. */
export function statusFacts(status: ResolverStatus | undefined, now = Date.now()): StatusFact[] {
  if (!status) return [];
  const facts: StatusFact[] = [];

  if (status.encryption_downgraded) {
    // The one red fact: every query is going out in the clear because the stored
    // `upstreams` value — which asked for DoT or DoH — would not parse.
    facts.push({
      id: "encryption",
      title: "Upstream encryption is off",
      explanation: status.reason
        ? "DNS queries are going out unencrypted."
        : "The upstream address is invalid. DNS queries are going out unencrypted.",
      sub: status.reason,
      tone: "red",
      text: `Encryption is off — upstreams could not be parsed, ${status.reason || "falling back to plaintext resolvers"}`,
      target: SETTINGS_UPSTREAMS,
      waitsOnOperator: true,
    });
  }
  // DoT and DoH fail independently — the whole reason ProtocolStatus reports them
  // separately rather than as one bool — so they are two facts, not one.
  if (servingState(status.serving.dot) === "failed") {
    facts.push({
      id: "dot",
      title: "DNS over TLS is offline",
      explanation: "The listener could not start.",
      tone: "amber",
      text: "DNS-over-TLS is enabled but not listening",
      sub: status.serving.dot.error,
      target: SETTINGS_PROTOCOLS,
      waitsOnOperator: true,
    });
  }
  if (servingState(status.serving.doh) === "failed") {
    facts.push({
      id: "doh",
      title: "DNS over HTTPS is offline",
      explanation: "The listener could not start.",
      tone: "amber",
      text: "DNS-over-HTTPS is enabled but not listening",
      sub: status.serving.doh.error,
      target: SETTINGS_PROTOCOLS,
      waitsOnOperator: true,
    });
  }
  if (status.certificate?.expiring_soon) {
    // A loaded certificate can already be expired. Check its date before
    // displaying a warning.
    const { days, date, expired } = expiringSoonDetail(status.certificate, new Date(now));
    facts.push({
      id: "certificate",
      tone: "amber",
      text: expired
        ? `TLS certificate expired — ${date}`
        : `TLS certificate expires in ${days} day${days === 1 ? "" : "s"} — ${date}`,
      target: SETTINGS_PROTOCOLS,
      waitsOnOperator: true,
    });
  }

  const sync = status.sync;
  if (sync?.last_error) {
    const replica = sync.role === "replica";
    facts.push({
      id: "sync-error",
      tone: "amber",
      text: replica ? `Last pull failed: ${sync.last_error}` : `Sync: ${sync.last_error}`,
      target: SETTINGS_SYNC,
      waitsOnOperator: !replica,
    });
  }
  for (const replica of sync?.replicas ?? []) {
    if (!replica.stale) continue;
    // How long it has been quiet, not when it was last heard: an operator
    // should not have to subtract a wall-clock stamp from now.
    facts.push({
      id: `replica-stale:${replica.instance_id}`,
      tone: "amber",
      text: `Replica ${replica.instance_id} not seen for ${formatDuration(now - replica.last_seen)}`,
      target: SETTINGS_SYNC,
      waitsOnOperator: false,
    });
  }

  const dhcp = status.dhcp;
  if (dhcp?.enabled) {
    if (dhcp.engine === "config rejected") {
      facts.push({
        id: "dhcp-config",
        tone: "amber",
        text: `DHCP config rejected: ${dhcp.message ?? ""}`,
        target: DHCP_BASE,
        waitsOnOperator: true,
      });
    }
    if (dhcp.engine === "unreachable") {
      facts.push({
        id: "dhcp-engine",
        tone: "amber",
        text: "DHCP engine unreachable",
        target: DHCP_BASE,
        waitsOnOperator: false,
      });
    }
    if (dhcp.ha?.communication_interrupted ?? false) {
      facts.push({
        id: "dhcp-partner",
        tone: "amber",
        text: "DHCP partner unreachable",
        target: DHCP_BASE,
        waitsOnOperator: false,
      });
    }
  }

  return facts;
}

export function factBand(fact: StatusFact): number {
  if (fact.tone === "red") return 0;
  return fact.waitsOnOperator ? 1 : 2;
}

/**
 * Whether anything in the resolver's status is worth watching — the one predicate
 * the status poll reads.
 */
export function somethingIsWrong(status: ResolverStatus | undefined): boolean {
  return statusFacts(status).length > 0;
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export function formatCertDate(date: Date): string {
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/**
 * Whole days remaining until `notAfter`, floored at 0 so a certificate that has
 * already lapsed reads as "0 days" rather than a negative number.
 */
export function daysUntil(notAfter: Date, now: Date = new Date()): number {
  return Math.max(0, Math.floor((notAfter.getTime() - now.getTime()) / 86_400_000));
}

export function expiringSoonDetail(
  certificate: CertificateStatus,
  now: Date = new Date(),
): { days: number; date: string; expired: boolean } {
  const notAfter = new Date(certificate.not_after);
  return {
    days: daysUntil(notAfter, now),
    date: formatCertDate(notAfter),
    expired: notAfter.getTime() <= now.getTime(),
  };
}
