---
"feedback-board": minor
---

The `feedback-board` CLI with hashed operator keys (FB-0013): `key create`, key auth in the handler (`operatorKeys`, `parseOperatorKeys`, read-only keys, expiry, `limits.operatorKeyRequestsPerMinute`, `onOperatorRequest`), the operator routes `GET /triage` and `GET /cards/:id` (`api.triage`, `api.get`), and the commands `new`, `top`, `show`, `similar`, `hide`, `unhide`, `publish`, `unpublish` and `stage` with `--json`, wrapped untrusted user text and exit codes. Schema version 4 lets rate limits count operator key requests.
