---
status: accepted
date: 2026-11-30
---

# Exponential through its public form intake and signed refs

The Exponential adapter files each card through a public Exponential form with a `create_insight` destination and `exposeStatus` on, so the host needs no API key. The intake returns a signed, stateless `insightRef`, `POST /api/forms/[slug]/insights/status` trades refs for triage state, and weight snapshots go to a new upsert endpoint authorised by the same ref, stored as one `InsightWeight` row per insight and source. When a tracker is connected it owns the stage and publication; the board does not let operators override them.

## Consequences

- Exponential limits a form to 5 submissions per minute per IP, so a sync pushes at most 4 cards and runs at most once a minute (see ADR-0006).
- Built in exponential-im/exponential as part of board v1 (one PR): `InsightWeight` and its upsert endpoint, the card kind passed through on submit, `canonicalRef` and `selfPublished` on the status read, the published title and body on the status read (published insights only, so text the team rewrote reaches the board), and withdraw by ref (author delete and `forgetUser`, FB-0011).
- Card text is marked as user input when sent, because trackers may run AI agents over it.
