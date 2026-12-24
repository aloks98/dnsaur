import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CopyButton } from "@e412/rnui-react";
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

function Connection({ allowOAuth }: { allowOAuth: boolean }) {
  const [client, setClient] = useState<Client>("Codex");
  const [method, setMethod] = useState("token");
  const oauth = allowOAuth && method === "oauth";
  const config = configFor(client, oauth);
  return (
    <details className="group min-w-0 border border-border">
      <summary className="cursor-pointer px-3 py-2 font-medium">Connect an agent</summary>
      <div className="grid min-w-0 gap-3 border-t border-border p-3 text-xs">
        {allowOAuth && (
          <label className="flex items-center gap-2">
            MCP authentication
            <select
              value={method}
              onChange={(e) => setMethod(e.target.value)}
              className="border border-border bg-background p-1.5"
              aria-label="MCP authentication"
            >
              <option value="token">MCP token</option>
              <option value="oauth">OAuth with SSO</option>
            </select>
          </label>
        )}
        {oauth ? (
          <p>
            Save the settings and use your desktop client’s sign-in command. Review the permissions
            in your browser and continue with SSO. Access lasts one hour. Only OIDC admins can
            approve <code>mcp:write</code> when changes are enabled.
          </p>
        ) : (
          <>
            <p>
              Create an expiring <strong>MCP read-only</strong> token in{" "}
              <Link className="underline" to="/account">
                Account → API tokens
              </Link>
              . Set <code>DNSAUR_API_TOKEN</code> in the client environment. Use HTTPS outside
              localhost.
            </p>
            <p className="text-muted-foreground">
              Choose <strong>MCP read &amp; write</strong> only for agents that need to make
              changes. MCP tokens cannot access the REST API.
            </p>
          </>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <select
            aria-label="MCP client"
            value={client}
            onChange={(e) => setClient(e.target.value as Client)}
            className="border border-border bg-background p-1.5"
          >
            {Object.keys(clients).map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
          <div className="flex items-center gap-1">
            <code>{clients[client]}</code>
            <CopyButton value={config} label="Copy configuration" copiedLabel="Copied!" />
          </div>
        </div>
        <pre className="overflow-x-auto bg-muted p-2">{config}</pre>
      </div>
    </details>
  );
}

export function MCPSettings({ close }: { close: () => void }) {
  const { data, isError } = useQuery({
    queryKey: ["mcp-settings"],
    queryFn: () => api.get<Config>(settings),
    gcTime: 0,
  });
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
  return (
    <LocalAdminDialog
      title="MCP server"
      description="Control which tools agents can use on this node."
      action={data && Object.keys(changes).length ? "Save MCP settings" : undefined}
      close={close}
      submit={save}
    >
      {data ? (
        <>
          <div className="flex items-center justify-between gap-2 border border-border bg-muted px-3 py-1">
            <code className="text-xs wrap-anywhere">{endpoint}</code>
            <CopyButton value={endpoint} label="Copy endpoint" copiedLabel="Copied!" />
          </div>
          <div className="divide-y divide-border border border-border">
            {fields.map(([key, label, hint]) => {
              const locked = data.locked.includes(key);
              return (
                <label key={key} className="flex items-start gap-2.5 p-3">
                  <input
                    type="checkbox"
                    className="mt-1 accent-primary"
                    checked={values[key]}
                    disabled={locked}
                    aria-label={label}
                    onChange={(e) => {
                      const next = { ...changes, [key]: e.target.checked };
                      if (next[key] === data.values[key]) delete next[key];
                      setChanges(next);
                    }}
                  />
                  <span className="grid gap-1">
                    <span className="font-medium">
                      {label}
                      {locked && (
                        <span className="ml-2 text-xs text-muted-foreground">
                          Deployment managed
                        </span>
                      )}
                    </span>
                    <span className="text-xs text-muted-foreground">{hint}</span>
                  </span>
                </label>
              );
            })}
          </div>
          {data.replica && (
            <p className="text-xs text-muted-foreground">Replicas always expose read-only tools.</p>
          )}
          {!data.logging && values.allow_logs && (
            <p className="text-xs text-muted-foreground">
              Log tools are unavailable while query logging is off.
            </p>
          )}
          <details className="border border-border">
            <summary className="cursor-pointer px-3 py-2 font-medium">
              Available tools ({tools.length})
            </summary>
            <ul className="grid gap-1 border-t border-border p-3 font-mono text-xs sm:grid-cols-2">
              {tools.map((name) => (
                <li className="wrap-anywhere" key={name}>
                  {name}
                </li>
              ))}
            </ul>
          </details>
          {values.allow_oauth && !data.oidc_ready && (
            <p className="text-xs text-muted-foreground">
              To use OAuth, configure OIDC and open its configured dashboard URL.
            </p>
          )}
          <Connection allowOAuth={!!values.enabled && !!values.allow_oauth && data.oidc_ready} />
        </>
      ) : isError ? (
        <p role="alert">Couldn’t load MCP settings.</p>
      ) : (
        <p>Loading…</p>
      )}
    </LocalAdminDialog>
  );
}
