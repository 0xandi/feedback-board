# feedback-board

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
