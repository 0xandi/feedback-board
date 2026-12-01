---
status: accepted
date: 2026-11-30
---

# Postgres only, in its own schema, through the host's SQL function

The board supports Postgres only (minimum 14), keeps its tables in their own schema (`feedback_board` by default) and runs every statement through one `sql(text, params)` function the host provides, so it works with node-postgres, Prisma or PGlite without depending on any of them. Postgres gives us advisory locks for atomic limits and a single sync at a time; supporting SQLite or MySQL now would double the testing for hosts we do not have yet.

## Consequences

- An internal storage seam keeps SQL in one module, so another database can be added later without a breaking change.
- The host's migration tool may run `schemaSql()`, or the host calls `migrate()`; board migrations are versioned and forward-only (see the release bar in the architecture page).
- Hosts are advised to give the board a database role limited to its schema.
