---
"feedback-board": minor
---

Runtime and API hardening:

- `getUser` may return `operator: true`, which makes the user an operator of their own space for that request (OR-ed with `isOperator`, which stays optional). The flag is never stored.
- A `getUser` result without a non-empty string `id` (an Auth.js session without `user.id`) now answers 401 "getUser returned no user id" and is reported once per board through `onError` (`where: "getUser"`), instead of looking like a signed-out user.
- The client store names the likely causes and the HTTP status when an answer is not JSON (a login redirect or middleware covering the board's base URL, a wrong base-url, a server crash). Error codes are unchanged.
- Bug context scrubs captured error lines: URL query strings and hashes are removed, email addresses become `[email]`, token-like strings become `[token]`.
- Answers to a valid operator key carry `x-feedback-board-key-expires: YYYY-MM-DD`; the CLI warns on stderr (or in a `warning` field with `--json`) when the key expires within 14 days.
