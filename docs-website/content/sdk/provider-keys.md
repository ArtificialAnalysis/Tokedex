---
title: Provider keys
description: Give the Router a key for each provider whose models you call, from the environment or in code.
---

# Provider keys

Set a provider's key, and the Router can call every built-in model that provider runs.

```ts tab=keys-open
import { Router } from '@tokedex/sdk';

const router = new Router();
const ready = new Set((await router.models.list()).map((row) => row.id));

for (const model of ['{{models.openai}}', '{{models.anthropic}}', '{{models.google}}']) {
  console.log(`${model}: ${ready.has(model) ? 'ready' : 'no key'}`);
}
```

```python tab=keys-open
from tokedex import Router

with Router() as router:
    ready = {row.id for row in router.models.list()}
    for model in ["{{models.openai}}", "{{models.anthropic}}", "{{models.google}}"]:
        print(f"{model}: {'ready' if model in ready else 'no key'}")
```

```rust tab=keys-open
use std::collections::HashSet;

use tokedex::Router;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let ready: HashSet<String> = router.models().list().await?.into_iter().map(|row| row.id).collect();
    for model in ["{{models.openai}}", "{{models.anthropic}}", "{{models.google}}"] {
        println!("{model}: {}", if ready.contains(model) { "ready" } else { "no key" });
    }
    Ok(())
}
```

```text
{{models.openai}}: ready
{{models.anthropic}}: ready
{{models.google}}: no key
```

This output is from a shell with `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` set. Listing models sends nothing to a provider, so it costs nothing.

## Provider key variables

| Provider | Variable |
|---|---|
| Agnes AI | `AGNES_API_KEY` |
| Alibaba Cloud Model Studio | `DASHSCOPE_API_KEY` |
| Amazon Bedrock | `AWS_BEDROCK_REGION` and [workload identity](/sdk/workload-identity#amazon-bedrock), or the region and either `AWS_BEDROCK_API_KEY` or `AWS_BEDROCK_ACCESS_KEY_ID` and `AWS_BEDROCK_SECRET_ACCESS_KEY` (plus `AWS_BEDROCK_SESSION_TOKEN` for temporary credentials) |
| Anthropic | `ANTHROPIC_API_KEY` |
| Arcee | `ARCEE_API_KEY` |
| Azure | `AZURE_API_KEY` and `AZURE_RESOURCE_NAME` |
| Baseten | `BASETEN_API_KEY` |
| Bitdeer | `BITDEER_API_KEY` |
| Celeris | `CELERIS_API_KEY` |
| Cerebras | `CEREBRAS_API_KEY` |
| Cloudflare Workers AI | `CLOUDFLARE_WORKERS_AI_API_KEY` and `CLOUDFLARE_WORKERS_AI_ACCOUNT_ID` |
| Cohere | `COHERE_API_KEY` |
| CoreWeave | `COREWEAVE_API_KEY` |
| Crusoe | `CRUSOE_API_KEY` |
| Databricks | `DATABRICKS_API_KEY` and `DATABRICKS_WORKSPACE` |
| DeepInfra | `DEEPINFRA_API_KEY` |
| DeepSeek | `DEEPSEEK_API_KEY` |
| DigitalOcean | `DIGITALOCEAN_API_KEY` |
| Fireworks AI | `FIREWORKS_API_KEY` |
| FriendliAI | `FRIENDLI_AI_API_KEY` |
| GMI Cloud | `GMI_API_KEY` |
| Google | `GEMINI_API_KEY` |
| Google Vertex AI | `VERTEX_PROJECT` and either [`VERTEX_WORKLOAD_IDENTITY`](/sdk/workload-identity) or `VERTEX_SERVICE_ACCOUNT_JSON` (a service-account key, as JSON) |
| Groq | `GROQ_API_KEY` |
| Hyperbolic | `HYPERBOLIC_API_KEY` |
| Inco | `INCO_API_KEY` |
| Liquid AI | `LIQUID_API_KEY` |
| Makora | `MAKORA_API_KEY` |
| Meta | `META_API_KEY` |
| MiniMax | `MINIMAX_API_KEY` |
| Mistral | `MISTRAL_API_KEY` |
| Moonshot AI | `MOONSHOT_API_KEY` |
| Multiverse Computing | `COMPACTIFAI_API_KEY` |
| Nebius | `NEBIUS_API_KEY` |
| Novita | `NOVITA_API_KEY` |
| OpenAI | `OPENAI_API_KEY` |
| Parasail | `PARASAIL_API_KEY` |
| Reka AI | `REKA_API_KEY` |
| SambaNova | `SAMBANOVA_API_KEY` |
| Sarvam AI | `SARVAM_API_KEY` |
| SiliconFlow | `SILICONFLOW_API_KEY` |
| StepFun | `STEPFUN_API_KEY` |
| Tencent | `TENCENT_API_KEY` (enable each model as an online inference service in the Tencent console first, or calls get `402`) |
| Thinking Machines | `TINKER_API_KEY` (Tinker's API is for testing your models; production inference access has a waitlist) |
| Together | `TOGETHERAI_API_KEY` |
| Upstage | `UPSTAGE_API_KEY` |
| Verda | `VERDA_API_KEY` (an inference API key: a Verda Cloud API credential gets `401`; enable each model in the Verda console first, or calls get `403 subscription_required`) |
| Wafer | `WAFER_API_KEY` |
| xAI | `XAI_API_KEY` |
| Xiaomi | `XIAOMI_API_KEY` |
| Z.ai | `ZAI_API_KEY` |

The Router reads a variable when a call needs it, so a key you set after creating the Router still counts. Start with these variables: you set keys where the program runs, and none appear in your code.

A model that more than one provider runs needs a key for at least one of them; set keys for two or more when you depend on it, so the Router has another provider to move to when one fails. The Router reads Google's key from `GEMINI_API_KEY` only. Your own model servers take their key in the custom model's [[apiKey|api_key]]; see [Custom models](/sdk/custom-models).

Use `stepfun/step-5` for Step 5 and `stepfun/step-5-preview` for the preview. Both use `STEPFUN_API_KEY`. Leave the reasoning effort unset for Step 5.

Use `moonshotai/kimi-k3.1-pro` for standard service on Wafer or Databricks. Wafer defaults to `high` and Databricks defaults to `max`. Set `max` explicitly for the same effort on both. For Databricks Fast or Amazon Bedrock, use `moonshotai/kimi-k3.1-pro-highspeed`. Fallback stays within the address you choose.

To use `qwen/qwen4-35b-a3b` on CoreWeave, set `COREWEAVE_API_KEY`. Leave the effort unset for `xhigh` or choose `none` to turn reasoning off. Choose another provider if you need a different reasoning level.

Leave reasoning effort unset to use these providers with their default settings.

| Model ID | Provider key | Input |
|---|---|---|
| `nvidia/nemotron-3.5-super-vl` | `BITDEER_API_KEY`, `CRUSOE_API_KEY` or `BASETEN_API_KEY` | Text and images |
| `minimax/minimax-m3.1-flash` | `DIGITALOCEAN_API_KEY` | Text and images |
| `thinkingmachines/inkling-2-small` | `NEBIUS_API_KEY` | Text and images |

On Baseten, leave effort unset or choose `none` for a direct answer. Choose `high` to enable reasoning.

For Inkling on Nebius, request the model by name.

For `multiverse-computing/quasar-1.2-358b`, set `COMPACTIFAI_API_KEY`. Reasoning is always on. Choose `high` or leave the effort unset for `max`. Keep input and output together within 200,000 tokens because the [global endpoint](https://docs.compactif.ai/models/quasar_1_2_358b/) can route to different regions.

For `z-ai/glm-5.4` on Amazon Bedrock, Mistral, Nebius or Multiverse Computing, choose `low`, `high` or `max`. The default is `max`. Bedrock requires an eligible account. Use your AWS region and a key pair for signed requests. On Mistral, put instructions in a leading system message.

To use `deepseek/deepseek-v4.1-flash-1214-fast`, set `TOGETHERAI_API_KEY` or `BASETEN_API_KEY`. With both keys, the Router tries Together first and can fall back to Baseten. Omit the thinking setting to see reasoning from either provider. For the lowest supported reasoning effort, choose `low`.

## Pass keys in code

```ts tab=keys-credentials
import { Router } from '@tokedex/sdk';

const fromRecord = new Router({
  credentials: { OPENAI_API_KEY: process.env['TEAM_OPENAI_KEY'] },
});

const fromFunction = new Router({
  credentials: (name) => (name === 'ANTHROPIC_API_KEY' ? process.env['TEAM_ANTHROPIC_KEY'] : undefined),
});
```

```python tab=keys-credentials
import os

from tokedex import Router

from_mapping = Router(credentials={"OPENAI_API_KEY": os.environ["TEAM_OPENAI_KEY"]})

from_function = Router(
    credentials=lambda name: os.environ.get("TEAM_ANTHROPIC_KEY")
    if name == "ANTHROPIC_API_KEY"
    else None
)
```

```rust tab=keys-credentials
use std::sync::Arc;

use tokedex::Router;

let router = Router::builder()
    .credentials(Arc::new(|name: &str| match name {
        "OPENAI_API_KEY" => std::env::var("TEAM_OPENAI_KEY").ok(),
        _ => None,
    }))
    .build()?;
```

`credentials` takes the variable names from the table. It replaces the environment: the Router then reads no variable you leave out. Use the function form to read keys from your own secret store, or whenever a key can change while the program runs: the Router calls it each time a call needs a key.

:::when lang=rust

Rust takes the function form only.

:::

List every key the Router needs: a model none of whose providers is listed drops out of the model list, and calls to it fail.

## Missing keys

A model whose provider has no key is left out of [[router.models.list()|router.models.list()|router.models().list()]], and a call to it fails before anything is sent.

:::when lang=ts

The error's `kind` is `NotFound`. Check `kind` rather than the class: this error is not a `GatewayError`.

:::

:::when lang=py

The call raises `GatewayError` from `tokedex.engine`, with kind `NotFound`.

:::

:::when lang=rust

The call returns `tokedex::Error::Routing` holding a `GatewayError` with kind `GatewayErrorKind::NotFound`.

:::

A model ID the Router does not know fails the same way. Run a check like the opening sample when your program starts, so a missing key shows up there, at no cost, rather than at the first call that needs it. See [Errors, retries and timeouts](/sdk/errors-and-retries) for every Router error.

## Provider keys with a gateway

A Router that [runs through a gateway](/sdk/gateway) needs none: it sends only your Tokedex API key, and the gateway holds the provider credentials. See [Provider credentials](/gateway/provider-credentials) in the gateway docs.

Next: [Choose a model](/sdk/models), [Custom models](/sdk/custom-models) or [Run through a gateway](/sdk/gateway).
