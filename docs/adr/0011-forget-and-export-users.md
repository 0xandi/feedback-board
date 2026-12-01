---
status: accepted
date: 2026-11-30
---

# Forgetting a user anonymises their published cards

`api.forgetUser(userId)` deletes the user's votes, follows and unpublished cards, and removes the author from their published cards while keeping the reviewed text, so other users do not lose requests they voted for. `api.exportUser(userId)` returns their cards, votes and follows as JSON. Weight snapshots drop on the next sync. Hosts must call `forgetUser` from their own account deletion; the board cannot see when a host deletes a user.

## Considered options

- **Delete everything:** a published request with 40 other voters would vanish.
- **Anonymise everything:** keeps unreviewed text that may contain personal details.
