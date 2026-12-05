---
"feedback-board": patch
---

Team cards (`asTeam`, written by operators and operator keys) no longer count toward `limits.cardsPerSpacePerDay` and are never blocked by it. When many accounts fill a space's daily cap, users still get `limit` (`detail.limit: "cardsPerSpacePerDay"`), but the team can still write team cards. An operator's own user cards count as before.
