---
"feedback-board": minor
---

`npx feedback-board doctor` checks a host app's setup and reports each check as ok, warn or fail: the board config and whether `getUser` is still init's stub; for Prisma apps, what `migration --check` says; the config loaded in plain Node.js and the database reached through it at the schema version this release needs (a config that plain Node.js cannot resolve, such as a Prisma 7 generated client or a path alias, is a warning that skips the database checks; a config that throws when it loads fails); and with `--url` (or `FEEDBACK_BOARD_URL`), that the mounted routes answer a request without credentials with the board's 401, naming a login redirect, middleware or unmounted routes otherwise. `--json` prints the checks; it exits 3 when one fails.

New server-only `board.api.schemaStatus()` returns `{ current, required }`: the schema version the database records and the one this release needs.

The config init writes shows that `getUser` may return `operator` (e.g. `operator: session.user.role === "admin"` with Auth.js), explains both ways to make operators next to `isOperator`, and init's next steps end with running doctor.
