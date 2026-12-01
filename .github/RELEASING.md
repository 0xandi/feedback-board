# Releasing

Maintainer checklist. Only CI publishes; nobody runs `npm publish` from a laptop.

## Current state: dry run

`release.yml` stops at a dry run: merging the Version packages pull request runs the `publish (dry run)` job, which runs `npm run check:all`, packs the tarball, runs attw and the smoke test, runs `npm publish --dry-run` and uploads the tarball as the workflow artifact `npm-tarball-<version>`. Nothing reaches npm.

## How a release happens

1. Pull requests that ship add a changeset (`npx changeset`, see `.changeset/README.md`).
2. Every push to `main` runs `release.yml`. While changesets are pending it opens or updates the **Version packages** pull request (version bump, `CHANGELOG.md`, changesets deleted).
3. Merging that pull request runs the publish job.

## Checklist

1. All checks green on `main`; no pull request with an unconfirmed contract change pending.
2. Review the Version packages pull request: versions, `CHANGELOG.md` wording, "Breaking:" entries, `migrations.lock.json` update (once migrations exist).
3. If a migration changed the schema: a fixture for the new schema version exists in `test/migrations/fixtures/`.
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
- `release.yml`: publish job gets `environment: npm-publish`, `permissions: contents: write, id-token: write`, `publishConfig.provenance: true` in `package.json`, and `changeset publish` (via the changesets action's `publish-script`) instead of the dry run.
- After the first publish: "Require two-factor authentication and disallow tokens" on npm; no npm token stored in GitHub secrets.
- SECURITY.md response times and contact confirmed.
