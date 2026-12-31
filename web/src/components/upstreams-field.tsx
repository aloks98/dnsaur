import { useEffect, useRef, useState } from "react";
import { X, Plus } from "lucide-react";
import { settingsRow } from "./system-ui";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import {
  buildUpstream,
  defaultPortFor,
  parseUpstreams,
  type UpstreamErrorCode,
  type UpstreamScheme,
} from "../lib/upstreams";
import { splitHostPortOptional } from "../lib/hostport";
import { isValidIPv4, isValidIPv6 } from "../lib/schemas";
import { WarningStrip } from "./warning-strip";

/**
 * Edit the comma-separated upstream setting as a transport and a list of
 * address/name pairs.
 */

type Transport = "plain" | "tls" | "https";
type PresetName = "cloudflare" | "quad9" | "google" | "custom";

interface Row {
  /** React key. Rows hold focused text inputs, so identity has to survive a
   * removal: keyed by array index, removing row *i* makes React reuse that
   * DOM node for what was row *i+1*, and the caret jumps to a different
   * row's value mid-edit. Never rendered, never emitted — `emit` builds the
   * wire string from address/serverName/path alone. */
  id: string;
  address: string;
  serverName: string;
  path: string;
}

// A counter rather than crypto.randomUUID(): ids only have to be unique
// within one mounted editor, and a counter is available everywhere and
// deterministic in tests.
let rowSeq = 0;
function rowID(): string {
  rowSeq += 1;
  return `row-${rowSeq}`;
}

// Mirrors upstreams.ts's DEFAULT_DOH_PATH, which is not exported: this file
// only needs it to placeholder an empty Path cell and to recognise "the
// default path" when deciding whether a row matches a preset.
const DEFAULT_DOH_PATH = "/dns-query";

function blankRow(): Row {
  return { id: rowID(), address: "", serverName: "", path: "" };
}

function schemeFor(transport: Transport): UpstreamScheme {
  return transport === "plain" ? "udp" : transport;
}

interface PresetRow {
  address: string;
  serverName: string;
  path?: string;
}

const TLS_PRESETS: Record<Exclude<PresetName, "custom">, PresetRow[]> = {
  cloudflare: [
    { address: "1.1.1.1:853", serverName: "cloudflare-dns.com" },
    { address: "1.0.0.1:853", serverName: "cloudflare-dns.com" },
  ],
  quad9: [
    { address: "9.9.9.9:853", serverName: "dns.quad9.net" },
    { address: "149.112.112.112:853", serverName: "dns.quad9.net" },
  ],
  google: [
    { address: "8.8.8.8:853", serverName: "dns.google" },
    { address: "8.8.4.4:853", serverName: "dns.google" },
  ],
};

const HTTPS_PRESETS: Record<Exclude<PresetName, "custom">, PresetRow[]> = {
  cloudflare: [
    { address: "1.1.1.1:443", serverName: "cloudflare-dns.com", path: DEFAULT_DOH_PATH },
  ],
  quad9: [{ address: "9.9.9.9:443", serverName: "dns.quad9.net", path: DEFAULT_DOH_PATH }],
  google: [{ address: "8.8.8.8:443", serverName: "dns.google", path: DEFAULT_DOH_PATH }],
};

function presetsFor(transport: "tls" | "https") {
  return transport === "tls" ? TLS_PRESETS : HTTPS_PRESETS;
}

const PRESET_LABELS: Record<PresetName, string> = {
  cloudflare: "Cloudflare",
  quad9: "Quad9",
  google: "Google",
  custom: "Custom",
};

function hostOf(address: string): string {
  return splitHostPortOptional(address.trim()).host;
}

function portOf(address: string): string {
  return splitHostPortOptional(address.trim()).port;
}

/**
 * Rewrites `address`'s port when — and only when — it is `from`'s default port,
 * moving it to `to`'s.
 */
function retargetPort(address: string, from: Transport, to: Transport): string {
  const trimmed = address.trim();
  const port = portOf(trimmed);
  if (port === "" || port !== defaultPortFor(schemeFor(from))) return address;
  // Everything up to and including the ":" — the host is left exactly as
  // the operator wrote it, brackets and all.
  const head = trimmed.slice(0, trimmed.length - port.length);
  return `${head}${defaultPortFor(schemeFor(to))}`;
}

function isAddressIP(address: string): boolean {
  const host = hostOf(address);
  return host !== "" && (isValidIPv4(host) || isValidIPv6(host));
}

function hintFor(transport: Transport): string {
  return transport === "plain"
    ? "Plain UDP, with TCP fallback on truncation."
    : "Use an IP address and port for each resolver.";
}

const ROW_ERROR_MESSAGES: Partial<Record<UpstreamErrorCode, string>> = {
  host_not_ip: "Needs an address, not a name. Put the name in Server name.",
};

function errorTarget(code: UpstreamErrorCode): "address" | "serverName" {
  return code === "missing_name" ? "serverName" : "address";
}

interface RowError {
  index: number;
  message: string;
  target: "address" | "serverName";
}

/**
 * Turns the wire string into what the editor shows: which transport, and one row per
 * entry.
 */
function deriveState(value: string): { transport: Transport; rows: Row[] } {
  const trimmed = value.trim();
  if (trimmed === "") return { transport: "plain", rows: [blankRow()] };
  const result = parseUpstreams(trimmed);
  if (!result.ok) {
    return {
      transport: "plain",
      rows: [{ id: rowID(), address: trimmed, serverName: "", path: "" }],
    };
  }
  const firstScheme = result.entries[0].scheme;
  const transport: Transport = firstScheme === "udp" ? "plain" : firstScheme;
  return {
    transport,
    rows: result.entries.map((e) => ({
      id: rowID(),
      address: e.addr,
      serverName: e.verifyName,
      path: e.path,
    })),
  };
}

/** Which segmented button, if any, the current rows exactly match — derived
 * rather than stored, so editing a filled-in preset by hand correctly falls
 * back to "custom" instead of leaving a stale preset highlighted. */
function activePreset(transport: Transport, rows: Row[]): PresetName {
  if (transport === "plain") return "custom";
  const presets = presetsFor(transport);
  for (const name of Object.keys(presets) as Exclude<PresetName, "custom">[]) {
    const def = presets[name];
    if (def.length !== rows.length) continue;
    const matches = def.every((d, i) => {
      const row = rows[i];
      if (row.address.trim() !== d.address || row.serverName.trim() !== d.serverName) return false;
      if (transport !== "https") return true;
      const rowPath = row.path.trim() === "" ? DEFAULT_DOH_PATH : row.path.trim();
      const wantPath = d.path && d.path !== "" ? d.path : DEFAULT_DOH_PATH;
      return rowPath === wantPath;
    });
    if (matches) return name;
  }
  return "custom";
}

export function UpstreamsField({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  const [transport, setTransport] = useState<Transport>(() => deriveState(value).transport);
  const [rows, setRows] = useState<Row[]>(() => deriveState(value).rows);
  const [note, setNote] = useState<string | null>(null);
  const [rowError, setRowError] = useState<RowError | null>(null);
  const [presetOverride, setPresetOverride] = useState<"custom" | null>(null);
  // The string we last handed to onChange — how the resync effect below
  // tells "the value prop changed because we changed it" (nothing to do)
  // apart from "it changed out from under us" (a form reset/discard, or a
  // save that moved the baseline), which does need a resync.
  const lastEmitted = useRef(value);

  useEffect(() => {
    if (value === lastEmitted.current) return;
    lastEmitted.current = value;
    const derived = deriveState(value);
    setTransport(derived.transport);
    setRows(derived.rows);
    setNote(null);
    setRowError(null);
    setPresetOverride(null);
  }, [value]);

  /**
   * Builds the wire string from `nextRows` under `nextTransport`, hands it to
   * `onChange`, and — if `parseUpstreams` would reject it — also records which row
   * said why.
   */
  function emit(nextTransport: Transport, nextRows: Row[]) {
    const scheme = schemeFor(nextTransport);
    const built = nextRows
      .map((row, index) =>
        row.address.trim() === ""
          ? null
          : {
              index,
              entry: buildUpstream(
                scheme,
                row.address.trim(),
                row.serverName.trim(),
                row.path.trim(),
              ),
            },
      )
      .filter((e): e is { index: number; entry: string } => e !== null);
    const joined = built.map((e) => e.entry).join(",");

    const parsed = joined === "" ? null : parseUpstreams(joined);
    if (parsed === null || parsed.ok) {
      setRowError(null);
    } else {
      const failed = built.find((e) => e.entry === parsed.error.entry);
      setRowError({
        index: failed ? failed.index : nextRows.length - 1,
        message: ROW_ERROR_MESSAGES[parsed.error.code] ?? parsed.error.message,
        target: errorTarget(parsed.error.code),
      });
    }

    lastEmitted.current = joined;
    onChange(joined);
  }

  function updateRow(index: number, patch: Partial<Row>) {
    setNote(null);
    const nextRows = rows.map((r, i) => (i === index ? { ...r, ...patch } : r));
    setRows(nextRows);
    emit(transport, nextRows);
  }

  function addRow() {
    setNote(null);
    setRows([...rows, blankRow()]);
    // A blank row cannot change whether the list parses — nothing to emit.
  }

  function removeRow(index: number) {
    setNote(null);
    const nextRows = rows.filter((_, i) => i !== index);
    const finalRows = nextRows.length > 0 ? nextRows : [blankRow()];
    setRows(finalRows);
    emit(transport, finalRows);
  }

  function choosePreset(name: PresetName) {
    setNote(null);
    if (transport === "plain") return; // the preset row isn't shown here at all
    if (name === "custom") {
      setPresetOverride("custom");
      if (rows.length === 0) setRows([blankRow()]);
      return;
    }
    setPresetOverride(null);
    const nextRows = presetsFor(transport)[name].map((p) => ({
      id: rowID(),
      address: p.address,
      serverName: p.serverName,
      path: p.path ?? "",
    }));
    setRows(nextRows);
    emit(transport, nextRows);
  }

  /**
   * Preserve rows when switching transports. Reject conversions that would silently
   * drop an upstream.
   */
  function changeTransport(next: Transport) {
    if (next === transport) return;
    const wasEncrypted = transport !== "plain";
    const nowEncrypted = next !== "plain";
    let nextRows = rows;
    let nextNote: string | null = null;

    if (wasEncrypted && !nowEncrypted) {
      const hadNames = rows.some((r) => r.serverName.trim() !== "");
      nextRows = rows.map((r) => ({ id: r.id, address: r.address, serverName: "", path: "" }));
      if (hadNames) nextNote = "Server names dropped.";
    } else if (wasEncrypted && nowEncrypted) {
      nextRows = rows.map((r) => ({ ...r, address: retargetPort(r.address, transport, next) }));
    } else if (!wasEncrypted && nowEncrypted) {
      const nonBlank = rows.filter((r) => r.address.trim() !== "");
      const anyHostname = nonBlank.some((r) => !isAddressIP(r.address));
      if (nonBlank.length === 0 || anyHostname) {
        nextRows = [blankRow()];
        if (nonBlank.length > 0) nextNote = "Entries cleared — they had no address.";
      } else {
        nextRows = nonBlank.map((r) => ({
          id: r.id,
          address: r.address.trim(),
          serverName: "",
          path: "",
        }));
      }
    }

    setTransport(next);
    setRows(nextRows);
    setNote(nextNote);
    setPresetOverride(null);
    emit(next, nextRows);
  }

  const preset = presetOverride ?? activePreset(transport, rows);
  return (
    <>
      <div className={settingsRow}>
        <div className="lg:pt-2">
          <label htmlFor="resolver-transport" className="font-medium lg:text-base lg:font-bold">
            Transport
          </label>
          <p className="mt-1 hidden text-sm text-muted-foreground lg:block">
            Encrypt queries between DNSaur and your upstream resolvers.
          </p>
        </div>
        <div className="grid min-w-0 gap-2">
          <NativeSelect
            id="resolver-transport"
            value={transport}
            onChange={(e) => changeTransport(e.target.value as Transport)}
          >
            <NativeSelectOption value="plain">Plain DNS</NativeSelectOption>
            <NativeSelectOption value="tls">DNS-over-TLS</NativeSelectOption>
            <NativeSelectOption value="https">DNS-over-HTTPS</NativeSelectOption>
          </NativeSelect>
          <p className="text-sm text-muted-foreground">{hintFor(transport)}</p>
          {transport !== "plain" && (
            <div className="mt-1 flex w-full max-w-[354px] border-b">
              {(["cloudflare", "quad9", "google", "custom"] as const).map((name) => (
                <button
                  key={name}
                  type="button"
                  onClick={() => choosePreset(name)}
                  aria-pressed={preset === name}
                  className={cn(
                    "min-h-11 flex-auto border-b-2 text-sm font-medium max-[360px]:text-xs",
                    preset === name
                      ? "border-primary bg-soft font-bold text-primary"
                      : "border-transparent text-muted-foreground hover:bg-soft hover:text-foreground",
                  )}
                >
                  {PRESET_LABELS[name]}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
      <div className={settingsRow}>
        <div className="lg:pt-2">
          <h3 className="font-medium lg:text-base lg:font-bold">Resolver addresses</h3>
          <p className="mt-1 hidden text-sm text-muted-foreground lg:block">
            {transport === "plain"
              ? "Include the port after each IP address."
              : "The server name must match the resolver’s TLS certificate."}
          </p>
        </div>
        <div className="grid min-w-0 gap-2">
          {note && (
            <WarningStrip as="output" size="tight">
              {note}
            </WarningStrip>
          )}
          {rows.map((row, index) => (
            <div
              key={row.id}
              className={cn(
                "grid min-w-0 grid-cols-[minmax(0,1fr)_44px] items-end gap-2 sm:gap-3",
                transport !== "plain" && "sm:grid-cols-[minmax(0,0.63fr)_minmax(0,1fr)_44px]",
                (transport === "https" || (transport === "tls" && index < rows.length - 1)) &&
                  "mb-1 border-b pb-3",
                transport === "tls" && "sm:mb-0 sm:border-0 sm:pb-0",
              )}
            >
              <div className="grid min-w-0 gap-2">
                {transport !== "plain" && (index === 0 || transport === "https") && (
                  <label
                    htmlFor={row.id + "-address"}
                    className="hidden text-sm font-medium sm:block"
                  >
                    IP address and port
                  </label>
                )}
                <Input
                  id={row.id + "-address"}
                  aria-label="Address"
                  aria-invalid={rowError?.index === index && rowError.target === "address"}
                  value={row.address}
                  onChange={(e) => updateRow(index, { address: e.target.value })}
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono"
                />
              </div>
              {transport !== "plain" && (
                <label
                  htmlFor={row.id + "-server"}
                  className="col-start-1 grid min-w-0 gap-1 text-sm sm:col-start-2 sm:row-start-1 sm:gap-2"
                >
                  <span className={index > 0 && transport === "tls" ? "sm:sr-only" : "font-medium"}>
                    Server name
                  </span>
                  <Input
                    id={row.id + "-server"}
                    aria-invalid={rowError?.index === index && rowError.target === "serverName"}
                    value={row.serverName}
                    onChange={(e) => updateRow(index, { serverName: e.target.value })}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="col-start-[-2] row-start-1 size-11 text-primary"
                aria-label="Remove"
                onClick={() => removeRow(index)}
              >
                <X />
              </Button>
              {transport === "https" && (
                <label
                  htmlFor={row.id + "-path"}
                  className="col-start-1 grid min-w-0 gap-1 text-sm sm:col-span-2"
                >
                  Path
                  <Input
                    id={row.id + "-path"}
                    value={row.path}
                    onChange={(e) => updateRow(index, { path: e.target.value })}
                    placeholder={DEFAULT_DOH_PATH}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
              )}
              {rowError?.index === index && (
                <p role="alert" className="col-span-full text-sm text-destructive-foreground">
                  {rowError.message}
                </p>
              )}
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            className="justify-self-start px-5"
            onClick={addRow}
          >
            <Plus />
            Add resolver
          </Button>
        </div>
      </div>
    </>
  );
}
