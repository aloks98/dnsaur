# Dashboard API contract

[OpenAPI](../internal/api/openapi.yaml) defines the wire format.
Update [TypeScript types](../web/src/api/types.ts), [hooks](../web/src/hooks)
and [test handlers](../web/src/test/msw-handlers.ts) alongside API changes.

## 1. Responses

The [client](../web/src/api/client.ts) surfaces HTTP status and `error`.
Handle empty `204` responses, show validation messages from the server and
distinguish failed loads from empty results. Never cache plaintext tokens.

## 2.7 Query log

`GET /queries` accepts Unix milliseconds for `from` and `to`. `client` matches
`client_ip` exactly, `type` is uppercase and `q` searches domain substrings.
Rows arrive by descending ID. Page with `offset` and `limit` (default 100,
maximum 1000). A short page marks the end. Browser live tail uses a same-origin
session cookie with `EventSource`.

## 5. Retention

Query rows default to 90 days. Statistics use hourly aggregates kept for
365 days. Read both from [settings](configuration.md#database-managed-settings).

## 6. Actions

- Client edits use full replacement. Preserve all fields on `PUT /clients/{id}`.
- Preview zone imports before committing the replacement.
- Disable shared writes on a following replica. Handle `409` if its role
  changes while a form is open. Local controls and refreshes remain available.
- Check `GET /dhcp/status` before showing DHCP controls. A disabled engine
  and an unreachable engine need different actions.
