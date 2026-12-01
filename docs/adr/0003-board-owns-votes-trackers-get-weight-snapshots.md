---
status: accepted
date: 2026-11-30
---

# The board owns votes; trackers receive absolute weight snapshots

Individual votes (and later comments) live only in the board. Per card and source, the board sends the tracker one weight snapshot of absolute totals, `{ ref, source, voters, segments, weight, updatedAt }`, never +1/-1 deltas and never voter identities. Learned from GitHub, where a vote is a one-per-account reaction and the issue only exposes the total; GitHub's two gaps are fixed by design: duplicates keep their weight (the tracker sums a record's own weight and its duplicates' at read time, nothing is moved) and the count does not depend on the tracker letting an app vote on behalf of users.

## Considered options

- **Deltas (+1/-1 events):** a retried or lost call drifts the count forever. Rejected.
- **A separate weight table per record and source in the tracker:** unnecessary where every card files its own record through its own intake (Exponential), because a record then has exactly one source; weight per source is each duplicate's own value and the total is summed at read time. Exponential stores a single `votes` count on the insight (amended 2026-12-01).
- **Mirroring individual comments to the tracker:** the tracker would become a second copy to moderate. Comments, when they come, stay in the board; the tracker gets a count.
- **Weight only, without voters:** a weighting could hide how many people asked. `voters` is always sent.

## Consequences

- Segments and vote factors are stamped on the vote when it is cast; `refreshVoter(userId)` restamps after a plan change. v1 uses factor 1 for everyone but stores a nullable segment from day one.
- Each tracker adapter decides where the weight lands and declares it (`native | field | comment`): Exponential the insight's `votes` count (voters only; a weighted value is added there only when segments arrive), GitHub one bot comment edited in place, any tracker a comment as fallback.
- Only the stage, whether the card is published, and the published text (when the team rewrote it) flow back from a tracker.
