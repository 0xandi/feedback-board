---
"feedback-board": patch
---

Operator keys no longer vote or create user cards with `POST /cards` (403), so an agent cannot raise the voter counts `top` ranks by. A read by id prefix reports its card to `onOperatorRequest`. The CLI exits 3, not 2, on a 403: the key is valid but may not do the action (read-only key, or a stage the tracker decides).
