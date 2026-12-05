# feedback-board

## 0.2.0

### Minor Changes

- [#15](https://github.com/0xandi/feedback-board/pull/15) [`892d514`](https://github.com/0xandi/feedback-board/commit/892d51439864c7a6b841f4b9a371d1a4fab97260) - `npx feedback-board doctor` checks a host app's setup and reports each check as ok, warn or fail: the board config and whether `getUser` is still init's stub; for Prisma apps, what `migration --check` says; the config loaded in plain Node.js and the database reached through it at the schema version this release needs (a config that plain Node.js cannot resolve, such as a Prisma 7 generated client or a path alias, is a warning that skips the database checks; a config that throws when it loads fails); and with `--url` (or `FEEDBACK_BOARD_URL`), that the mounted routes answer a request without credentials with the board's 401, naming a login redirect, middleware or unmounted routes otherwise. `--json` prints the checks; it exits 3 when one fails.
  
  New server-only `board.api.schemaStatus()` returns `{ current, required }`: the schema version the database records and the one this release needs.
  
  The config init writes shows that `getUser` may return `operator` (e.g. `operator: session.user.role === "admin"` with Auth.js), explains both ways to make operators next to `isOperator`, and init's next steps end with running doctor.

- [#13](https://github.com/0xandi/feedback-board/pull/13) [`cc21442`](https://github.com/0xandi/feedback-board/commit/cc21442b6de79d261fc6f3032db76905b556d1e0) - `feedback-board init` detects more and writes code only where what it finds is unambiguous:
  
  - Prisma: the schema path from `prisma.config.ts` (a plain string or `path.join()` of plain strings) or, without a config file before Prisma 7, package.json `"prisma.schema"`, and schema folders (`prisma/schema/*.prisma`); the migration goes next to the schema. Prisma installed but no schema found: manual steps naming the reason, no longer a fallback to `pg` or postgres.js.
  - getUser is written in for Clerk, for Auth.js / NextAuth v5 with exactly one `auth.ts` exporting `auth` from `NextAuth()`, and for Better Auth with exactly one file creating `betterAuth()`, imported through the tsconfig path alias. Otherwise the stub stays, with a NextAuth v4 recipe when next-auth 4 is installed.
  - A dynamic folder other than `[...path]` in `app/api/feedback/` stops init; an existing `app/api/feedback/route.ts`, or a folder named like a board route (`cards`, `updates` and so on), gets a note.
  - init writes a `FeedbackBoard` client component (`components/feedback-board.tsx`) and suggests a page for it (under `app/[locale]/` when the app has one top-level dynamic segment with a layout). In `--json` output, `page` is now that suggested page, and `component`, `notes` and `getUser` are new.
  - `feedback-board migration` looks for board migrations in the same folder init writes to, so it also finds them next to a schema folder or a schema outside `prisma/`.
  - `feedback-board doctor` finds Prisma apps the way init does (a root `schema.prisma`, any `prisma.config` extension, package.json `"prisma.schema"`), so they get the `migration` check and the Prisma advice.
  - With exactly one existing PrismaClient in `lib/db.ts` and similar files, the config's comment names it.
  - For Prisma apps, init's migration header and printed steps point at `npx feedback-board migration` for later upgrades instead of pasting `schemaSql()` output by hand.

- [#11](https://github.com/0xandi/feedback-board/pull/11) [`7ce8add`](https://github.com/0xandi/feedback-board/commit/7ce8add214b0263ded29385f2d747fab95565493) - Breaking: `schemaSql()` now returns one `DO` block per schema version (after the prelude) instead of the plain statements. Each block runs its statements only when `<schema>.migrations` does not record that version yet, so Prisma can replay a board migration where the board's schema survived (`prisma migrate reset` and shadow databases reset only `public`). Hosts that split the SQL on `;` themselves must run each returned string as one statement. `migrate()` is unchanged.
  
  Prisma upgrade path: `npx feedback-board migration` writes the next board migration to `prisma/migrations` when this release has newer schema versions than your board migrations; `--check` writes nothing and exits 3 instead (for CI or a prebuild script); `--dry-run` and `--json` too. Several board schemas are compared each on its own. The "database schema is at version" error names both fixes. A database schema newer than the release (an app rollback) keeps working and is reported once per board to `onError` with `where: "schema"`. Board migrations from version 10 on only add; `check-migrations-lock` enforces it.

- [#10](https://github.com/0xandi/feedback-board/pull/10) [`8a8550e`](https://github.com/0xandi/feedback-board/commit/8a8550e96aa30c113d6e6dc7402b28babcef6183) - Runtime and API hardening:
  
  - `getUser` may return `operator: true`, which makes the user an operator of their own space for that request (OR-ed with `isOperator`, which stays optional). The flag is never stored. A non-boolean `operator` is no operator and is reported once per board through `onError`.
  - A `getUser` result without a non-empty string `id` (an Auth.js session without `user.id`) now answers 401 "getUser returned no user id" and is reported once per board through `onError` (`where: "getUser"`), instead of looking like a signed-out user.
  - When an answer is not JSON, the client store warns with `console.warn`, naming the URL, the HTTP status and the likely causes (a login redirect or middleware on the board's base URL, a wrong base-url, a server crash). Error codes and the user-facing `message` are unchanged.
  - Bug context scrubs captured error messages before cutting them to 200 characters: query strings and a path's hash are removed, email addresses become `[email]`, token-like strings (JWTs, long mixed letter and digit runs, long hex) become `[token]`. Chunk file names and identifiers stay readable.
  - Answers to a valid operator key carry `x-feedback-board-key-expires: YYYY-MM-DD`; the CLI warns on stderr (or in a `warning` field with `--json`) when the key expires within 14 days.

### Patch Changes

- [#17](https://github.com/0xandi/feedback-board/pull/17) [`5077ff7`](https://github.com/0xandi/feedback-board/commit/5077ff7dcc72616dea358e1e6cb32e08edd6b61b) - Team cards (`asTeam`, written by operators and operator keys) no longer count toward `limits.cardsPerSpacePerDay` and are never blocked by it. When many accounts fill a space's daily cap, users still get `limit` (`detail.limit: "cardsPerSpacePerDay"`), but the team can still write team cards. An operator's own user cards count as before.

## 0.1.1

### Patch Changes

- [#6](https://github.com/0xandi/feedback-board/pull/6) [`c0b57be`](https://github.com/0xandi/feedback-board/commit/c0b57be6ef9d1796b8e84e0195519e560ff5ade0) - README: how to check the package's npm provenance (`npm audit signatures`).

## 0.1.0

### Minor Changes

- [#3](https://github.com/0xandi/feedback-board/pull/3) [`10a03df`](https://github.com/0xandi/feedback-board/commit/10a03df6566ea903182a65744972b1ec87480562) - First public release. An in-app board for feature requests and bug reports that runs inside your app, on your Postgres, behind your login.
  
  - **Server:** `createBoard` with one catch-all route handler; works with Prisma 6 and 7, `pg` and postgres.js; schema migrations included (`migrate()` or `schemaSql()`).
  - **Cards and votes:** feature requests and bug reports, one revocable vote per user, spaces to keep customers apart, similar-card suggestions while typing, caps that hold under parallel requests.
  - **Sharing and publishing:** the author decides whether a card may be shown to others; operators publish, hide, write team cards and merge duplicates.
  - **Trackers:** Exponential and GitHub Issues; cards are filed, vote weight goes to the tracker and stages come back.
  - **Updates and changelog:** followers see what moved; changelog from JSON, RSS or Atom, or the tracker.
  - **Browser:** a dependency-free client store, React hooks and the `<feedback-board>` web component (English built in, every text replaceable through `messages`).
  - **Bug context:** page, app version, browser and recent errors attached to bug reports, visible to operators only, removable by the user.
  - **CLI:** `npx feedback-board init` sets up Next.js with Prisma, `pg` or postgres.js; operator keys for triage from the terminal or an agent.
  - **Privacy:** no user ids or names to the tracker, `forgetUser` and `exportUser`, plain text only.
  
  Zero runtime dependencies. Node 22 or later. Still 0.x: minor versions may change the API, each change noted here.
