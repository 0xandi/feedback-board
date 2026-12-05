---
"feedback-board": minor
---

Runtime and API hardening:

- `getUser` may return `operator: true`, which makes the user an operator of their own space for that request (OR-ed with `isOperator`, which stays optional). The flag is never stored. A non-boolean `operator` is no operator and is reported once per board through `onError`.
- A `getUser` result without a non-empty string `id` (an Auth.js session without `user.id`) now answers 401 "getUser returned no user id" and is reported once per board through `onError` (`where: "getUser"`), instead of looking like a signed-out user.
- When an answer is not JSON, the client store warns with `console.warn`, naming the URL, the HTTP status and the likely causes (a login redirect or middleware on the board's base URL, a wrong base-url, a server crash). Error codes and the user-facing `message` are unchanged.
- Bug context scrubs captured error messages before cutting them to 200 characters: query strings and a path's hash are removed, email addresses become `[email]`, token-like strings (JWTs, long mixed letter and digit runs, long hex) become `[token]`. Chunk file names and identifiers stay readable.
- Answers to a valid operator key carry `x-feedback-board-key-expires: YYYY-MM-DD`; the CLI warns on stderr (or in a `warning` field with `--json`) when the key expires within 14 days.
