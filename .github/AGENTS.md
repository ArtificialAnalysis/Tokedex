# Release workflows

The private repository tests and exports Tokedex. It preserves this `.github/` directory and generates `release.json` only for an explicit release. The manifest records the requested `version`, `channel` (stable or prerelease) and the version to keep in stable documentation and Helm (`stable`). Later ordinary exports carry the manifest forward unchanged.

## Before the first cut

1. Create a GitHub App installed only on Tokedex, with Contents read/write and Pull requests read access. Restrict the `release-tags` Actions environment to the `main` branch. Store the App's client ID in its `RELEASE_APP_CLIENT_ID` variable and its private key in the `RELEASE_APP_PRIVATE_KEY` environment secret. No registry job receives this key.
2. Version tags are protected. Keep updates and deletions restricted to admins. Put creation of `v*` in a separate [tag ruleset](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository) that allows admins and this App. Activate the creation rule before removing the overlapping creation restriction from the existing admin-only rule. Do not grant the App a bypass for branch rules, tag updates or deletions.
3. After merging the workflow setup and seeing **Tokedex docs ready** run on main, open the Vercel project’s Deployment Checks settings and add that GitHub check for production. Keep automatic domain assignment enabled. Verify the check on an ordinary merge before merging a release export. The [Vercel integration](https://vercel.com/docs/deployment-checks) builds on main and waits for this check before assigning the production domain. The workflow needs no Vercel credentials.

## Review and release

- Review the export, version and public IDs before pushing the branch. Only a new version from an in-repository `export/aa-router` PR merged to `main` can publish. Ordinary exports, workflow changes and manual tag pushes do not publish.
- On an internal release PR, `release.yml` builds the four distributions without publishing or passing registry credentials. A workflow PR rehearses an RC. Actions → Tokedex release → Run workflow accepts a version for a dry run only. Forks cannot run the jobs.
- Merge a release export after its dry run passes. That merge authorizes publication. The workflow reserves the tag on the merged commit, runs the four publishers, checks the public artifacts, then publishes the GitHub release and clears the docs check. Never create the tag by hand.
- Stable versions such as `1.2.3` use `latest`. A candidate such as `1.2.4-rc.1` uses `next` on npm and Docker Hub, `1.2.4rc1` on PyPI and the original version on crates.io. It is marked as a GitHub prerelease. Keep the stable image, badge, examples and Docker Hub description unchanged. The other supported suffixes are `preview.N`, `alpha.N` and `beta.N`. To promote a candidate, prepare a new stable export.
- If a publisher fails, fix its configuration or wait for the registry, then **re-run failed jobs** on the same run before merging another release. Publication across registries is not atomic. Some artifacts might already be visible. Existing npm, Python and Rust artifacts must match. Never move a tag. A different commit requires a fresh version.

| Publisher | Required Actions configuration |
| --- | --- |
| npm | `NPM_TOKEN` |
| PyPI | `PYPI_API_TOKEN` |
| crates.io | `CARGO_REGISTRY_TOKEN` |
| Docker Hub | Variable `DOCKERHUB_USERNAME` and secret `DOCKERHUB_TOKEN` with image push and Repository Edit access |

## Changing a workflow

Keep workflow edits in their own public PR. Pass expressions through quoted environment variables, disable checkout credential persistence and pin action refs. Before pushing, run from the repository root

```sh
node --test .github/release.test.mjs
scripts/install-linters.sh "${TMPDIR:-/tmp}/tokedex-linters"
"${TMPDIR:-/tmp}/tokedex-linters/actionlint" -shellcheck "${TMPDIR:-/tmp}/tokedex-linters/shellcheck" \
  -ignore 'label "blacksmith-[^"]+" is unknown'
```

Only the Blacksmith runner label warning is ignored.
