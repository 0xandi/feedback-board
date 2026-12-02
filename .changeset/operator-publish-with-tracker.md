---
"feedback-board": minor
---

Operators publish and unpublish with a tracker too (FB-0009 amendment of 2026-12-01). `api.publish`, `POST /cards/:id/publish` and the CLI's `publish`/`unpublish` no longer return `forbidden` when a tracker is configured: the board stores the operator decision next to the tracker's state, it overrides the tracker (unpublish hides the card at once), and sync never changes it. Text an operator rewrites with `publish` wins over text from the tracker and survives later syncs. A card the author did not share stays invisible to others whatever the decision; publishing it is still a `conflict`. The stage stays with the tracker (`setStage` is still `forbidden`). `operatorActions(info)` and `<feedback-board>` offer Publish/Unpublish with a tracker. Schema version 9 adds `cards.operator_published` and `cards.operator_text`.
