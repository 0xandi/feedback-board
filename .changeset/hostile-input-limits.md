---
"feedback-board": minor
---

Breaking: run `api.migrate()` (schema version 6) before this release serves requests; the board refuses to run on an older schema. Hostile input can no longer stall the host. Request bodies are read with a byte counter and cut off after 64 KB, also when chunked; a `content-length` that is not a number is answered 400. `fromRss` scans tag attributes and declarations in linear time, so a 1 MB tag parses in milliseconds. `GET /similar` (`api.similar`) is rate limited per user: new `limits.similarPerMinute` (default 60), over it `rate` 429 with `detail.limit: "similarPerMinute"` and `retryAfter`; migration 6 lets `rate_limits` count it. The client store starts at most one similar search a second, so typing stays under the default. Each migration sets `lock_timeout` to 5 seconds and, when a host transaction holds a table lock longer, `migrate()` throws an error naming the table.
