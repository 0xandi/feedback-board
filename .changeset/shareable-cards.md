---
"feedback-board": minor
---

Shareable cards (FB-0009 amendment): the author ticks "Share on the public board" (`NewCard.shareable`, default from the new `shareDefault` config, `{ feature: false, bug: false }`, sent as `info.shareDefault`). Other users see a card only when it is shareable and published, whatever the tracker says. The author changes it at any time with `PATCH /cards/:id { shareable }` (outside the editable rule); operator `publish` of a card that is not shared is a `conflict`. Cards carry `shareable` for their author and operators; `exportUser` includes it; imported cards are not shared. `OutgoingCard.shareable` is new and `formatCardForTracker` adds a `Visibility:` line after `Kind:` (`VISIBILITY_LINE`). Schema version 3 adds `cards.shareable`.
