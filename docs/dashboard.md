# Dashboard

Complete [first run](../README.md#first-run), then use the status panel to
check listeners, synchronization and Kea. Each node has its own dashboard data.

## Query log

Filter by client, domain, record type, decision or time. Open a row to see
the matching rule or list entry, upstream, response code and latency.
Use live tail while reproducing a problem. The dashboard uses hourly
aggregates, so totals can outlive individual queries.

## Filtering

1. Create a group and assign clients by IP or CIDR. Exact IPs take priority
   over subnets, then the most specific subnet wins. With Kea, use a MAC
   matcher to follow a device across address changes.
2. Subscribe to a hosts file, domain list or supported Adblock Plus rules.
   Assign the list to a group and check its last refresh.
3. Add exceptions as rules. The first match wins, in this order.

   `allow exact/wildcard → allow regex → block exact/wildcard → block regex → allow list → block list`

Pause blocking globally, by group or by device to isolate a problem. The
longest applicable pause wins. Pauses survive restarts and sync across nodes.

## Zones

| Type | Use |
| --- | --- |
| Primary | Host and edit records. Use `@` for the apex and relative names for hosts. |
| Secondary | Pull a zone from a primary. Check transfer access, TSIG, serial and expiry. |
| Forwarder | Send a suffix to specific upstreams. |
| Stub | Discover the suffix's authoritative servers from a master. |
| Internal | Built-in, read-only answers for localhost and selected reverse ranges. |

For example, create `home.arpa` and add `nas` as an A record for `192.168.1.20`.
Check it with `dig @192.168.1.10 nas.home.arpa`. Create the covering reverse
zone first if you want auto-PTR. Existing PTRs take precedence.

**Import replaces a zone.** Review the diff before applying it. Export
produces a BIND master file and omits disabled records. For external
secondaries, set transfer permissions and NOTIFY targets on the primary.
Keep TSIG secrets private and clocks synchronized.

## DHCP

After [connecting Kea](configuration.md#dhcp), check the engine status and
last poll. Add scopes and reservations on the main. Use client classes to
assign pools or boot options by vendor or MAC prefix. **Reserve** keeps
an address for a device. **Release** returns a lease to the pool and may
disrupt a connected client.

## Settings

- **Protocols** controls encrypted listeners on this node. Configure
  [TLS files](configuration.md#encrypted-serving) before enabling them.
- **Sync** shows the peer, applied version and last pull. Edit shared
  settings on the main. See [pairing and recovery](configuration.md#setting-up-a-pair).
- **Single sign-on** configures [OIDC](configuration.md#openid-connect) on this node. An OIDC administrator can add a separate [local fallback](configuration.md#local-fallback).
- **Account & security** lets you change the password, enable TOTP, revoke
  sessions and create scoped tokens. Copy each token when you create it.

### Backup

For SQLite, select **Settings → Backup → Back up now**. Copy the consistent
snapshot from `<data_dir>/backups` off the server. Schedule and prune backups
separately. For PostgreSQL use `pg_dump`. Save the bootstrap YAML, TLS files
and Kea lease database separately. A replica also receives deletions.
