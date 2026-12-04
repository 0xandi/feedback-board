# Releasing

Maintainer checklist. Only CI publishes; nobody runs `npm publish` from a laptop.

## Current state

Releasing is one action: merge the Version packages pull request (Andi, or an agent when Andi says "release feedback-board"). `release.yml` then runs `build` (checks and the tarball), `publish` (trusted publishing through the `npm-publish` environment, which only allows protected branches; no approval step) and `release` (tag `v<version>` and a GitHub release with the changelog section and the tarball). 0.1.0 was the first version (bootstrap token), 0.1.1 the first through trusted publishing.

## How a release happens

1. Pull requests that ship add a changeset (`npx changeset`, see `.changeset/README.md`).
2. Every push to `main` runs `release.yml`. While changesets are pending it opens or updates the **Version packages** pull request (version bump, `CHANGELOG.md`, changesets deleted).
3. Close and reopen that pull request so CI runs on it (see "Known gaps"), wait until GitHub shows it mergeable, then merge it. Build, publish and release run on their own. If one of them fails, fix the cause; the next push to `main` retries, because a version that is not on npm yet is always released.

## Real publish: two jobs

Publishing is split so that no code from a dependency ever runs next to a token that can publish.

1. **`build`** (`permissions: contents: read`, no environment, no secrets): checkout with `persist-credentials: false`, `npm ci`, `npm run check:all`, `npm pack`, attw, the smoke test and `npm publish --dry-run` on the tarball, then upload the tarball as a workflow artifact and hand its file name and sha256 to the next job as job outputs. All dependency code (install scripts, build tools, tests) runs here, where there is nothing to steal.
2. **`publish`** (`needs: build`, `environment: npm-publish` (protected branches only), `permissions: contents: read, id-token: write`): no checkout of build tooling and no `npm ci`. It sets up Node 24 (npm >= 11.5.1, no `registry-url`), downloads the artifact, checks the tarball against the sha256 output of job 1, and runs `npm publish <tarball> --access public --provenance`. Trusted publishing (OIDC) authenticates it; no npm token exists (except once, see "First publish").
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
4. Merge. Nothing to approve.
5. Check npm: version, provenance badge, `npm view <name> dependencies` is empty, tarball file list.
6. Install the new version in nuro's dev setup and run its board tests before deploying nuro.
7. 1.0 step (once): nuro has run the board in production for about a month with no open contract changes; open a pull request with a `major` changeset and the `allow-major` label; from then on breaking means `major`.

## Known gaps

- The Version packages pull request is opened with the workflow's `GITHUB_TOKEN`, and GitHub does not run workflows for pull requests created by that token. Until a GitHub App token is used for the changesets action, close and reopen that pull request (or push an empty commit to its branch) to run CI on it.
- The repo setting "Allow GitHub Actions to create and approve pull requests" must be on for step 2.

## First publish (done, 0.1.0)

npm accepts a trusted publisher only for a package that already exists, so 0.1.0 was published from CI with a short-lived granular token (environment secret `NPM_TOKEN`), deleted right after together with the token on npmjs.com. The `publish` job still writes `~/.npmrc` only when `NPM_TOKEN` is set; it must stay unset. npm settings of the package: trusted publisher GitHub Actions, `0xandi/feedback-board`, workflow `release.yml`, environment `npm-publish`, "Allow npm publish" on; publishing access "Require two-factor authentication and disallow bypass 2fa tokens".

## Done before the first publish

- Name `feedback-board` (unscoped), MIT, copyright Andi Stanner.
- Repository public (npm provenance is not generated for private repositories), with rewritten history (noreply author addresses).
- npm account `0xandi` with 2FA; trusted publisher set up, tokens disallowed, no npm token exists.
- GitHub: environment `npm-publish` (protected branches only; no required reviewer since 0.1.1, merging the Version packages pull request is the human decision), private vulnerability reporting, Dependabot alerts and security updates, secret scanning with push protection, branch protection on `main` with the CI checks required, label `allow-major`, Actions allowed to create pull requests.
- SECURITY.md response times confirmed (acknowledgement in 7 days, fix or plan in 30, disclosure within 90).
- `release.yml`: `build` without secrets, `publish` with `environment: npm-publish` and `id-token: write` publishing the checked tarball, `release` for tag and GitHub release; `publishConfig` with public access and provenance.

