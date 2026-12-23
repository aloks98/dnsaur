# Architecture

[Query flow](../README.md#architecture) · [Configuration](configuration.md) · [REST API](api.md)

## Query path

UDP, TCP, DoT and DoH share a resolver. The first stage with an answer stops
the chain. The query log wraps the chain, and panic recovery returns `SERVFAIL`.

| Stage | Behavior |
| --- | --- |
| Client | Match an address or subnet to a group. Resolve MAC matchers from Kea leases. Unknown clients use `default`. |
| Filter | Apply pauses and [rule precedence](dashboard.md#filtering) before local answers or cache hits. |
| DHCP | Resolve lease A and PTR records while giving explicit zone records priority. |
| Zones | Use the most specific zone. Authoritative zones answer missing names locally. Forwarder and stub zones select a route. |
| Cache | Honor TTL limits and negative answers. Routing changes invalidate affected entries. |
| Forward | Use the selected route and strategy. A failed conditional route returns `SERVFAIL` without leaking names to default resolvers. |

Compiled filters, zones, clients and leases live in memory. Queries never
wait for list downloads or lease polling. A full logging queue can drop
entries. Database failures affect administration and readiness while the
last loaded DNS state remains available.

## Zones

Primary edits advance the SOA serial. Secondaries check it on refresh and
after NOTIFY, transfer changed data over TCP and stop serving expired data.
TSIG authenticates transfers. Transfer access controls and NOTIFY handling
run before ordinary resolution. Stubs fetch nameservers and glue instead of
a full zone. See [managing zones](dashboard.md#zones).

## Config sync (main and replica)

Replicas poll the main's configuration version and apply changes in a single
database transaction. They preserve IDs, reload local state, fetch list data
and transfer zone records separately. Each node retains its own identity,
accounts, tokens, logs, statistics, cache, listeners and TLS files.
See [operating a pair](configuration.md#setting-up-a-pair).

## DHCP

Kea handles DHCPv4 traffic, lease persistence and hot standby. dnsaur manages
its configuration over a Unix socket and uses local leases for DNS and client
identity. See [Kea setup](configuration.md#dhcp).

## Package map

Packages below live under `internal/` unless marked with a leading slash.

| Location | Responsibility |
| --- | --- |
| `/cmd/dnsaur`, `app`, `config` | Startup, configuration, background jobs and shutdown |
| `dnssrv`, `clients`, `filter`, `zones`, `cache`, `upstream` | Listeners and DNS middleware |
| `store`, `qlog`, `stats` | SQLite and PostgreSQL migrations, buffered log writes and hourly rollups |
| `confsync`, `dhcp` | Pairing, replication and Kea integration |
| `api`, `auth`, `/web` | REST API, sessions, tokens and embedded React dashboard |
