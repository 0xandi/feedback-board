# Releasing

Maintainer checklist. Only CI publishes; nobody runs `npm publish` from a laptop.

## Current state: dry run

`release.yml` stops at a dry run: merging the Version packages pull request runs the `publish (dry run)` job, which runs `npm run check:all`, packs the tarball, runs attw and the smoke test, runs `npm publish --dry-run` and uploads the tarball as the workflow artifact `npm-tarball-<version>`. Nothing reaches npm.

## How a release happens

1. Pull requests that ship add a changeset (`npx changeset`, see `.changeset/README.md`).
2. Every push to `main` runs `release.yml`. While changesets are pending it opens or updates the **Version packages** pull request (version bump, `CHANGELOG.md`, changesets deleted).
3. Merging that pull request runs the publish job.

## Real publish: two jobs

Publishing is split so that no code from a dependency ever runs next to a token that can publish.

1. **`build`** (`permissions: contents: read`, no environment, no secrets): checkout with `persist-credentials: false`, `npm ci`, `npm run check:all`, `npm pack`, attw and the smoke test on the tarball, then upload the tarball and its sha256 as a workflow artifact. All dependency code (install scripts, build tools, tests) runs here, where there is nothing to steal.
2. **`publish`** (`needs: build`, `environment: npm-publish` with Andi as required reviewer, `permissions: contents: read, id-token: write`): no checkout of build tooling and no `npm ci`. It downloads the artifact, checks the tarball against the sha256 from job 1, sets up Node 24 (npm >= 11.5.1, no `registry-url`), and runs `npm publish <tarball> --provenance --access public`. Trusted publishing (OIDC) authenticates it; no npm token exists.
3. Tags and the GitHub release are created afterwards by a step with `contents: write` that only runs `git`/`gh` commands, never package code.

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

## Before the first real publish (with Andi)

- Brand chosen and applied (package name in `package.json`, README and pending changesets).
- Repository public (npm provenance is not generated for private repositories).
- npm: account with 2FA, trusted publisher for this repo, workflow `release.yml`, environment `npm-publish`.
- GitHub: environment `npm-publish` with Andi as required reviewer, private vulnerability reporting on, Dependabot alerts on, branch protection on `main` with the CI checks required, label `allow-major`.
- `release.yml`: replace the dry-run job with the two jobs above (`build` without secrets, `publish` with `environment: npm-publish` and `id-token: write` publishing the checked tarball); `publishConfig.provenance: true` in `package.json`. Not `changeset publish` in a job that ran `npm ci`: that would put dependency code next to the OIDC token.
- After the first publish: "Require two-factor authentication and disallow tokens" on npm; no npm token stored in GitHub secrets.
- SECURITY.md response times and contact confirmed.
