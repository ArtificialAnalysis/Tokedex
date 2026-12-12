# Release workflows

The private repository tests and exports Tokedex. It preserves this `.github/` directory and generates `release.json` only for an explicit release. The manifest records the requested `version`, `channel` (stable or prerelease) and the version to keep in stable documentation and Helm (`stable`). Later ordinary exports carry the manifest forward unchanged.

## Before the first cut

Keep the existing admin-only version tag rules and registry credentials. Use a local `gh` session signed in to GitHub.com as a maintainer allowed to create protected `v*` tags. No personal token goes into Actions.

After the workflow has run on main, add **Tokedex docs ready** to the production project's [Vercel Deployment Checks](https://vercel.com/docs/deployment-checks). Keep automatic domain assignment enabled. Verify the check on an ordinary merge before the first release export. Vercel builds on main and waits for this check before assigning the production domain.

## Review and release

1. Review the export, version and public IDs. An internal PR changing the version rehearses all four builds without registry credentials. Workflow PRs rehearse an RC. Actions → Tokedex release → Run workflow is always a dry run. Forks cannot run the jobs.
2. Merge the reviewed `export/aa-router` PR after the rehearsal passes. A new version on main reports **Awaiting release tag**. The merge itself publishes nothing. Ordinary merges clear the docs check once any prior release is complete.
3. Before another merge, run the command printed in the merge workflow summary from the root of a Tokedex clone. Use the exact reviewed version, for example `node .github/release.mjs start 1.2.4-rc.1`. Append `--dry-run` to preview the tag and commit without creating it. The command fetches main from `origin` without changing your working files, checks the merged PR, version and stable pins, then uses your local `gh` login to tag the export that introduced the manifest. If an ordinary merge lands first, the same command still targets the original export. After publication, rerun the failed docs check on the later merge.
4. Follow [Tokedex release](https://github.com/ArtificialAnalysis/Tokedex/actions/workflows/release.yml). Actions checks the new tag against the merged export again, publishes and verifies all four distributions, creates the GitHub release and reports **Tokedex docs ready** on the same commit.

- Stable versions such as `1.2.3` use `latest`. A candidate such as `1.2.4-rc.1` uses `next` on npm and Docker Hub, `1.2.4rc1` on PyPI and the original version on crates.io. It is marked as a GitHub prerelease. Keep the stable image, badge, examples and Docker Hub description unchanged. The other supported suffixes are `preview.N`, `alpha.N` and `beta.N`. To promote a candidate, prepare a new stable export.
- If a publisher fails, fix its configuration or wait for the registry, then **re-run failed jobs** on the same run before merging another release. Publication across registries is not atomic. Some artifacts might already be visible. Existing npm, Python and Rust artifacts must match. For Docker, both architecture tags and the version index must match the tested archives. A digest conflict stops publication before channel promotion. Never move a tag. A different commit requires a fresh version.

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
