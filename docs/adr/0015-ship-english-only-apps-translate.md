---
status: accepted
date: 2026-12-02
---

# Ship English only; apps translate

The package ships one message catalogue, English: built into `/client` and `/element`, and complete in `feedback-board/locales/en`. Apps that need another language pass their own catalogue through the existing `messages` option (typed by `Messages`, `UiMessages` and `FullMessages`; a partial object overrides only its keys, missing keys stay English) and set `locale` for plurals, numbers and dates. Reason: nobody on the team can review Spanish, French, Portuguese or Italian as a native speaker, and unreviewed machine translations shipped inside the package would reach every host's users as if they were checked.

## Considered options

- **Ship es, fr, pt and it as `feedback-board/locales/<code>`:** what 0.1 had. Rejected: the texts were machine drafted and nobody could review them; a wrong or clumsy text in a shipped module is a bug in every host.
- **Ship them marked as unreviewed:** hosts would still use them unchanged, and fixing a text would need a package release.

## Consequences

- The `./locales/es`, `./locales/fr`, `./locales/pt` and `./locales/it` exports are removed (a breaking change in 0.x, while the package is unpublished).
- The four drafts live in `examples/locales/` as starting points to copy and have reviewed. They are not in the published files; the tests and `npm run typecheck` check that they keep every English key.
- The English catalogue's keys stay a semver'd contract (`contract/messages.txt`): a new key is a new text every translating app has to add, and until it does that text shows in English.
