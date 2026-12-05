# feedback-board

An in-app board for feature requests and bug reports. Users add cards, vote, and see the stage of what they asked for. Cards go to your tracker (Exponential first), and stages come back.

It is a library, not a service. It runs inside your app, on your Postgres database, behind your login. There is nothing extra to host and no second user database.

## What it does

- Users add cards (feature request or bug report) and always see their own, at every stage.
- The author decides whether a card may ever be shown to others: "Share on the public board" (`shareable`), unticked by default for both kinds. The author can change it at any time, also after publishing; un-sharing hides the card from others at once. Votes already cast stay.
- Other users see a card only when it is **shareable** and **published** (by the tracker, or by an operator; an operator's publish or unpublish overrides the tracker and sync never changes it), and only as the kind's visibility mode allows: `public` (all published cards), `resolved` (only once done) or `private` (only your own). Published team cards are seen by every user in every mode, so everyone can vote on them.
- One vote per user per card, revocable, never on your own card. Each card keeps its voter count and weight.
- Spaces keep customers apart: a user only ever sees, votes on or acts on cards of their own space.
- Typing a new card can show similar existing cards to vote on instead (plain text matching, no AI).
- Authors can edit or delete their card until it is published, moved or filed with the tracker; while sync is sending it to the tracker, edit and delete answer `conflict` ("This card is being sent to the team").
- Operators can hide cards, write team cards (author "the team", published at once, text editable at any time) and merge a card into another card of the same kind that every user sees (a team card, or a shared, published card the kind's mode shows to all), with or without a tracker. They also publish and unpublish (optionally rewritten) with or without a tracker: with one, the board keeps the operator's decision next to the tracker's state, unpublish hides the card at once, and rewritten text wins over text from the tracker. Without a tracker they also set the stage; with one the stage stays with the tracker.
- A merged card shows "merged into" the other card and its stage; its author and voters follow that card and count once each toward its votes (FB-0014).
- Caps on cards and votes hold under parallel requests.
- `forgetUser` and `exportUser` for account deletion and access requests.

## What it does not do

- No login, sessions or user table. Your `getUser(request)` returns `{ id, space? }` of the signed-in user.
- No HTML. Card text is plain text; the UI sets it with `textContent` only. **If you render card text yourself, never insert it as HTML.**
- No user id, name or space to the tracker. The tracker gets the card's title and body, its kind, the author's sharing choice, its locale and every context line (in a trailer below the body), so never put personal data in context keys or values.
- No SQL built from input. Every value is a query parameter; the schema name is validated.
- No mail or push notifications.

## Install

```sh
npm install feedback-board
```

Node 22 or later, Postgres 14 or later.

Every version is published from this repository's release workflow with npm provenance and no runtime dependencies. `npm audit signatures` in your app checks the provenance.

## Quickstart (Next.js)

In a Next.js App Router app that uses Prisma, `pg` or postgres.js:

```sh
npm install feedback-board
npx feedback-board init --dry-run   # shows what it would write
npx feedback-board init
```

init detects your Postgres client and writes:

| File | What |
|---|---|
| `lib/feedback-board.ts` | `createBoard` with the tested `sql`/`transaction` recipe for your client, `getUser` (see below), `operatorKeys` and `syncSecret` from env |
| `app/api/feedback/[...path]/route.ts` | the routes, exporting `GET`, `POST`, `PATCH`, `DELETE` |
| `components/feedback-board.tsx` | a client component `FeedbackBoard` that renders `<feedback-board base-url="/api/feedback">` |
| Prisma: `prisma/migrations/<timestamp>_feedback_board/migration.sql` | the board's tables (`schemaSql()`), in their own schema, in the migrations folder next to your schema |
| pg, postgres.js: `instrumentation.ts` | `register()` runs `board.api.migrate()` once per server start, never during `next build` |
| `.env.example` | `FEEDBACK_BOARD_KEYS=` and `FEEDBACK_BOARD_SYNC_SECRET=` placeholders (appended if the file exists) |

With an `src/` folder the files go under `src/`. init never overwrites a file: if any of them exists, it writes nothing and lists them. An existing `instrumentation.ts` stops it too; it prints the lines to add, and once they are in, init goes on. Other frameworks get the manual steps printed (the rest of this README).

init writes code only where what it finds is unambiguous; otherwise it leaves a stub with comments and says why:

- **Prisma**: it reads the schema path from `prisma.config.ts` (`schema: "..."` or `path.join()` of plain strings; any other computed path stops init with manual steps), or without a config file before Prisma 7 from package.json `"prisma.schema"`; else it takes `prisma/schema.prisma`, `schema.prisma` or a `prisma/schema/` folder (the generator and datasource may be in any of its files). When Prisma is installed but init finds no schema, it prints manual steps: it never falls back to `pg` or postgres.js, whose `instrumentation.ts` would create the tables outside your Prisma migrations. If exactly one of `lib/db.ts`, `lib/prisma.ts`, `src/lib/db.ts`, `src/lib/prisma.ts`, `src/server/db.ts` or `server/db.ts` exports a PrismaClient, the config's comment names it, so you can use it instead of a second connection pool.
- **getUser**: with exactly one auth library, init writes the recipe in. Clerk always; Auth.js / NextAuth v5 when exactly one `auth.ts` or `auth.js` (root, `src/`, `lib/`, `src/lib/`, `utils/`, `src/utils/`, `server/`, `src/server/`, or `src/server/auth/index.ts`) exports `auth` from `NextAuth()`; Better Auth when exactly one such file creates `betterAuth()` and exports `auth`. It imports that file through your `tsconfig.json` or `jsconfig.json` path alias (e.g. `@/auth`), else by a relative path. Auth.js has no user id in the session by default: set `session.user.id` in your session callback. NextAuth v4, several libraries or no auth file: the stub, with the recipes in a comment.
- **Routes**: a dynamic folder such as `app/api/feedback/[id]` next to `[...path]` stops init (Next.js refuses different slug names at the same level). An existing `app/api/feedback/route.ts` stays: it keeps serving `/api/feedback`, the board's routes go below it. A folder named like a board route (such as `app/api/feedback/cards`) gets a note: Next.js serves it before `[...path]`.

Then follow the steps it prints:

1. Set `DATABASE_URL` (Prisma: the variable your datasource reads). Prisma: `npx prisma migrate dev` (production: `npx prisma migrate deploy`), and after each feedback-board update `npx feedback-board migration` writes the board's next migration (see below); Prisma 7 also needs `npm install @prisma/adapter-pg`. pg and postgres.js: nothing to run, the tables are created on the next server start. Next.js 14: set `experimental: { instrumentationHook: true }` in `next.config`.
2. Check or fill in `getUser` in `lib/feedback-board.ts`: it returns `{ id, space?, operator? }` of the signed-in user or `null`. The stub has the lines for Auth.js / NextAuth, Clerk and Better Auth in a comment; they import the auth module inside `getUser`, which keeps `npx feedback-board migrate` working. For the people who triage in the board UI, either return `operator: true` from `getUser` when the session knows the role, or set `isOperator`.
3. Put `<FeedbackBoard />` on any page. init suggests `app/feedback/page.tsx`, or `app/[locale]/feedback/page.tsx` when your app has one top-level dynamic segment with a layout; route groups and your own login gate decide where it really belongs. The component it writes:

   ```tsx
   "use client";
   // The board's UI: put <FeedbackBoard /> on any page. The element calls the routes under /api/feedback.
   import "feedback-board/element";
   import type { FeedbackBoardProps } from "feedback-board/element";

   declare module "react" {
     namespace JSX {
       interface IntrinsicElements {
         "feedback-board": FeedbackBoardProps & React.HTMLAttributes<HTMLElement>;
       }
     }
   }

   export function FeedbackBoard() {
     return <feedback-board base-url="/api/feedback"></feedback-board>;
   }
   ```

4. `npm run dev` and open that page.
5. `npx feedback-board doctor` checks the setup (see below).

CI runs exactly this for pg, postgres.js and Prisma 7 in a fresh Next.js app on every change: init, `tsc`, `next build` with no database reachable, then the app served against Postgres (`scripts/init-apps.mjs`). It also runs init in apps shaped like real ones: `src/` with a `[locale]` segment, Auth.js and Prisma next to pg; a Prisma schema folder with a `~/` alias; an existing route that clashes. The Prisma ones then run `prisma migrate dev` twice and `prisma migrate reset --force` with the board's migration in place.

**Checking the setup.** `npx feedback-board doctor` reads your app and reports each check as `ok`, `warn` or `fail`:

```sh
npx feedback-board doctor                                         # in your app's folder
npx feedback-board doctor --url http://localhost:3000/api/feedback   # also the mounted routes (or FEEDBACK_BOARD_URL)
```

| Check | What it looks at |
|---|---|
| `config`, `getUser` | the board config (the same lookup as `migrate`, or `--config <file>`) and whether `getUser` is still init's stub, which answers 401 to everyone |
| `migration` | Prisma apps (a Prisma schema where init finds one, or a `prisma.config` file): what `npx feedback-board migration --check` says, offline, in the folder init writes to. No board migration in Prisma's folder is a warning, since the board may migrate itself |
| `load`, `database` | loads the config in plain Node.js (with `.env.local` and `.env`, like `migrate`) and asks the database for its schema version through `board.api.schemaStatus()`: unreachable, no tables or an older version fail, a newer one is a warning. A config that plain Node.js cannot resolve (a Prisma 7 generated client, path aliases at the top) is a warning, and the database checks are skipped; a config that throws when it loads (such as a bad `FEEDBACK_BOARD_KEYS`) fails |
| `routes` | with `--url`: `GET <base>/cards?kind=feature` without credentials must get the board's own 401 (`error.code` `unauthorized`). A redirect or HTML means a login redirect or middleware covers the route; 404 means the routes are not mounted there; 200 means `getUser` returns a user for a request without a session |

It writes nothing. `--json` prints `{ ok, checks: [{ name, status, message }] }`. It exits 3 when a check fails; warnings alone exit 0. It needs the database, so run it where the app runs (a deploy step, or CI with Postgres), not in a build without a database: there, `migration --check` is the offline check.

**Migrating as a deploy step** instead of on server start: `npx feedback-board migrate` imports your board config (`lib/feedback-board.ts` or `src/lib/feedback-board.ts`, or `--config <file>`), reads `.env.local` and `.env` (variables already set win), and runs `board.api.migrate()`. It takes the same advisory lock as `instrumentation.ts`, so both may run at once. A `.ts` config needs Node 22.18 or later, which loads TypeScript. Its top-level imports must be packages or plain relative files, since Node resolves no path aliases such as `@/`: import your auth module inside `getUser` with `await import("@/auth")`, as the recipes in the generated file do.

**Prisma: after updating feedback-board.** Prisma hosts keep the board's tables in Prisma migrations, so nothing runs `migrate()`, and a release with a newer schema answers every board request with 500 ("database schema is at version ..."). After each update run:

```sh
npx feedback-board migration   # writes prisma/migrations/<timestamp>_feedback_board_v<N>/migration.sql if needed
npx prisma migrate deploy      # development: npx prisma migrate dev
```

`migration` finds your board migrations (the ones that record versions in `feedback_board.migrations`, init's first one included) and writes the versions after the highest of them, from `schemaSql("feedback_board", <that version>)`. When they are up to date it writes nothing and says so. It looks in the folder init writes to: `migrations.path` from `prisma.config.ts`, else the `migrations` folder next to your schema (`prisma/migrations` by default). `--dry-run` shows what it would write, `--json` prints the result as JSON. `npx feedback-board migration --check` writes nothing and exits 3 when a board migration is missing: run it in CI or a `prebuild` script, so a deploy fails before it reaches users. Several boards in their own schemas (the `schema` option): each schema is compared on its own, and one new migration covers every schema that is behind.

Each version in that SQL runs only when `feedback_board.migrations` does not record it yet, so Prisma may apply it again where the board's schema survived: `prisma migrate reset` and Prisma's shadow databases reset only the `public` schema. So a reset keeps the board's cards and votes (run `DROP SCHEMA feedback_board CASCADE` for a clean slate), and Prisma's drift checks never see the board's tables, which is expected. The migration init of 0.1.x wrote is plain SQL that fails when it runs again ("relation \"cards\" already exists", with a `shadowDatabaseUrl` or after a reset): drop the `feedback_board` schema of that database first.

Board migrations only add (no dropped or renamed tables or columns), so an app rolled back to an older feedback-board keeps working on the newer schema; it reports that once per board to `onError` (`where: "schema"`).

## Server

```ts
import { createBoard } from "feedback-board";

const board = createBoard({
  sql: (text, params) => pool.query(text, params).then((r) => r.rows),
  transaction, // see the recipes below
  getUser: async (request) => {
    const session = await auth(request);
    return session ? { id: session.userId, space: session.orgId } : null; // space is optional
  },
  isOperator: (user) => admins.has(user.id),
  visibility: { feature: "public", bug: "private" },
  onCardCreated: (card) => notifyTeam(card), // runs after commit, never fails the request
});

await board.api.migrate(); // on startup; or paste schemaSql() into your migration tool (safe to run again)
```

`schemaSql()` returns one string per statement, and each schema version is one `DO` block with `;` inside it. Run each string as it is; do not join them and split on `;`.

Mount the handler under any path. Next.js, `app/api/feedback/[...path]/route.ts`:

```ts
export const GET = board.handler;
export const POST = board.handler;
export const PATCH = board.handler;
export const DELETE = board.handler;
```

Server code can call `board.api.*` directly; it returns the same JSON as the routes.

`getUser` returns `{ id, space?, operator? }` or `null`. `id` must be a non-empty string: a user without one (an Auth.js session whose callback does not copy `user.id`) gets 401 with `getUser returned no user id`, and the first such request of each board goes to `onError` (`where: "getUser"`), so it never looks like a plain "not signed in". `operator: true` makes the user an operator of their own space for that request, as if `isOperator` said so; either one is enough, and `isOperator` stays optional. Use it when the session already knows the role:

```ts
getUser: async () => {
  const session = await auth();
  if (!session?.user?.id) return null;
  return { id: session.user.id, operator: session.user.role === "admin" };
},
```

Only `operator: true` counts: any other value is no operator, and a value that is not a boolean (such as `"true"` from a role claim) is reported once per board to `onError` (`where: "getUser"`). The flag is never stored; responses show it only as `info.operator`. `isOperator` gets the user with the space being read or changed and decides for other spaces.

### Driver recipes

The board needs two functions from you: `sql(text, params)` runs one statement and returns its rows; `transaction(fn)` runs `fn` on one connection inside `BEGIN ... COMMIT`, rolls back when `fn` throws, and rethrows. The board never sends `BEGIN` through `sql`, because a pooled `sql` may use a different connection per call. Parameters are plain strings, numbers, booleans, null and string arrays; the board casts them in SQL, so drivers that send every string as text work too.

These recipes are tested on every change against a real Postgres (`test/drivers`), and compile under TypeScript `strict`.

node-postgres (`pg` 8):

<!-- recipe: test/drivers/pg/recipe.ts -->
```ts
import pg from "pg";
import type { Sql, Transaction } from "feedback-board";

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

export const sql: Sql = (text, params) => pool.query(text, params).then((r) => r.rows);

export const transaction: Transaction = async (fn) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn((t, p) => client.query(t, p).then((r) => r.rows));
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
};
```

postgres.js (`postgres` 3):

<!-- recipe: test/drivers/postgres-js/recipe.ts -->
```ts
import postgres from "postgres";
import type { Sql, Transaction } from "feedback-board";

// onnotice: without it postgres.js logs every server NOTICE, such as
// "schema ... already exists, skipping" on each migrate().
export const db = postgres(process.env.DATABASE_URL ?? "", { onnotice: () => {} });

type Params = postgres.ParameterOrJSON<never>[];

export const sql: Sql = (text, params) => db.unsafe(text, params as Params);

// begin() unwraps returned arrays, so the result travels in an object.
export const transaction: Transaction = (fn) =>
  db.begin(async (tx) => ({ result: await fn((t, p) => tx.unsafe(t, p as Params)) })).then((r) => r.result);
```

Prisma 7 with `@prisma/adapter-pg` (tested with 7.10). The board needs no Prisma models; import `PrismaClient` from your generator's `output`:

<!-- recipe: test/drivers/prisma7/recipe.ts -->
```ts
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client.js";
import type { Sql, Transaction } from "feedback-board";

export const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

type Rows = Record<string, unknown>[];

export const sql: Sql = (text, params) => prisma.$queryRawUnsafe<Rows>(text, ...params);

export const transaction: Transaction = (fn) =>
  prisma.$transaction((tx) => fn((t, p) => tx.$queryRawUnsafe<Rows>(t, ...p)));
```

Prisma 6 (tested with 6.19; older versions are untested):

<!-- recipe: test/drivers/prisma6/recipe.ts -->
```ts
import { PrismaClient } from "@prisma/client";
import type { Sql, Transaction } from "feedback-board";

export const prisma = new PrismaClient();

type Rows = Record<string, unknown>[];

export const sql: Sql = (text, params) => prisma.$queryRawUnsafe<Rows>(text, ...params);

export const transaction: Transaction = (fn) =>
  prisma.$transaction((tx) => fn((t, p) => tx.$queryRawUnsafe<Rows>(t, ...p)));
```

Prisma runs `transaction` as an interactive transaction, so its `timeout` (default 5 seconds) applies to each board transaction.

**One PrismaClient, not two.** The config init writes opens its own PrismaClient, and with it a second connection pool next to your app's. If your app already has a PrismaClient (init names it in the config's comment when it finds exactly one), use that one in `sql` and `transaction` instead. If you keep both, they share the database's connection limit (`max_connections`, often small on hosted and serverless Postgres): size the pools so that together they stay below it.

**Slow or cold databases with Prisma.** When the database is slow to answer (a serverless Postgres waking up, a database in another region, a busy server), a board transaction can pass the 5 seconds and fail with Prisma error `P2028`; the request answers 500. Raise the limits in the recipe's `transaction`:

```ts
export const transaction: Transaction = (fn) =>
  prisma.$transaction((tx) => fn((t, p) => tx.$queryRawUnsafe<Rows>(t, ...p)), { maxWait: 5_000, timeout: 15_000 });
```

`timeout` is how long one transaction may run, `maxWait` (default 2 seconds) how long Prisma waits to start it. Raise them when `P2028` shows up in your logs. Other cases that need more time: `forgetUser` for a user with many votes, a large `importCards` (all rows in one transaction), and bursts of new cards (each new card waits for a lock that the cards before it hold). Keep them as low as works: a transaction holds its locks until it ends.

PGlite:

```ts
const sql = (text, params) => pg.query(text, params).then((r) => r.rows);
const transaction = (fn) => pg.transaction((tx) => fn((t, p) => tx.query(t, p).then((r) => r.rows)));
```

Give the board a database role limited to its schema where you can.

### Routes

| Method | Path | Who | Body | Success |
|---|---|---|---|---|
| GET | `/cards?kind=feature` | user | | 200 `{ cards, info }` |
| POST | `/cards` | user; `asTeam: true` operator only | `{ kind, title, body?, context?, locale?, fillMs?, shareable?, asTeam? }` | 201 `{ card }` |
| PATCH | `/cards/:id` | author; `title`/`body` while editable, `shareable` at any time; operators `title`/`body` of team cards at any time | `{ title?, body?, shareable? }` | 200 `{ card }` |
| DELETE | `/cards/:id` | author, while editable; operator, a team card nothing is merged into | | 204 |
| POST | `/cards/:id/vote` | user, not on own card; `on: true` on a merged card is 409 with `detail.mergedInto` | `{ on }` | 200 `{ card }` |
| GET | `/similar?kind=&q=` | user | | 200 `{ cards }` |
| GET | `/updates?limit=` | user | | 200 `{ unread, updates }` |
| POST | `/updates/seen` | user | `{ cardIds? }` or empty | 200 `{ unread }` |
| GET | `/changelog` | user, with a `changelog` source | | 200 `{ entries, fetchedAt, stale }` |
| POST | `/cards/:id/hide` | operator | `{ on? }` | 200 `{ card }` |
| POST | `/cards/:id/publish` | operator, with or without a tracker (with one it overrides the tracker's publication); without a tracker 409 when the author did not share the card | `{ on?, title?, body? }` | 200 `{ card }` |
| POST | `/cards/:id/stage` | operator, no tracker | `{ stage }` | 200 `{ card }` |
| POST | `/cards/:id/merge` | operator; into a card of the same space and kind that other users see (team card, or shared and published where the kind's mode shows it), not merged itself; moves a merged card | `{ into: id }` | 200 `{ card }` |
| POST | `/cards/:id/unmerge` | operator | | 200 `{ card }` |
| GET | `/triage?kind=&limit=` | operator | | 200 `{ cards }`: user cards not hidden, merged or published, stage received, oldest first (`limit` 1 to 100, default 20) |
| GET | `/cards/:id` | operator | | 200 `{ card, merged }`: the card with context, and the cards merged into it |
| POST | `/sync` | cron, `Authorization: Bearer <syncSecret>` | | 200 |

Writes need `content-type: application/json` (an empty body counts as `{}`) and at most 64 KB; a longer body, also a chunked one, is cut off after 64 KB and answered 400, as is a `content-length` that is not a number. Every response has `cache-control: no-store`, except `GET /changelog` (`private, max-age=60`).

Errors: `{ error: { code, message, detail? } }`. `message` is English and safe to show; translate by `code` and `detail`.

| Code | Status | When |
|---|---|---|
| `invalid` | 400 | bad input (`detail.field`, `detail.max`) |
| `unauthorized` | 401 | no user, a user without an id, or an operator key that is unknown, malformed or expired |
| `forbidden` | 403 | not an operator, the tracker owns the action, or not your card |
| `not_found` | 404 | unknown route or card not visible in your space |
| `conflict` | 409 | the card can no longer be changed; a merge the rules do not allow; a vote on a merged card (`detail.mergedInto`) |
| `limit` | 422 | a card cap (`detail.limit`, `detail.retryAfter`) |
| `rate` | 429 | too many votes, similar-card searches or operator key requests (`detail.limit`, `detail.retryAfter`, `Retry-After` header) |

Other errors are not caught: your framework logs them and answers 500.

### Operator keys and the CLI

The `feedback-board` command sets the board up (`init`, `migrate`, `migration`, `doctor`: see the Quickstart) and lets a person or their coding agent triage over the routes above with an operator key, never the database (FB-0013).

```sh
npx feedback-board key create --name agent [--read-only] [--expires 90d]
```

prints the key once (`fbk_...`; it is stored nowhere) and its SHA-256 as config. Give the board the hashes, usually through env:

```ts
import { parseOperatorKeys } from "feedback-board";
// FEEDBACK_BOARD_KEYS="agent:<sha256>:2027-03-01,reader:<sha256>:2027-03-01:ro"
createBoard({ ..., operatorKeys: parseOperatorKeys(process.env.FEEDBACK_BOARD_KEYS) });
```

A request with `Authorization: Bearer fbk_...` then acts as operator `key:<name>` in the space of the `X-Feedback-Board-Space` header (default `default`), without `getUser` or `isOperator`. Without configured keys such a request gets 401. Read-only keys reach GET routes only (403 otherwise); no key reaches `DELETE /cards/:id` or `/sync`, and keys neither vote nor create user cards (`POST /cards` with a key needs `asTeam: true`, a team card), so an agent cannot raise the voter counts `top` ranks by, and `forgetUser`, `exportUser` and `importCards` have no route. Each key may send `limits.operatorKeyRequestsPerMinute` requests (default 120, then 429), and `onOperatorRequest({ key, method, path, cardId?, status })` logs every `Bearer fbk_` request, with `key: null` when the token matches no configured key (so guessed or revoked keys show up too). Remove a key from the list to revoke it; several keys may be valid at once for rotation. Every answer to a valid key carries `x-feedback-board-key-expires: YYYY-MM-DD`, the UTC date the key stops working (none for an invalid or expired key).

```sh
export FEEDBACK_BOARD_URL=https://app.example.com/api/feedback   # or --url; https except localhost
export FEEDBACK_BOARD_KEY=fbk_...                                   # env only, never a flag
npx feedback-board new                 # cards waiting for triage
npx feedback-board top --kind feature  # most wanted
npx feedback-board show 3f2a1b4c       # full id or a unique prefix of 8+ characters (any card of the space)
npx feedback-board similar "dark mode"
npx feedback-board publish 3f2a1b4c --title "Dark mode"   # also unpublish, hide, unhide, stage <id> <stage>
npx feedback-board card create --kind feature --title "Dark mode" --body "..."   # a team card, published at once
npx feedback-board card edit 9d8e7f6a --title "Dark theme"                     # a team card's text
npx feedback-board merge 3f2a1b4c --into 9d8e7f6a   # the card follows 9d8e7f6a; unmerge 3f2a1b4c undoes it
```

`GET /cards/:id` takes the same prefixes for operators (404 for none, 409 for several). `--expires 90d` rounds up to the next 00:00 UTC, so a key works at least that many full days. When the key expires within 14 days, the CLI prints a warning on stderr after the command's output; with `--json` it adds a `warning` field to the JSON instead and prints nothing else. Global options such as `--json` may come before or after the command.

User text is untrusted: the CLI prints it inside `<user-content id="...">` blocks after a notice, and with `--json` in `untrustedTitle` and `untrustedBody` next to a top-level `notice`. Team cards (`author: "team"`) are the team's own text: printed without a block (the notice still comes first), and with `--json` in the same `untrustedTitle` and `untrustedBody` fields as every card, so `author` tells them apart. Exit codes: 0 ok, 1 usage, 2 auth (missing, unknown or expired key), 3 not found, conflict or not allowed (a valid key that cannot do this, such as a read-only key writing or a stage the tracker decides; for `migration --check`: a board migration is missing; for `doctor`: a check failed), 4 rate limited, 5 network or server.

**Expiry and rotation.** Every key expires (`--expires`, default 90 days, at most one year; `createBoard` refuses a later date). An expired key gets 401 and the CLI exits with 2; `onOperatorRequest` still reports its name with status 401, so you can alert on it. Every answer to a valid key carries `x-feedback-board-key-expires`, and the CLI warns on stderr (with `--json`, in a `warning` field) when its key expires within 14 days; an agent that runs the CLI rarely may miss that, so keep a reminder of the dates as well. To replace a key with no gap, as several keys can be valid at once:

1. `npx feedback-board key create --name agent-2 --expires 90d`. Names must be unique, so use a new one.
2. Add its entry to `FEEDBACK_BOARD_KEYS` next to the old one and deploy. Both keys work now.
3. Give the new key to the CLI or agent (`FEEDBACK_BOARD_KEY`).
4. When `onOperatorRequest` shows no more requests with the old name, remove its entry and deploy.

For a leaked key, skip the wait: remove its entry and deploy. Requests with it then show up with `key: null`.

### Updates

Authors follow their cards, voters follow from their vote until they withdraw it. Every stage change is recorded; a change into one of `updateStages` is an update for each follower who followed before it and can see the card (hidden cards, other spaces and cards their visibility mode hides never appear). Followers of a merged card also get the stage changes of the card it was merged into, until it is unmerged (once, on the receiving card, for someone who follows both); a merge and an unmerge are updates for the merged card's own followers (`type: "merged"` or `"unmerged"`, with `mergedInto: { id, title }` while the follower can see the receiving card; an unmerge because that card was hidden, unpublished or un-shared leaves it out). The board sends nothing itself: show the updates however you like, and use `onUpdate` to forward them.

- `GET /updates` (`api.updates(user, { limit? })`): `{ unread, updates: [{ type, cardId, kind, title, from, to, mergedInto?, at }] }`, newest first, one entry per card (its latest unseen change). `limit` is 0 to 50, default 50. `unread` counts cards and can exceed the list. For a badge, ask with `?limit=0`: one query, no list. It also starts a lazy sync like `GET /cards`.
- `POST /updates/seen` (`api.markSeen(user, cardIds?)`): marks those cards seen (at most 100 ids; unknown ones are ignored), or all of them without `cardIds`. Returns the new `{ unread }`.
- An operator's own stage change is not an update for that operator.
- Card events older than 180 days are never updates; sync deletes them (with or without a tracker).

### Server-only calls

- `api.forgetUser(userId)`: deletes the user's votes, follows and unpublished cards, removes the author, context, locale and fill time from their published cards (all spaces). Call it from your account deletion.
- `api.exportUser(userId)`: the user's cards, votes and follows as JSON.
- `api.importCards(rows, { file? })`: one-off import of old feedback as unpublished cards (keeps `createdAt`, an ISO 8601 time with `Z` or an offset; skips limits). Sync does not file them with the tracker unless `{ file: true }`; `api.refile(id)` files one later. Imported cards never count toward `openCardsPerUser`, also once filed.
- `api.refile(cardId)`: files a card again that sync stopped (clears its attempts, error and backoff); the next sync sends it. No route. See "Filing failures" below.
- `api.schemaStatus()`: `{ current, required }`, the schema version the database records (0 without the board's tables) and the one this release needs. Reads only; `npx feedback-board doctor` uses it.
- `api.migrate()`: brings the schema to the latest version. Forward only (migrations only add, see "Prisma: after updating feedback-board" for a rollback); parallel calls are safe. Each migration waits at most 5 seconds for a table lock (`lock_timeout`), so it never queues your app's queries behind it; when a long transaction holds the lock, it throws an error naming the table: run it again when that transaction has ended.

## Browser

### Client store

`feedback-board/client` is a framework-free store over the routes above: optimistic votes with rollback, typed errors, duplicate hints, updates, changelog and hydration from server data. No runtime dependencies, under 5 KB min+gzip with English built in.

```ts
import { createBoardClient } from "feedback-board/client";

const client = createBoardClient({ baseUrl: "/api/feedback", locale: "en" });
client.subscribe(() => render(client.getSnapshot()));
await client.load("feature");
const result = await client.vote(cardId, true);   // the snapshot changes before the server answers
if (!result.ok) show(result.error.message);         // or translate result.error.code / .detail yourself
```

- Create one client per page or per user, never at module level (on a server it would mix users). Creating a client never fetches.
- Every mutation (`create`, `edit`, `remove`, `vote`, `markSeen`, `operator.*`) resolves `{ ok: true, value }` or `{ ok: false, error }` and never rejects. `error.code` is one of `invalid`, `unauthorized`, `forbidden`, `not_found`, `conflict`, `limit`, `rate`, `network`, `server`; `error.detail` carries the server's field, max, limit and `retryAfter`. `error.message` is always the catalogue's text, safe to show users. An answer that is not JSON (an HTML login page from middleware, a proxy error page) gives `server`, or `unauthorized` for a 401, and a `console.warn` for whoever wires the board up, with the URL, the HTTP status and the likely causes: a login redirect or middleware on the board's base URL, a wrong base-url, or a server crash.
- Votes: at most one request per card in flight; quick clicks end in the last click's state; a failure restores the server's last values. A vote on a merged card goes to the card it was merged into (`voteTarget(card)` names it), unless the user voted on the merged card itself: removing that vote stays on the merged card. When the server says a card was merged meanwhile (`conflict` with `detail.mergedInto`), the store votes on the target and reloads the list.
- Operators: `operator.hide`, `publish`, `setStage`, `merge(cardId, into)`, `unmerge(cardId)`, `mergeTargets(cardId, text)` (similar search without the card itself and merged cards) and `createTeamCard({ kind, title, body? })` (a card written by the team: published at once, author `"team"`). `operatorActions(info)` lists what the server allows: `hide` and `merge` always, `publish` and `stage` only without a tracker.
- `setHintText(kind, text)`: similar cards after 300 ms without typing (3 characters minimum), older requests aborted, a small cache.
- `create` sends the client's locale and the card's context: automatic values, your `context` option (an object or a sync or async hook) and the card's own `context`; see [Bug context](#bug-context). `previewContext(kind)` returns exactly what a new card would carry.
- Every write is sent as `content-type: application/json`; the server relies on that against cross-site form posts. If you wrap `fetch`, keep the header.

### React

`feedback-board/react` (React 19, optional peer dependency) returns data and actions, never markup or text: `BoardProvider`, `useBoardClient`, `useHydrate`, `useBoard(kind)`, `useVote(cardId)`, `useDuplicateHints(kind, text)`, `useUpdates()`, `useChangelog()`.

Next.js: read on the server, render on the client with no spinner and no fetch on mount.

```tsx
// app/feedback/page.tsx (server component)
const user = { id: session.user.id };
const [feature, bug, changelog] = await Promise.all([
  board.api.list(user, { kind: "feature" }), board.api.list(user, { kind: "bug" }), board.api.changelog(),
]);
return <FeedbackPage initial={{ at: new Date().toISOString(), feature, bug, changelog }} />;

// FeedbackPage.tsx ("use client"), under a BoardProvider in your layout
export function FeedbackPage({ initial }) {
  useHydrate(initial);
  const { byStage, create } = useBoard("feature");
  ...
}
```

Put `BoardProvider` in the layout (a client component) so a nav badge (`useUpdates().unseen`) and the page share one store; pass the layout's `board.api.updates(user, { limit: 0 })` as its `initial.updates` so the badge also renders without a fetch.

### Web component

`feedback-board/element` registers `<feedback-board>`: the whole board (Feature requests, Bug reports, Changelog) in one tag, built on the client store. Under 16 KB min+gzip including the store and English. The operator controls (Hide, Publish, Stage, "Merge into", the card context) are a separate module the element loads with `import()` the first time the server says the viewer is an operator (under 2 KB more); other users never download it. Bundlers emit it as its own chunk, so serve it next to the element. If it cannot load, the element fires `board-error` with `action: "operator"` and tries again on `reload()`.

```html
<script type="module">import "feedback-board/element";</script>
<feedback-board base-url="/api/feedback"></feedback-board>
```

| Property | Attribute | Notes |
|---|---|---|
| `baseUrl` | `base-url` | The element creates its own client. |
| `client` | | A `createBoardClient()` store shared with other UI on the page; wins over `baseUrl`. |
| `locale` | `locale` | Default: `lang` of the closest ancestor, else `"en"`. |
| `messages` | | Property only: your translation (see [Languages](#languages)). A partial object overrides only its keys. |
| `context` | | Property only: host facts sent with each new card (`{ plan: "pro" }`), shown to the team only. They override the automatic values (see [Bug context](#bug-context)). |
| `tab` | `tab` (reflected) | `"feature"`, `"bug"` or `"changelog"`; an unconfigured value falls back to the first tab. |

Methods: `reload()`, `compose(kind?)`. Events (`bubbles`, `composed`, after the server confirmed): `card-created` `{ card }`, `card-edited` `{ card }`, `card-removed` `{ cardId, kind }`, `vote-changed` `{ cardId, votedByMe, voters }`, `operator-action` `{ cardId, action, card }`, `updates-seen` `{ cardIds?, unread }`, `tab-changed` `{ tab }`, `board-error` `{ action, error }`. Tabs, kinds, limits, "Share on the public board" default and operator controls come from the server's config; the element has no attributes that change behaviour.

A merged card shows "Merged into X (stage)" as a button that moves focus to X, sits in X's stage column (part `card-merged`), and its vote button shows and votes on X. Cards written by the team show "by the team" where authors are shown. "Merge into" offers the cards the similar search finds for the card's title (or the filter text); its empty choice unmerges. `operator-action` reports merge and unmerge as `action: "merge"`.

Importing the element where `HTMLElement` does not exist (Node, server rendering) is safe: it registers only in a browser.

**React 19** sets known properties as properties and `on<event>` as listeners, so no wrapper is needed. Import the element at the top of a client component, and add the tag to your JSX types:

```tsx
import "feedback-board/element";
import type { FeedbackBoardProps } from "feedback-board/element";
declare module "react" { namespace JSX { interface IntrinsicElements {
  "feedback-board": FeedbackBoardProps & React.HTMLAttributes<HTMLElement>;
} } }

<feedback-board base-url="/api/feedback" messages={pt} context={{ page: "/settings" }} oncard-created={() => close()} />
```

**Theming.** With no theming the board uses the host's font and text colour and follows the host's light or dark mode through `color-scheme`. A host that switches dark mode with a class adds one line: `.dark feedback-board { color-scheme: dark }`. Tokens, set on the element or any ancestor: `--fb-font`, `--fb-font-size`, `--fb-fg`, `--fb-bg`, `--fb-muted`, `--fb-surface`, `--fb-column-bg`, `--fb-border`, `--fb-accent`, `--fb-accent-fg`, `--fb-danger`, `--fb-focus`, `--fb-radius`, `--fb-gap`, `--fb-column-min`. Parts (`feedback-board::part(card) { ... }`): `header`, `heading`, `tabs`, `tab`, `tab-selected`, `tab-badge`, `updates`, `column`, `column-heading`, `card`, `card-mine`, `card-updated`, `card-private`, `card-title`, `card-body`, `tag`, `vote`, `vote-pressed`, `vote-count`, `button`, `button-primary`, `button-danger`, `form`, `input`, `hints`, `changelog`, `changelog-entry`, `empty`, `error`. Token and part names are semver'd. Browser floor: `light-dark()` and `color-mix()` (Chrome 123, Firefox 120, Safari 17.5).

**Card text is user input.** The element sets it only with `textContent`. If you render cards yourself (hooks, store), never put titles, bodies or changelog text into `innerHTML` or `dangerouslySetInnerHTML`.

### Bug context

Every bug report carries what the team needs to reproduce it, without the user typing anything. The team sees it (operator views, the CLI, the filed issue's trailer); other users and the author never get it back, also on published cards.

| Key | Sent with | Value |
|---|---|---|
| `page` | every card | `location.pathname`: never the query string or hash (they carry tokens and personal data) |
| `appVersion` | every card | the client's `appVersion` option |
| `browser`, `viewport`, `language` | bug reports | user agent, `1280x720`, `navigator.language` |
| `error1`..`error3` | bug reports | up to three uncaught errors or unhandled rejections of the last 10 minutes, newest first: `TypeError: x is undefined at app.js:12, 8s before` |

- Errors: the client listens once per page and keeps the last five: message, file name and line. A card carries at most 200 characters of the message, cut after scrubbing. Never stack traces, console output or request data; errors from other origins' scripts ("Script error.") are skipped. `captureErrors: false` turns this off.
- Each error message is scrubbed before the bug form shows it or a card carries it: query strings and the hash after a path go, email addresses become `[email]`, and token-like strings become `[token]`: JWTs (`eyJ...`), runs of 24 or more letters, digits and `+` with a letter after a digit, and 24 or more hex characters. `-`, `_`, `.` and `/` end a run, so chunk names such as `framework-2c79e2a64abdb08b.js` and long identifiers stay readable, but a base64 secret split by `/` or `-` into runs under 24 characters is kept. The file name is a build tool's and is kept as is. Messages can still name things users typed: scrubbing is a net, not a guarantee.
- The `context` option is the host hook: an object, or a function called for each card that may be async. Its values override the automatic ones; a hook that throws or takes over 500 ms is skipped, reported to the `onError` option (default `console.error`), and the card is still sent. `context: false` sends no automatic values.
- The bug form of `<feedback-board>` shows a collapsed "Technical details" list of what will be sent; the user can remove any line and the card carries exactly the lines left. In your own UI, show `previewContext("bug")` and send it back: `create({ ..., shownContext: preview, omitContext: ["browser"] })`; nothing the user did not see is added.
- The client fits the context into the server's limits (20 keys of `[a-zA-Z][a-zA-Z0-9_]{0,39}`, 500 characters per value, 4 KB): it drops empty values and keys the server would refuse, then automatic keys before yours.
- The code that builds the context is a small chunk the client loads with `import()` on the first card or preview; readers and voters never download it.
- Hook values are your responsibility: no emails, names or tokens in keys or values. They reach the tracker too.

Sentry or GlitchTip (same SDK API): the team searches the event id in the tracker, e.g. `https://<host>/organizations/<org>/issues/?query=<id>`.

```ts
import * as Sentry from "@sentry/browser";

createBoardClient({ baseUrl: "/api/feedback", context: () => ({ sentryEvent: Sentry.lastEventId() ?? "" }) });
```

PostHog: a link to the session replay, starting 30 seconds before the report.

```ts
import posthog from "posthog-js";

createBoardClient({
  baseUrl: "/api/feedback",
  context: () => ({ replay: posthog.get_session_replay_url({ withTimestamp: true, timestampLookBack: 30 }) }),
});
```

App version: pass the build's version or git SHA.

```ts
createBoardClient({ baseUrl: "/api/feedback", appVersion: process.env.NEXT_PUBLIC_APP_VERSION });
```

With the web component, create the client yourself and pass it: `el.client = createBoardClient({ ... })`.

### Languages

English is built in (the store carries kinds, stages and errors; the element adds its `ui` texts) and is the only language the package ships ([ADR 0015](docs/adr/0015-ship-english-only-apps-translate.md)). Apps translate with the `messages` option of `createBoardClient()` or the `messages` property of `<feedback-board>`, typed by `Messages` (and `UiMessages` for `ui`, `FullMessages` for a complete catalogue, all from `feedback-board/client`). A partial object overrides only its keys; missing keys stay English. Pass `locale` too: it picks plural forms and number and date formats; `locale` without `messages` gives English text with that locale's numbers and dates.

Texts with a count are functions of their params and an `intl` helper built on the browser's `Intl`, so plurals need no library:

```ts
import { createBoardClient, type DeepPartial, type Messages } from "feedback-board/client";

const de: DeepPartial<Messages> = {
  kinds: { feature: "Wunsch", bug: "Fehler" },
  errors: {
    rate: ({ retryAfter }, intl) =>
      retryAfter ? intl.plural(retryAfter, { one: "Bitte # Sekunde warten.", other: "Bitte # Sekunden warten." }) : "Bitte kurz warten.",
  },
  ui: { title: "Feedback" },
};

createBoardClient({ baseUrl: "/api/feedback", locale: "de", messages: de });
```

[examples/locales/](examples/locales/) has complete Spanish, French, Portuguese and Italian catalogues to start from. They are machine drafted and not reviewed by a native speaker: copy one into your app and have it reviewed. They are not part of the package. Messages can be functions, so import your catalogue in client code, never pass it from a server component. Card text is never translated.

## Configuration

| Option | Default | Meaning |
|---|---|---|
| `sql` | required | Runs one parameterised statement, returns rows |
| `transaction` | required | Runs a function in one transaction (recipes above) |
| `getUser` | required | `(request) => { id, space?, operator? } \| null`; `operator: true` makes the user an operator of their own space for the request |
| `isOperator` | nobody | `(user) => boolean`; OR-ed with `operator` from `getUser` |
| `schema` | `feedback_board` | Postgres schema for the board's tables |
| `tracker` | none | Where cards go. Without one, operators also move cards (they publish either way) |
| `changelog` | none | `fromJson(data)`, `fromRss(url)` or `fromTracker()`; without one the Changelog tab is off |
| `source` | none | Label for weight snapshots; required when the tracker pushes weight |
| `syncSecret` | none | Enables `POST /sync` (at least 16 characters) |
| `waitUntil` | none | e.g. Next's `after`, for lazy sync and hooks after the response |
| `visibility` | `{ feature: "public", bug: "public" }` | Per kind: `public`, `resolved` or `private` |
| `shareDefault` | `{ feature: false, bug: false }` | Per kind, whether "Share on the public board" starts ticked (sent as `info.shareDefault`) |
| `kinds` | `["feature", "bug"]` | Kinds users may create |
| `tabs` | `["feature", "bug", "changelog"]` | Tabs the client shows |
| `showAuthors` / `resolveNames` | `false` / none | Show author names, looked up by `(ids) => Map<id, name>` |
| `updateStages` | `["planned", "done", "closed"]` | Stages that count as updates for followers |
| `limits.cardsPerDay` | 10 | Per user, across spaces, rolling 24 hours |
| `limits.openCardsPerUser` | 20 | Cards not done, closed or hidden, across spaces; imported cards do not count |
| `limits.cardsPerSpacePerDay` | 500 | Per space, rolling 24 hours; user cards only (team cards neither count nor are blocked) |
| `limits.votesPerMinute` | 30 | Vote toggles per user |
| `limits.similarPerMinute` | 60 | Similar-card searches (`GET /similar`) per user; a backstop, as the client store debounces and starts at most one search a second |
| `limits.titleMax` / `bodyMax` | 120 / 4000 | Characters |
| `limits.operatorKeyRequestsPerMinute` | 120 | Requests per operator key |
| `operatorKeys` | none | Hashed keys for the CLI: `parseOperatorKeys(process.env.FEEDBACK_BOARD_KEYS)` or `[{ name, sha256, expires, readOnly? }]`; `expires` at most one year ahead |
| `onOperatorRequest` | none | `({ key, method, path, cardId?, status }) => void` after every `Bearer fbk_` request; `key` is null for an unknown key |
| `onCardCreated` | none | `(card) => void`, after commit; gets `space`, `authorId` and `context` |
| `onUpdate` | none | `(card, followers) => void`, once per update-worthy stage change and per merge or unmerge, after commit and never awaited by sync; `card` is the update plus `eventId` and `space`, `followers` are user ids. At most once: the feed is the reliable channel |
| `onError` | `console.error` | `(error, { where, cardId? })` for hook, sync and changelog source failures, once per board each for a `getUser` result without an id and one whose `operator` is not a boolean, and once for a database schema newer than this release (`where: "schema"`) |
| `settings` | none | `(space) => { visibility?, kinds?, tabs?, showAuthors?, updateStages?, limits?: { cardsPerSpacePerDay? } }` |

`createBoard` checks the config at startup and throws a `feedback-board: ...` error for missing or unknown keys and bad values.

### Limits and abuse

The board trusts `getUser`: every id it returns is a user, with their own `cardsPerDay` and `openCardsPerUser`. `limits.cardsPerSpacePerDay` (default 500) is different: one count for all users in the space. Team cards (`asTeam`, from operators and operator keys) do not count and are never blocked by it; an operator's own user cards count like anyone's. In an app with one space (`getUser` returns no `space`), one person with many accounts can use it up. Then no user can add a card (`limit`, `detail.limit: "cardsPerSpacePerDay"`) until enough of those cards are older than 24 hours; the team can still write team cards, e.g. to say what is going on.

- Stop mass accounts where they start: in your signup (email verification, a captcha, rate limits per IP). `getUser` may also return `null` for accounts you do not trust yet; the board answers them 401.
- Set `limits.cardsPerDay` and `limits.cardsPerSpacePerDay` to what your app really gets, with room for a busy day.
- With several spaces, `settings(space)` can return `limits: { cardsPerSpacePerDay }` for one space, e.g. more for a large customer. It is the only limit that can differ per space.
- Clean up as an operator. Hiding works one card at a time (the Hide button, `feedback-board hide <id>`, `POST /cards/:id/hide`); there is no bulk hide, and hidden cards still count toward the space's 24 hours. `api.forgetUser(id)` on a spam account deletes all its unpublished cards and its votes at once, and deleted cards no longer count. Block the account in your app first (ban it, or let `getUser` return `null` so the board answers 401): `forgetUser` also deletes its rate limit rows, so an account that can still sign in gets a fresh `cardsPerDay` at once. Hiding a spammer's cards frees their `openCardsPerUser` slots as well. To find the accounts behind a flood: `SELECT author_id, count(*) FROM feedback_board.cards WHERE space = 'default' AND created_at > now() - interval '1 day' GROUP BY 1 ORDER BY 2 DESC`.

### Error reporting

Sync, tracker withdrawals, the changelog source and your hooks (`onCardCreated`, `onUpdate`, `onOperatorRequest`) run after the response or in the background. Their failures never fail a request, so nobody notices them: by default they only go to `console.error`. Send them to your error tracker with `onError`. Sentry or GlitchTip (same SDK API) with `@sentry/nextjs`:

```ts
import * as Sentry from "@sentry/nextjs";

createBoard({
  // ...
  onError: (error, { where, cardId }) => {
    Sentry.captureException(error, { tags: { "feedback-board": where, ...(cardId ? { "feedback-board.card": cardId } : {}) } });
  },
});
```

`where` names the source: `sync`, `sync.file`, `sync.read`, `sync.weights`, `sync.withdraw`, `sync.housekeeping`, `withdraw`, `changelog`, `onCardCreated`, `onUpdate`, `onOperatorRequest`, `waitUntil` or `getUser` (once per board: a `getUser` result without an id, or one whose `operator` is not a boolean; see [Server](#server)). `cardId` is set when one card is concerned, such as a card sync stopped as "outcome unknown" (see "Filing failures"). A throwing `onError` is ignored. Errors inside a request, such as a database error while creating a card, do not go to `onError`: your framework gets them, answers 500 and reports them as usual. In the browser, `createBoardClient({ onError })` gets the failures of the context hook (`where: "context"`).

## Stages

Six stages: `received`, `reviewing`, `planned`, `in_progress`, `done`, `closed`. A merged card shows the stage of the card it was merged into; its own stage comes back when it is unmerged (operators see it as `ownStage`).

## Trackers

A tracker gets new cards and decides their stage. Exponential and GitHub Issues are built in:

```ts
import { exponential } from "feedback-board/exponential";

createBoard({
  // ...
  tracker: exponential({
    baseUrl: "https://www.exponential.im", // https only; plain http only for localhost and 127.0.0.1
    // A public form whose insight destination has "Let the submitter follow the
    // insight's status" on. `kind` is the form field mapped to the insight's category.
    formSlug: "my-board",
    fields: { title: "title", body: "details", kind: "category" },
  }),
  source: "my-app",              // label for weight snapshots in Exponential
  waitUntil: after,              // lazy sync after board reads
  syncSecret: process.env.FEEDBACK_SYNC_SECRET, // optional: POST /sync from cron
});
```

**Sync** files new cards, reads stage and publication back and pushes changed weight snapshots. It starts by itself after a board read when the last sync is older than 60 seconds (through `waitUntil`; without it the sync runs detached), and from `POST /sync` with `Authorization: Bearer <syncSecret>` for boards nobody opens. One sync runs at a time across all instances (advisory lock plus a 5-minute lease); a sync within 60 seconds of the last returns `{ ran: false, reason: "recent" }`. `api.sync({ force: true })` skips the gap, for tests and scripts. Failures go to `onError` and `sync_state.last_error`, never into a user's request.

Per run: at most 4 cards are filed, each at least 5 minutes after it was created (the author's edit window); hidden cards are never filed (see "Filing failures"). Stages are read for up to 500 cards, least recently read first; cards done or closed for over 30 days are read once a day. A stage change writes one card event. Weight snapshots carry absolute `voters` and `weight` per card and are pushed only after a change (Exponential stores the voter count per insight; weight stays in the board for now). A card with merges sends the distinct count of the people behind it; a merged card sends 0, so the tracker never counts a person twice. A tracker duplicate link (GitHub's "closed as duplicate") shows the card as merged into the other card, unless an operator merged it elsewhere or unmerged it (an operator's unmerge stays until an operator merges the card again); a link to a card other users do not see is ignored, and a receiving card that stops being shown (unpublished, or out of done in a `resolved` kind) releases its merged cards. Segments count the same distinct people as `voters`. An operator's publish or unpublish overrides the tracker's publication and sync never changes it; text an operator rewrote with publish is never replaced by tracker text. Team cards are filed like any card, with "Written by the team on the feedback board." in place of the user-input notice, and keep their board publication and text whatever the tracker says. A duplicate in Exponential shows on the board with the canonical's stage and stays unpublished unless it was published itself; it is merged into the canonical's card only when Exponential names the canonical (`canonicalRef` on the status row; Exponential does not send it today, see ADR-0005). Published text replaces the card text without the user-input notice, the trailer and the "[Bug] " prefix, so a published insight whose text the team did not rewrite shows exactly what the author wrote. Refs never leave the server.

**Filing failures.** An adapter throws `TrackerRejectedError` when the tracker clearly did not file the card: a 4xx answer or `ok: false` (bad input, form not found, token refused), or a server that could not be reached at all (connection refused, DNS failure, no route, connect timeout). Sync files such a card again after 1, 5, 30, 120 and 720 minutes, so it recovers from an outage on its own; after the sixth failure it stops and keeps the last error in `cards.sync_error`. Any other error (a timeout, a 5xx, an unreadable answer, Exponential's "no insightRef returned") may come after the tracker created the card, and the intake has no dedupe, so sync never retries it: the card keeps `sync_error = 'outcome unknown'` and `onError` gets one report with `where: "sync.file"` and the card id. The same happens when a sync run dies while filing a card (for example a serverless function killed during the tracker call): the next run after the 5-minute filing lease stops that card as 'outcome unknown' instead of sending it again. For such a card, check the tracker first (Exponential: the form's insights; GitHub: search for the `feedback-board:card:<id>` marker); if it is not there, call `api.refile(cardId)`. Find stopped cards with `SELECT id, sync_error FROM feedback_board.cards WHERE tracker_ref IS NULL AND sync_error IS NOT NULL`. If Exponential answers "no insightRef returned", switch on "Let the submitter follow the insight's status" (exposeStatus) on the form first: every insight was created, so do not refile those cards.

**Sync when nobody opens the board.** Lazy sync needs a board read. On a board few people open, new cards reach the tracker late, stages come back late, and card events stay past 180 days (sync deletes them, with or without a tracker). Call `POST /sync` from a scheduler. Set `syncSecret` to a random string of at least 16 characters (`createBoard` refuses a shorter one), e.g. from `openssl rand -base64 32`. Every 5 to 15 minutes is enough: a call within 60 seconds of the last sync answers `{ ran: false, reason: "recent" }`.

A systemd timer, with the secret in a root-only environment file (mode 600) that holds `FEEDBACK_BOARD_SYNC_SECRET=...`:

```ini
# /etc/systemd/system/feedback-board-sync.service
[Unit]
Description=feedback-board sync

[Service]
Type=oneshot
EnvironmentFile=/etc/my-app/feedback-board.env
# The header goes in through stdin (-H @-), so the secret is not in the process list. $$ is a plain $ for systemd.
ExecStart=/bin/sh -c 'echo "Authorization: Bearer $$FEEDBACK_BOARD_SYNC_SECRET" | curl -fsS --max-time 300 -X POST -H @- https://app.example.com/api/feedback/sync'

# /etc/systemd/system/feedback-board-sync.timer
[Unit]
Description=feedback-board sync every 10 minutes

[Timer]
OnCalendar=*:0/10
Persistent=true

[Install]
WantedBy=timers.target
```

Then `systemctl daemon-reload && systemctl enable --now feedback-board-sync.timer`. `journalctl -u feedback-board-sync` shows each answer; with `-f`, curl fails the unit on a 401 (wrong secret) or 404 (no `syncSecret` set). A run can take a little over 2 minutes (see below), so a proxy in front of the app needs a longer read timeout for `/sync` (nginx: `proxy_read_timeout 300s`); otherwise curl gets a 504 and the unit fails, while the sync still finishes on the server.

Vercel Cron calls a path with GET, and sends `Authorization: Bearer <CRON_SECRET>` when the project has a `CRON_SECRET` environment variable. `/sync` takes POST only, so add a route that calls `api.sync()`:

```ts
// app/api/cron/feedback-sync/route.ts
import { createHash, timingSafeEqual } from "node:crypto";
import { board } from "@/lib/feedback-board";

const sha256 = (s: string) => createHash("sha256").update(s).digest();

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  const given = request.headers.get("authorization") ?? "";
  if (!secret || !timingSafeEqual(sha256(given), sha256(`Bearer ${secret}`))) return new Response(null, { status: 401 });
  return Response.json(await board.api.sync());
}
```

and schedule it in `vercel.json`: `{ "crons": [{ "path": "/api/cron/feedback-sync", "schedule": "*/10 * * * *" }] }`. Your plan limits how often cron runs and how long a function may run; set the route's `maxDuration` as high as it allows (a run starts no new step after 2 minutes, but finishes the one it is in). A function stopped during a tracker call leaves that card as "outcome unknown" (see "Filing failures"). Lazy sync still covers the time between cron runs.

### GitHub Issues

Cards become issues in one **private** repo. The adapter refuses a public repo: card text is raw user input until your team publishes it.

```ts
import { githubIssues } from "feedback-board/github";

createBoard({
  // ...
  tracker: githubIssues({
    owner: "acme",
    repo: "feedback",                     // must be private
    token: process.env.GITHUB_FEEDBACK_TOKEN!,
    // labels: { feature: "feedback:feature", bug: "feedback:bug", planned: "planned", inProgress: "in progress", public: "public" },
    // apiUrl: "https://github.example.com/api/v3", // GitHub Enterprise Server
  }),
  source: "my-app",                       // shown in the votes comment
});
```

**Token:** a fine-grained personal access token with access to only this repo, permissions **Issues: Read and write** and **Metadata: Read** (selected automatically). The token's owner needs at least the Triage role on the repo. On the first sync the adapter checks the repo (private, writable) and creates the five labels if they are missing; a public, missing or read-only repo fails with a clear error in `onError`.

**How the team works the issue:**

| On GitHub | On the board |
|---|---|
| open, only the kind label | received |
| open, any other label (including `public`) | reviewing |
| open, label `planned` | planned |
| open, label `in progress` | in progress |
| closed as completed | done |
| closed as not planned | closed |
| closed as duplicate | closed, merged into the other card when it is an issue of the same repo |

Add the `public` label to publish a card: the board then shows the issue's current title (without "[Bug] ") and body (without the user-input notice, the trailer and the hidden marker), so edit both before you publish. Removing the label unpublishes it. A card whose author did not share it (trailer line "Visibility: team only") stays hidden from other users even with the label.

**Votes** go into one comment per issue ("🗳 12 votes on the feedback board (my-app)"), found by a hidden marker and edited in place; weight stays in the board. **Withdraw** (author delete, `forgetUser`) deletes the issue when the token's owner is a repo admin and GitHub allows the delete; otherwise it closes the issue as not planned, sets the title to "[withdrawn]" and empties the body. GitHub keeps edit history, so after that fallback the original text stays visible to repo members (only your team, as the repo is private). Rate limits (429, 403 secondary limits) stop the sync run until the next one. GitHub has no idempotency key: if an answer is lost, a retry can file a second issue; the hidden `feedback-board:card:<id>` marker identifies it.

**Writing your own adapter:** implement `Tracker` (`submit`, `statuses`, `weightCapability`, optional `pushWeights` and `withdraw`) and send card text through `formatCardForTracker(card, { maxLength })`, which marks it as untrusted user input for AI agents in the tracker; `parseTrackerBody(body)` turns a body edited in the tracker back into card text. Its trailer states the author's sharing choice at filing on the line after `Kind:` (`VISIBILITY_LINE.shared` or `.teamOnly`); later changes are enforced by the board only, so a tracker-published card that is not shareable stays hidden from other users. Throw `TrackerBusyError` when the tracker rate-limits, and `TrackerRejectedError` from `submit` only when the tracker certainly did not file the card (any other error stops the card as "outcome unknown"). `OutgoingCard.key` is stable per card; send it as an idempotency key if the tracker has one.

## Changelog

The Changelog tab shows the story of what shipped that your team already writes somewhere else. The board reads it from one changelog source and never writes it (FB-0008).

```ts
import { createBoard, fromJson, fromRss, fromTracker } from "feedback-board";
import changelog from "./changelog.json";

createBoard({ /* ... */ changelog: fromJson(changelog) });
```

- `fromJson(data)`: a JSON changelog you already keep, unchanged: `{ entries: [...] }` or an array of `{ id?, title, date, public?, url?, summary?, features?, improvements?, fixes?, sections? }`. `public: false` hides an entry; without `public` it is shown. `features`, `improvements` and `fixes` become sections in that order. Imported data is read once; pass a loader instead (`fromJson(() => loadChangelog())`) to read it again every `ttl` seconds (default 600). No file paths: reading the disk would break edge runtimes.
- `fromRss(url, { ttl?, timeoutMs?, maxBytes?, fetch? })`: an RSS 2.0 or Atom 1.0 feed, e.g. `https://github.com/<owner>/<repo>/releases.atom`. Default `ttl` 600 s, `timeoutMs` 5000, `maxBytes` 1 MB. Throws at once for a URL that is not `http:` or `https:`. HTML bodies become plain text: headings open sections, list items and paragraphs become items, paragraphs before the first heading or list become the summary, `script` and `style` are dropped, links keep their text.
- `fromTracker({ ttl? })`: the tracker's `changelog()`. No built-in tracker has one yet: Exponential has no product changelog (Workspace updates are a workspace-wide newsletter), so Exponential hosts use `fromJson` or `fromRss`. `createBoard` throws when the tracker has no `changelog()`.
- Your own: any object `{ name, ttl, read({ tracker }) }` returning `ChangelogEntry[]`.

`api.changelog()` and `GET /changelog` return `{ entries, fetchedAt, stale }`: at most 50 entries, newest first, each `{ id, title, date, url?, summary?, sections: [{ kind, heading?, items }] }` with `kind` one of `features`, `improvements`, `fixes`, `other`. `date` is `YYYY-MM-DD` when the source gives a date only, else ISO 8601 UTC. `api.changelog()` takes no user: call it after your own session check.

**Entry text is plain text.** Every source's output is normalised: control characters out, whitespace collapsed, titles capped at 300 characters, summaries and items at 2000, at most 100 items per section; `url` is kept only when it is `http:` or `https:`. Set every field with `textContent`, never as HTML.

**A failing source never breaks the board.** Each board instance caches the changelog in memory: a good read is reused for the source's `ttl`; after that the cached copy is served at once while one background read refreshes it (through `waitUntil`); concurrent calls share one read; a read is cut off after 10 s. When a read fails, the last good copy is served with `stale: true` (or no entries, `stale: true`, still HTTP 200), the failure goes to `onError` with `where: "changelog"` (feed errors name the host only, never the full URL), and the source is not read again for 60 seconds. The other routes do not touch the changelog.

Without a `changelog` source, `GET /changelog` answers `404 not_found`, `api.changelog()` returns `{ entries: [], fetchedAt: null, stale: false }`, and `info.tabs` of the list response leaves out `"changelog"`.

## Your users' data

### For your privacy policy

The board keeps its data in its own schema of your database (`feedback_board` by default). It stores your user ids, not names (`resolveNames` looks names up when a list is read). If your ids are emails, the board stores emails, so prefer opaque ids; your `context` hook's values are stored as given. It sets no cookies and writes nothing to browser storage.

| Table | Holds | Kept |
|---|---|---|
| `cards` | space, the author's user id, kind, title, body, locale, context, time spent filling in the form, stage, sharing and publication state, tracker ref | until the author deletes the card (only while editable) or `forgetUser`; no expiry |
| `votes` | user id, card, time | until the vote is withdrawn, the card is deleted or `forgetUser` |
| `follows` | user id, card, when the user last marked its updates seen | as long as the vote or the card, or until `forgetUser` |
| `card_events` | stage changes, merges and unmerges per card, no user id | 180 days; sync deletes older ones |
| `rate_limits` | user id (or `key:<name>`), action, count, start of the window | one row per user and action, overwritten; `forgetUser` deletes it |
| `withdrawals` | tracker refs of deleted cards | until the tracker confirms the withdrawal |

**Bug context.** Bug reports carry the page path (never the query string or hash), the app version, the browser's user agent, the viewport size, the browser language and up to three recent error messages with file and line (scrubbed: query strings, email addresses and token-like strings are removed, see [Bug context](#bug-context)). Feature requests carry the page and app version. Your `context` hook adds its own values to both. The element's bug form lists all of it as "Technical details" before sending, and the user can remove any line. Operators and the tracker see the context; other users never do. See [Bug context](#bug-context).

**The tracker** is a separate processor (Exponential, GitHub or your own), with its own location and terms: name it in your policy. Per card it gets the title, body, kind, the author's sharing choice, the locale and every context line (in a trailer below the body). GitHub also gets the card id in a hidden marker, Exponential the time spent filling in the form; your own adapter gets both (`OutgoingCard.key` and `fillMs`). Sync later sends voter counts. It never gets user ids, names or spaces.

**Access and erasure.** `api.exportUser(userId)` answers an access request: the user's cards (with context), votes and follows as JSON. It leaves out the fill time and the short-lived rate limit counters. `api.forgetUser(userId)` answers an erasure request; call it from your account deletion. It deletes the user's votes, follows, rate limit rows and unpublished cards, and keeps their published cards without author, context, locale and fill time, so other voters keep the request ([ADR 0011](docs/adr/0011-forget-and-export-users.md)). Filed cards it deletes are withdrawn from the tracker (Exponential deletes the insight unless it is published there; GitHub: see [GitHub Issues](#github-issues)). A published card keeps the text and trailer it was filed with in the tracker; remove that there if needed. Neither call has a route.

**Retention.** Apart from card events after 180 days, the board deletes nothing on a timer. Errors go where `onError` sends them, and your hooks (`onCardCreated`, `onUpdate`) get user ids and context: cover those in your policy too.

### User ids

The board keeps your user ids as plain text (`cards.author_id`, `votes.user_id`, `follows.user_id`, `rate_limits.user_id`), with no foreign key to your users, and never learns when an account changes.

- **Deleted account:** call `api.forgetUser(id)` from your account deletion. Without it the rows stay under the old id. If ids can come back (a reset sequence, an email used as id), a new account with that id gets the old cards as its own.
- **New id for the same person** (a move to another auth provider, say): update the four columns in one transaction, at a time the old id cannot sign in. Counts stay right as long as the new id has no rows in the board yet.

  ```sql
  BEGIN;
  UPDATE feedback_board.cards SET author_id = 'new-id' WHERE author_id = 'old-id';
  UPDATE feedback_board.votes SET user_id = 'new-id' WHERE user_id = 'old-id';
  UPDATE feedback_board.follows SET user_id = 'new-id' WHERE user_id = 'old-id';
  UPDATE feedback_board.rate_limits SET user_id = 'new-id' WHERE user_id = 'old-id';
  COMMIT;
  ```

- **Merged accounts** (two ids that both used the board): the board has no merge. Moving all rows as above fails on a vote or follow both ids have. Keep one id, move the other id's cards to it (`UPDATE feedback_board.cards SET author_id = 'kept-id' WHERE author_id = 'other-id'`; cards have no key that can conflict), then call `forgetUser` on the other id: that drops its votes, follows and rate limit rows. A vote of the kept id on a moved card becomes a vote on the person's own card. Without the move, `forgetUser` deletes the other id's unpublished cards, filed ones included, and withdraws them from the tracker.
- **Changed space:** cards stay in the space they were created in. A user whose `space` changes no longer sees their cards of the old space; `forgetUser` still covers every space.

## Development

Node 22 or later.

```sh
npm install
npm run check      # typecheck + tests (tests use PGlite, an in-process Postgres)
npm run check:all  # plus build, zero-deps check and publint
npm run contract   # regenerate contract/ after changing a public contract
npm run test:browser  # <feedback-board> in Chromium with axe (once: npx playwright install chromium)
npx changeset      # describe a change that ships (see .changeset/README.md)
npm run migrations:lock  # after adding a migration; rules in docs/agents/migrations.md
npm pack --pack-destination pack && TEST_DATABASE_URL=... node scripts/init-apps.mjs pack/feedback-board-*.tgz
                   # init in a fresh Next.js app per client (without TEST_DATABASE_URL: up to next build)
                   # or name the variants to run (this replaces the default list): pg postgres prisma
                   # prisma-nuro-like prisma-schema-folder route-conflict. Prisma refuses the Prisma ones'
                   # `prisma migrate reset` inside an AI agent session: the script skips it there, CI runs it.
```

Tests run on PGlite by default. To run the same tests on a real Postgres, set one variable (each test gets its own schema, dropped afterwards):

```sh
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres npm test
```

Every database test gets its database from `testDb()` in `test/db.ts` and never checks which backend it runs on. CI runs the suite on PGlite (Node 22, 24, 26) and on Postgres 14, 17 and 18.

## License

MIT
