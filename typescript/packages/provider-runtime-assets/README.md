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

The getter validates the installed catalogue before returning its compiled
configuration. It reads packaged assets without calling a provider.

Other exported subpaths include `installed-runtime`, `worker-runtime`,
`installed-authoring`, `model-metadata`, and `trusted-composition`. Import a
specific subpath when selecting the data or composition required by your host.

Read the [Generate text](https://tokedex.artificialanalysis.ai/sdk/generate-text).
