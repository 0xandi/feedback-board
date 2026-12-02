---
"feedback-board": minor
---

`api.importCards(rows, { file? })`: imported cards are no longer filed with the tracker by default. They get `next_file_at = 'infinity'`, so sync skips them; pass `{ file: true }` to file them as before, or call `api.refile(id)` to file one later. Imported cards never count toward `openCardsPerUser`, also once filed (schema version 7 adds `cards.imported`). `createdAt` must now be an ISO 8601 date and time with `Z` or an offset (`2023-01-01T00:00:00Z`); a bare date such as `2023-01-01` is `invalid`.
