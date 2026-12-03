# Releasing

Maintainer checklist. Only CI publishes; nobody runs `npm publish` from a laptop.

## Current state

Merging the Version packages pull request runs three jobs in `release.yml`: `build` (checks and the tarball), `publish` (waits for Andi's approval of the `npm-publish` environment, then publishes) and `release` (tag `v<version>` and a GitHub release with the changelog section and the tarball).

## How a release happens

1. Pull requests that ship add a changeset (`npx changeset`, see `.changeset/README.md`).
2. Every push to `main` runs `release.yml`. While changesets are pending it opens or updates the **Version packages** pull request (version bump, `CHANGELOG.md`, changesets deleted).
3. Merging that pull request runs build, publish and release. Approve the `npm-publish` deployment in the workflow run (Actions, the Release run, "Review deployments").

## Real publish: two jobs

Publishing is split so that no code from a dependency ever runs next to a token that can publish.

1. **`build`** (`permissions: contents: read`, no environment, no secrets): checkout with `persist-credentials: false`, `npm ci`, `npm run check:all`, `npm pack`, attw, the smoke test and `npm publish --dry-run` on the tarball, then upload the tarball as a workflow artifact and hand its file name and sha256 to the next job as job outputs. All dependency code (install scripts, build tools, tests) runs here, where there is nothing to steal.
2. **`publish`** (`needs: build`, `environment: npm-publish` with Andi as required reviewer, `permissions: contents: read, id-token: write`): no checkout of build tooling and no `npm ci`. It sets up Node 24 (npm >= 11.5.1, no `registry-url`), downloads the artifact, checks the tarball against the sha256 output of job 1, and runs `npm publish <tarball> --access public --provenance`. Trusted publishing (OIDC) authenticates it; no npm token exists (except once, see "First publish").
3. **`release`** (`needs: publish`, `permissions: contents: write`): creates the tag `v<version>` and the GitHub release with that version's `CHANGELOG.md` section and the published tarball. It only runs `gh`, never package code.

The `version` job (opens the Version packages pull request) holds `contents: write` and `pull-requests: write`, so it checks out with `persist-credentials: false` and installs with `npm ci --ignore-scripts`; the changesets action pushes through the GitHub API with the token from env.

## Migrations

- `migrations.lock.json` holds a sha256 of every migration's name and SQL. A migration is locked in the pull request that adds it (`npm run migrations:lock`, commit the file); from the moment that pull request merges it is shipped and never edited: the `migrations` CI job fails when a locked migration hashes differently, is removed, or when a pull request changes a lock entry that exists on `main`. A schema change is always a new migration.
- While a new migration is still on its pull request branch, change it freely: delete its line from the lock and run `npm run migrations:lock` again.
- `releases` maps each published version to the highest migration it shipped; `npm run version-packages` adds it.
- The upgrade test (`test/migrations/upgrade.test.ts`) applies migrations up to every version, seeds `test/migrations/fixtures/<N>.sql`, runs `migrate()` and compares with a fresh install, on PGlite and Postgres 14, 17 and 18.

## Checklist

1. All checks green on `main`; no pull request with an unconfirmed contract change pending.
2. Review the Version packages pull request: versions, `CHANGELOG.md` wording, "Breaking:" entries, and the new `releases` entry in `migrations.lock.json` (added by `npm run version-packages`).
3. If a migration changed the schema: a fixture for the new schema version exists in `test/migrations/fixtures/` (the upgrade test fails for a released version without one).
4. Merge, then approve the `npm-publish` environment run (once real publishing is on).
5. Check npm: version, provenance badge, `npm view <name> dependencies` is empty, tarball file list.
6. Install the new version in nuro's dev setup and run its board tests before deploying nuro.
7. 1.0 step (once): nuro has run the board in production for about a month with no open contract changes; open a pull request with a `major` changeset and the `allow-major` label; from then on breaking means `major`.

## Known gaps

- The Version packages pull request is opened with the workflow's `GITHUB_TOKEN`, and GitHub does not run workflows for pull requests created by that token. Until a GitHub App token is used for the changesets action, close and reopen that pull request (or push an empty commit to its branch) to run CI on it.
- The repo setting "Allow GitHub Actions to create and approve pull requests" must be on for step 2.

## First publish (once)

npm accepts a trusted publisher only for a package that already exists, so the first version is published with a short-lived token, still from CI:

1. Andi creates a granular access token on npmjs.com (read and write, shortest expiry, "bypass 2FA" so CI can use it) and stores it as the environment secret `NPM_TOKEN` of `npm-publish` (repo Settings, Environments). It never goes anywhere else.
2. Close and reopen the Version packages pull request so CI runs on it; review and merge it; approve the `npm-publish` deployment. The `publish` job writes the token to `~/.npmrc` only when `NPM_TOKEN` is set and removes it afterwards.
3. On npmjs.com, package `feedback-board`, Settings: trusted publisher GitHub Actions, owner `0xandi`, repository `feedback-board`, workflow `release.yml`, environment `npm-publish`. Then "Require two-factor authentication and disallow tokens". Delete the token on npmjs.com and the `NPM_TOKEN` secret on GitHub.
4. A new trusted publisher expires unless a publish uses it within 2 days: ship a small patch release through it right away, without `NPM_TOKEN`.

## Done before the first publish

- Name `feedback-board` (unscoped), MIT, copyright Andi Stanner.
- Repository public (npm provenance is not generated for private repositories), with rewritten history (noreply author addresses).
- npm account `0xandi` with 2FA.
- GitHub: environment `npm-publish` with Andi as required reviewer (protected branches only), private vulnerability reporting, Dependabot alerts and security updates, secret scanning with push protection, branch protection on `main` with the CI checks required, label `allow-major`, Actions allowed to create pull requests.
- `release.yml`: `build` without secrets, `publish` with `environment: npm-publish` and `id-token: write` publishing the checked tarball, `release` for tag and GitHub release; `publishConfig` with public access and provenance.

Still open: SECURITY.md response times confirmed by Andi.
