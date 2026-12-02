# @tokedex/custom-models

Host integration for operator-declared OpenAI-compatible models. It compiles
custom model declarations and supplies the projection, adapter, and credential
interfaces used to serve them alongside the reviewed Tokedex catalogue.

## Install

```sh
npm install @tokedex/custom-models
```

## Use with the SDK

Applications can configure a custom model through `@tokedex/sdk`.

```sh
npm install @tokedex/sdk
```

```ts
import { Router } from '@tokedex/sdk';

const router = new Router({
  customModels: [{
    model: 'local-chat',
    protocol: 'openai.chat-completions',
    baseUrl: 'http://localhost:11434',
    upstreamModel: 'my-local-model',
  }],
});
```

Set `upstreamModel` to a model served by your OpenAI-compatible endpoint.

## Host integration

Direct integrations use `compileOperatorAuthority`,
`createOperatorProjectionRegistry`, `createOperatorAdapterRegistry`, and
`operatorCredentialPorts`. The host supplies admitted model declarations,
transport, and credential resolution.

Read the [custom-model documentation](https://tokedex.artificialanalysis.ai/sdk/custom-models)
for model IDs, discovery, credentials, and supported inputs.
