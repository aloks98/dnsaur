import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { CopyValue, SettingsEditor, SettingSwitch } from "./settings-editor";
import { systemDialog } from "./system-ui";
import { Link } from "react-router";
import { toast } from "sonner";
import { api } from "../api/client";
import { LocalAdminDialog, type Proof } from "./local-admin-dialog";

const settings = "/settings/mcp";
const endpoint = new URL("/mcp", window.location.origin).href;
const fields = [
  ["enabled", "Enable MCP", "Read DNS records, filtering rules and server status."],
  ["allow_oauth", "Allow OAuth sign-in", "Use OIDC single sign-on for desktop MCP clients."],
  [
    "allow_writes",
    "Allow changes",
    "MCP write tokens can edit records, manage rules and pause blocking.",
  ],
  [
    "allow_logs",
    "Allow query logs and analytics",
    "Both MCP scopes can see DNS history and client activity.",
  ],
] as const;
type Field = (typeof fields)[number][0];
type Options = Record<Field, boolean>;
type Config = {
  values: Options;
  locked: Field[];
  replica: boolean;
  oidc_ready: boolean;
  logging: boolean;
  tools: Record<"read" | "write" | "logs", string[]>;
};

const clients = {
  Codex: "config.toml",
  "Claude Code": ".mcp.json",
  Cursor: ".cursor/mcp.json",
};
type Client = keyof typeof clients;

function configFor(client: Client, oauth: boolean) {
  if (client === "Codex")
    return (
      `[mcp_servers.dnsaur]
url = "${endpoint}"` + (oauth ? "" : '\nbearer_token_env_var = "DNSAUR_API_TOKEN"')
    );
  const token = client === "Cursor" ? "${env:DNSAUR_API_TOKEN}" : "${DNSAUR_API_TOKEN}";
  return JSON.stringify(
    {
      mcpServers: {
        dnsaur: {
          ...(client === "Claude Code" && { type: "http" }),
          url: endpoint,
          ...(!oauth && { headers: { Authorization: "Bearer " + token } }),
        },
      },
    },
    null,
    2,
  );
}

function Connection({
  allowOAuth,
  client,
  setClient,
  method,
  setMethod,
}: {
  allowOAuth: boolean;
  client: Client;
  setClient: (client: Client) => void;
  method: string;
  setMethod: (method: string) => void;
}) {
  const oauth = allowOAuth && method === "oauth";
  const config = configFor(client, oauth);
  return (
    <div className="grid min-w-0 gap-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <label htmlFor="mcp-client" className="grid min-w-0 gap-1 text-sm font-medium">
          Client
          <NativeSelect
            id="mcp-client"
            aria-label="MCP client"
            value={client}
            onChange={(e) => setClient(e.target.value as Client)}
          >
            {Object.keys(clients).map((name) => (
              <NativeSelectOption key={name}>{name}</NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
        {allowOAuth && (
          <label htmlFor="mcp-method" className="grid min-w-0 gap-1 text-sm font-medium">
            Authentication
            <NativeSelect
              id="mcp-method"
              aria-label="MCP authentication"
              value={method}
              onChange={(e) => setMethod(e.target.value)}
            >
              <NativeSelectOption value="token">MCP token</NativeSelectOption>
              <NativeSelectOption value="oauth">OAuth with SSO</NativeSelectOption>
            </NativeSelect>
          </label>
        )}
      </div>
      {!oauth && (
        <div className="grid gap-2 text-sm">
          <Link
            className="font-medium text-primary hover:underline"
            to="/account"
            target="_blank"
            rel="noopener"
          >
            Create an expiring read-only MCP token in Account.
          </Link>
          <p>
            Set <code className="wrap-anywhere">DNSAUR_API_TOKEN</code> in your client environment.
            Use HTTPS outside localhost. MCP tokens cannot access the REST API.
          </p>
          <p className="text-muted-foreground">
            Choose MCP read &amp; write only for agents that need to make changes.
          </p>
        </div>
      )}
      <div className="min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-x-2 text-sm font-medium">
          {clients[client]}
          <CopyValue key={config} value={config} label="Copy configuration" showLabel />
        </div>
        <pre className="max-w-full bg-card p-3 text-sm wrap-anywhere whitespace-pre-wrap select-all">
          {config}
        </pre>
      </div>
      {oauth && (
        <div className="grid min-w-0 gap-2">
          <h3 className="font-bold">Connect with SSO</h3>
          <p>
            Save the configuration, then{" "}
            {client === "Codex"
              ? "run the sign-in command in your terminal."
              : `use the sign-in option in ${client}.`}
          </p>
          {client === "Codex" && (
            <div className="flex items-center justify-between bg-card pl-3">
              <code className="text-sm wrap-anywhere">codex mcp login dnsaur</code>
              <CopyValue value="codex mcp login dnsaur" label="Copy sign-in command" />
            </div>
          )}
          <p className="text-sm text-muted-foreground">
            Review the permissions in your browser. Access lasts one hour.
          </p>
          <p className="mt-2 text-sm text-muted-foreground">
            Only OIDC administrators can approve write access when changes are enabled.
          </p>
        </div>
      )}
    </div>
  );
}

export function MCPSettings({ close }: { close: () => void }) {
  const { data, isError } = useQuery({
    queryKey: ["mcp-settings"],
    queryFn: () => api.get<Config>(settings),
    gcTime: 0,
  });
  const [tab, setTab] = useState("Permissions");
  const [review, setReview] = useState(false);
  const [client, setClient] = useState<Client>("Codex");
  const [method, setMethod] = useState("token");
  const [changes, setChanges] = useState<Partial<Options>>({});
  const values = { ...data?.values, ...changes };
  const tools =
    data && values.enabled
      ? [
          ...data.tools.read,
          ...(values.allow_writes && !data.replica ? data.tools.write : []),
          ...(values.allow_logs && data.logging ? data.tools.logs : []),
        ]
      : [];
  async function save(_form: FormData, proof: Proof) {
    await api.put(settings, { values: changes, ...proof });
    toast.success("MCP settings saved");
  }
  if (!data)
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogContent className={systemDialog}>
          <DialogTitle>MCP server</DialogTitle>
          {isError ? (
            <p role="alert">Couldn’t load MCP settings.</p>
          ) : (
            <output>Loading settings…</output>
          )}
        </DialogContent>
      </Dialog>
    );
  const dirty = Object.keys(changes).length > 0;
  if (review && dirty)
    return (
      <LocalAdminDialog
        title="Confirm MCP changes"
        description="Review the changes to agent access on this server."
        close={close}
        back={() => setReview(false)}
        action="Save MCP settings"
        submit={save}
      >
        <ul className="grid gap-2">
          {fields
            .filter(([key]) => key in changes)
            .map(([key, label, hint]) => (
              <li key={key}>
                <span className="font-medium">
                  {label} · {changes[key] ? "On" : "Off"}
                </span>
                {changes[key] && <p className="mt-1 text-muted-foreground">{hint}</p>}
              </li>
            ))}
        </ul>
      </LocalAdminDialog>
    );
  const permissions = (
    <div className="grid min-w-0">
      <div className="mb-1 flex items-center justify-between gap-2 bg-card py-2 pr-1 pl-3">
        <div className="grid min-w-0 gap-1 text-sm font-medium">
          Server endpoint
          <code className="text-sm font-normal wrap-anywhere select-all">{endpoint}</code>
        </div>
        <CopyValue value={endpoint} label="Copy endpoint" />
      </div>
      <div className="divide-y">
        {fields.map(([key, label, hint]) => (
          <div className="py-2" key={key}>
            <SettingSwitch
              title={label}
              description={hint}
              checked={!!values[key]}
              locked={data.locked.includes(key)}
              change={(checked) =>
                setChanges((previous) => {
                  const next = { ...previous, [key]: checked };
                  if (checked === data.values[key]) delete next[key];
                  return next;
                })
              }
            />
            {key === "allow_writes" && data.replica && (
              <p className="text-sm">Replicas always expose read-only tools.</p>
            )}
            {key === "allow_logs" && !data.logging && values.allow_logs && (
              <p className="text-sm">Log tools are unavailable while query logging is off.</p>
            )}
            {key === "allow_oauth" && values.allow_oauth && !data.oidc_ready && (
              <p className="text-sm">
                To use OAuth, configure OIDC and open its configured dashboard URL.
              </p>
            )}
          </div>
        ))}
      </div>
      <details className="min-w-0 border-t">
        <summary className="cursor-pointer py-3 font-medium text-primary">
          Available tools ({tools.length})
        </summary>
        <ul className="grid gap-2 font-mono text-sm sm:grid-cols-2">
          {tools.map((name) => (
            <li className="wrap-anywhere" key={name}>
              {name}
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
  const setup = (
    <>
      {!values.enabled && (
        <p className="mb-4 text-sm">Enable MCP in Permissions before connecting a client.</p>
      )}
      {dirty && (
        <p className="mb-4 text-sm">Save permission changes before connecting your client.</p>
      )}
      <Connection
        allowOAuth={!!values.enabled && !!values.allow_oauth && data.oidc_ready}
        client={client}
        setClient={setClient}
        method={method}
        setMethod={setMethod}
      />
    </>
  );
  return (
    <SettingsEditor
      title="MCP server"
      tab={tab}
      select={setTab}
      close={close}
      dirty={dirty}
      review={() => setReview(true)}
      panels={[
        ["Permissions", permissions],
        ["Client setup", setup],
      ]}
    />
  );
}
