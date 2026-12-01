---
status: accepted
date: 2026-11-30
---

# The board exposes updates; it never sends notifications

The board records stage changes as card events and gives each follower (author and voters) a seen marker. `api.updates(user)` returns unseen updates and `api.markSeen()` clears them; a client hook feeds an unread badge. Which stages produce an update is configurable (default planned, done, closed). The board sends no mail, digest or push: each host decides how to inform people, and an optional `onUpdate(card, followers)` hook exists for hosts that want to push elsewhere.

## Considered options

- **One mail per stage change:** many mails to people who only clicked a vote.
- **A built-in daily digest with unsubscribe:** mail delivery, localisation and opt-out are the host's business, not the board's.
