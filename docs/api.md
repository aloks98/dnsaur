# REST API

Use `/api/v1` on the dashboard host. The [OpenAPI schema](../internal/api/openapi.yaml)
lists routes, payloads and status codes. Read the running version at
`GET /api/v1/openapi.yaml`.

## Authentication

For scripts, sign in locally and create a token under
**Account & security** and store it when shown. Choose `read` for GET and
HEAD requests. Use `write` only when needed. Read tokens receive redacted
TSIG secrets. A local administrator session can also issue [MCP-only
tokens](mcp.md) with scope `mcp:read` or `mcp:write`. These cannot authenticate
REST requests. Use HTTPS when sending credentials over the network.

```sh
API=https://dns.example.net/api/v1
curl -fsS "$API/health"
curl -fsS "$API/readyz"
curl -fsS -H "Authorization: Bearer $TOKEN" "$API/queries?type=A&limit=10"
curl -fsS -H "Authorization: Bearer $TOKEN" "$API/sync/status"
```

`/health` reports liveness and version. `/readyz` requires a responsive
database and a bound DNS listener. Both are public.

## Conventions

- Send JSON with `Content-Type: application/json`. Unknown fields can cause
  `400`. Errors use `{"error":"message"}`. Zone import can add an `errors` array.
- Resource creation normally returns `201`, a `Location` header and the new
  resource. A successful mutation with no response body returns `204`.
- `401` means missing or invalid credentials, `403` insufficient permissions,
  `404` missing resource and `409` a conflict. Respect `Retry-After` on `429`.
- Browser clients use `POST /auth/login` and the `dnsaur_session` cookie.
  Supply `totp_code` when login returns `428`. Use `POST /auth/logout` to sign out.
- When `GET /setup` reports `oidc_enabled`, navigate to `GET /auth/oidc/start`.
  The callback sets a session cookie. Show the password form when
  `local_enabled` is true. `GET /auth/me` reports `auth_method` and `role`.
  Read-only sessions can read and log out. OIDC settings require admin access.
- When `GET /setup` reports `passkey_enabled`, POST to
  `/auth/passkeys/login/start`, use the returned `publicKey` options with
  WebAuthn, then POST the credential JSON to `/auth/passkeys/login/finish`.
  Keep the challenge cookie and use the configured origin for both requests.

## Common operations

| Task | Endpoint |
| --- | --- |
| Read or update [settings](configuration.md#database-managed-settings) | `GET /settings` or `PUT /settings` with a map of string values |
| [OIDC](configuration.md#openid-connect) | `GET /settings/oidc` or `PUT /settings/oidc` with changed `values` and a recent admin SSO session or local session plus `current_password` |
| TOTP | Use a local session for `POST /auth/totp/{start,confirm,disable}`. Confirm within five minutes using the returned `secret`, `current_password` and a fresh `code`. Disable with `current_password` and a fresh `code` before replacing a factor. |
| [MCP](mcp.md) | `GET` or `PUT /settings/mcp` requires a local admin session. Send changed booleans in `values` with `current_password` and any configured `totp_code`. Agents connect at `/mcp` with MCP tokens or [OAuth with SSO](mcp.md#oauth-with-sso). |
| [Passkeys](configuration.md#passkeys) | `GET` or `PUT /settings/passkeys` and `GET /auth/passkeys` require a local session. Settings changes, enrollment and revocation require `current_password` and any configured `totp_code`. |
| Create the [local fallback](configuration.md#local-fallback) | `PUT /settings/local-admin` with `username` and `password` from a recent admin SSO session |
| Inspect filtering | `GET /groups`, `GET /clients`, `GET /filters/lists` |
| Inspect zones and TSIG keys | `GET /zones`, `GET /zones/{id}/records`, `GET /tsig-keys` |
| Monitor traffic | `GET /queries`, `GET /queries/tail` (server-sent events), `GET /stats/overview` |
| Check DHCP | `GET /dhcp/status`, then `GET /dhcp/leases` when enabled |
| Pair nodes | `POST /sync/pairing-code` on the main, then `POST /sync/follow` on the replica |

On replicas, shared configuration writes return `409` with the managing peer.
Local settings, account management, list and zone refreshes and lease release
remain available. See [pairing and recovery](configuration.md#setting-up-a-pair)
and the [dashboard API contract](ui-contract.md).
