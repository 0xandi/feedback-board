---
status: accepted
date: 2026-12-01
---

# The CLI reaches the board through hashed operator keys

The `feedback-board` CLI (and any coding agent using it) talks to a running board over its HTTP routes with an operator key, never to the host's database. The CLI is preferred over an MCP server because it works in every coding harness without configuration; an MCP server can wrap it later. Keys follow these rules, so a leaked key exposes at most the board's cards until it is removed:

- Operator routes are off unless the host configures at least one key.
- A key has full operator rights by default; `--read-only` creates one for unattended agents or teammates that only read. Separate read and write keys for the same person on the same machine would add friction and no protection.
- The host stores only a hash (`feedback-board key create` prints the key once); several keys may be valid at once (rotation), each with an expiry.
- Keys start with `fbk_` so secret scanners can flag them; they travel only in the `Authorization` header over HTTPS.
- Every keyed request is logged through a hook and rate-limited per key.
- No deletion, `forgetUser`, `importCards` or other bulk destructive action is reachable with a key.
- The CLI wraps all user text in delimiters with a notice that it is untrusted data, because card text reaches agents that can run shell commands (prompt injection).

## Considered options

- **Direct database access from the CLI:** production database credentials on developer machines. Rejected.
- **An MCP server first:** needs per-harness configuration and a running process; the CLI covers the same use.
- **Separate read and write keys by default:** no benefit when both live in the same place.
