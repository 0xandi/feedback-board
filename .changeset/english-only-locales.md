---
"feedback-board": minor
---

Breaking: the package ships English only (ADR 0015). Removed the `feedback-board/locales/es`, `/fr`, `/pt` and `/it` exports; `feedback-board/locales/en` stays. Apps translate through the `messages` option of `createBoardClient()` or `<feedback-board>` (typed by `Messages`, `UiMessages`, `FullMessages`; a partial object overrides only its keys). The former catalogues are in `examples/locales/` in the repository as machine-drafted starting points to copy and have reviewed; they are not part of the package.
