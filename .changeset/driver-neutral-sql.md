---
"feedback-board": patch
---

The board now works with Prisma 6, Prisma 7 (with `@prisma/adapter-pg`) and postgres.js, not only node-postgres and PGlite. Lock statements return a value instead of `void`, which Prisma could not read, and every card id parameter is cast to `uuid`, because Prisma 6 sends strings as text. The README has a tested recipe per driver, and CI runs the board on each of them.
