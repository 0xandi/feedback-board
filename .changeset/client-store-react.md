---
"feedback-board": minor
---

Client store and React hooks. New `feedback-board/client` with `createBoardClient({ baseUrl, fetch?, locale?, messages?, initial?, context?, hintDebounceMs?, hintMinLength? })`: a framework-free store with `subscribe` / `getSnapshot`, optimistic votes with rollback (one request in flight per card, last click wins), typed `Result` values with `ClientError` codes (`invalid`, `unauthorized`, `forbidden`, `not_found`, `conflict`, `limit`, `rate`, `network`, `server`), duplicate hints (debounce, abort, cache), updates with optimistic `markSeen`, changelog, operator actions and hydration from `board.api` results. Under 5 KB min+gzip with English built in. New `feedback-board/react` (React >= 19 as an optional peer dependency): `BoardProvider`, `useBoardClient`, `useHydrate`, `useBoard`, `useVote`, `useDuplicateHints`, `useUpdates`, `useChangelog`. New message catalogue with `feedback-board/locales/en`, `es`, `fr`, `pt` and `it`.
