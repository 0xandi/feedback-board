---
status: accepted
date: 2026-11-30
---

# Settings live in code, not in a settings screen

Every board setting (visibility per kind, tabs, author names, title and intro, submittable kinds, limits, tracker, changelog source, hooks) is one typed config passed to `createBoard()`, reviewable in git and changed by deploy. Hosts with spaces may pass `settings(space) => ({...})`. There is no settings table and no settings UI: they would need their own permissions, and secrets and hooks cannot live in a database anyway. The config stays plain data so a UI could store overrides later without a breaking change. The operator view changes cards, never settings.
