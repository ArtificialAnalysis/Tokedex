---
title: Find a model
description: List the model IDs your API key can call on your client's API, read what each row says, see which model answered a request, and find out why a model is missing or refused.
clients: [openai, anthropic, curl, tokedex]
---

# Find a model

List the model IDs your API key can call on the API your client speaks, with the context window of each.

:::when client=openai

```ts tab=models-list-openai
import OpenAI from 'openai';

const client = new OpenAI({ baseURL: process.env['TOKEDEX_BASE_URL'], apiKey: process.env['TOKEDEX_API_KEY'] });

for await (const model of client.models.list()) {
  const row = model as typeof model & { client_dialect_id?: string; context_window?: number };
  if (row.client_dialect_id === 'openai.chat-completions') console.log(row.id, row.context_window);
}
```

```python tab=models-list-openai
import os

from openai import OpenAI

client = OpenAI(base_url=os.environ["TOKEDEX_BASE_URL"], api_key=os.environ["TOKEDEX_API_KEY"])

for model in client.models.list():
    if getattr(model, "client_dialect_id", None) == "openai.chat-completions":
        print(model.id, getattr(model, "context_window", None))
```

:::

:::when client=anthropic

```ts tab=models-list-anthropic
import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({ baseURL: process.env['TOKEDEX_URL'], apiKey: process.env['TOKEDEX_API_KEY'] });

for await (const model of client.models.list()) {
  const row = model as typeof model & { client_dialect_id?: string; context_window?: number };
  if (row.client_dialect_id === 'anthropic.messages') console.log(row.id, row.context_window);
}
```

```python tab=models-list-anthropic
import os

from anthropic import Anthropic

client = Anthropic(base_url=os.environ["TOKEDEX_URL"], api_key=os.environ["TOKEDEX_API_KEY"])

for model in client.models.list():
    if getattr(model, "client_dialect_id", None) == "anthropic.messages":
        print(model.id, getattr(model, "context_window", None))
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
    {
      "id": "openai/gpt-6-luna",
      "object": "model",
      "created": 0,
      "owned_by": "tokedex",
      "client_dialect_id": "openai.chat-completions",
      "native_batch": [{ "operation": "chat.completions", "status": "supported", "available": false, "unavailableReason": "managed-key-unavailable" }],
      "context_window": 1050000,
      "max_input_tokens": 1050000
    },
    …
  ],
  "models": […]
}
```

:::

:::when client=tokedex

```ts tab=models-list-tokedex
import { Router } from '@tokedex/sdk';

const router = new Router({ baseUrl: process.env['TOKEDEX_URL']!, apiKey: process.env['TOKEDEX_API_KEY']! });

for (const model of await router.models.list()) {
  if (model.client_dialect_id === 'openai.chat-completions') console.log(model.id, model.context_window);
}
```

```python tab=models-list-tokedex
import os

from tokedex import Router

with Router(base_url=os.environ["TOKEDEX_URL"], api_key=os.environ["TOKEDEX_API_KEY"]) as router:
    for model in router.models.list():
        if model.client_dialect_id == "openai.chat-completions":
            print(model.id, model.context_window)
```

```rust tab=models-list-tokedex
use tokedex::{GatewayOptions, Router};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::new(GatewayOptions::new(std::env::var("TOKEDEX_URL")?, std::env::var("TOKEDEX_API_KEY")?))?;
    for model in router.models().list().await? {
        if model.client_dialect_id == "openai.chat-completions" {
            println!("{} {:?}", model.id, model.context_window);
        }
    }
    Ok(())
}
```

:::

:::when client=openai,anthropic lang=rust

For Rust, choose **Tokedex SDK** in the bar above: its Rust client takes the same address and key.

:::

:::when client=openai,anthropic

```text
…
anthropic/claude-haiku-5.5 1000000
openai/gpt-6-luna 1050000
…
```

:::

:::when client=tokedex lang=ts,py

```text
…
anthropic/claude-haiku-5.5 1000000
openai/gpt-6-luna 1050000
…
```

:::

:::when client=tokedex lang=rust

```text
…
anthropic/claude-haiku-5.5 Some(1000000)
openai/gpt-6-luna Some(1050000)
…
```

:::

You need: the gateway's address and an API key; see [Connect your app](/gateway/connect-your-app). Listing sends nothing to a provider and costs nothing.

## Model row fields

Each model ID has one row for every client API that serves it.

Use `client.models.retrieve(id)` in the OpenAI or Anthropic SDK to read a listed model. For a direct request to `GET /v1/models/{id}`, URL-encode the full ID, including any slash.

With a bearer API key, add `?client_dialect_id=openai.responses` to read one specific API's row and routing. Use the dialect ID from its list row. An unavailable row returns `404`. With no selector, a bearer request prefers OpenAI Chat Completions, then OpenAI Responses, then the first available row.

| Field | Means |
| --- | --- |
| `id` | The model ID to send in `model` |
| `client_dialect_id` | The client API: `openai.chat-completions`, `openai.responses`, `anthropic.messages` or `google.generate-content` |
| `context_window` | The most tokens one request can hold; `max_input_tokens` is the same |
| `native_batch` | Whether a Batch job can run the model |
| `provider_ids` | The providers this key can reach for the model now, by ID: the values [`x-tokedex-provider`](#choose-a-provider) and `x-tokedex-provider-order` take |
| `trust` | `unreviewed` on a model from your organisation's own model server |

Send a model ID only on an API that lists it, here [[client openai=`openai.chat-completions` | anthropic=`anthropic.messages` | curl=`openai.chat-completions` | tokedex=`openai.chat-completions`]]. Some models are served on one API only.

A model served from your organisation's own model server is listed only to a key that names it, and has no `context_window`.

`GET /v1/models/{id}` for a catalogue model also returns `providers` (each connected provider's `id`, `client_dialect_ids`, `upstream_model_id`, `context_window`, `max_output_tokens`, `reasoning_efforts`, `native_batch` and, when known, `price`) and `routing` (`strategy`, `set_by` as `catalogue` or `operator` once someone [sets an order](/gateway/router#set-a-models-provider-routing), and the connected providers' `order`).

## Routers

A router is a model ID that chooses a model for each request. You send it like any other ID, and its `context_window` is the smallest of its models'. The built-in ones start with `aa/` and choose only among connected providers: `aa/most-intelligent` ranks benchmarked models on the request's client API by Intelligence Index, `aa/cheapest` by benchmarked cost per task, and `aa/fastest` by benchmarked time per task, sending each at its ranked reasoning effort. The others add a minimum Intelligence Index or a maximum cost per task: see [Built-in routers](/gateway/router#built-in-routers).

Send a fixed model ID when you need the same model every time, such as for an evaluation or a prompt tuned to one model. [Routers and fallback](/gateway/router) explains fallback and how your organisation adds its own router.

To compare models on your own tasks, select them in **Models & Routing** and choose **Compare in Optima**. In [Optima](https://artificialanalysis.ai/optima), choose a new or existing benchmark and replace or remove any unavailable models. You decide when to start the run.

## Find the model that answered

:::when client=openai

```ts tab=answered-openai
import OpenAI from 'openai';

const client = new OpenAI({ baseURL: process.env['TOKEDEX_BASE_URL'], apiKey: process.env['TOKEDEX_API_KEY'] });

const { data: completion, response } = await client.chat.completions
  .create({ model: '{{models.router}}', messages: [{ role: 'user', content: 'Reply with exactly the word "hello".' }] })
  .withResponse();
console.log(completion.model, response.headers.get('x-tokedex-provider'), response.headers.get('x-tokedex-model'));
```

```python tab=answered-openai
import os

from openai import OpenAI

client = OpenAI(base_url=os.environ["TOKEDEX_BASE_URL"], api_key=os.environ["TOKEDEX_API_KEY"])

raw = client.chat.completions.with_raw_response.create(
    model="{{models.router}}",
    messages=[{"role": "user", "content": 'Reply with exactly the word "hello".'}],
)
print(raw.parse().model, raw.headers.get("x-tokedex-provider"), raw.headers.get("x-tokedex-model"))
```

:::

:::when client=anthropic

```ts tab=answered-anthropic
import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({ baseURL: process.env['TOKEDEX_URL'], apiKey: process.env['TOKEDEX_API_KEY'] });

const { data: messageStream, response } = await client.messages
  .stream({ model: '{{models.router}}', max_tokens: 128000, messages: [{ role: 'user', content: 'Reply with exactly the word "hello".' }] })
  .withResponse();
const message = await messageStream.finalMessage();
console.log(message.model, response.headers.get('x-tokedex-provider'), response.headers.get('x-tokedex-model'));
```

```python tab=answered-anthropic
import os

from anthropic import Anthropic

client = Anthropic(base_url=os.environ["TOKEDEX_URL"], api_key=os.environ["TOKEDEX_API_KEY"])

with client.messages.stream(
    model="{{models.router}}",
    max_tokens=128000,
    messages=[{"role": "user", "content": 'Reply with exactly the word "hello".'}],
) as stream:
    message = stream.get_final_message()
print(message.model, stream.response.headers.get("x-tokedex-provider"), stream.response.headers.get("x-tokedex-model"))
```

:::

:::when client=openai

```text
{{models.router}} <provider> <upstream-model>
```

:::

:::when client=anthropic

```text
{{models.router}} <provider> <upstream-model>
```

:::

:::when client=curl

```bash
curl -sS -D - -o /dev/null "$TOKEDEX_BASE_URL/chat/completions" \
  -H "Authorization: Bearer $TOKEDEX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "{{models.router}}",
    "messages": [{ "role": "user", "content": "Reply with exactly the word \"hello\"." }]
  }'
```

```text
HTTP/1.1 200 OK
x-tokedex-provider: <provider>
x-tokedex-model: <upstream-model>
x-tokedex-deployment: <deployment>
x-tokedex-strategy: model-group.cost-per-task.v1
x-request-id: 68078326-…
```

:::

:::when client=tokedex

```ts tab=answered-tokedex
import { Router } from '@tokedex/sdk';

const router = new Router({
  baseUrl: process.env['TOKEDEX_URL']!,
  apiKey: process.env['TOKEDEX_API_KEY']!,
  onResponseHeaders: (headers) => console.log(headers['x-tokedex-provider'], headers['x-tokedex-model']),
});

const completion = await router.chat.completions.create({
  model: '{{models.router}}',
  messages: [{ role: 'user', content: 'Reply with exactly the word "hello".' }],
});
console.log(completion.model);
```

```python tab=answered-tokedex
import os
from collections.abc import Mapping

from tokedex import Router


def show(headers: Mapping[str, str]) -> None:
    print(headers.get("x-tokedex-provider"), headers.get("x-tokedex-model"))


with Router(base_url=os.environ["TOKEDEX_URL"], api_key=os.environ["TOKEDEX_API_KEY"], on_response_headers=show) as router:
    completion = router.chat.completions.create(
        model="{{models.router}}",
        messages=[{"role": "user", "content": 'Reply with exactly the word "hello".'}],
    )
    print(completion.model)
```

```rust tab=answered-tokedex
use std::sync::Arc;

use tokedex::{GatewayOptions, Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut options = GatewayOptions::new(std::env::var("TOKEDEX_URL")?, std::env::var("TOKEDEX_API_KEY")?);
    options.on_response_headers = Some(Arc::new(|headers| {
        println!("{:?} {:?}", headers.get("x-tokedex-provider"), headers.get("x-tokedex-model"));
    }));
    let router = Router::new(options)?;
    let messages = vec![wire::Message::user(r#"Reply with exactly the word "hello"."#)];
    let completion = router.chat().completions().create(wire::ChatCompletionsRequest::new("{{models.router}}", messages)).await?;
    println!("{}", completion.model);
    Ok(())
}
```

:::

:::when client=tokedex lang=ts,py

```text
<provider> <upstream-model>
{{models.router}}
```

:::

:::when client=tokedex lang=rust

```text
Some("<provider>") Some("<upstream-model>")
{{models.router}}
```

:::

The request calls a provider and can incur charges. `x-tokedex-provider` names the provider that answered, after any fallback, and `x-tokedex-model` its name for the model; the reply's `model` stays the ID you sent. Every successful response has both headers. When a model from your organisation's own model server answers, `x-tokedex-trust` is `unreviewed`.

Behind a router, the model that answers can change between requests and between client APIs, so log `x-tokedex-provider` and `x-tokedex-model` beside any result you compare or debug later.

## Choose a provider

When several providers serve a model on one client API, the gateway tries up to the first two in the model's provider order: cheapest list price first by default, or the order an operator [sets](/gateway/router#set-a-models-provider-routing). Each request puts a provider last in the default order starting 14 days before its announced retirement date (midnight UTC) and keeps it there until removal. Eligibility, required conversation state, fidelity to a requested JSON schema or thinking budget, and explicit orders take precedence.

To restrict a request to specific providers, list their IDs (from `provider_ids` in `GET /v1/models`) in the `x-tokedex-provider` header, separated by commas. Only those providers are tried, in the model's order (or any [`x-tokedex-provider-order`](#prefer-providers) you send); the order in `x-tokedex-provider` does not rank them. If none can serve the request, the gateway returns `422` `provider_not_served` and lists in `providers` only the providers that have a key here and can serve the request as sent, so pinning one of them works. When no provider qualifies, `providers` is empty and the message says what the providers with keys refuse. When the providers you name have keys but refuse the request, and no other provider can serve it as sent, the gateway returns their refusal instead, naming each setting to change.

:::when client=curl

```bash
curl -sS -i "$TOKEDEX_BASE_URL/chat/completions" \
  -H "Authorization: Bearer $TOKEDEX_API_KEY" \
  -H "Content-Type: application/json" \
  -H "x-tokedex-provider: <provider-id>" \
  -d '{
    "model": "<model-id>",
    "messages": [{ "role": "user", "content": "Reply with exactly the word \"hello\"." }]
  }'
```

:::

:::when client=openai

```ts tab=pin-openai
import OpenAI from 'openai';

const client = new OpenAI({ baseURL: process.env['TOKEDEX_BASE_URL'], apiKey: process.env['TOKEDEX_API_KEY'] });

const { data: completion, response } = await client.chat.completions.create(
  { model: '<model-id>', messages: [{ role: 'user', content: 'Reply with exactly the word "hello".' }] },
  { headers: { 'x-tokedex-provider': '<provider-id>' } },
).withResponse();
console.log(response.headers.get('x-tokedex-provider'), completion.choices[0]?.message.content);
```

```python tab=pin-openai
import os

from openai import OpenAI

client = OpenAI(base_url=os.environ["TOKEDEX_BASE_URL"], api_key=os.environ["TOKEDEX_API_KEY"])

raw = client.chat.completions.with_raw_response.create(
    model="<model-id>",
    messages=[{"role": "user", "content": 'Reply with exactly the word "hello".'}],
    extra_headers={"x-tokedex-provider": "<provider-id>"},
)
print(raw.headers.get("x-tokedex-provider"), raw.parse().choices[0].message.content)
```

:::

:::when client=anthropic

```ts tab=pin-anthropic
import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({ baseURL: process.env['TOKEDEX_URL'], apiKey: process.env['TOKEDEX_API_KEY'] });

const { data: message, response } = await client.messages.create(
  { model: '<model-id>', max_tokens: 64, messages: [{ role: 'user', content: 'Reply with exactly the word "hello".' }] },
  { headers: { 'x-tokedex-provider': '<provider-id>' } },
).withResponse();
console.log(response.headers.get('x-tokedex-provider'), message.content);
```

```python tab=pin-anthropic
import os

from anthropic import Anthropic

client = Anthropic(base_url=os.environ["TOKEDEX_URL"], api_key=os.environ["TOKEDEX_API_KEY"])

raw = client.messages.with_raw_response.create(
    model="<model-id>",
    max_tokens=64,
    messages=[{"role": "user", "content": 'Reply with exactly the word "hello".'}],
    extra_headers={"x-tokedex-provider": "<provider-id>"},
)
print(raw.headers.get("x-tokedex-provider"), raw.parse().content)
```

:::

:::when client=tokedex

The Tokedex SDKs take the providers as a `providers` option and tell `onServed` which provider served, before the result or the first event. A call that also sets the header allows only the providers both name.

```ts tab=pin-tokedex
import { ProviderNotServedError, Router } from '@tokedex/sdk';

const router = new Router({ baseUrl: process.env['TOKEDEX_URL']!, apiKey: process.env['TOKEDEX_API_KEY']! });

try {
  const completion = await router.chat.completions.create(
    { model: '<model-id>', messages: [{ role: 'user', content: 'Reply with exactly the word "hello".' }] },
    { providers: ['<provider-id>'], onServed: (served) => console.log(served.provider, served.upstreamModel) },
  );
  console.log(completion.choices[0]?.message.content);
} catch (error) {
  if (!(error instanceof ProviderNotServedError)) throw error;
  console.log('Providers that can serve it:', error.providers);
}
```

```python tab=pin-tokedex
import os

from tokedex import ProviderNotServedError, Router

with Router(base_url=os.environ["TOKEDEX_URL"], api_key=os.environ["TOKEDEX_API_KEY"]) as router:
    try:
        completion = router.chat.completions.create(
            model="<model-id>",
            messages=[{"role": "user", "content": 'Reply with exactly the word "hello".'}],
            providers=["<provider-id>"],
            on_served=lambda served: print(served.provider, served.upstream_model),
        )
        print(completion.choices[0].message.content)
    except ProviderNotServedError as error:
        print("Providers that can serve it:", error.providers)
```

```rust tab=pin-tokedex
use tokedex::{Error, GatewayOptions, RequestOptions, Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::new(GatewayOptions::new(std::env::var("TOKEDEX_URL")?, std::env::var("TOKEDEX_API_KEY")?))?;
    let pinned = router.with_options(
        RequestOptions::default()
            .providers(["<provider-id>"])
            .on_served(|served| println!("{} {}", served.provider, served.upstream_model)),
    );
    let messages = vec![wire::Message::user(r#"Reply with exactly the word "hello"."#)];
    match pinned.chat().completions().create(wire::ChatCompletionsRequest::new("<model-id>", messages)).await {
        Ok(completion) => println!("{:?}", completion.choices.first().map(|choice| &choice.message.content)),
        Err(Error::ProviderNotServed(refused)) => println!("Providers that can serve it: {:?}", refused.providers),
        Err(error) => return Err(error.into()),
    }
    Ok(())
}
```

:::

The request calls a provider and can incur charges. Every response names the provider that served it in its own `x-tokedex-provider` header. An ID that names no provider is refused with `400` `invalid_request`. A follow-up turn that carries state only the provider that answered accepts, such as a stored response (`previous_response_id`), signed reasoning or signed tool calls, stays with that provider; a pin that leaves that provider out is refused with `422`, and `providers` names it. Any other follow-up turn follows the provider order, retrying each provider before it moves to the next. The pin applies the same way to token counting, Batch jobs and routers: a router picks only among its models that a named provider serves.

Open a model in **Models & Routing**. **Use a specific provider** shows the header with the model's provider IDs, and **Try it in the Playground** opens a request pinned to the first connected one. In the Playground, the **Provider** field sets the header, and the response says which provider served it.

### Prefer providers

```http
x-tokedex-provider-order: <provider-id>, <other-provider-id>
```

To prefer providers without excluding the others, send `x-tokedex-provider-order` instead. The providers it names are tried first, in its order, and the rest follow in the model's order; it beats an order an operator set. Use it when one provider answers your prompts better or faster, and keep `x-tokedex-provider` for a request that must never reach another provider.

- **A preference.** A named provider that does not serve the model, or has no credentials, is skipped without an error. Naming more than two providers reaches at most the first two that can serve the request.
- **Refusals.** An ID that names no provider, or a value that is not provider IDs separated by commas, gets `400` `invalid_request` naming the header.
- **Where it applies.** The four client APIs, token counting and `POST /v1/batches`. With `x-tokedex-provider` as well, the pin chooses the providers and the order ranks them.
- **Routers.** On a [router](/gateway/router), the order ranks the providers of each model the router tries. It never changes which models the router picks or the order it tries them in.
- **Follow-up turns.** A follow-up turn that stays with the provider that answered, such as one continuing a stored response, ignores the order.

The Tokedex SDKs send it from a call option or from a per-model Router setting; see [Order the providers](/sdk/models#order-the-providers).

## Missing or refused models

| What you see | Why |
| --- | --- |
| Listed only for another API | The model is served there only |
| `404` `model_not_found` | The ID is misspelled, not served on this API, turned off, or none of its providers has credentials |
| `403` `permission_denied` | Your key, workspace or organisation does not allow the model or its provider. A key limited to some models gets this for every other ID, misspelled ones included. |
| `422` `unsupported` | The model or API cannot serve part of the request, such as a tool, an image, or reasoning another model wrote earlier in the conversation. You get this too when the providers that have credentials refuse the request and only providers without credentials could serve it; the message names the part to change |
| Not listed, yet it answers | The model is hidden from the list |
| An empty list | No provider is connected, or your key can call no model |

An admin fixes these in [Model access and limits](/gateway/model-access-and-limits), [API keys](/gateway/api-keys) or [Provider credentials](/gateway/provider-credentials).

## Check feature support

Support depends on the client API and the model. The model list gives each model's client API, context window and Batch support, but not the features it accepts. To find out, try the request in the dashboard's **Playground**: start with plain text, then add streaming, tools, structured output, reasoning or images one at a time, so a refusal points at one feature.

When you send an image and ask for a stream, a provider may accept the image only in a buffered request. If the refusal names streaming, try the same image with streaming off.

If a refusal names an image or document on the available route, another provider of the same model may accept it. Check which providers your key can use. For a file reference, use the account that uploaded the file or send the bytes with their media type.

The gateway translates between APIs under either policy. Send `x-tokedex-fidelity-policy: strict` when you need the requested behaviour, such as structured output your code parses. The gateway skips providers that would need to approximate it, including on fallback. If none qualifies, it returns `422` `unsupported`.

- **Keep `strict`** and choose a model that supports the feature, or change the setting in your client if you can do without it.
- **Send `x-tokedex-fidelity-policy: best_effort`** if you accept a supported approximation. Check `x-tokedex-fidelity-v1` to see what changed. If the model has no suitable approximation, the gateway still refuses the request.

Omit the header or leave it empty to use `best_effort`. Models on their maker's own API accept few changes even under `best_effort`. Check these response headers for the policy and any changes.

| Header | Holds |
| --- | --- |
| `x-tokedex-fidelity-policy` | The policy the gateway applied |
| `x-tokedex-fidelity-v1` | Sent for `best_effort` (including the default) or when the gateway changed the request. A JSON report in which `fidelity` is `native` when the model received the request as sent, and each entry in `degradations` names a field the gateway dropped or approximated |

If a route only supports `strict`, the report shows `strict` even when you asked for `best_effort`. If you see `provider.degradation.output.json_schema_unhonoured`, the provider received the schema but may ignore it. Validate the reply before using it.

The report also covers [unusual answers from a provider](/sdk/translation#unusual-answers-from-a-provider), such as a new stop reason or missing token usage. A stream carries that part of the report in its last event. The gateway records missing usage as unknown, never as zero, and budgets charge the most the call could have cost.

The default permits reviewed changes. These can include dropping another model's reasoning from history (such as thinking blocks or Gemini thought signatures), turning off reasoning for a required or named `tool_choice` on models that cannot combine both, and mapping a thinking budget to the nearest effort level. On Chat Completions, a buffered reply can also [group text, reasoning and tool calls](/sdk/translation#fields-with-no-equivalent) that the provider interleaved.

The gateway checks combinations of reasoning controls before it contacts a provider. For example, it skips Novita for `z-ai/glm-5.4` when you send a Messages budget below 2,048 tokens without an effort, or `medium` effort with enabled or adaptive thinking. See [thinking budgets and fidelity](/sdk/translation#fields-with-no-equivalent).

When you turn thinking off, both policies require a provider that can keep it off for your request. If the provider leaves thinking off by default for the first user turn, you can still send system or developer instructions with that turn. Tools, conversation history or provider overrides can change which providers qualify.

A required or named `tool_choice` is never relaxed, even under `best_effort`. The gateway skips a provider whose model might answer in text instead of making the call you required, including on fallback. If none is left, it returns `422` `unsupported` before contacting a provider. Some providers take a required or named `tool_choice` only with reasoning off; where the model's default reasoning effort cannot be changed for you, the message asks you to send reasoning effort `"none"` or `tool_choice` `"auto"`.

`parallel_tool_calls: false` goes only to providers whose reviewed facts say they honour it. The gateway skips a provider with no such fact under either policy. A provider known to accept it without always honouring it serves it only under `best_effort`, and only on models reviewed for that loss, which reports `provider.degradation.tools.parallel_false_unhonoured`. If no provider with credentials can promise it, the gateway returns `422` `unsupported` naming `$.parallelToolCalls`: on a model reviewed for that loss, the message says to send `best_effort`; otherwise it says to leave it out. When the request has other settings the provider refuses, such as reasoning effort with a required `tool_choice`, the same message names them all. The SDKs apply the same rules.

## Check web search support

Tokedex keeps the web search you request or returns an error before contacting an incompatible provider. Choose a compatible model or turn off search in your client if it supports that option. Declaring the tool with `tool_choice: "none"` still requires the provider to accept it and prevent calls on that turn. Functions your client runs itself are unaffected. A search in an earlier turn doesn't limit the providers once you stop declaring the tool: with `best_effort`, a provider that can't take the search back is [sent it as text](/sdk/translation#what-an-earlier-turn-holds).

Use `strict` when you need the exact search behaviour you requested. With `best_effort`, the gateway can use a provider's own search and reports `provider.degradation.hosted_web_search_translated` in `x-tokedex-fidelity-v1`. It checks each fallback separately and leaves functions that your client runs under your control. Live queries can reach the public web and incur fees.

For a custom model on a catalogue provider, the gateway reports `provider.degradation.hosted_web_search_unverified` whenever it sends the tool. Tokedex has no evidence that your model runs web search. An unchanged tool carries no translation warning. If a cached request becomes a live search, the header also includes `provider.degradation.responses.cached_search_as_live_search`. Use `strict` to refuse the request before dispatch.

Check three things separately after the final response arrives.

1. **Execution.** Look for a completed search action or a successful search result on your API. A correct answer or the model's account of how it answered can be misleading.
2. **Sources.** Check which URLs the provider returned. A search can complete with an empty or missing source list.
3. **Citations.** Look for an annotation linking a passage to a source. A URL in prose alone gives you a link to check. Open the page and verify the claim.

For Qwen4 35B A3B on Alibaba, use automatic tool selection with the default `best_effort` policy. The gateway refuses search in `strict` mode. Alibaba can return source URLs without inline citations. The gateway rejects domain filters and a forced search on this route.

:::when client=openai,curl,tokedex

On **OpenAI Responses**, the gateway can translate `web_search` or `web_search_preview` with automatic tool selection and no extra options. For `web_search`, setting `external_web_access: true` and leaving it out both request live search. Check for a completed `web_search_call` with a search action. Look for URLs in `action.sources` and inline citations in the output text’s `annotations`.

When you stream GLM 5.3 Flash on DigitalOcean, you can receive an answer without confirmation that the search completed. If you need to verify the search, set `stream: false` and check for a completed `web_search_call`. Even a buffered search can omit structured sources and citations. A finished response alone does not prove that the model searched.

**Use `strict` if search must stay within a cache.** A provider that supports cached search receives `external_web_access: false`. Under the default `best_effort` policy, a provider can use live search for an automatic `web_search` with this flag (`cached_search_as_live_search`). The router keeps its normal ranking among compatible providers. The gateway never translates cached preview search to live search.

On **OpenAI Chat Completions**, send `"web_search_options": {}` at the top level. Look for source URLs in the answer's `annotations`. Translation requires the default search settings.

:::

:::when client=anthropic,curl,tokedex

On **Anthropic Messages**, declare `web_search` with type `web_search_20250305`, `web_search_20260209` or `web_search_20260318`. Translation uses basic search, so dynamic filtering and citations can differ. Check for a `server_tool_use` paired with a successful `web_search_tool_result`.

Only providers that support search through Anthropic Messages can honour `max_uses`, a named search choice or a domain filter. To restrict a search, set either `allowed_domains` or `blocked_domains` on the tool. The gateway refuses the request if it cannot preserve your restrictions.

:::

:::when client=curl,tokedex

On **Gemini GenerateContent**, use `strict` and add `{"googleSearch": {}}` to `tools` to request native Google Search on a supported model. In each candidate's `groundingMetadata`, check `webSearchQueries` for the queries and `groundingChunks` for sources. To verify citations, use `groundingSupports` to match passages in the answer to those sources.

:::

Next: [Errors, limits and request IDs](/gateway/errors-and-limits) or [Routers and fallback](/gateway/router).
