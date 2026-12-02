# Release Workflows

This repository's CI only publishes releases. Every validation run (tests, lint, parity, docs, self-host, the gateway image checks and the paid live provider suite) happens upstream, in Artificial Analysis's private repository, before the code is exported here. Nothing here runs on a pull request, a merge or a schedule.

## Where `.github/` Comes From

Everything outside `.github/` is a verbatim copy of a folder in the private repository, pushed by an export script; don't edit it here. The export never reads or writes `.github/`, so this directory is maintained by hand in this repository and is the only part changed here.

## Workflows

Each runs only in `ArtificialAnalysis/Tokedex`, and only when a `v*` tag is pushed.

| Workflow | Publishes | Trigger | Needs |
|---|---|---|---|
| `npm-publish.yml` | the TypeScript SDK packages and the CLI to npm, with restricted access until launch | a `v*` tag | secret `NPM_TOKEN` |
| `pypi-publish.yml` | the `tokedex` Python distribution to PyPI | a `v*` tag | secret `PYPI_API_TOKEN` |
| `crates-publish.yml` | the Rust crate family to crates.io | a `v*` tag | secret `CARGO_REGISTRY_TOKEN` |
| `gateway-publish.yml` | `tokedex/gateway` to Docker Hub | a `v*` tag | variable `DOCKERHUB_USERNAME`, secret `DOCKERHUB_TOKEN` |

`gateway-publish.yml` resolves the version from the tag, builds the image on a native amd64 and arm64 runner, checks each with `docker/verify-compiled-gateway-image.ts`, then pushes both by digest, joins them in one version manifest, promotes it to `latest` or `next`, and syncs the Docker Hub page from `docker/README.md` (`docker/sync-dockerhub-docs.mjs`). `DOCKERHUB_USERNAME` is the Docker ID for a personal token or the organization namespace for an organization token; the token needs image push and Repository Edit access.

Each workflow verifies the artifact it publishes. The npm workflow installs Gitleaks for the CLI archive check. The PyPI and crates.io workflows scan their staged source with Gitleaks. The Docker Hub workflow runs the gateway image verifier on each architecture before uploading the tested images.

## Cutting a Release

1. Pick an export commit on `main`: one the export script pushed after the private repository's CI passed.
2. In GitHub's Releases UI, draft a new release and create the tag `vX.Y.Z` on that commit. A prerelease is `vX.Y.Z-<suffix>`; for PyPI the suffix must be `preview.N`, `alpha.N`, `beta.N` or `rc.N`.
3. Publish the release. The tag starts all four workflows. A plain version goes to npm's and Docker Hub's `latest`; a prerelease goes to `next`.

A failed workflow can be re-run from its run page. The npm, PyPI and crates.io publishers skip a file the registry already has with the same bytes and fail on one with different bytes, so a re-run after a partial publish completes the missing pieces. The Docker Hub publish pushes and retags the image again.

## Changing a Workflow

A change to any of these changes how releases ship, so keep it in its own pull request. Pass `${{ }}` values to scripts through `env:` and quote them as `"$NAME"`, check out with `persist-credentials: false`, and give every action an explicit ref. Before pushing, from the repository root:

```sh
scripts/install-linters.sh "${TMPDIR:-/tmp}/tokedex-linters"
"${TMPDIR:-/tmp}/tokedex-linters/actionlint" -shellcheck "${TMPDIR:-/tmp}/tokedex-linters/shellcheck" \
  -ignore 'label "blacksmith-[^"]+" is unknown'
```

The `-ignore` pattern only silences Blacksmith's runner labels, which actionlint doesn't know; every other finding is real.
