---
status: accepted
date: 2026-11-30
---

# Visibility is set per kind, and nothing is shown before it is published

Other users only ever see published cards: published by the tracker (Exponential `publishedAt`) or by an operator when there is no tracker. The team can rewrite a card's text before publishing, so personal details in a report never go public. Per kind, a visibility mode then decides what others see: `public` (published cards at every stage), `resolved` (only once done) or `private` (only your own cards). Authors always see their own cards and their stage. On published bug reports the vote reads "Affects me too".

## Amendment (2026-12-01): the author decides first

A card is shown to other users only when two things are true: its author ticked "Share on the public board" (the card is **shareable**) and the team published it. The checkbox is unticked by default for both kinds, because a pre-ticked box is not valid consent; hosts may change the default per kind in config. The board enforces it: a card that is not shareable is never shown to others, even if the tracker marks it published. The author may change it at any time, also after filing and publishing, because withdrawing consent must always be possible; un-sharing hides the card from others at once. The tracker receives the choice at filing time in the card trailer ("Visibility: team only (author did not share)"); later changes are enforced by the board only.

## Amendment (2026-12-01): operators can publish with a tracker too

With a tracker, operators also publish and unpublish on the board (CLI `publish`/`unpublish`, the web component, `api.publish`). The board keeps its own operator decision next to the tracker's state: not set (follow the tracker), published, or unpublished. A card is shown to other users when it is shareable and either the operator published it, or no operator decision is set and the tracker marks it published. `unpublish` hides the card at once, whatever the tracker says. Sync never changes the operator decision. Text the operator gives with `publish` (title, body) wins over text from the tracker. The stage stays tracker-owned when a tracker is configured, because two writers would conflict on every sync. With a tracker, an operator may publish a card its author did not share: the decision is recorded and takes effect once the author shares the card, and until then the card stays invisible to others. Without a tracker that is a `conflict`, because there publishing is the only step left before others see the card. Without a tracker publication follows `published_at`; publishing or unpublishing then also clears an operator decision left from an earlier tracker setup, so it cannot override the operator's new choice (decided 2026-12-02).

## Amendment (2026-12-02): team cards are seen in every mode

A card written by the team (FB-0014) is shown to every user of the space once published, whatever its kind's mode: it holds the team's words, not a user's. The modes keep applying to cards written by users. Details in the FB-0014 amendment of the same date.

## Considered options

- **v0.1's `visibility: "all"`:** showed unreviewed cards of public kinds to everyone. Removed.
- **All bug reports public:** bug reports carry the most private data (screenshots, amounts, addresses).
- **An "Only for the team" opt-out:** makes sharing the norm and privacy the exception; publication would not rest on the author's choice.

## Consequences

- Replaces v0.1's `visibility` and `publicKinds` options. Nothing is published yet, so this break needs no compatibility layer.
