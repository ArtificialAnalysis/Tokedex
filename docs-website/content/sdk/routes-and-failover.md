---
title: Routes and failover
description: Build a router from your own provider clients and models, in your order, so a failed call retries or moves to the next route.
---

# Routes and failover

The `Router` object picks providers and fails over for you. Use the core package instead when you want to list your own providers and models, in your order of preference.

Start with the `Router` object; it reaches your own servers as [custom models](/sdk/custom-models). Build your own routes when you need a fixed order of providers, a host that must take images, files or structured output, which a custom model refuses, or [hooks and sinks](/sdk/hooks-and-sinks), which only a router you build takes.

```ts tab=routes-open
import { chat, createRouter } from '@tokedex/core';
import { anthropic } from '@tokedex/anthropic';
import { openai } from '@tokedex/openai';

const router = createRouter({
  routes: [
    { provider: openai(), model: 'gpt-6-luna' },
    { provider: anthropic(), model: 'claude-haiku-5-5' },
  ],
});

const res = await chat(router, 'Name the capital of France in one word.');
console.log(`${res.provider}: ${res.text}`);
```

```python tab=routes-open
import asyncio

from tokedex.core import Route, chat, create_router
from tokedex.providers.anthropic import anthropic
from tokedex.providers.openai import openai


async def main() -> None:
    router = create_router(
        routes=[
            Route(provider=openai(), model="gpt-6-luna"),
            Route(provider=anthropic(), model="claude-haiku-5-5"),
        ]
    )
    res = await chat(router, "Name the capital of France in one word.")
    print(f"{res.provider}: {res.text}")


asyncio.run(main())
```

```rust tab=routes-open
use std::sync::Arc;

use tokedex_anthropic::{AnthropicOptions, anthropic};
use tokedex_core::chat::{ChatCallOptions, chat};
use tokedex_core::router::{Route, RouterConfig, create_router};
use tokedex_openai::{OpenAiOptions, openai};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let primary = Arc::new(openai(OpenAiOptions::default())?);
    let fallback = Arc::new(anthropic(AnthropicOptions::default())?);
    let router = create_router(RouterConfig {
        routes: vec![
            Route { deployment_id: None, provider: primary, model: "gpt-6-luna".into(), tags: None },
            Route { deployment_id: None, provider: fallback, model: "claude-haiku-5-5".into(), tags: None },
        ],
        ..Default::default()
    })?;

    let res = chat(&router, "Name the capital of France in one word.", ChatCallOptions::default()).await?;
    println!("{}: {}", res.provider, res.text);
    Ok(())
}
```

```text
openai: Paris
```

It needs `OPENAI_API_KEY` and `ANTHROPIC_API_KEY`, and each call is billed by the provider that answers. When the OpenAI call fails, the same program prints `anthropic: Paris`. Each route's `model` is the provider's own model ID.

## Install the core package

:::when lang=ts

Run `npm install @tokedex/core` and add a provider package for each provider you route to: `@tokedex/openai`, `@tokedex/anthropic`, `@tokedex/google`, `@tokedex/openai-compatible` or `@tokedex/local-llm`.

:::

:::when lang=py

`uv add tokedex` includes the core package, `tokedex.core`, and every provider client, in `tokedex.providers`.

:::

:::when lang=rust

Run `cargo add tokedex-core` and add a crate for each provider you route to: `tokedex-openai`, `tokedex-anthropic`, `tokedex-google`, `tokedex-openai-compatible` or `tokedex-local-llm`. The samples also need `cargo add tokio --features macros,rt-multi-thread`.

:::

## Connect each provider

| Provider | Client | From | Key |
|---|---|---|---|
| OpenAI | `openai` | [[@tokedex/openai\|tokedex.providers.openai\|tokedex-openai]] | `OPENAI_API_KEY` |
| Anthropic | `anthropic` | [[@tokedex/anthropic\|tokedex.providers.anthropic\|tokedex-anthropic]] | `ANTHROPIC_API_KEY` |
| Google | `google` | [[@tokedex/google\|tokedex.providers.google\|tokedex-google]] | `GEMINI_API_KEY`, `GOOGLE_AI_API_KEY` or `GOOGLE_API_KEY` |
| xAI | `xai` | [[@tokedex/openai-compatible\|tokedex.providers.openai_compatible\|tokedex-openai-compatible]] | `XAI_API_KEY` |
| Any host that speaks OpenAI Chat Completions | [[openAiCompatible\|openai_compatible]] | [[@tokedex/openai-compatible\|tokedex.providers.openai_compatible\|tokedex-openai-compatible]] | The key you pass |
| LM Studio, Ollama | [[lmStudio, ollama\|lm_studio, ollama]] | [[@tokedex/local-llm\|tokedex.providers.local\|tokedex-local-llm]] | None |

Each client reads its key from the variable when you pass none:

```ts tab=routes-clients
import { lmStudio, ollama } from '@tokedex/local-llm';
import { openAiCompatible } from '@tokedex/openai-compatible';

const groq = openAiCompatible({
  baseUrl: 'https://api.groq.com/openai',
  name: 'groq',
  apiKey: process.env['GROQ_API_KEY'] ?? '',
  capabilities: ['toolCalling'],
});
const studio = lmStudio();
const local = ollama({ baseUrl: 'http://192.168.1.20:11434' });
```

```python tab=routes-clients
import os

from tokedex.providers.local import lm_studio, ollama
from tokedex.providers.openai_compatible import openai_compatible

groq = openai_compatible(
    base_url="https://api.groq.com/openai",
    name="groq",
    api_key=os.environ["GROQ_API_KEY"],
    capabilities=["toolCalling"],
)
studio = lm_studio()
local = ollama(base_url="http://192.168.1.20:11434")
```

```rust tab=routes-clients
use tokedex_core::capabilities::ProviderCapability;
use tokedex_local_llm::{LmStudioOptions, OllamaOptions, lm_studio, ollama};
use tokedex_openai_compatible::{OpenAiCompatibleOptions, openai_compatible};

let mut options = OpenAiCompatibleOptions::new("https://api.groq.com/openai");
options.name = Some("groq".into());
options.api_key = Some(std::env::var("GROQ_API_KEY")?.into());
options.capabilities = Some(vec![ProviderCapability::Streaming, ProviderCapability::ToolCalling]);
let groq = openai_compatible(options)?;
let studio = lm_studio(LmStudioOptions::default())?;
let mut ollama_options = OllamaOptions::default();
ollama_options.base_url = Some("http://192.168.1.20:11434".into());
let local = ollama(ollama_options)?;
```

An OpenAI-compatible client takes the host's address without `/v1`. It sends every request as it is until you list its `capabilities`; then it refuses tools, images, reasoning or structured output the list leaves out, so list only what the host supports. A client refuses a request that needs a capability it lacks, such as tools on a client without `toolCalling`, before sending it; the router then tries the next route. LM Studio is at `http://127.0.0.1:1234` and Ollama at `http://localhost:11434` unless you pass another address.

## Retries and failover

| Error | The router |
|---|---|
| A rate limit, a server error, an unavailable service or a network failure | Retries the same route after a backoff |
| Any other error, such as a bad key or a bad request | Moves to the next route at once |
| Cancellation, a document it cannot read, or a provider reply it cannot parse | Fails the call at once |

A call has three attempts. Each retry uses one, and moving to the next route does not. The backoff starts at 250 ms and doubles up to 8 seconds, with 25% jitter, unless the provider sends `Retry-After`. Set [[retries|retries|RouterConfig.retries]] to change them, such as [[{ maxAttempts: 5 }|RetryPolicy(max_attempts=5)|RetryPolicy { max_attempts: 5, ..RetryPolicy::DEFAULT }]]. A [stream](/sdk/streaming) gets one attempt on each route, with no retries.

Put the route you want to answer most calls first, and a route on another provider next, so a bad key or a missing capability on one provider does not stop the call. Outside a stream, routes do not cover a rate limit or an outage: those are retried on the same route, and when the attempts run out there the call fails without trying the next route. Raise the attempts only for work nobody waits on, since each retry waits longer than the last.

When every route fails, the call raises [[AllRoutesFailedError|AllRoutesFailedError|RouterError::AllRoutesFailed]], whose [[data.attempts|data.attempts|attempts]] lists each failure. When the attempts run out first, it raises the last route's error.

## See which route answered

`res.provider` names the provider that answered and `res.model` the model. To see every attempt, add [[consoleObserver()|console_observer()|console_observer(ConsoleObserverOptions::default())]] to the router's `observers`. It writes a line to standard error at each stage, such as `route-select`, `error` and `completion`, naming the provider, model, attempt and request ID, and the error's kind when an attempt fails. The lines hold no prompts or response text, so you can keep them in your logs.

## Run tools and structured output on your routes

```ts tab=routes-run
const Country = z.object({ capital: z.string(), currency: z.string() });
const country = await structured(router, 'What is the capital of France, and its currency code?', {
  schema: Country,
});
console.log(country.parsed.capital);

const result = await run(router, 'What is the weather in Tokyo?', { tools: [getWeather] });
console.log(result.finalResponse.text);
```

```python tab=routes-run
from pydantic import BaseModel

from tokedex.core import run, structured


class Country(BaseModel):
    capital: str
    currency: str


country = await structured(
    router, "What is the capital of France, and its currency code?", schema=Country
)
print(country.parsed.capital)

result = await run(router, "What is the weather in Tokyo?", tools=[get_weather])
print(result.final_response.text)
```

```rust tab=routes-run
use schemars::JsonSchema;
use serde::Deserialize;
use tokedex_core::chat::ChatCallOptions;
use tokedex_core::run::{RunOptions, run};
use tokedex_core::structured::{StructuredOptions, structured};

#[derive(Deserialize, JsonSchema)]
struct Country {
    capital: String,
    currency: String,
}

let country = structured::<Country>(
    &router,
    "What is the capital of France, and its currency code?",
    StructuredOptions::default(),
    ChatCallOptions::default(),
)
.await?;
println!("{}", country.parsed.capital);

let options = RunOptions { tools: vec![get_weather], ..Default::default() };
let result = run(&router, "What is the weather in Tokyo?", options, ChatCallOptions::default()).await?;
println!("{}", result.final_response.text);
```

`structured` asks for JSON that matches your type and returns it checked in `parsed`. `run` calls your tools until the model answers, like [[runTools|run_tools]] on the `Router` object. Both take any router from [[createRouter|create_router]], and [[runStream|run_stream]] streams a run's events.

The provider-native model ID `gpt-6-luna` takes tools on OpenAI Chat Completions only with reasoning effort `none`, so set [[reasoning: { effort: 'none' }|reasoning=ReasoningConfig(effort="none")|reasoning: Some(ReasoningConfig { effort: Some(ReasoningEffort::None), ..Default::default() })]] in a run that uses it on these direct-provider routes. Calls through the SDK's catalogue `Router` or a gateway instead use the public ID `openai/gpt-6-luna`.

Next: [Hooks and sinks](/sdk/hooks-and-sinks).
