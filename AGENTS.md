# dnsaur — notes for agents

## Code comments

- Aim for one or two lines. Explain why a decision matters or what must stay true.
- Skip details the code already makes clear. Keep each explanation in one place, close to the code it covers.
- Use more space when needed to explain protocol rules, concurrency, security or compatibility constraints.
- Update or remove stale comments when changing code. Preserve API documentation and tool directives.

## Agent skills

### Issue tracker

Forgejo Issues on git.nexus.e412.in, via the `fj` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default labels, unchanged. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
