# feedback-board

A minimal in-app board for feature requests and bugs. Users add cards, see their own cards move, and vote on other users' cards. Cards go to your tracker (Exponential first), and status changes come back.

It is a library, not a service. It runs inside your app, on your Postgres database, behind your login. There is nothing extra to host and no second user database.

## What it does

- Users add cards (feature or bug) and always see their own.
- Other users see a card only when you allow it (`visibility`), and only for public kinds (bugs stay private by default).
- One vote per user per card. No voting on your own card.
- Cards are grouped by a scope you choose: an organisation, a workspace, or one value for the whole app.
- `sync()` sends new cards to the tracker and pulls their status back. Cards move between columns when the status changes there.

## What it does not do

- No login, sessions or user table. Your app passes `{ id }` of the signed-in user.
- No HTML. Titles and bodies are plain text. The UI sets them with `textContent` only.
- No user data to the tracker. The tracker receives kind, title, body and fill time. No user id, no name, no scope.
- No SQL built from input. Every value is a query parameter.

## Install

```sh
npm install feedback-board
```

## Server

```ts
import { createBoard } from "feedback-board";
import { exponential } from "feedback-board/exponential";

const board = createBoard({
  sql: (text, params) => pool.query(text, params).then((r) => r.rows), // node-postgres
  // sql: (text, params) => prisma.$queryRawUnsafe(text, ...params),   // Prisma
  tracker: exponential({
    baseUrl: "https://www.exponential.im",
    formSlug: "acme-feedback",
    fields: { title: "title", body: "details" },
  }),
  visibility: "approved", // other users see a card once it is published in the tracker
  publicKinds: ["feature"],
  showAuthors: false,
});

await board.migrate(); // or run schemaSql() through your migration tool

setInterval(() => board.sync().catch(console.error), 60_000);
```

Expose three calls through your own API, using your own auth:

```ts
// Express example. `req.user` and `req.user.orgId` come from your auth.
app.get("/api/board", async (req, res) => {
  res.json(await board.list({ id: req.user.id }, req.user.orgId));
});
app.post("/api/board", async (req, res) => {
  res.json(await board.create({ id: req.user.id }, req.user.orgId, req.body));
});
app.post("/api/board/:id/vote", async (req, res) => {
  res.json(await board.vote({ id: req.user.id }, req.user.orgId, req.params.id, req.body.on === true));
});
```

`BoardError` carries a `code` (`invalid`, `limit`, `not_found`) and a message that is safe to show the user.

## UI

A custom element. It works in React, Vue, Svelte or plain HTML.

```html
<feedback-board heading="Ideas and bugs"></feedback-board>
<script type="module">
  import "feedback-board/element";
  const post = (url, body) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
      .then((r) => r.json());
  document.querySelector("feedback-board").api = {
    list: () => fetch("/api/board").then((r) => r.json()),
    create: (input) => post("/api/board", input),
    vote: (id, on) => post(`/api/board/${id}/vote`, { on }),
  };
</script>
```

Columns default to Received, Planned, In progress and Done. Set `element.columns = [{ label, stages: [...] }]` to change them. Colours, font and radius are CSS custom properties (`--fb-bg`, `--fb-fg`, `--fb-accent`, ...).

## Configuration

| Option | Default | Meaning |
|---|---|---|
| `sql` | required | Runs one parameterised statement, returns rows |
| `tracker` | none | Where cards go. Without one, cards stay local |
| `schema` | `feedback_board` | Postgres schema for the two tables |
| `visibility` | `approved` | `approved`: others see a card once the tracker marks it public. `all`: others see every card of a public kind |
| `publicKinds` | `["feature"]` | Kinds other users may see at all |
| `showAuthors` | `false` | Show author names (needs `resolveNames`) |
| `resolveNames` | none | `(ids) => Map<id, name>` from your user table |
| `limits.cardsPerDay` | 10 | Per user per scope |
| `limits.titleMax` / `bodyMax` | 120 / 4000 | Characters |
| `pushPerSync` | 4 | Cards sent to the tracker per `sync()` |

## Stages

Every tracker maps its own states onto six stages: `received`, `reviewing`, `planned`, `in_progress`, `done`, `closed`.

## Trackers

### Exponential

Uses a public Exponential form. No API key.

1. In Exponential, create a form with a title field (and optionally a details field and a kind field).
2. Add the destination "Create product insight" and switch on "Let the submitter follow the insight's status".
3. Pass the form's slug and field keys to `exponential()`.

Each card becomes an insight in the product's inbox. The intake returns a signed reference, and `sync()` trades it for the insight's state:

| Exponential | Stage |
|---|---|
| Insight dismissed | closed |
| A linked feature is shipped | done |
| A linked feature is in progress | in_progress |
| Insight linked to a feature | planned |
| Insight triaged | reviewing |
| Otherwise | received |

A card becomes visible to other users (with `visibility: "approved"`) when the insight is published in Exponential.

Exponential accepts 5 form submissions per minute per IP. Keep `pushPerSync` at 4 or less and run `sync()` once a minute. Cards wait in the database until they are sent.

### Your own

```ts
const tracker = {
  async submit(card) { /* file it, return { ref } */ },
  async statuses(refs) { /* return Map<ref, { stage, public }> */ },
};
```

Throw `TrackerBusyError` from either to make `sync()` stop and continue next run.

## Development

Node 22 or later.

```sh
npm install
npm run check      # typecheck + tests (tests use PGlite, an in-process Postgres)
npm run check:all  # plus build, zero-deps check and publint
npm run contract   # regenerate contract/ after changing a public contract
npx changeset      # describe a change that ships (see .changeset/README.md)
```

Tests run on PGlite by default. To run the same tests on a real Postgres, set one variable (each test gets its own schema, dropped afterwards):

```sh
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres npm test
```

Every database test gets its database from `testDb()` in `test/db.ts` and never checks which backend it runs on. CI runs the suite on PGlite (Node 22, 24, 26) and on Postgres 14, 17 and 18.

## License

MIT
