---
status: accepted
date: 2026-11-30
---

# Exponential through its public form intake and signed refs

The Exponential adapter files each card through a public Exponential form with a `create_insight` destination and `exposeStatus` on, so the host needs no API key. The intake returns a signed, stateless `insightRef`, `POST /api/forms/[slug]/insights/status` trades refs for triage state, and weight snapshots go to a new upsert endpoint authorised by the same ref, stored as one `InsightWeight` row per insight and source. When a tracker is connected it owns the stage and publication; the board does not let operators override them.

## Consequences

- Exponential limits a form to 5 submissions per minute per IP, so a sync pushes at most 4 cards and runs at most once a minute (see ADR-0006).
- The weight endpoint and `InsightWeight` are built in exponential-im/exponential as part of board v1, not after it.
- Card text is marked as user input when sent, because trackers may run AI agents over it.
