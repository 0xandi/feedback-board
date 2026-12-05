---
"feedback-board": minor
---

`feedback-board init` detects more and writes code only where what it finds is unambiguous:

- Prisma: the schema path from `prisma.config.ts` (a plain string or `path.join()` of plain strings) or, without a config file before Prisma 7, package.json `"prisma.schema"`, and schema folders (`prisma/schema/*.prisma`); the migration goes next to the schema. Prisma installed but no schema found: manual steps naming the reason, no longer a fallback to `pg` or postgres.js.
- getUser is written in for Clerk, for Auth.js / NextAuth v5 with exactly one `auth.ts` exporting `auth` from `NextAuth()`, and for Better Auth with exactly one file creating `betterAuth()`, imported through the tsconfig path alias. Otherwise the stub stays, with a NextAuth v4 recipe when next-auth 4 is installed.
- A dynamic folder other than `[...path]` in `app/api/feedback/` stops init; an existing `app/api/feedback/route.ts`, or a folder named like a board route (`cards`, `updates` and so on), gets a note.
- init writes a `FeedbackBoard` client component (`components/feedback-board.tsx`) and suggests a page for it (under `app/[locale]/` when the app has one top-level dynamic segment with a layout). In `--json` output, `page` is now that suggested page, and `component`, `notes` and `getUser` are new.
- `feedback-board migration` looks for board migrations in the same folder init writes to, so it also finds them next to a schema folder or a schema outside `prisma/`.
- `feedback-board doctor` finds Prisma apps the way init does (a root `schema.prisma`, any `prisma.config` extension, package.json `"prisma.schema"`), so they get the `migration` check and the Prisma advice.
- With exactly one existing PrismaClient in `lib/db.ts` and similar files, the config's comment names it.
- For Prisma apps, init's migration header and printed steps point at `npx feedback-board migration` for later upgrades instead of pasting `schemaSql()` output by hand.
