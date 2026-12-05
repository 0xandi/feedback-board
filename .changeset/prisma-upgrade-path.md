---
"feedback-board": minor
---

Breaking: `schemaSql()` now returns one `DO` block per schema version (after the prelude) instead of the plain statements. Each block runs its statements only when `<schema>.migrations` does not record that version yet, so Prisma can replay a board migration where the board's schema survived (`prisma migrate reset` and shadow databases reset only `public`). Hosts that split the SQL on `;` themselves must run each returned string as one statement. `migrate()` is unchanged.

Prisma upgrade path: `npx feedback-board migration` writes the next board migration to `prisma/migrations` when this release has newer schema versions than your board migrations; `--check` writes nothing and exits 3 instead (for CI or a prebuild script); `--dry-run` and `--json` too. Several board schemas are compared each on its own. The "database schema is at version" error names both fixes. A database schema newer than the release (an app rollback) keeps working and is reported once per board to `onError` with `where: "schema"`. Board migrations from version 10 on only add; `check-migrations-lock` enforces it.
