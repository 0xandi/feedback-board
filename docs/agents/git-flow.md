---
trunk: main
featureBase: main
deployTrigger: main
promotionChain:
  - main
---

# Git flow for this repo

**Model**: trunk-based

**Promotion chain**: `main`

- **featureBase** (`main`): every PR targets this branch. CI must be green before merging.
- **deployTrigger** (`main`): there is no deploy; pushes to `main` run `.github/workflows/release.yml`, which opens or updates the Version packages pull request, and merging that one builds, publishes to npm and creates the GitHub release (see `.github/RELEASING.md`).

Pull requests that change what ships add a changeset (`npx changeset`, see `.changeset/README.md`).

## How skills use this file

- `/ship-ticket` reads `featureBase` to set the base branch of new PRs.
- `/setup-merge-hook` reads `deployTrigger` to set the `on.pull_request.branches` filter for the GitHub Action.
