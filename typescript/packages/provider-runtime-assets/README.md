# @tokedex/provider-runtime-assets

Packaged provider catalogue, compiled routing configuration, and trusted runtime
composition used by Tokedex hosts. The package includes the generated data
needed to load the reviewed catalogue from an installed npm package.

The `tokedex` package loads these assets automatically. Host integrations
can use the exported subpaths directly.

## Install

```sh
npm install @tokedex/provider-runtime-assets
```

## Read installed configuration

```ts
import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';

const configuration = getCompiledProviderConfiguration();
```

The getter checks each installed section against its own content digest before
returning the compiled configuration. The package build validates that
configuration in full and records the digest of what it proved; a process
whose installed bytes carry that digest takes the build's validation, and any
other validates in full on first read. It reads packaged assets without calling
a provider.

Other exported subpaths include `installed-runtime`, `worker-runtime`,
`installed-authoring`, `model-metadata`, and `trusted-composition`. Import a
specific subpath when selecting the data or composition required by your host.

Read the [Generate text](https://tokedex.artificialanalysis.ai/sdk/generate-text).
