---
"feedback-board": minor
---

The `feedback-board` CLI with hashed operator keys (FB-0013): `key create`, key auth in the handler (`operatorKeys`, `parseOperatorKeys`, read-only keys, expiry, `limits.operatorKeyRequestsPerMinute`, `onOperatorRequest`), the operator routes `GET /triage` and `GET /cards/:id` (`api.triage`, `api.get`), and the commands `new`, `top`, `show`, `similar`, `hide`, `unhide`, `publish`, `unpublish` and `stage` with `--json`, wrapped untrusted user text and exit codes (403 exits 3: a valid key that may not do the action). Keys do not vote or create user cards, and a read by id prefix reports its card to `onOperatorRequest`. Schema version 4 lets rate limits count operator key requests.
