# Contributing

Thanks for your interest in Tokedex. We take contributions as GitHub issues. We do not accept pull requests from outside the Artificial Analysis team: we close them unreviewed.

## Open an issue

[Open an issue](https://github.com/ArtificialAnalysis/tokedex/issues/new) for:

- **A bug.** Say what you did, what you expected and what happened. For the gateway, include the image tag or commit, the client API, a minimal request, the HTTP status, the error body and the `x-request-id` response header. For the SDK, include the language, the package version and a short program that shows the problem.
- **A feature request.** Describe the job you are trying to do and where Tokedex gets in the way. That helps us more than a proposed design.
- **A docs problem.** Link the page and say what is wrong, missing or unclear.
- **A missing or wrong model, price or provider.** Name the model ID and the provider, and link the provider's own page for the correct value.

Search the [open issues](https://github.com/ArtificialAnalysis/tokedex/issues) first, and add to an existing one instead of opening a duplicate. Remove API keys, provider credentials and prompt text you cannot share before you post: issues are public.

In the gateway dashboard, **Open an issue on GitHub** under Help in the sidebar starts one with the release and browser details already filled in.

## Report a vulnerability privately

Do not open a public issue for a security problem. Follow [SECURITY.md](./SECURITY.md).

## Pull requests

The Artificial Analysis team writes and reviews every change to Tokedex, so we do not merge outside pull requests, small fixes included. Open an issue instead: a clear report with a reproduction is the fastest way to get a fix shipped. Changes are made and tested in Artificial Analysis's private repository and published here, so this repository runs no CI on pull requests.

You are welcome to fork the repository under the [MIT License](./LICENSE).

## The model catalogue

The model catalogue is `typescript/catalogue/` and the files generated from it: the codec facts (`*.generated.ts`), the provider runtime configuration and the parity goldens. Artificial Analysis's catalogue tooling produces it from reviewed provider data, and it is published here with the rest of the code. Don't edit those files by hand. To report a wrong or missing model, price or provider, open an issue (above).

Each part of Tokedex builds from the merged catalogue:
- the TypeScript SDK and the gateway, through `@tokedex/provider-runtime-assets`;
- the Python SDK, through `python/hatch_build.py`;
- the Rust SDK, through `rust/crates/tokedex-catalogue/build.rs`.

The next release publishes these catalogue changes with the SDKs and gateway image.

## Provider replay tests

From `typescript/`, run `pnpm exec vitest run --config ../scripts/sdk-runtime/vitest.live.config.mts` after building the SDK consumers described in `scripts/sdk-runtime/AGENTS.md`. The suite replays recorded provider responses. The passthrough replay suite uses `../scripts/sdk-runtime/vitest.passthrough.config.mts`.

## Code of conduct

Everyone who takes part in issues and discussions follows the [code of conduct](./CODE_OF_CONDUCT.md).
