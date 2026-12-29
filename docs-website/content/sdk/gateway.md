---
title: Run through a gateway
description: Send the same Router calls through a Tokedex gateway by changing one line, then send and read its headers, run tools on its models and handle its errors.
apis: [responses, chat, messages, gemini]
---

# Run through a gateway

Create the Router with a gateway's address and an API key, and every call you make goes through the gateway.

:::when api=responses

```ts tab=gateway-open-responses
import { Router } from '@tokedex/sdk';

const router = new Router({ baseUrl: process.env['TOKEDEX_URL']!, apiKey: process.env['TOKEDEX_API_KEY']! });

const response = await router.responses.create({
  model: '{{models.openai}}',
  input: 'Name the capital of France in one word.',
});
const text = response.output
  .flatMap((item) => (item.type === 'message' ? item.content : []))
  .flatMap((part) => (part.type === 'output_text' ? [part.text] : []))
  .join('');
console.log(text);
```

```python tab=gateway-open-responses
import os

from tokedex import Router

with Router(base_url=os.environ["TOKEDEX_URL"], api_key=os.environ["TOKEDEX_API_KEY"]) as router:
    response = router.responses.create(
        model="{{models.openai}}", input="Name the capital of France in one word."
    )
    print(response.output_text)
```

```rust tab=gateway-open-responses
use tokedex::{GatewayOptions, Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::new(GatewayOptions::new(std::env::var("TOKEDEX_URL")?, std::env::var("TOKEDEX_API_KEY")?))?;
    let request = wire::ResponsesRequest::new("{{models.openai}}", "Name the capital of France in one word.");
    let response = router.responses().create(request).await?;
    println!("{}", response.output_text());
    Ok(())
}
```

:::

:::when api=chat

```ts tab=gateway-open-chat
import { Router } from '@tokedex/sdk';

const router = new Router({ baseUrl: process.env['TOKEDEX_URL']!, apiKey: process.env['TOKEDEX_API_KEY']! });

const completion = await router.chat.completions.create({
  model: '{{models.openai}}',
  messages: [{ role: 'user', content: 'Name the capital of France in one word.' }],
});
console.log(completion.choices[0]?.message.content);
```

```python tab=gateway-open-chat
import os

from tokedex import Router

with Router(base_url=os.environ["TOKEDEX_URL"], api_key=os.environ["TOKEDEX_API_KEY"]) as router:
    completion = router.chat.completions.create(
        model="{{models.openai}}",
        messages=[{"role": "user", "content": "Name the capital of France in one word."}],
    )
    print(completion.choices[0].message.content)
```

```rust tab=gateway-open-chat
use tokedex::{GatewayOptions, Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::new(GatewayOptions::new(std::env::var("TOKEDEX_URL")?, std::env::var("TOKEDEX_API_KEY")?))?;
    let messages = vec![wire::Message::user("Name the capital of France in one word.")];
    let request = wire::ChatCompletionsRequest::new("{{models.openai}}", messages);
    let completion = router.chat().completions().create(request).await?;
    if let Some(wire::Content::Text(text)) = &completion.choices[0].message.content {
        println!("{text}");
    }
    Ok(())
}
```

:::

:::when api=messages

```ts tab=gateway-open-messages
import { Router } from '@tokedex/sdk';

const router = new Router({ baseUrl: process.env['TOKEDEX_URL']!, apiKey: process.env['TOKEDEX_API_KEY']! });

const message = await router.messages.create({
  model: '{{models.openai}}',
  messages: [{ role: 'user', content: 'Name the capital of France in one word.' }],
});
console.log(message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join(''));
```

```python tab=gateway-open-messages
import os

from tokedex import Router

with Router(base_url=os.environ["TOKEDEX_URL"], api_key=os.environ["TOKEDEX_API_KEY"]) as router:
    message = router.messages.create(
        model="{{models.openai}}",
        messages=[{"role": "user", "content": "Name the capital of France in one word."}],
    )
    print("".join(block.text for block in message.content if block.type == "text"))
```

```rust tab=gateway-open-messages
use tokedex::{GatewayOptions, Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::new(GatewayOptions::new(std::env::var("TOKEDEX_URL")?, std::env::var("TOKEDEX_API_KEY")?))?;
    let messages = vec![wire::Message::user("Name the capital of France in one word.")];
    let request = wire::MessagesRequest::new("{{models.openai}}", messages);
    let message = router.messages().create(request).await?;
    for block in &message.content {
        if let wire::ContentBlock::Text { text, .. } = block {
            println!("{text}");
        }
    }
    Ok(())
}
```

:::

:::when api=gemini

```ts tab=gateway-open-gemini
import { Router } from '@tokedex/sdk';

const router = new Router({ baseUrl: process.env['TOKEDEX_URL']!, apiKey: process.env['TOKEDEX_API_KEY']! });

const result = await router.generateContent.create({
  model: '{{models.google}}',
  contents: [{ role: 'user', parts: [{ text: 'Name the capital of France in one word.' }] }],
});
for (const part of result.candidates?.[0]?.content?.parts ?? []) {
  if ('text' in part) console.log(part.text);
}
```

```python tab=gateway-open-gemini
import os

from tokedex import Router

with Router(base_url=os.environ["TOKEDEX_URL"], api_key=os.environ["TOKEDEX_API_KEY"]) as router:
    result = router.generate_content.create(
        model="{{models.google}}",
        contents=[{"role": "user", "parts": [{"text": "Name the capital of France in one word."}]}],
    )
    print("".join(getattr(part, "text", "") for part in result.candidates[0].content.parts))
```

```rust tab=gateway-open-gemini
use tokedex::{GatewayOptions, Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::new(GatewayOptions::new(std::env::var("TOKEDEX_URL")?, std::env::var("TOKEDEX_API_KEY")?))?;
    let request: wire::GeminiRequest = serde_json::from_value(serde_json::json!({
        "contents": [{ "role": "user", "parts": [{ "text": "Name the capital of France in one word." }] }],
    }))?;
    let result = router.generate_content().create("{{models.google}}", request).await?;
    let candidates = result.candidates.unwrap_or_default();
    if let Some(content) = candidates.first().and_then(|candidate| candidate.content.as_ref()) {
        println!("{}", content.parts[0]["text"].as_str().unwrap_or_default());
    }
    Ok(())
}
```

:::

```text
Paris
```

It needs a [running gateway](/gateway/quickstart) that serves the model, its address in `TOKEDEX_URL`, such as `http://127.0.0.1:4000`, and an [API key](/gateway/api-keys) in `TOKEDEX_API_KEY`. The call is billed to the gateway's provider accounts. You can call the models the gateway serves and your API key allows; [[router.models.list()|router.models.list()|router.models().list()]] lists them. Ask for an API key for each application, so its spend shows on its own and its key can be revoked without stopping the others.

Only the line that creates the Router changes. Give the address without `/v1`, with any reverse-proxy path: the SDK adds [[api responses=`/v1/responses` | chat=`/v1/chat/completions` | messages=`/v1/messages` | gemini=`/v1/models/…`]] itself.

## Work the gateway takes over

- **Routing:** choosing the provider, retries, failover, and its own models, [routers](/gateway/router#built-in-routers) and custom models.
- **Provider keys:** your process holds only the API key.
- **Stored conversations:** OpenAI Responses turns, continued from `previous_response_id`.
- **Limits and records:** your key's models, budgets and rate limits, and each call under **Observability** and **Usage** in its dashboard.

Call providers directly while one program holds your provider keys. Move to a gateway when several applications or people need the same providers, or when you need budgets, rate limits or a record of every call, because the gateway holds the keys and applies limits per API key.

[Batch jobs](/sdk/batch) run on a gateway only when it is started from a configuration file, which the Helm chart and the published image do not run.

### Request body size

The self-hosted TypeScript gateway accepts up to 12,000,000 bytes per HTTP request by default. It counts the serialized body, including every item in a Batch and the base64 text of inline files. A larger request returns HTTP `413` (`request_too_large`) before any provider call. An SDK pointed at the gateway has the same limit as curl.

To change the limit, set `TOKEDEX_MAX_REQUEST_BYTES` or configure `server.maxRequestBytes` and restart the gateway. The environment setting takes precedence. When the SDK calls providers directly, each provider's input limits apply.

## Send headers with a call

```ts tab=gateway-headers-default
const tagged = new Router({
  baseUrl: process.env['TOKEDEX_URL']!,
  apiKey: process.env['TOKEDEX_API_KEY']!,
  headers: { 'x-tokedex-tags': 'eval' },
});
```

```python tab=gateway-headers-default
import os

from tokedex import Router

tagged = Router(
    base_url=os.environ["TOKEDEX_URL"],
    api_key=os.environ["TOKEDEX_API_KEY"],
    default_headers={"x-tokedex-tags": "eval"},
)
```

```rust tab=gateway-headers-default
use tokedex::{GatewayOptions, Router};

let mut options = GatewayOptions::new(std::env::var("TOKEDEX_URL")?, std::env::var("TOKEDEX_API_KEY")?);
options.headers.insert("x-tokedex-tags".into(), "eval".into());
let tagged = Router::new(options)?;
```

Headers set when you create the Router go with every call. A header in one call's options goes with that call and replaces the same header set for every call:

:::when api=responses

```ts tab=gateway-headers-call-responses
await router.responses.create(
  { model: '{{models.openai}}', input: 'Name the capital of France in one word.' },
  { headers: { 'x-tokedex-trajectory-id': 'nightly-eval-42' } },
);
```

```python tab=gateway-headers-call-responses
router.responses.create(
    model="{{models.openai}}",
    input="Name the capital of France in one word.",
    extra_headers={"x-tokedex-trajectory-id": "nightly-eval-42"},
)
```

```rust tab=gateway-headers-call-responses
use tokedex::{RequestOptions, wire};

let session = router.with_options(
    RequestOptions::default().headers([("x-tokedex-trajectory-id".to_string(), "nightly-eval-42".to_string())]),
);
let request = wire::ResponsesRequest::new("{{models.openai}}", "Name the capital of France in one word.");
session.responses().create(request).await?;
```

:::

:::when api=chat

```ts tab=gateway-headers-call-chat
await router.chat.completions.create(
  { model: '{{models.openai}}', messages: [{ role: 'user', content: 'Name the capital of France in one word.' }] },
  { headers: { 'x-tokedex-trajectory-id': 'nightly-eval-42' } },
);
```

```python tab=gateway-headers-call-chat
router.chat.completions.create(
    model="{{models.openai}}",
    messages=[{"role": "user", "content": "Name the capital of France in one word."}],
    extra_headers={"x-tokedex-trajectory-id": "nightly-eval-42"},
)
```

```rust tab=gateway-headers-call-chat
use tokedex::{RequestOptions, wire};

let session = router.with_options(
    RequestOptions::default().headers([("x-tokedex-trajectory-id".to_string(), "nightly-eval-42".to_string())]),
);
let messages = vec![wire::Message::user("Name the capital of France in one word.")];
session.chat().completions().create(wire::ChatCompletionsRequest::new("{{models.openai}}", messages)).await?;
```

:::

:::when api=messages

```ts tab=gateway-headers-call-messages
await router.messages.create(
  { model: '{{models.openai}}', messages: [{ role: 'user', content: 'Name the capital of France in one word.' }] },
  { headers: { 'x-tokedex-trajectory-id': 'nightly-eval-42' } },
);
```

```python tab=gateway-headers-call-messages
router.messages.create(
    model="{{models.openai}}",
    messages=[{"role": "user", "content": "Name the capital of France in one word."}],
    extra_headers={"x-tokedex-trajectory-id": "nightly-eval-42"},
)
```

```rust tab=gateway-headers-call-messages
use tokedex::{RequestOptions, wire};

let session = router.with_options(
    RequestOptions::default().headers([("x-tokedex-trajectory-id".to_string(), "nightly-eval-42".to_string())]),
);
let messages = vec![wire::Message::user("Name the capital of France in one word.")];
session.messages().create(wire::MessagesRequest::new("{{models.openai}}", messages)).await?;
```

:::

:::when api=gemini

```ts tab=gateway-headers-call-gemini
await router.generateContent.create(
  { model: '{{models.google}}', contents: [{ role: 'user', parts: [{ text: 'Name the capital of France in one word.' }] }] },
  { headers: { 'x-tokedex-trajectory-id': 'nightly-eval-42' } },
);
```

```python tab=gateway-headers-call-gemini
router.generate_content.create(
    model="{{models.google}}",
    contents=[{"role": "user", "parts": [{"text": "Name the capital of France in one word."}]}],
    extra_headers={"x-tokedex-trajectory-id": "nightly-eval-42"},
)
```

```rust tab=gateway-headers-call-gemini
use tokedex::{RequestOptions, wire};

let session = router.with_options(
    RequestOptions::default().headers([("x-tokedex-trajectory-id".to_string(), "nightly-eval-42".to_string())]),
);
let request: wire::GeminiRequest = serde_json::from_value(serde_json::json!({
    "contents": [{ "role": "user", "parts": [{ "text": "Name the capital of France in one word." }] }],
}))?;
session.generate_content().create("{{models.google}}", request).await?;
```

:::

| Header | Effect |
|---|---|
| `x-tokedex-trace: false` | Leaves the call out of **Observability** |
| `x-tokedex-trace-text: true` | Records its text, when the gateway allows it |
| `x-tokedex-trajectory-id` | Groups calls into one session |
| `x-tokedex-tags` | Tags the call for filtering |
| `x-tokedex-project-id`, `x-tokedex-project-name` | Labels the call with a project |
| `x-tokedex-fidelity-policy` | Sets the call's [fidelity policy](/sdk/translation) |
| `x-tokedex-provider` | Names the providers allowed to serve the call, as the [`providers`](/sdk/models#pin-a-provider) option does; given both, only the providers both name |
| `x-tokedex-provider-order` | Names the providers the call tries first, as the [[`providerOrder`|`provider_order`|`provider_order`]] [option](/sdk/models#order-the-providers) does; given both, they must name the same order. The Router sends its own per-model order as this header when a call names none |
| `anthropic-version`, `anthropic-beta` | Anthropic protocol headers |

Set a header that holds for the whole process, such as `x-tokedex-tags`, when you create the Router, and a value that changes, such as `x-tokedex-trajectory-id`, in each call, since a call's header replaces the Router's.

The Router drops other headers, apart from session IDs that coding agents send, so none can replace your API key. See [What the gateway records](/gateway/recording-and-retention#keep-content-private).

## Read the response headers

```ts tab=gateway-response-headers
const observed = new Router({
  baseUrl: process.env['TOKEDEX_URL']!,
  apiKey: process.env['TOKEDEX_API_KEY']!,
  onResponseHeaders: (headers) => console.log(headers['x-request-id'], headers['x-tokedex-provider']),
});
```

```python tab=gateway-response-headers
import os
from collections.abc import Mapping

from tokedex import Router


def log_headers(headers: Mapping[str, str]) -> None:
    print(headers.get("x-request-id"), headers.get("x-tokedex-provider"))


observed = Router(
    base_url=os.environ["TOKEDEX_URL"],
    api_key=os.environ["TOKEDEX_API_KEY"],
    on_response_headers=log_headers,
)
```

```rust tab=gateway-response-headers
use std::sync::Arc;

use tokedex::{GatewayOptions, Router};

let mut options = GatewayOptions::new(std::env::var("TOKEDEX_URL")?, std::env::var("TOKEDEX_API_KEY")?);
options.on_response_headers = Some(Arc::new(|headers| {
    println!("{:?} {:?}", headers.get("x-request-id"), headers.get("x-tokedex-provider"));
}));
let observed = Router::new(options)?;
```

The callback runs as each response arrives, before its body, for streams and errors too, and receives the request ID that **Observability → Requests** finds, the provider and model that answered, what translation changed in `x-tokedex-fidelity-v1`, and your key's rate limit and budget. Their names are `x-request-id`, `x-tokedex-provider`, `x-tokedex-model`, `x-tokedex-fidelity-v1`, `x-tokedex-ratelimit-limit`, `x-tokedex-ratelimit-remaining`, `x-tokedex-ratelimit-reset-ms`, and `x-tokedex-budget-*` for budgets.

## Structured output and tool runs

Both work through a gateway. [[router.responses.parse|router.responses.parse|router.responses().parse]] is an OpenAI Responses call. [[runTools|run_tools]] and [[streamTools|stream_tools]] use the first of Chat Completions, Responses, Messages and GenerateContent that the gateway's model list shows for the model.

## Call a model the gateway does not list

Each API's own calls reach an unlisted model by its ID. A tool run uses OpenAI Chat Completions for it unless you name the API:

:::when api=responses

```ts tab=gateway-unlisted-responses
import { runTools } from '@tokedex/sdk';

const result = await runTools(router, 'What is the weather in Tokyo?', {
  model: '{{models.openai}}',
  tools: [getWeather],
  clientDialectId: 'openai.responses',
});
```

```python tab=gateway-unlisted-responses
from tokedex import run_tools

result = run_tools(
    router,
    "What is the weather in Tokyo?",
    model="{{models.openai}}",
    tools=[get_weather],
    client_dialect_id="openai.responses",
)
```

```rust tab=gateway-unlisted-responses
use tokedex::{ClientDialect, RunOptions, RunRequest, run_tools};

let request = RunRequest::new("{{models.openai}}", "What is the weather in Tokyo?")
    .client_dialect_id(ClientDialect::Responses)
    .options(RunOptions { tools: vec![get_weather], ..Default::default() });
let result = run_tools(&router, request).await?;
```

:::

:::when api=chat

```ts tab=gateway-unlisted-chat
import { runTools } from '@tokedex/sdk';

const result = await runTools(router, 'What is the weather in Tokyo?', {
  model: '{{models.openai}}',
  tools: [getWeather],
  clientDialectId: 'openai.chat-completions',
});
```

```python tab=gateway-unlisted-chat
from tokedex import run_tools

result = run_tools(
    router,
    "What is the weather in Tokyo?",
    model="{{models.openai}}",
    tools=[get_weather],
    client_dialect_id="openai.chat-completions",
)
```

```rust tab=gateway-unlisted-chat
use tokedex::{ClientDialect, RunOptions, RunRequest, run_tools};

let request = RunRequest::new("{{models.openai}}", "What is the weather in Tokyo?")
    .client_dialect_id(ClientDialect::ChatCompletions)
    .options(RunOptions { tools: vec![get_weather], ..Default::default() });
let result = run_tools(&router, request).await?;
```

:::

:::when api=messages

```ts tab=gateway-unlisted-messages
import { runTools } from '@tokedex/sdk';

const result = await runTools(router, 'What is the weather in Tokyo?', {
  model: '{{models.openai}}',
  tools: [getWeather],
  clientDialectId: 'anthropic.messages',
  maxOutputTokens: 128000,
});
```

```python tab=gateway-unlisted-messages
from tokedex import run_tools

result = run_tools(
    router,
    "What is the weather in Tokyo?",
    model="{{models.openai}}",
    tools=[get_weather],
    client_dialect_id="anthropic.messages",
    max_output_tokens=128000,
)
```

```rust tab=gateway-unlisted-messages
use tokedex::{ClientDialect, RunOptions, RunRequest, run_tools};

let request = RunRequest::new("{{models.openai}}", "What is the weather in Tokyo?")
    .client_dialect_id(ClientDialect::Messages)
    .options(RunOptions { tools: vec![get_weather], max_output_tokens: Some(128000), ..Default::default() });
let result = run_tools(&router, request).await?;
```

Anthropic Messages needs a maximum, and the SDK has no output ceiling for a model the gateway does not list, so set [[maxOutputTokens|max_output_tokens]]. A reasoning model's thinking counts against it, so leave room.

:::

:::when api=gemini

```ts tab=gateway-unlisted-gemini
import { runTools } from '@tokedex/sdk';

const result = await runTools(router, 'What is the weather in Tokyo?', {
  model: '{{models.google}}',
  tools: [getWeather],
  clientDialectId: 'google.generate-content',
});
```

```python tab=gateway-unlisted-gemini
from tokedex import run_tools

result = run_tools(
    router,
    "What is the weather in Tokyo?",
    model="{{models.google}}",
    tools=[get_weather],
    client_dialect_id="google.generate-content",
)
```

```rust tab=gateway-unlisted-gemini
use tokedex::{ClientDialect, RunOptions, RunRequest, run_tools};

let request = RunRequest::new("{{models.google}}", "What is the weather in Tokyo?")
    .client_dialect_id(ClientDialect::Gemini)
    .options(RunOptions { tools: vec![get_weather], ..Default::default() });
let result = run_tools(&router, request).await?;
```

:::

With [[clientDialectId|client_dialect_id|client_dialect_id()]] set, the run uses [[api-name]] without reading the list. [[getWeather|get_weather]] is a tool you define with `tool`.

## Gateway Router options

A gateway Router takes only the address, the key, headers, the response-header callback and your own [[fetch|http_client|transport]].

:::when lang=ts,py

Options for calling providers yourself, such as `credentials`, [[customModels|custom_models]], `observer` or the Batch settings, raise a `TypeError` when you pass them with a gateway address.

:::

A call's fidelity policy goes to the gateway. Read `x-tokedex-fidelity-v1` for the gateway's report. The embedded callbacks [[onFidelityDecision|on_fidelity_decision]], [[admitFidelity|admit_fidelity]] and [[onResponseProjectionReport|on_response_projection_report]] raise an error in gateway mode.

## Failed calls

:::when lang=ts

An error status raises `GatewayHttpError`, with the status in `status`, the gateway's message in `message` and its error code in `code`, in a stream too.

:::

:::when lang=py

An error status raises `httpx2.HTTPStatusError`, with the status in `error.response.status_code`. An error inside a stream raises it too, with the failing event in `error.response.json()`.

:::

:::when lang=rust

An error status returns `tokedex::Error::Router` holding a `RouterError::Provider`, whose subkind follows the status, such as `RateLimit` for `429`.

:::

A `401` means the key is wrong or revoked, and a `404` that the gateway does not serve the model ID. Log `x-request-id` with each failed call, to find it under **Observability → Requests**. Retry only the codes [Errors and limits](/gateway/errors-and-limits#retryable-errors) marks as retryable, and a `429` only after `retry-after`, because the Router does not retry a gateway error and each retry is a new provider request. See [Errors, retries and timeouts](/sdk/errors-and-retries).

## Read your key's budgets and rate limits

```ts tab=limits
const limits = await router.limits.retrieve();
for (const budget of limits.budgets) console.log(budget.scope, budget.window, budget.remaining_usd);
for (const rate of limits.rate_limits) console.log(rate.scope, rate.requests_per_minute, rate.remaining);
```

```python tab=limits
limits = router.limits.retrieve()
for budget in limits.budgets:
    print(budget.scope, budget.window, budget.remaining_usd)
for rate in limits.rate_limits:
    print(rate.scope, rate.requests_per_minute, rate.remaining)
```

```rust tab=limits
let limits = router.limits().retrieve().await?;
for budget in &limits.budgets {
    println!("{} {} {:?}", budget.scope, budget.window, budget.remaining_usd);
}
for rate in &limits.rate_limits {
    println!("{} {} {}", rate.scope, rate.requests_per_minute, rate.remaining);
}
```

The call reads `GET /v1/limits` for the budgets that apply to your API key and the rate counters on the replica that answers. A budget's amounts are there only when the gateway discloses them, which by default it does for the key's own budgets and its holder's. The call takes an API key. The master key gets a `403`.

A Router that calls providers directly has no such limits, and the call fails with a `GatewayError` of kind `NotFound`. See [Budgets](/gateway/budgets) and [Rate limits](/gateway/errors-and-limits#rate-limits) in the gateway docs.

Next: [Errors, retries and timeouts](/sdk/errors-and-retries), [Observability](/sdk/observability) or [Connect your app](/gateway/connect-your-app) in the gateway docs.
