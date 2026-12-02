---
"feedback-board": minor
---

`feedback-board init` sets up a Next.js App Router app with Prisma (6 or 7), `pg` or postgres.js: the board config with the tested driver recipe and a `getUser` stub, the catch-all route under `/api/feedback`, the schema (a Prisma migration from `schemaSql()`, or `instrumentation.ts` that runs `migrate()` on server start, never during `next build`) and `.env.example` placeholders. It never overwrites a file, has `--dry-run` and `--json`, and prints manual steps for other stacks. `feedback-board migrate` runs `migrate()` through the host's board config, for migrations as a deploy step. The README starts with a quickstart built on `init`.
