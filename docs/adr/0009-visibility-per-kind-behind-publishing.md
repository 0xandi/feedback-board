---
status: accepted
date: 2026-11-30
---

# Visibility is set per kind, and nothing is shown before it is published

Other users only ever see published cards: published by the tracker (Exponential `publishedAt`) or by an operator when there is no tracker. The team can rewrite a card's text before publishing, so personal details in a report never go public. Per kind, a visibility mode then decides what others see: `public` (published cards at every stage), `resolved` (only once done) or `private` (only your own cards). Authors always see their own cards and their stage. On published bug reports the vote reads "Affects me too".

## Considered options

- **v0.1's `visibility: "all"`:** showed unreviewed cards of public kinds to everyone. Removed.
- **All bug reports public:** bug reports carry the most private data (screenshots, amounts, addresses).

## Consequences

- Replaces v0.1's `visibility` and `publicKinds` options. Nothing is published yet, so this break needs no compatibility layer.
