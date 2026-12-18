---
title: Connect your app
description: Keep the OpenAI SDK, the Anthropic SDK, curl or the Tokedex SDK, and send its requests through the gateway by changing the base URL, API key and model ID.
clients: [openai, anthropic, curl, tokedex]
---

# Connect your app

Keep the client your app already uses and change three values, its base URL, its API key and the model ID, to send its requests through the gateway.

:::when client=openai

```ts tab=connect-openai
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: process.env['TOKEDEX_BASE_URL'],
  apiKey: process.env['TOKEDEX_API_KEY'],
});

const completion = await client.chat.completions.create({
  model: '{{models.openai}}',
  messages: [{ role: 'user', content: 'Reply with exactly the word "hello".' }],
});
console.log(completion.choices[0]?.message.content);
```

```python tab=connect-openai
import os

from openai import OpenAI

client = OpenAI(base_url=os.environ["TOKEDEX_BASE_URL"], api_key=os.environ["TOKEDEX_API_KEY"])

completion = client.chat.completions.create(
    model="{{models.openai}}",
    messages=[{"role": "user", "content": 'Reply with exactly the word "hello".'}],
)
print(completion.choices[0].message.content)
```

```text
hello
```

:::

:::when client=anthropic

```ts tab=connect-anthropic
import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({
  baseURL: process.env['TOKEDEX_URL'],
  apiKey: process.env['TOKEDEX_API_KEY'],
});

const message = await client.messages
  .stream({
    model: '{{models.openai}}',
    // Anthropic's SDK requires max_tokens, and streaming once it is this large.
    max_tokens: 128000,
    messages: [{ role: 'user', content: 'Reply with exactly the word "hello".' }],
  })
  .finalMessage();
for (const block of message.content) if (block.type === 'text') console.log(block.text);
```

```python tab=connect-anthropic
import os

from anthropic import Anthropic

client = Anthropic(base_url=os.environ["TOKEDEX_URL"], api_key=os.environ["TOKEDEX_API_KEY"])

with client.messages.stream(
    model="{{models.openai}}",
    # Anthropic's SDK requires max_tokens, and streaming once it is this large.
    max_tokens=128000,
    messages=[{"role": "user", "content": 'Reply with exactly the word "hello".'}],
) as stream:
    message = stream.get_final_message()
for block in message.content:
    if block.type == "text":
        print(block.text)
```

```text
hello
```

:::

:::when client=openai,anthropic lang=rust

For Rust, choose **Tokedex SDK** in the bar above: its Rust client takes the same address and key.

:::

:::when client=curl

```bash
curl -sS "$TOKEDEX_BASE_URL/chat/completions" \
  -H "Authorization: Bearer $TOKEDEX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "{{models.openai}}",
    "messages": [{ "role": "user", "content": "Reply with exactly the word \"hello\"." }]
  }'
```

```json
{
  "object": "chat.completion",
  "model": "{{models.openai}}",
  "choices": [{ "index": 0, "message": { "role": "assistant", "content": "hello" }, "finish_reason": "stop" }],
  "usage": { "prompt_tokens": 14, "completion_tokens": 2, "total_tokens": 16 }
}
```

:::

:::when client=tokedex

```ts tab=connect-tokedex
import { Router } from '@tokedex/sdk';

const router = new Router({
  baseUrl: process.env['TOKEDEX_URL']!,
  apiKey: process.env['TOKEDEX_API_KEY']!,
});

const completion = await router.chat.completions.create({
  model: '{{models.openai}}',
  messages: [{ role: 'user', content: 'Reply with exactly the word "hello".' }],
});
console.log(completion.choices[0]?.message.content);
```

```python tab=connect-tokedex
import os

from tokedex import Router

with Router(base_url=os.environ["TOKEDEX_URL"], api_key=os.environ["TOKEDEX_API_KEY"]) as router:
    completion = router.chat.completions.create(
        model="{{models.openai}}",
        messages=[{"role": "user", "content": 'Reply with exactly the word "hello".'}],
    )
    print(completion.choices[0].message.content)
```

```rust tab=connect-tokedex
use tokedex::{GatewayOptions, Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::new(GatewayOptions::new(std::env::var("TOKEDEX_URL")?, std::env::var("TOKEDEX_API_KEY")?))?;
    let messages = vec![wire::Message::user(r#"Reply with exactly the word "hello"."#)];
    let request = wire::ChatCompletionsRequest::new("{{models.openai}}", messages);
    let completion = router.chat().completions().create(request).await?;
    if let Some(wire::Content::Text(text)) = &completion.choices[0].message.content {
        println!("{text}");
    }
    Ok(())
}
```

```text
hello
```

:::

You need: the gateway's address and an API key (`tokedex_ik_…`) that can call `{{models.openai}}`. An admin can give you one, or you can [create one](/gateway/api-keys) under **API keys**. For an application, use a workspace key rather than your personal key, because a personal key stops working when its holder leaves the workspace. Each request calls a provider and can incur charges.

## Values to change

Replace the default below with the address your gateway printed at startup, including the port and without a trailing slash.

```bash
export TOKEDEX_URL='http://127.0.0.1:4000'
export TOKEDEX_API_KEY='<your-api-key>'
```

:::when client=openai,curl

```bash
export TOKEDEX_BASE_URL="${TOKEDEX_URL}/v1"
```

:::

| Value | Set it to |
| --- | --- |
| Base URL | The gateway's address [[client openai=followed by \| anthropic=without \| curl=followed by \| tokedex=without]] `/v1`, such as [[client openai=`https://gateway.example.com/v1` \| anthropic=`https://gateway.example.com` \| curl=`https://gateway.example.com/v1` \| tokedex=`https://gateway.example.com`]] |
| API key | Your API key, in place of the provider's key |
| Model ID | A model ID your key can call, such as `{{models.openai}}` |

`127.0.0.1` reaches the gateway only from its own machine. A client in a container or on another computer needs an address it can reach. Keep the key in your app's secret store, never in browser code or source files, because anyone who reads it can call models on your key until it is revoked.

The same client calls other providers' models too: with `{{models.anthropic}}` as the model ID, if your key can call it, the gateway sends the request to Anthropic.

:::when client=openai

The client adds `/chat/completions` to the base URL and sends the key as `Authorization: Bearer`. The same client calls OpenAI Responses at `client.responses.create`.

:::

:::when client=anthropic

The client adds `/v1/messages` to the base URL and sends the key in `x-api-key`. The gateway accepts `anthropic-version: 2023-06-01`, the version the client sends.

:::

:::when client=curl

Send the key as `Authorization: Bearer`. The same key calls OpenAI Responses at `$TOKEDEX_BASE_URL/responses`, and Anthropic Messages at `$TOKEDEX_BASE_URL/messages`, where `x-api-key` carries it too.

:::

:::when client=tokedex

The SDK adds each API's path to the address, such as `/v1/chat/completions`, and sends the key as `Authorization: Bearer`. The same Router calls OpenAI Responses, Anthropic Messages and Gemini GenerateContent too; see [Run through a gateway](/sdk/gateway).

:::

[API reference](/gateway/api-reference) lists each API's endpoints, the headers the gateway reads and returns, and what it does with each request field.

## List the models your key can call

:::when client=openai

```ts tab=models-openai
import OpenAI from 'openai';

const client = new OpenAI({ baseURL: process.env['TOKEDEX_BASE_URL'], apiKey: process.env['TOKEDEX_API_KEY'] });

for await (const model of client.models.list()) {
  if ('client_dialect_id' in model && model.client_dialect_id === 'openai.chat-completions') console.log(model.id);
}
```

```python tab=models-openai
import os

from openai import OpenAI

client = OpenAI(base_url=os.environ["TOKEDEX_BASE_URL"], api_key=os.environ["TOKEDEX_API_KEY"])

for model in client.models.list():
    if getattr(model, "client_dialect_id", None) == "openai.chat-completions":
        print(model.id)
```

:::

:::when client=anthropic

```ts tab=models-anthropic
import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({ baseURL: process.env['TOKEDEX_URL'], apiKey: process.env['TOKEDEX_API_KEY'] });

for await (const model of client.models.list()) {
  if ('client_dialect_id' in model && model.client_dialect_id === 'anthropic.messages') console.log(model.id);
}
```

```python tab=models-anthropic
import os

from anthropic import Anthropic

client = Anthropic(base_url=os.environ["TOKEDEX_URL"], api_key=os.environ["TOKEDEX_API_KEY"])

for model in client.models.list():
    if getattr(model, "client_dialect_id", None) == "anthropic.messages":
        print(model.id)
```

:::

:::when client=curl

```bash
curl -sS "$TOKEDEX_BASE_URL/models" \
  -H "Authorization: Bearer $TOKEDEX_API_KEY"
```

```json
{
  "object": "list",
  "data": [
    …
    { "id": "openai/gpt-6-luna", "object": "model", "client_dialect_id": "openai.chat-completions", "context_window": 1050000, … },
    { "id": "openai/gpt-6-luna", "object": "model", "client_dialect_id": "openai.responses", "context_window": 1050000, … },
    …
  ],
  "models": […]
}
```

:::

:::when client=tokedex

```ts tab=models-tokedex
import { Router } from '@tokedex/sdk';

const router = new Router({ baseUrl: process.env['TOKEDEX_URL']!, apiKey: process.env['TOKEDEX_API_KEY']! });

for (const model of await router.models.list()) {
  if (model.client_dialect_id === 'openai.chat-completions') console.log(model.id);
}
```

```python tab=models-tokedex
import os

from tokedex import Router

with Router(base_url=os.environ["TOKEDEX_URL"], api_key=os.environ["TOKEDEX_API_KEY"]) as router:
    for model in router.models.list():
        if model.client_dialect_id == "openai.chat-completions":
            print(model.id)
```

```rust tab=models-tokedex
use tokedex::{GatewayOptions, Router};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::new(GatewayOptions::new(std::env::var("TOKEDEX_URL")?, std::env::var("TOKEDEX_API_KEY")?))?;
    for model in router.models().list().await? {
        if model.client_dialect_id == "openai.chat-completions" {
            println!("{}", model.id);
        }
    }
    Ok(())
}
```

:::

:::when client=openai,anthropic,tokedex

```text
…
openai/gpt-6.1-sol
openai/gpt-6.1-terra
{{models.openai}}
…
```

:::

The list holds each model ID once for every client API that serves it, and `client_dialect_id` names the API; a model ID can be served on one client API and not another. Use an ID listed with [[client openai=`openai.chat-completions` | anthropic=`anthropic.messages` | curl=`openai.chat-completions` | tokedex=`openai.chat-completions`]]. An empty list means no provider is connected yet, or your key can call no model. Listing sends nothing to a provider, so check a model ID here with the key your app will use before you deploy it.

## Stream a response

:::when client=openai

```ts tab=stream-openai
import OpenAI from 'openai';

const client = new OpenAI({ baseURL: process.env['TOKEDEX_BASE_URL'], apiKey: process.env['TOKEDEX_API_KEY'] });

const stream = await client.chat.completions.create({
  model: '{{models.openai}}',
  messages: [{ role: 'user', content: 'Reply with exactly the word "hello".' }],
  stream: true,
});
for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta.content ?? '');
console.log();
```

```python tab=stream-openai
import os

from openai import OpenAI

client = OpenAI(base_url=os.environ["TOKEDEX_BASE_URL"], api_key=os.environ["TOKEDEX_API_KEY"])

stream = client.chat.completions.create(
    model="{{models.openai}}",
    messages=[{"role": "user", "content": 'Reply with exactly the word "hello".'}],
    stream=True,
)
for chunk in stream:
    for choice in chunk.choices:
        print(choice.delta.content or "", end="", flush=True)
print()
```

:::

:::when client=anthropic

```ts tab=stream-anthropic
import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({ baseURL: process.env['TOKEDEX_URL'], apiKey: process.env['TOKEDEX_API_KEY'] });

const stream = client.messages.stream({
  model: '{{models.openai}}',
  max_tokens: 128000,
  messages: [{ role: 'user', content: 'Reply with exactly the word "hello".' }],
});
stream.on('text', (text: string) => process.stdout.write(text));
await stream.finalMessage();
console.log();
```

```python tab=stream-anthropic
import os

from anthropic import Anthropic

client = Anthropic(base_url=os.environ["TOKEDEX_URL"], api_key=os.environ["TOKEDEX_API_KEY"])

with client.messages.stream(
    model="{{models.openai}}",
    max_tokens=128000,
    messages=[{"role": "user", "content": 'Reply with exactly the word "hello".'}],
) as stream:
    for text in stream.text_stream:
        print(text, end="", flush=True)
print()
```

:::

:::when client=curl

```bash
curl -sS -N "$TOKEDEX_BASE_URL/chat/completions" \
  -H "Authorization: Bearer $TOKEDEX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "{{models.openai}}",
    "stream": true,
    "messages": [{ "role": "user", "content": "Reply with exactly the word \"hello\"." }]
  }'
```

```text
data: {"object":"chat.completion.chunk","model":"{{models.openai}}","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}

data: {"object":"chat.completion.chunk","model":"{{models.openai}}","choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":null}]}

data: {"object":"chat.completion.chunk","model":"{{models.openai}}","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

data: {"object":"chat.completion.chunk","model":"{{models.openai}}","choices":[],"usage":{"prompt_tokens":14,"completion_tokens":2,"total_tokens":16}}

data: [DONE]
```

`-N` prints each event as it arrives. The stream ends with a `usage` chunk and `data: [DONE]`.

:::

:::when client=tokedex

```ts tab=stream-tokedex
import { Router } from '@tokedex/sdk';

const router = new Router({ baseUrl: process.env['TOKEDEX_URL']!, apiKey: process.env['TOKEDEX_API_KEY']! });

for await (const chunk of router.chat.completions.stream({
  model: '{{models.openai}}',
  messages: [{ role: 'user', content: 'Reply with exactly the word "hello".' }],
})) {
  process.stdout.write(chunk.choices[0]?.delta.content ?? '');
}
console.log();
```

```python tab=stream-tokedex
import os

from tokedex import Router

with Router(base_url=os.environ["TOKEDEX_URL"], api_key=os.environ["TOKEDEX_API_KEY"]) as router:
    with router.chat.completions.stream(
        model="{{models.openai}}",
        messages=[{"role": "user", "content": 'Reply with exactly the word "hello".'}],
    ) as chunks:
        for chunk in chunks:
            for choice in chunk.choices:
                print(choice.delta.content or "", end="", flush=True)
    print()
```

```rust tab=stream-tokedex
use tokedex::{GatewayOptions, Router, StreamExt, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::new(GatewayOptions::new(std::env::var("TOKEDEX_URL")?, std::env::var("TOKEDEX_API_KEY")?))?;
    let messages = vec![wire::Message::user(r#"Reply with exactly the word "hello"."#)];
    let mut chunks = router.chat().completions().stream(wire::ChatCompletionsRequest::new("{{models.openai}}", messages));
    while let Some(chunk) = chunks.next().await {
        for choice in chunk?.choices {
            if let wire::Presence::Value(text) = choice.delta.content {
                print!("{text}");
            }
        }
    }
    println!();
    Ok(())
}
```

:::

:::when client=openai,anthropic,tokedex

```text
hello
```

:::

:::when client=openai

The last chunk carries `usage` and no choices.

:::

A streamed request can fail after it starts, so handle an error inside the stream as well as an error status.

## Errors

:::when client=openai

```ts tab=error-openai
import OpenAI from 'openai';

const client = new OpenAI({ baseURL: process.env['TOKEDEX_BASE_URL'], apiKey: process.env['TOKEDEX_API_KEY'] });

try {
  await client.chat.completions.create({ model: 'unknown/no-such-model', messages: [{ role: 'user', content: 'Hello' }] });
} catch (error) {
  if (!(error instanceof OpenAI.APIError)) throw error;
  console.log(error.status, error.code);
}
```

```python tab=error-openai
import os

import openai

client = openai.OpenAI(base_url=os.environ["TOKEDEX_BASE_URL"], api_key=os.environ["TOKEDEX_API_KEY"])

try:
    client.chat.completions.create(model="unknown/no-such-model", messages=[{"role": "user", "content": "Hello"}])
except openai.APIStatusError as error:
    print(error.status_code, error.code)
```

```text
404 model_not_found
```

The client raises an [[APIError|APIStatusError|APIError]] with the HTTP status in [[status|status_code|status]] and the gateway's error code in `code`. Branch on `code`.

:::

:::when client=anthropic

```ts tab=error-anthropic
import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({ baseURL: process.env['TOKEDEX_URL'], apiKey: process.env['TOKEDEX_API_KEY'] });

try {
  await client.messages
    .stream({ model: 'unknown/no-such-model', max_tokens: 128000, messages: [{ role: 'user', content: 'Hello' }] })
    .finalMessage();
} catch (error) {
  if (!(error instanceof Anthropic.APIError)) throw error;
  const body = error.error as { error?: { code?: string } } | undefined;
  console.log(error.status, body?.error?.code);
}
```

```python tab=error-anthropic
import os

import anthropic

client = anthropic.Anthropic(base_url=os.environ["TOKEDEX_URL"], api_key=os.environ["TOKEDEX_API_KEY"])

try:
    with client.messages.stream(
        model="unknown/no-such-model", max_tokens=128000, messages=[{"role": "user", "content": "Hello"}]
    ) as stream:
        stream.get_final_message()
except anthropic.APIStatusError as error:
    print(error.status_code, error.body["error"]["code"])
```

```text
404 model_not_found
```

The client raises an [[APIError|APIStatusError|APIError]] subclass that follows the status, such as `NotFoundError` for `404`. The body is `{"type":"error","error":{"code":"model_not_found","type":"not_found_error","message":"…"}}`. Branch on `error.code` in the body.

:::

:::when client=curl

```bash
curl -sS -i "$TOKEDEX_BASE_URL/chat/completions" \
  -H "Authorization: Bearer $TOKEDEX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "unknown/no-such-model",
    "messages": [{ "role": "user", "content": "Hello" }]
  }'
```

```text
HTTP/1.1 404 Not Found
content-type: application/json

{"error":{"code":"model_not_found","message":"model is not available on this gateway","type":"invalid_request_error"}}
```

Branch on `error.code`. Anthropic Messages wraps the same fields as `{"type":"error","error":{…}}`, so `error.code` holds the code there too.

:::

:::when client=tokedex

```ts tab=error-tokedex
import { GatewayHttpError, Router } from '@tokedex/sdk';

const router = new Router({ baseUrl: process.env['TOKEDEX_URL']!, apiKey: process.env['TOKEDEX_API_KEY']! });

try {
  await router.chat.completions.create({ model: 'unknown/no-such-model', messages: [{ role: 'user', content: 'Hello' }] });
} catch (error) {
  if (!(error instanceof GatewayHttpError)) throw error;
  console.log(error.status, error.code);
}
```

```python tab=error-tokedex
import os

import httpx2
from tokedex import Router

with Router(base_url=os.environ["TOKEDEX_URL"], api_key=os.environ["TOKEDEX_API_KEY"]) as router:
    try:
        router.chat.completions.create(model="unknown/no-such-model", messages=[{"role": "user", "content": "Hello"}])
    except httpx2.HTTPStatusError as error:
        print(error.response.status_code, error.response.json()["error"]["code"])
```

```rust tab=error-tokedex
use tokedex::{Error, GatewayOptions, Router, RouterError, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::new(GatewayOptions::new(std::env::var("TOKEDEX_URL")?, std::env::var("TOKEDEX_API_KEY")?))?;
    let request = wire::ChatCompletionsRequest::new("unknown/no-such-model", vec![wire::Message::user("Hello")]);
    match router.chat().completions().create(request).await {
        Err(Error::Router(error)) => {
            if let RouterError::Provider { status_code, provider_code, .. } = *error {
                println!("{status_code:?} {provider_code:?}");
            }
        }
        Err(error) => return Err(error.into()),
        Ok(_) => {}
    }
    Ok(())
}
```

:::

:::when client=tokedex lang=ts,py

```text
404 model_not_found
```

:::

:::when client=tokedex lang=rust

```text
Some(404) Some("model_not_found")
```

:::

:::when client=tokedex lang=ts

The Router throws a `GatewayHttpError`, with the HTTP status in `status` and the gateway's error code in `code`. Branch on `code`.

:::

:::when client=tokedex lang=py

The Router raises `httpx2.HTTPStatusError`. The status is in `error.response.status_code`, and the gateway's error code in the body's `error.code`. Branch on the code.

:::

:::when client=tokedex lang=rust

The Router returns `Error::Router` holding a `RouterError::Provider`, with the HTTP status in `status_code` and the gateway's error code in `provider_code`. Branch on `provider_code`.

:::

The code names the cause where one status has several:

| Status | Code | Means |
| --- | --- | --- |
| `401` | `invalid_api_key` | The key is wrong or revoked |
| `402` | `budget_exceeded` | A budget that applies to the key has run out |
| `403` | `permission_denied`, `key_expired`, `key_disabled`, `key_suspended` | The key may not make this request, or cannot be used |
| `404` | `model_not_found` | The gateway does not serve this model ID |
| `429` | `rate_limited` | A rate limit applies; retry later |
| `502`, `503` | `provider_unavailable` and others | The provider failed or could not be reached |

A retry sends another provider request and can incur another charge. Retry only `429` and the `5xx` codes that [Errors, limits and request IDs](/gateway/errors-and-limits#retryable-errors) marks retryable: a `401`, `402`, `403` or `404` fails the same way until the key, the budget or the request changes.

Next: [Connect a coding agent](/gateway/coding-agents), [Errors, limits and request IDs](/gateway/errors-and-limits) or [Run through a gateway](/sdk/gateway) in the SDK docs.
