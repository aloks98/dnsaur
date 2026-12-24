# Connect an AI agent

dnsaur serves [MCP over Streamable HTTP](https://modelcontextprotocol.io/specification/latest/basic/transports)
at `/mcp` on the dashboard host. MCP, OAuth, changes and log access default to off.

1. As local admin, open **Settings → Configure MCP**, select **Enable MCP** and
   choose the permissions for this node. [Deployment overrides](configuration.md#bootstrap-config)
   lock individual options.
2. Choose OAuth or a token below. Save settings with your password and any
   configured authenticator code. Copy the client config from **Connect an agent**.
3. Ask the agent to run `get_status` and `list_zones`. Review changes before
   approving them in your client.

Use HTTPS outside localhost. Forward `POST /mcp` and the `Authorization` header
through your [reverse proxy](configuration.md#behind-a-reverse-proxy). Preserve
the public host and configure trusted proxies. MCP credentials only work on
`/mcp`. REST tokens and dashboard cookies cannot authorize an agent.

## OAuth with SSO

Enable OIDC and **Allow OAuth sign-in** (`DNSAUR_MCP_ALLOW_OAUTH=true`).
Use the configured dashboard origin. Forward `/.well-known/oauth-*`, `/oauth/*`
and the existing OIDC callback `/api/v1/auth/oidc/callback` to the same node.

Select **OAuth with SSO** in **Connect an agent**. For Codex, set only the
URL in the example below and run `codex mcp login dnsaur --scopes mcp:read`.
Check the client, return address and permissions before continuing with SSO.
The provider's tokens stay on dnsaur. Read access includes any enabled log
tools. Only an OIDC admin can grant `mcp:write` with **Allow changes** enabled.

- [MCP OAuth](https://modelcontextprotocol.io/specification/latest/basic/authorization)
  supports public desktop clients with dynamic registration, an HTTP loopback
  callback, S256 PKCE and the exact `/mcp` URL as the OAuth resource.
- Each client can have four pending consent requests. Authorization is limited
  to ten attempts per minute per client and per source IP.
- Sign in again after one hour. There are no refresh tokens. To revoke access,
  send `token` and the issuing `client_id` as form fields to `POST /oauth/revoke`.
  Changes to MCP or OIDC settings revoke grants.
- Configure each HA node separately. Registrations last 24 hours. Registrations
  and grants are in memory and expire on restart. Reconnect on failover.

## MCP token

In **Account → API tokens**, create an expiring **MCP read-only** token and
set `DNSAUR_API_TOKEN` in the client environment. For changes, enable
**Allow changes** and issue an **MCP read & write** token. Revoke it in Account.

## Tools

| Access | Tools |
| --- | --- |
| Enabled, either token scope | `get_status`, `list_zones`, `list_records`, `list_groups`, `list_rules`, `get_blocking` |
| Allow changes and `mcp:write`, standalone or main only | `create_record`, `update_record`, `delete_record`, `create_rule`, `delete_rule`, `pause_blocking`, `resume_blocking` |
| Allow query logs and analytics, either scope | `search_query_logs`, `get_recent_queries`, `get_blocked_queries`, `get_failed_queries`, `get_slow_queries`, `get_stats_overview`, `get_stats_timeline`, `get_top_domains`, `get_top_clients` |

- Lists default to 50 results. Use `offset` and `limit` (maximum 100).
- Changes apply immediately. Record updates preserve omitted comments
  and enabled states. Send an empty comment to clear it. Blocking accepts
  `global`, `group` or `client` scope. Supply an existing group or client ID.
- Query logs may send domain names and client activity to your model.
  MCP strips upstream URL paths. Anonymous mode masks historical addresses,
  counts networks in the overview and rankings, and disables client IP searches.
  Turning logging off hides all nine query and statistics tools.
  Search times use Unix milliseconds. Statistics default to the last 24 hours.

## Client examples

Replace `dns.example.net` with the dashboard host. Keep the token out of
project files.

### [Codex](https://developers.openai.com/codex/mcp/)

Add to `config.toml`.

```toml
[mcp_servers.dnsaur]
url = "https://dns.example.net/mcp"
bearer_token_env_var = "DNSAUR_API_TOKEN"
```

### [Claude Code](https://code.claude.com/docs/en/mcp)

Add to `.mcp.json`.

```json
{
  "mcpServers": {
    "dnsaur": {
      "type": "http",
      "url": "https://dns.example.net/mcp",
      "headers": { "Authorization": "Bearer ${DNSAUR_API_TOKEN}" }
    }
  }
}
```

### [Cursor](https://cursor.com/docs/context/mcp)

Add to `.cursor/mcp.json`.

```json
{
  "mcpServers": {
    "dnsaur": {
      "url": "https://dns.example.net/mcp",
      "headers": { "Authorization": "Bearer ${env:DNSAUR_API_TOKEN}" }
    }
  }
}
```
