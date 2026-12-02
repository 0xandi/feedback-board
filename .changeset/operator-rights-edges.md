---
"feedback-board": patch
---

Operator rights, weight pushes and `forgetUser` at the edges. `list` and `triage` with `options.space` check `isOperator` for the space being read (an operator key operates only its own space), so an operator of one space gets the non-operator view of another, and `triage` there is `forbidden`. Operators' lists keep done and closed cards older than 90 days. Weight changes are timestamped when they are written, not when their transaction began, so a vote that waited for a card lock is still pushed after a later one. `forgetUser` locks the user's rate-limit rows before the cards, as `vote` does, so the two no longer deadlock, and anonymised cards also lose `context`, `locale` and fill time. `hide` and `publish` answer `forbidden` to a non-operator before checking the body. A throwing `waitUntil` together with a throwing `onError` no longer rejects a committed request.
