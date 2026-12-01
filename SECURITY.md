# Security policy

The board runs inside host apps, on their Postgres and their users. Please report security problems privately so they are fixed before they are public.

## Supported versions

| Version | Supported |
|---|---|
| Latest 0.x minor (while the package is 0.x) | Yes |
| Latest major (from 1.0 on) | Yes |
| Anything older | No: upgrade first |

## Reporting a vulnerability

Use GitHub private vulnerability reporting: open https://github.com/0xandi/feedback-board/security/advisories/new (or the repository's **Security** tab, then **Report a vulnerability**).

Never report a vulnerability in a public issue, pull request or discussion.

Include what you can: affected version, the setup (adapter, config options), steps to reproduce, and the impact you see.

## What to expect

PLACEHOLDER, to be confirmed by the maintainer before the first release:

- Acknowledgement within 7 days.
- A fix or a plan within 30 days.
- Coordinated disclosure within 90 days of the report, earlier once a fix is released.

Fixes ship as patch releases with a GitHub security advisory.

## In scope

- SQL built from input (the board must only ever send values as parameters).
- Card text rendered as HTML by the web component (it must only use `textContent`).
- A user seeing cards of another space, or cards that are not published.
- The sync route working without `syncSecret`, or with a wrong one.
- Forged tracker refs that make the board read or change another card.
- Leaks of user ids, names or spaces to the tracker.

## Out of scope

- Host misconfiguration, for example a `getUser` that returns the wrong user or `isOperator` that returns true for everyone.
- Hosts rendering card text themselves as HTML (the README warns against this).
- Vulnerabilities in the host app, its database or its tracker account.
