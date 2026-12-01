---
status: accepted
date: 2026-12-01
---

# Topics group user cards, and merging belongs to the board

User cards are never rewritten or published by the team. Instead the team writes a topic in its own words and merges user cards into it; topics are what other users see and vote on. The user's text never becomes public, so publishing needs no review of a stranger's words, and an empty-looking board is fixed by the team writing two or three topics on day one. A merged card shows its author "merged into" the topic, takes the topic's stage, and its author follows the topic; its votes count toward the topic.

Merging is owned by the board even when a tracker is connected (an amendment to FB-0005, which gave the tracker the stage and publication of every card): the topic is filed to the tracker like any card and carries its stage and the summed votes there. Prior art: Exponential's insights linked to one feature, Canny's merged posts.

## Consequences

- Operator `merge` works in tracker mode; `markDuplicate` stays the tracker-side link.
- Shareable user cards may still be published on their own; topics are the default path.
- How merged cards' own tracker records and vote counts avoid double counting is settled in the Topics PRD.
