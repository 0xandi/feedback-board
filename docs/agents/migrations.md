# Board migrations

Rules for changing the board's database schema (`src/migrations.ts`, FB-0002). Read this before adding a migration.

## A shipped migration never changes

Every migration in `MIGRATIONS` is hashed in `migrations.lock.json`. `npm run check:migrations` (part of `npm run check:all`, and CI with `--base`) fails when a locked migration was edited or removed. A change is a new version at the end of the list: add it, run `npm run migrations:lock` and commit the lock. Add an upgrade fixture in `test/migrations/fixtures/<version>.sql` for data the new version touches.

## Forward only: migrations only add

Hosts roll back their app without rolling back the database. Prisma hosts cannot roll back the board's schema at all. So older board code must keep working on a newer schema, and from version 10 on a migration may only add:

- Allowed: new tables, new columns that are nullable or have a default, new indexes, wider CHECK constraints, data backfills.
- Not allowed: `DROP SCHEMA`, `DROP TABLE`, `DROP COLUMN` (also `ALTER TABLE t DROP c`), `TRUNCATE`, `RENAME` (tables, columns, constraints, indexes), `ALTER COLUMN ... TYPE`.
- Also avoid, though the check cannot see it: a new NOT NULL column without a default, or a narrower constraint (older code inserts rows without the new value). Dropping a unique or primary key constraint or index that older code relies on: `ON CONFLICT (...)` needs it (for example `rate_limits (user_id, action)` in `src/storage.ts`) and fails without it. The check lets `DROP CONSTRAINT` and `DROP INDEX` through so CHECK constraints can be widened, so the reviewer looks at those by hand.

Instead of renaming or retyping a column, add a new one and stop reading the old one. The old one stays.

`scripts/check-migrations-lock.mjs` fails on the forbidden statements. When one is really needed (say, a table no release ever read), put a comment with the reason inside that statement's SQL:

```ts
`-- allow-destructive: cards_tmp was written by no release, only by the 0.3 import script
DROP TABLE ${s}.cards_tmp`,
```

The marker covers its own statement only, and the reason needs at least 10 characters. The reviewer decides whether the reason holds.

Versions 1 to 9 shipped before the rule (8 renames `duplicate_of`); the check starts at `FORWARD_ONLY_FROM` (10).

## At runtime

- Database behind the code: every board call throws "database schema is at version X, this release needs Y", naming both fixes (`migrate()`, or for Prisma `npx feedback-board migration` then `npx prisma migrate deploy`).
- Database ahead of the code (a rollback): the board keeps working and reports one `onError` with `where: "schema"` per board instance.

## Statements and `schemaSql()`

`migrate()` runs each migration's statements in one transaction. `schemaSql()` wraps each version in a `DO` block that runs the statements with `EXECUTE` only when `<schema>.migrations` does not record that version yet, so Prisma may replay it on a database where the board's schema survived (a reset or a shadow database resets only `public`). Every statement must therefore be valid inside a transaction and inside `EXECUTE`: no `CREATE INDEX CONCURRENTLY`, no `VACUUM`, no transaction control.
