---
"feedback-board": minor
---

Updates feed. Authors and voters follow cards (a withdrawn vote unfollows, a new vote starts fresh), and every stage change, from sync or an operator, is recorded as a card event. New `api.updates(user, { space?, limit? })` and `GET /updates` return `{ unread, updates }` (one entry per card, newest first; `limit=0` only counts, in one query) and `api.markSeen(user, cardIds?, { space? })` and `POST /updates/seen` clear them. Stages come from `updateStages` (per space through `settings`, `[]` turns updates off). Updates respect hidden cards, spaces and visibility per kind; an operator's own stage change is not an update for them. New `onUpdate(card, followers)` hook runs after commit, off the sync path, failures go to `onError`. Sync deletes card events older than 180 days. New types `Update`, `UpdatesResult`, `UpdatedCard`. A POST with `content-type: application/json` and an empty body now counts as `{}`.
