---
status: accepted
date: 2026-12-01
---

# The team writes cards and merges cards, and merging belongs to the board

There is one kind of card and one way to group cards. A card is written by a user or by the team; a card can be merged into another card. When users ask for the same thing, the team either publishes one of their cards (shareable, optionally with personal details removed, FB-0009) and merges the others into it, or writes its own card in its own words and merges the user cards into that. A card written by the team has the team as its author, is published when it is created and its text can be edited by operators at any time; it is how an empty-looking board is fixed on day one.

A merged card shows "merged into" the other card with a link and that card's stage, its own text stays as it was for its author, and its author and voters follow the other card. The other card's vote count is the number of distinct people among its own voters, the voters of the cards merged into it and their authors, recomputed in the same transaction on every vote, merge and unmerge. Merging can be undone completely, and a card is moved by merging it into another card in one step. Chains are not allowed: a card that is merged cannot receive merges.

Merging is owned by the board even when a tracker is connected (an amendment to FB-0005, which gave the tracker the stage and publication of every card): the card that receives merges is filed like any card and reports the distinct count, while merged cards report 0, so the tracker never counts a person twice. A duplicate link that comes from the tracker (Exponential's duplicate insights) is shown the same way, as merged. Prior art: Canny's merged posts, Exponential's duplicate insights.

## Considered options

- **Topics, a separate kind of card that groups user cards:** the first version of this ADR. Rejected the same day: it added a third word next to duplicate and merged for one action; a card written by the team and a merge cover everything a topic did.
- **Only rewriting user cards:** keeps one card per request, but the team cannot group many requests under one wording.

## Consequences

- `markDuplicate` becomes `merge` and works in tracker mode; "Duplicate" leaves the glossary.
- Merge and unmerge are update events for the merged card's author and voters (extends FB-0012; still data only).
- Only a published card can receive merges, because the authors of merged cards see it. When it stops being visible to other users (its author un-shares it, the team unpublishes or hides it, it is deleted), the cards merged into it stand on their own again. A forgotten author (FB-0011) does not change this: published cards stay, anonymised.
- Every user may vote on a card written by the team; operators may delete it only when nothing is merged into it, so no request is lost silently.
