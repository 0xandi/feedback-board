---
status: accepted
date: 2026-11-30
---

# Exponential through its public form intake and signed refs

The Exponential adapter files each card through a public Exponential form with a `create_insight` destination and `exposeStatus` on, so the host needs no API key. The intake returns a signed, stateless `insightRef`, `POST /api/forms/[slug]/insights/status` trades refs for triage state, and vote counts go to one new write route authorised by the same ref, stored in a single `votes` column on the insight. The form is the source: no client-supplied source exists, so one board cannot write to another board's insights. When a tracker is connected it owns the stage and publication; the board does not let operators override them.

## Consequences

- Exponential limits a form to 5 submissions per minute per IP, so a sync pushes at most 4 cards and runs at most once a minute (see ADR-0006).
- Built in exponential-im/exponential as part of board v1, minimal by design (amended 2026-12-01): `Insight.votes`; one route `POST /api/forms/[slug]/insights/update` with `{ votes?: [{ ref, count }], withdraw?: [ref] }` under the status route's guards; the card kind mapped to the existing `Insight.category`; `selfPublished` plus title and body on the status read (only for insights published themselves); withdraw deletes only unpublished insights; forms with `exposeStatus` keep no second copy of the text in `FormSubmission.data`. No `canonicalRef` (a board would gain read access to insights its form did not create); the board shows a duplicate as merged with the canonical's stage.
- Card text is marked as user input when sent, because trackers may run AI agents over it.
