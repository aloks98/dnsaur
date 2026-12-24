# Configuration

[Installation](../README.md#quick-start) · [Settings](#database-managed-settings) · [TLS](#encrypted-serving) · [HA](#setting-up-a-pair) · [DHCP](#dhcp)

## Bootstrap config

dnsaur reads `dnsaur.yaml` in its working directory or the file selected by
`-config`. Environment variables override YAML, then defaults apply. Restart
after changing these values. See the [packaged example](../contrib/dnsaur.example.yaml).

| YAML | Environment | Default or accepted values |
| --- | --- | --- |
| `dns_listen` | `DNSAUR_DNS_LISTEN` | `[":53"]` for UDP and TCP |
| `http_listen` | `DNSAUR_HTTP_LISTEN` | `:8080` for dashboard and API |
| `data_dir` | `DNSAUR_DATA_DIR` | `./data` for SQLite, backups and downloaded lists |
| `storage.driver` | `DNSAUR_STORAGE_DRIVER` | `sqlite` or `postgres` |
| `storage.dsn` | `DNSAUR_STORAGE_DSN` | `<data_dir>/dnsaur.db` for SQLite. Supply a connection string for PostgreSQL. |
| `trusted_proxies` | `DNSAUR_TRUSTED_PROXIES` | Empty. Accepts IPs and CIDRs. |
| `kea_socket` | `DNSAUR_KEA_SOCKET` | Empty disables DHCP. Otherwise use the Kea Unix socket path. |
| `mcp_enabled` | `DNSAUR_MCP_ENABLED` | Enable the [MCP endpoint](mcp.md). Default `false`. |
| `mcp_allow_writes` | `DNSAUR_MCP_ALLOW_WRITES` | Allow MCP changes with `mcp:write` tokens on a standalone or main node. Default `false`. |
| `mcp_allow_oauth` | `DNSAUR_MCP_ALLOW_OAUTH` | Allow [OAuth with SSO](mcp.md#oauth-with-sso) for desktop clients. Requires OIDC. Default `false`. |
| `mcp_allow_logs` | `DNSAUR_MCP_ALLOW_LOGS` | Expose query logs and statistics over MCP. Default `false`. |
| `log_level` | `DNSAUR_LOG_LEVEL` | `info`, `debug`, `warn` or `error` |
| `log_format` | `DNSAUR_LOG_FORMAT` | `json` or `text` |

Set MCP options per node in **Settings → Configure MCP**. An explicit
environment or YAML value locks that option, including `false`.

Use comma-separated lists in environment variables. The packaged service
reads `/etc/dnsaur/dnsaur.yaml` and stores state in `/var/lib/dnsaur`.
Each node needs a separate database. dnsaur runs migrations at startup.

### In a container

Persist `/data`. Mount optional YAML at `/data/dnsaur.yaml`. The standard
image runs as UID 65532, which needs write access to its data directory.
The [Docker example](../README.md#docker) maps port 53 to 5353 inside the
container. Environment overrides still win over mounted YAML.

## Behind a reverse proxy

Terminate HTTPS at the proxy and restrict direct access to port 8080.
Set `trusted_proxies` to the proxy addresses only. Have the proxy overwrite
`X-Forwarded-Proto` and `X-Forwarded-For` for secure cookies and client
identification. Disable buffering for `/api/v1/queries/tail`.

## OpenID Connect

Register a confidential web client with authorization code flow and PKCE
(S256). Use the public dashboard origin plus `/api/v1/auth/oidc/callback`
as the redirect URI. Use HTTPS outside loopback and preserve the Host
header [behind a proxy](#behind-a-reverse-proxy).

For an empty database, configure the environment before first start.
This example skips public setup and signs in operators as admins and
viewers as read-only users.

```dotenv
DNSAUR_OIDC_ENABLED=true
DNSAUR_OIDC_ISSUER=https://id.example.net/realms/home
DNSAUR_OIDC_DASHBOARD_URL=https://dns.example.net
DNSAUR_OIDC_CLIENT_ID=dnsaur
DNSAUR_OIDC_CLIENT_SECRET=replace-with-client-secret
DNSAUR_OIDC_AUTO_PROVISION=true
DNSAUR_OIDC_ALLOWED_GROUPS=operators,viewers
DNSAUR_OIDC_ADMIN_GROUPS=operators
```

**Settings → Single sign-on → Configure OIDC** exposes the same fields.
Environment values lock individual fields until removed and restarted.
An environment secret locks the issuer once configured. To switch providers,
set both variables together. Replace a dashboard secret when changing issuer.
Policy changes revoke this node’s SSO sessions.

Confirm edits with your local password or as an OIDC admin with a signed
`auth_time` from the last ten minutes. Use **Sign in again** after a restart
or when the provider session is older. This requests `max_age=0` and
`prompt=login`. Create a local fallback before changing providers or
removing your own admin access.

| Additional variable | Purpose |
| --- | --- |
| `DNSAUR_OIDC_ALLOWED_EMAILS`, `DNSAUR_OIDC_ADMIN_EMAILS` | Verified email addresses |
| `DNSAUR_OIDC_ALLOWED_SUBJECTS`, `DNSAUR_OIDC_ADMIN_SUBJECTS` | Exact subject IDs (`sub`) |
| `DNSAUR_OIDC_GROUPS_CLAIM` | ID token claim containing a string array, default `groups` |
| `DNSAUR_OIDC_SCOPES` | Extra scopes requested from the provider. dnsaur requests `openid`, adds `profile` unless excluded by discovery, and adds `email` for email rules. |
| `DNSAUR_OIDC_SESSION_HOURS` | Fixed session lifetime, 1–720 hours, default 8 |

- Supply comma-separated lists. If any allowed list is set, everyone must
  match at least one allowed entry. Admin rules grant write access. With
  no allowed lists, only matching admins can sign in. Empty rules deny all.
- Map claims into the ID token and enforce MFA at the provider. Each issuer
  and subject pair gets a separate account. Auto-provisioning defaults to
  true. Set it to false to admit existing accounts only.
- The System menu uses `preferred_username`, `name` or verified `email` from
  the ID token, in that order. Sign in again to refresh the displayed name.
- Configure each HA node separately. Secrets entered in Settings stay in
  its database and backups. Logout ends only the dnsaur session.

### Local fallback

Before relying on SSO, create a separate account under **Configure OIDC →
Local fallback** or set both `DNSAUR_LOCAL_ADMIN_USERNAME` and
`DNSAUR_LOCAL_ADMIN_PASSWORD` at startup. These seed the first local admin
once. Remove the seed credentials after setup. Changing them never resets
an existing account. Local login supports TOTP and API token creation.

To replace an authenticator, disable it under **Account** with your password
and a fresh code. Confirm the new authenticator in the same session within
five minutes. Each code works once across login and account changes.

## Passkeys

Passkeys are optional for the local administrator. OIDC users manage
passkeys at their identity provider. Use a trusted HTTPS hostname. LAN IP
addresses are unsupported. For development, HTTP is allowed on `localhost`.

1. Sign in locally. Open **Settings → Configure passkeys** or set either
   or both environment variables. Each variable locks its field.

   ```dotenv
   DNSAUR_PASSKEY_ENABLED=true
   DNSAUR_PASSKEY_ORIGIN=https://dns.example.net
   ```

2. Open that exact origin, including any nonstandard port. Choose
   **Account → Passkeys → Add passkey**. Confirm with your password and
   a fresh TOTP code if enabled. Repeat for a spare device.
3. Choose **Sign in with a passkey** and verify on your device. Password
   login with any configured TOTP remains available for recovery.

Removing a key signs out its sessions. Disabling passkeys ends all passkey
sessions immediately in Settings or on restart for environment changes.
Registered keys remain available when re-enabled. Each HA node has its own
credentials and challenges. Preserve the Host header and [forward HTTPS](#behind-a-reverse-proxy).

## Database-managed settings

Use **Settings** or [`PUT /api/v1/settings`](api.md). Values are strings.
Restart after changing `cache.*` or `lists.refresh_hours`. Other settings
below apply live.

| Keys | Defaults and options |
| --- | --- |
| `upstreams` | `1.1.1.1:53,1.0.0.1:53,9.9.9.9:53` |
| `upstream.strategy` | `race`, `failover` (in order) or `fastest` (measured latency) |
| `blocking.mode`, `blocking.ttl` | `null-ip` or `nxdomain`, 30 seconds |
| `cache.min_ttl`, `cache.max_ttl` | 0 and 86400 seconds |
| `cache.max_entries`, `cache.serve_stale_for` | 10000 entries, up to 86400 seconds stale on upstream failure |
| `lists.refresh_hours` | 24, minimum 1 |
| `qlog.privacy` | `full`, `anon` (mask IPs) or `none` |
| `qlog.exclusions` | `[]` by default. A JSON string containing an array of [query log exclusion rules](dashboard.md#exclude-health-checks). |
| `qlog.retention_days`, `stats.retention_days` | 90 days for queries, 365 for hourly aggregates |

## Encrypted upstreams

Choose one transport per list. For DoT or DoH, use a literal IP to avoid a
bootstrap lookup and append `#name` for certificate verification. Bracket IPv6.

| Transport | Example entry |
| --- | --- |
| Plain DNS | `1.1.1.1:53` |
| DoT | `tls://1.1.1.1:853#cloudflare-dns.com` |
| DoH | `https://1.1.1.1/dns-query#cloudflare-dns.com` |

## Encrypted serving

1. Make sure clients can resolve the certificate hostname to the listener IP
   using plain DNS. Mount a PEM chain and matching key readable by dnsaur.
   Save their absolute paths as `serve.tls.cert` and `serve.tls.key` on each node.
2. Enable `serve.dot.enabled` or `serve.doh.enabled`. Both default to off.
   `serve.dot.listen` defaults to `:853` and `serve.doh.listen` to `:443`
   with path `/dns-query`. These listeners are separate from the dashboard.
3. For non-root containers, choose high listener ports and publish the
   corresponding TCP ports. Renew certificates externally. dnsaur reloads
   changed files on the next handshake.

## Config sync

### Setting up a pair

Use two fresh identities and separate admin accounts. On native installs,
set the first `dns_listen` address to a reachable LAN IP on each host, then
restart. For example, on the main use the following entry and substitute
`192.168.1.11` on the replica.

```yaml
dns_listen: ["192.168.1.10:53"]
```

- Allow the replica to reach the main's API and TCP 53 for AXFR. Allow UDP 53
  for NOTIFY. Use HTTPS for the API because pairing and sync carry secrets.
- In **Settings → Sync** on the main, choose **Add replica**. On the replica,
  enter the main's origin (e.g. `https://dns-main.example.net`) and code,
  then **Follow**. Codes are single-use and expire after ten minutes.
- If the API host differs from the DNS server, set `sync.primary_dns` on the
  replica to the main's DNS address, e.g. `192.168.1.10:53`.
- The first pull starts immediately. Later checks use `sync.interval_seconds`
  (default 30). Check **Sync**, then compare each node's SOA serial for a
  zone you host with `dig @192.168.1.10 home.arpa SOA` and the replica IP.

### Recovery

A failed pull leaves the last applied configuration in place. Restore API
connectivity for sync and DNS connectivity for zone refreshes before SOA expiry.
For a brief outage leave the replica following.

For permanent takeover, take the old main offline, select **Stop following**
on the replica and convert only the secondary zones it should own to primary.
Rejoin the old host as a replica before returning it to service.
For a planned removal, stop following before using **Forget** on the main.

## DHCP

dnsaur manages the entire running `kea-dhcp4` configuration. Use a dedicated
engine. Avoid overlapping DHCP servers on the same segment.

### Native installation

1. Install Kea with the lease commands and HA hooks. On Debian 13 install
   `kea-dhcp4-server`. On Alpine edge install `kea-dhcp4`, `kea-hook-lease-cmds`
   and `kea-hook-ha`.
2. Start with empty interfaces and subnets, persistent leases and a control
   socket. Use the [Debian 2.6 example](../ci/kea/kea-dhcp4.conf) or
   [Alpine 3.0 example](../deploy/kea/kea-dhcp4.conf). Adjust the hook library
   path for your architecture. Start Kea before dnsaur.
3. Set `kea_socket: /run/kea/kea.sock` in dnsaur's YAML. Grant the service
   account read and write access. On Debian, a `0750` socket requires the
   owner. For the packaged service, use `sudo systemctl edit dnsaur` with
   this override and check access to existing data before restarting.

   ```ini
   [Service]
   DynamicUser=no
   User=_kea
   Group=_kea
   ```

### Docker with Kea

From the repository root on Linux, build the bundled variant. It runs as
root with host networking for DHCP broadcasts. Change the IP before starting.

```sh
docker build -f Dockerfile.kea -t dnsaur-kea:local .
docker run -d --name dnsaur --restart unless-stopped --network host \
  -e DNSAUR_DNS_LISTEN=192.168.1.10:53 \
  -v dnsaur-data:/data -v dnsaur-kea-leases:/var/lib/kea \
  dnsaur-kea:local
```

### Scopes and leases

Select `serve.dhcp_interfaces` on each host (empty means all). In **DHCP**,
add a scope, router and non-overlapping pools or choose reservations only.
Set `dhcp.domain` or a scope suffix for lease names. The default lifetime
`dhcp.lease_seconds` is 3600 (minimum 300). `dhcp.lease_poll_seconds`
defaults to 10 (minimum 2). Check the engine state before switching clients.

### A pair

- [Pair the nodes](#setting-up-a-pair) and run matching Kea versions on both.
  If the main's URL uses a hostname, set `sync.primary_dns` to its IP and port.
- Allow `dhcp.ha_port` (TCP 8000 by default) **only between peers**. Kea
  exchanges leases over unauthenticated HTTP. Relay DHCP to both addresses.
- Check the DHCP status on both nodes. The main selects one eligible standby.
  Additional replicas should leave DHCP off on that segment.
- Before forgetting a standby, stop its Kea service or promote it as part of
  a controlled takeover. An isolated standby can start issuing leases.
