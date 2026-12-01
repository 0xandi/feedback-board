# Changesets

Every pull request that changes what ships (`src/`, or `package.json` outside `devDependencies`, `scripts` and `version`) adds a changeset: run `npx changeset` and commit the file it writes here.

Levels while the version is 0.x:

- `minor`: a breaking change. Start the summary with "Breaking:" and say what hosts change.
- `patch`: everything else.
- `major`: only for the 1.0 pull request, which carries the `allow-major` label. CI fails a `major` changeset in 0.x without it.

From 1.0 on, breaking means `major`. CI also checks the level against the `contract/` diff (see `scripts/check-changeset-level.mjs`). Release steps: `.github/RELEASING.md`.
