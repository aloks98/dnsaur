<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo.svg">
    <img src="web/public/favicon.svg" alt="dnsaur" height="80">
  </picture>
</p>

# dnsaur

**Self-hosted DNS for your home network.** Filter requests by device, host local
zones and see why a query was blocked or where its answer came from. One Go
binary includes the DNS server, React dashboard and REST API. Start with
SQLite or connect to PostgreSQL. Pair two servers for high availability.

[Quick start](#quick-start) · [Features](#features) · [Architecture](#architecture) · [High availability](#high-availability) · [DHCP](#dhcp) · [Documentation](#documentation)

## Quick start

Choose a stable LAN address for the server. Replace `192.168.1.10` throughout
with that address. Make sure UDP and TCP port 53 are free on it. Restrict DNS
and the dashboard to trusted networks, especially before creating the first admin.

### Docker

The [v0.1.2 release](https://git.nexus.e412.in/aloks98/dnsaur/releases/tag/v0.1.2)
supports Linux on amd64 and arm64. You can also [build from source](docs/development.md#build).

```sh
LAN_IP=192.168.1.10
docker run -d --name dnsaur --restart unless-stopped \
  -e DNSAUR_DNS_LISTEN=:5353 \
  -v dnsaur-data:/data \
  -p "$LAN_IP:53:5353/udp" -p "$LAN_IP:53:5353/tcp" \
  -p "$LAN_IP:8080:8080" \
  registry.nexus.e412.in/aloks98/dnsaur:v0.1.2
```

Docker maps port 53 to 5353 so dnsaur can run as a non-root user. Keep the
`/data` volume across upgrades. For [a pair](#high-availability) or
[DHCP](#dhcp), plan for each node to bind its own LAN address directly.

### Linux packages

Download the DEB or RPM from [Releases](https://git.nexus.e412.in/aloks98/dnsaur/releases).
Verify its checksum, then run **one** command for your distribution. Substitute `arm64` if needed.

```sh
# Debian or Ubuntu
sudo apt install ./dnsaur_0.1.2_linux_amd64.deb

# Fedora or RHEL
sudo dnf install ./dnsaur_0.1.2_linux_amd64.rpm
```

Review `/etc/dnsaur/dnsaur.yaml`, then run `sudo systemctl enable --now dnsaur`.
The [systemd unit](contrib/dnsaur.service) stores data in `/var/lib/dnsaur`.
Tarballs include the binary, unit and [example config](contrib/dnsaur.example.yaml).

### First run

[Configure OIDC](docs/configuration.md#openid-connect) before deployment
to skip public setup. Each identity gets its own admin or read-only account.
You can also [seed a local fallback](docs/configuration.md#local-fallback)
and enable [passkeys](docs/configuration.md#passkeys) for that account.
For an unconfigured installation, follow these steps.

1. Open `http://192.168.1.10:8080` and create the admin account. Choose starter
   blocklists or skip them to start with filtering off.
2. From a client, check readiness and query both DNS transports.

   ```sh
   curl -fsS http://192.168.1.10:8080/api/v1/readyz
   dig @192.168.1.10 example.org
   dig @192.168.1.10 example.org +tcp
   ```

3. Look for `{"status":"ok"}` and two `NOERROR` replies. Confirm the requests
   in **Query log**. Then set the DNS server on one device or advertise it
   through your router's DHCP settings. Renew client leases to pick up the change.

## Features

| Area | What you can do |
| --- | --- |
| Filtering | Assign devices to groups by IP or subnet. Combine hosts files, domain lists, a subset of Adblock Plus syntax, allowlists and regex rules. Pause filtering for a device, group or everyone. |
| Local DNS | Host primary and secondary zones, create reverse records automatically, and exchange zones with other nameservers using AXFR, TSIG and NOTIFY. |
| Forwarding | Route specific suffixes through forwarder or stub zones. Race upstreams, try them in order or prefer the fastest. Control TTLs, cache negative answers and serve stale records during outages. |
| Encrypted DNS | Use DNS over TLS (DoT) or DNS over HTTPS (DoH) independently for upstream connections and client queries. |
| [MCP server](docs/mcp.md) | Connect AI agents with OAuth and SSO or an MCP-only token. Inspect DNS and filtering, opt into changes, or share query logs and statistics. Disabled by default. |
| Dashboard and API | Inspect matched rules, upstreams and latency in the query log. Track trends with hourly statistics. Sign in with [OIDC](docs/configuration.md#openid-connect), a [passkey](docs/configuration.md#passkeys) or a local password with optional TOTP. Use scoped API tokens for automation. |
| High availability | Serve DNS from multiple nodes, sync configuration from one main and optionally run DHCPv4 in hot standby with ISC Kea. |

## Architecture

DNS, the dashboard and the API share one process. The dashboard uses the same
`/api/v1` endpoints available to scripts. Most changes take effect live.

```text
DNS clients (UDP/TCP, DoT or DoH)
    │
    ▼
Identify client → Apply group rules → Check DHCP names and local zones
                                                │
                                                ▼ on miss
                                          Check cache → Forward on miss
```

Each stage can answer immediately. An explicit zone record takes precedence
over a DHCP lease. A forwarder or stub zone keeps its suffix on the configured
route even if all its upstreams fail. The query log records the result
asynchronously.

By default, dnsaur forwards to Cloudflare and Quad9 over plain DNS. It relies
on upstream resolvers for recursion and DNSSEC validation. Local validation and
zone signing are deferred. See [encrypted upstreams](docs/configuration.md#encrypted-upstreams)
to change the transport. To serve encrypted DNS to clients, configure a
[certificate and key](docs/configuration.md#encrypted-serving) on each node
and expose TCP 853 for DoT or TCP 443 for DoH at `/dns-query`.

## High availability

**Both nodes serve DNS.** The main owns shared configuration. Each replica
keeps its own database and can answer queries while the main is offline.

1. Install two nodes with stable addresses, for example `192.168.1.10` and
   `192.168.1.11`. Start the replica with an empty database so it gets a unique
   identity. Set each node's `dns_listen` to its own LAN IP and port 53.
2. Allow DNS between peers and give the replica access to the main's API.
   In **Settings → Sync** on the main, select **Add replica**. On the replica,
   enter the main's URL and the single-use code, then select **Follow** within
   ten minutes.
3. Check **Sync** and query a local record on each node. Advertise both IPs
   to clients via DHCP. Each client's resolver decides when to try the other IP.

The replica checks for configuration changes every 30 seconds by default.
It serves the main's primary zones as secondaries, using NOTIFY and
TSIG-authenticated AXFR to stay current. Accounts, logs and TLS settings stay local.

During an outage, secondary zones remain valid until their SOA expiry.
**Stop following** makes the replica writable. Its secondary zones stay
secondary until you convert them individually. See the [pairing and recovery guide](docs/configuration.md#setting-up-a-pair).

## DHCP

Optionally connect dnsaur to ISC Kea for DHCPv4. Manage pools, reservations,
client classes and PXE options in the dashboard. With a domain suffix, active
leases provide local A and PTR records.

With [Kea hot standby](docs/configuration.md#a-pair), one engine serves leases
and a second synchronizes them. The standby takes over when the primary leaves
clients unanswered and reconciles leases on recovery. By default both advertise
the same two DNS servers. See [Kea installation](docs/configuration.md#dhcp) for native
and host-networked Docker setups.

## Documentation

- [Configuration](docs/configuration.md) covers YAML, environment variables, storage, TLS and networking.
- [Dashboard](docs/dashboard.md) covers filtering, zones, troubleshooting and backups.
- [Architecture](docs/architecture.md) explains the query path and replication.
- [API](docs/api.md) includes authentication and examples. [OpenAPI](internal/api/openapi.yaml) lists every endpoint.
- [Development](docs/development.md) covers source builds, testing, contributions and releases. See also [dashboard development](web/README.md).

## License

[AGPL-3.0-only](LICENSE)
