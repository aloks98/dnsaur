import { useId } from "react";
import { settingsRow } from "./system-ui";
import { useController, type Control } from "react-hook-form";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import type { CertificateStatus, ProtocolStatus } from "../api/types";
import { useResolverStatus } from "../hooks/use-settings";
import { rhfName } from "../lib/rhf-name";
import { expiringSoonDetail, servingState } from "../lib/serving";

const DOT_ENABLED = "serve.dot.enabled";
const DOT_LISTEN = "serve.dot.listen";
const DOH_ENABLED = "serve.doh.enabled";
const DOH_LISTEN = "serve.doh.listen";
const TLS_CERT = "serve.tls.cert";
const TLS_KEY = "serve.tls.key";

// Go expands a port-only address like :853 to the socket's wildcard host.
// Keep explicit hosts and port changes visible when they differ from the live socket.
function sameListener(address: string, bound: string) {
  return (
    address === bound ||
    (address.startsWith(":") && (bound === "0.0.0.0" + address || bound === "[::]" + address))
  );
}

function realityLine(reality: ProtocolStatus | undefined, enabled: boolean, address: string) {
  if (!reality) {
    return { text: "status unavailable", colorClass: "text-muted-foreground" };
  }
  const state = servingState(reality);
  if (state === "off") {
    return enabled ? { text: "Currently off", colorClass: "text-muted-foreground" } : null;
  }
  if (state === "listening") {
    if (enabled && sameListener(address.trim(), reality.addr)) return null;
    return {
      text: `Currently listening on ${reality.addr}`,
      colorClass: "text-muted-foreground",
    };
  }
  return {
    text: reality.error ? `not listening — ${reality.error}` : "not listening",
    colorClass: "text-destructive-foreground",
  };
}

function ProtocolRow({
  name,
  port,
  enabledField,
  listenField,
  listenError,
  reality,
}: {
  name: string;
  port: number;
  enabledField: ReturnType<typeof useController>["field"];
  listenField: ReturnType<typeof useController>["field"];
  listenError?: string;
  reality: ProtocolStatus | undefined;
}) {
  // Destructured, then spread, rather than picked apart prop by prop.
  const { value: enabledValue, onChange: onEnabledChange, ...enabledRest } = enabledField;
  const enabled = enabledValue === "true";
  const line = realityLine(reality, enabled, listenField.value ?? "");

  return (
    <fieldset aria-label={name} className={cn(settingsRow, "border-b py-4 first:pt-0 lg:py-7")}>
      <div>
        <h3 className="text-base font-bold">{name}</h3>
        <label className="relative flex min-h-11 w-fit cursor-pointer items-center gap-2 text-sm font-medium lg:mt-2">
          <input
            {...enabledRest}
            type="checkbox"
            aria-label={name}
            checked={enabled}
            onChange={(e) => onEnabledChange(e.target.checked ? "true" : "false")}
            className="peer sr-only"
          />
          <span
            aria-hidden
            className="flex h-5 w-9 items-center bg-muted-foreground p-1 rounded-full! peer-checked:justify-end peer-checked:bg-primary peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring"
          >
            <span className="size-4 rounded-full! bg-background" />
          </span>
          Enable listener
        </label>
      </div>
      <div className="grid min-w-0 gap-2">
        <div className="flex items-center justify-between gap-2 text-sm">
          <label htmlFor={listenField.name} className="font-medium">
            Listen address
          </label>
          <span className="text-muted-foreground">Default port {port}</span>
        </div>
        <Input
          id={listenField.name}
          aria-label={name + " listen address"}
          {...listenField}
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
          aria-invalid={!!listenError}
        />
        {listenError && (
          <p role="alert" className="text-sm text-destructive-foreground">
            {listenError}
          </p>
        )}
        {line && <p className={cn("text-sm wrap-anywhere", line.colorClass)}>{line.text}</p>}
      </div>
    </fieldset>
  );
}

function certLine(
  certificate: CertificateStatus | undefined,
  errorMessage: string,
  statusKnown: boolean,
): { text: string; colorClass: string } {
  if (certificate) {
    if (certificate.expiring_soon) {
      const { days, date, expired } = expiringSoonDetail(certificate);
      return {
        text: expired
          ? `Expired — ${date}`
          : `Expires in ${days} day${days === 1 ? "" : "s"} — ${date}`,
        colorClass: expired ? "text-destructive-foreground" : "text-warning-foreground",
      };
    }
    const { date } = expiringSoonDetail(certificate);
    return { text: `Expires ${date}`, colorClass: "text-muted-foreground" };
  }
  if (errorMessage) {
    return { text: errorMessage, colorClass: "text-destructive-foreground" };
  }
  if (!statusKnown) {
    return { text: "Status unavailable.", colorClass: "text-muted-foreground" };
  }
  return { text: "No certificate loaded.", colorClass: "text-muted-foreground" };
}

export function ProtocolsField({ control }: { control: Control<Record<string, string>> }) {
  const status = useResolverStatus();
  const serving = status.data?.serving;

  const dotEnabled = useController({ control, name: rhfName(DOT_ENABLED) });
  const dotListen = useController({ control, name: rhfName(DOT_LISTEN) });
  const dohEnabled = useController({ control, name: rhfName(DOH_ENABLED) });
  const dohListen = useController({ control, name: rhfName(DOH_LISTEN) });
  const cert = useController({ control, name: rhfName(TLS_CERT) });
  const key = useController({ control, name: rhfName(TLS_KEY) });

  const certId = useId();
  const keyId = useId();

  // A failed save of either certificate path is the only source for "unreadable" —
  // see certLine's doc comment.
  const certErrorMessage = [cert.fieldState.error?.message, key.fieldState.error?.message]
    .filter((m): m is string => Boolean(m))
    .join(" ");
  const certBroken = certErrorMessage !== "";
  const line = certLine(status.data?.certificate, certErrorMessage, status.data !== undefined);

  return (
    <div className="grid min-w-0 gap-5 lg:gap-6">
      <div className="grid min-w-0">
        <ProtocolRow
          name="DNS-over-TLS"
          port={853}
          listenError={dotListen.fieldState.error?.message}
          enabledField={dotEnabled.field}
          listenField={dotListen.field}
          reality={serving?.dot}
        />
        <ProtocolRow
          name="DNS-over-HTTPS"
          port={443}
          listenError={dohListen.fieldState.error?.message}
          enabledField={dohEnabled.field}
          listenField={dohListen.field}
          reality={serving?.doh}
        />
      </div>

      <div className="grid min-w-0 gap-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-lg font-bold">TLS certificate</h3>
          <span className={cn("text-sm wrap-anywhere", line.colorClass)}>{line.text}</span>
        </div>
        <div className="grid gap-5 md:grid-cols-2">
          <div className="grid min-w-0 gap-2">
            <Label htmlFor={certId}>Certificate path</Label>
            <Input
              id={certId}
              {...cert.field}
              placeholder="/etc/dnsaur/cert.pem"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={certBroken}
              className="font-mono"
            />
          </div>
          <div className="grid min-w-0 gap-2">
            <Label htmlFor={keyId}>Private key path</Label>
            <Input
              id={keyId}
              {...key.field}
              placeholder="/etc/dnsaur/key.pem"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={certBroken}
              className="font-mono"
            />
          </div>
        </div>
        <p className="text-sm text-muted-foreground">
          Use absolute paths on the DNS server.{" "}
          {!status.data?.certificate && (
            <span>Set the certificate before enabling a protocol.</span>
          )}
        </p>
      </div>
    </div>
  );
}
