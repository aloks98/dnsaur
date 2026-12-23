# Forgejo issues

Use `fj` with `origin` on git.nexus.e412.in for issues and specs. GitHub is
a mirror. Triage issues only. Use the Forgejo API for unsupported operations.

| Task | Command |
| --- | --- |
| Create | `fj issue create "<conventional title>" --body-file <file>` |
| Read | `fj issue view <n>` and `fj issue view <n> comments` |
| List | `fj issue search --state open` with optional `-l <label>` |
| Comment | `fj issue comment <n> --body-file <file>` |
| [Label](triage-labels.md) | `fj issue edit <n> labels` |
| Close | `fj issue close <n> --with-msg "<comment>"` |

For wayfinding, use `wayfinder:map` with notes, decisions, gaps and a task
checklist. Child issues begin with `Part of #<map>` and use `wayfinder:<type>`
(prototype, grilling or task). Add `Blocked by: #<n>` for dependencies.
Open children without open blockers are ready in map order. Claim first
with `fj issue assign <n> <user>`. Record the resolution, close the child
and link the decision from the map.
