---
status: accepted
date: 2026-11-30
---

# Visibility is set per kind, and nothing is shown before it is published

Other users only ever see published cards: published by the tracker (Exponential `publishedAt`) or by an operator when there is no tracker. The team can rewrite a card's text before publishing, so personal details in a report never go public. Per kind, a visibility mode then decides what others see: `public` (published cards at every stage), `resolved` (only once done) or `private` (only your own cards). Authors always see their own cards and their stage. On published bug reports the vote reads "Affects me too".

## Amendment (2026-12-01): the author decides first

A card is shown to other users only when two things are true: its author ticked "Share on the public board" (the card is **shareable**) and the team published it. The checkbox is unticked by default for both kinds, because a pre-ticked box is not valid consent; hosts may change the default per kind in config. The board enforces it: a card that is not shareable is never shown to others, even if the tracker marks it published. The author may change it at any time, also after filing and publishing, because withdrawing consent must always be possible; un-sharing hides the card from others at once. The tracker receives the choice at filing time in the card trailer ("Visibility: team only (author did not share)"); later changes are enforced by the board only.

## Considered options

- **v0.1's `visibility: "all"`:** showed unreviewed cards of public kinds to everyone. Removed.
- **All bug reports public:** bug reports carry the most private data (screenshots, amounts, addresses).
- **An "Only for the team" opt-out:** makes sharing the norm and privacy the exception; publication would not rest on the author's choice.

## Consequences

- Replaces v0.1's `visibility` and `publicKinds` options. Nothing is published yet, so this break needs no compatibility layer.
