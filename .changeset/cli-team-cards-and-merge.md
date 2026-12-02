---
"feedback-board": minor
---

CLI commands for team cards and merging (FB-0014): `card create --kind --title [--body]` writes a team card, `card edit <id> [--title] [--body]` changes a team card's text, `merge <id> --into <id>` and `unmerge <id>`, all with id prefixes and `--json`. Team cards are the team's own text: human output prints them without `<user-content>` blocks (and without the notice when no user text is shown), and `--json` gives them `title` and `body` instead of `untrustedTitle` and `untrustedBody`.
