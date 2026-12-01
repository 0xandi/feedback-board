---
status: accepted
date: 2026-11-30
---

# A library inside the host app, not a separate service

The board runs inside the host app: on the host's Postgres, behind the host's login, mounted as one route. There is no board server, no second user database and no single sign-on to set up. This is the gap no open-source alternative fills: Fider, Astuto and similar boards are separate services with their own accounts, which is why users rarely find them and why votes cannot be tied to real in-app users.

## Considered options

- **Separate service (self-hosted or SaaS):** own user database, SSO or magic links, a second deploy. Rejected: it is what existing tools already are.
- **Ready-made server (Docker) as the main form:** may come later as a thin layer on top of the library, never instead of it.

## Consequences

- Everything the board needs from the host (who the user is, who is an operator, segments, names) comes through host functions, never through its own user table.
- The board must be safe to run on someone else's production database: own schema, parameterised SQL only, zero runtime dependencies, caps on growth (see the guardrails in the architecture page).
