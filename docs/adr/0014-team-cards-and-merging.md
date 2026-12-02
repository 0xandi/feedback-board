---
status: accepted
date: 2026-12-01
---

# The team writes cards and merges cards, and merging belongs to the board

There is one kind of card and one way to group cards. A card is written by a user or by the team; a card can be merged into another card. When users ask for the same thing, the team either publishes one of their cards (shareable, optionally with personal details removed, FB-0009) and merges the others into it, or writes its own card in its own words and merges the user cards into that. A card written by the team has the team as its author, is published when it is created and its text can be edited by operators at any time; it is how an empty-looking board is fixed on day one.

A merged card shows "merged into" the other card with a link and that card's stage, its own text stays as it was for its author, and its author and voters follow the other card. The other card's vote count is the number of distinct people among its own voters, the voters of the cards merged into it and their authors, recomputed in the same transaction on every vote, merge and unmerge. Merging can be undone completely, and a card is moved by merging it into another card in one step. Chains are not allowed: a card that is merged cannot receive merges.

Merging is owned by the board even when a tracker is connected (an amendment to FB-0005, which gave the tracker the stage and publication of every card): the card that receives merges is filed like any card and reports the distinct count, while merged cards report 0, so the tracker never counts a person twice. A duplicate link that comes from the tracker (Exponential's duplicate insights) is shown the same way, as merged. Prior art: Canny's merged posts, Exponential's duplicate insights.

## Amendment (2026-12-02): who sees team cards, and which cards receive merges

This amends FB-0009 for team cards and narrows "any card can be merged into another published card" from the PRD.

- **Team cards are seen by every user in every visibility mode**, once published (they are published on creation; hidden ones are not). A `private` or `resolved` kind hides other users' cards to protect what users wrote; a team card holds the team's own words, and user story 1 of the PRD asks for exactly this: clear, public requests even when users' cards are private. Every user may vote on it.
- **Only a card every user of the space sees can receive merges**: a team card, or a user card that is shareable, published and shown to others by its kind's mode (any stage in `public`, done in `resolved`, never in `private`). "Published" alone is not enough, because a merged card shows the receiving card's title and stage to its author and voters, and with `private` or `resolved` modes (or an un-shared card) they would see a card FB-0009 hides from them. So in a `private` kind only team cards receive merges, and in a `resolved` kind only team cards and done cards. Tracker duplicate links follow the same rule and are ignored otherwise.
- When a receiving card stops being shown to every user (un-shared, unpublished, hidden, or out of done in a `resolved` kind), its merged cards stand on their own again, and their `unmerged` update no longer names it.
- An operator's unmerge of a card the tracker merged is kept: later tracker duplicate links do not merge that card again until an operator merges it.

## Considered options

- **Topics, a separate kind of card that groups user cards:** the first version of this ADR. Rejected the same day: it added a third word next to duplicate and merged for one action; a card written by the team and a merge cover everything a topic did.
- **Only rewriting user cards:** keeps one card per request, but the team cannot group many requests under one wording.

## Consequences

- `markDuplicate` becomes `merge` and works in tracker mode; "Duplicate" leaves the glossary.
- Merge and unmerge are update events for the merged card's author and voters (extends FB-0012; still data only).
- Only a published card can receive merges, because the authors of merged cards see it. When it stops being visible to other users (its author un-shares it, the team unpublishes or hides it, it is deleted), the cards merged into it stand on their own again. A forgotten author (FB-0011) does not change this: published cards stay, anonymised.
- Every user may vote on a card written by the team; operators may delete it only when nothing is merged into it, so no request is lost silently.
