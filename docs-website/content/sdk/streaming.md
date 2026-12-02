---
title: Stream a reply
description: Print a model's reply as it is written, on OpenAI Responses, OpenAI Chat Completions, Anthropic Messages or Gemini GenerateContent, and stop, cancel or time out a stream.
apis: [responses, chat, messages, gemini]
---

# Stream a reply

Print the model's answer as it is written, in your API's own stream events.

:::when api=responses

```ts tab=stream-open-responses
import { Router } from '@tokedex/sdk';

const router = new Router();

for await (const event of router.responses.stream({ model: '{{models.openai}}', input: 'Count from 1 to 5.' })) {
  if (event.type === 'response.output_text.delta') process.stdout.write(event.delta);
}
console.log();
```

```python tab=stream-open-responses
from tokedex import Router

with Router() as router:
    with router.responses.stream(model="{{models.openai}}", input="Count from 1 to 5.") as events:
        for event in events:
            if event.type == "response.output_text.delta":
                print(event.delta, end="", flush=True)
    print()
```

```rust tab=stream-open-responses
use tokedex::{Router, StreamExt, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let mut events = router.responses().stream(wire::ResponsesRequest::new("{{models.openai}}", "Count from 1 to 5."));
    while let Some(event) = events.next().await {
        let event = event?;
        if event.kind == "response.output_text.delta" {
            print!("{}", event.delta.unwrap_or_default());
        }
    }
    println!();
    Ok(())
}
```

:::

:::when api=chat

```ts tab=stream-open-chat
import { Router } from '@tokedex/sdk';

const router = new Router();

for await (const chunk of router.chat.completions.stream({
  model: '{{models.openai}}',
  messages: [{ role: 'user', content: 'Count from 1 to 5.' }],
})) {
  process.stdout.write(chunk.choices[0]?.delta.content ?? '');
}
console.log();
```

```python tab=stream-open-chat
from tokedex import Router

with Router() as router:
    with router.chat.completions.stream(
        model="{{models.openai}}", messages=[{"role": "user", "content": "Count from 1 to 5."}]
    ) as chunks:
        for chunk in chunks:
            for choice in chunk.choices:
                print(choice.delta.content or "", end="", flush=True)
    print()
```

```rust tab=stream-open-chat
use tokedex::{Router, StreamExt, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let request = wire::ChatCompletionsRequest::new("{{models.openai}}", vec![wire::Message::user("Count from 1 to 5.")]);
    let mut chunks = router.chat().completions().stream(request);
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

:::when api=messages

```ts tab=stream-open-messages
import { Router } from '@tokedex/sdk';

const router = new Router();

for await (const event of router.messages.stream({
  model: '{{models.openai}}',
  messages: [{ role: 'user', content: 'Count from 1 to 5.' }],
})) {
  if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') process.stdout.write(event.delta.text);
}
console.log();
```

```python tab=stream-open-messages
from tokedex import Router

with Router() as router:
    with router.messages.stream(
        model="{{models.openai}}",
        messages=[{"role": "user", "content": "Count from 1 to 5."}],
    ) as events:
        for event in events:
            if event.type == "content_block_delta" and event.delta.type == "text_delta":
                print(event.delta.text, end="", flush=True)
    print()
```

```rust tab=stream-open-messages
use tokedex::{Router, StreamExt, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let messages = vec![wire::Message::user("Count from 1 to 5.")];
    let mut events = router.messages().stream(wire::MessagesRequest::new("{{models.openai}}", messages));
    while let Some(event) = events.next().await {
        let event = event?;
        if event.kind == "content_block_delta" {
            print!("{}", event.fields["delta"]["text"].as_str().unwrap_or_default());
        }
    }
    println!();
    Ok(())
}
```

:::

:::when api=gemini

```ts tab=stream-open-gemini
import { Router } from '@tokedex/sdk';

const router = new Router();

for await (const chunk of router.generateContent.stream({
  model: '{{models.google}}',
  contents: [{ role: 'user', parts: [{ text: 'Count from 1 to 5.' }] }],
})) {
  for (const part of chunk.candidates?.[0]?.content?.parts ?? []) if ('text' in part) process.stdout.write(part.text);
}
console.log();
```

```python tab=stream-open-gemini
from tokedex import Router

with Router() as router:
    with router.generate_content.stream(
        model="{{models.google}}",
        contents=[{"role": "user", "parts": [{"text": "Count from 1 to 5."}]}],
    ) as chunks:
        for chunk in chunks:
            for candidate in chunk.candidates or []:
                parts = candidate.content.parts if candidate.content else []
                print("".join(getattr(part, "text", "") for part in parts), end="", flush=True)
    print()
```

```rust tab=stream-open-gemini
use serde_json::json;
use tokedex::{Router, StreamExt, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let request: wire::GeminiRequest = serde_json::from_value(json!({
        "contents": [{ "role": "user", "parts": [{ "text": "Count from 1 to 5." }] }],
    }))?;
    let mut chunks = router.generate_content().stream("{{models.google}}", request);
    while let Some(chunk) = chunks.next().await {
        for candidate in chunk?.candidates.unwrap_or_default() {
            for part in candidate.content.map(|content| content.parts).unwrap_or_default() {
                print!("{}", part["text"].as_str().unwrap_or_default());
            }
        }
    }
    println!();
    Ok(())
}
```

:::

```text
1, 2, 3, 4, 5
```

It needs [[api responses=`OPENAI_API_KEY` | chat=`OPENAI_API_KEY` | messages=`OPENAI_API_KEY` | gemini=`GEMINI_API_KEY`]], and the call is billed by [[api responses=OpenAI | chat=OpenAI | messages=OpenAI | gemini=Google]]. `stream` takes the same request as `create`. Streams work the same through a gateway; see [Run through a gateway](/sdk/gateway).

Stream when a person reads the reply as it is written. For work nobody watches, call `create`: until its reply arrives, a failed attempt can still move to another provider, while a stream stays with its provider after the first event (see [Stream failures](#stream-failures)).

:::when lang=rust api=gemini

Add `cargo add serde_json` to write the request as JSON.

:::

:::when lang=py

With an `AsyncRouter`, open the stream with `async with` and read it with `async for`.

:::

:::when api=responses

[[router.responses.parse|router.responses.parse|router.responses().parse]] does not stream.

:::

## Text events

Text arrives in [[api responses=`response.output_text.delta` | chat=`choices[0].delta.content` | messages=`content_block_delta` | gemini=`candidates[0].content.parts`]], and [[api responses=`response.completed` | chat=`finish_reason` | messages=`message_delta` | gemini=`finishReason`]] marks the end of the reply. Other events carry reasoning and tool calls as they arrive. The events are [[api-name]]'s own, whichever provider serves the model. To stream a tool loop, use [[streamTools|stream_tools]].

:::when lang=rust api=messages

A Messages event is generic: read its type in `kind` and the rest in `fields`.

:::

## Streaming with create

:::when api=responses,chat,messages lang=ts,py

`create` with [[stream: true|stream=True]] returns the same stream as `stream`, so code written for [[api-name]]'s own client keeps working.

:::

:::when api=responses,chat,messages lang=ts

Await the call, then iterate over what it returns.

:::

:::when api=gemini lang=ts,py

GenerateContent chooses streaming by method, so call `stream`, not `create`.

:::

:::when lang=rust

In Rust, call `stream`; `create` does not stream. A request that sets `stream` to anything else fails.

:::

## Stop a stream early

Stop reading, and the Router closes the provider's connection.

:::when lang=ts

`break` out of the `for await` loop.

:::

:::when lang=py

`break` out of the loop, or leave the `with` block. A stream opened outside a `with` block needs `close()`, so prefer the `with` block: it closes the connection even when your code raises.

:::

:::when lang=rust

Drop the stream, for example by breaking out of the loop.

:::

## Stream failures

Until the first event reaches you, a failed call can still move to another provider that serves the model, or to the next model of a [router ID such as `aa/fastest`](/sdk/models#routers). After that, the stream stays with its provider, and an error ends your loop: [[the loop throws|the loop raises|the stream yields an Err]].

> **Tip:** Treat text you collect from a stream as a draft until the end event arrives. If the loop ends with an error, discard the partial reply or mark it as cut off, and send the whole request again when you need the complete answer, because a stream does not resume.

## Cancel a stream or set a timeout

```ts tab=stream-cancel
const controller = new AbortController(); // controller.abort() stops the stream
const options = { signal: controller.signal, timeoutMs: 30_000 };
```

```python tab=stream-cancel
from tokedex.core.provider import CancelToken

cancel = CancelToken()  # cancel.abort() stops the stream
```

```rust tab=stream-cancel
use std::time::Duration;

use tokedex::{CancellationToken, RequestOptions};

let cancel = CancellationToken::new(); // cancel.cancel() stops the stream
let options = RequestOptions::default().timeout(Duration::from_secs(30)).cancel(cancel.clone());
let limited = router.with_options(options);
```

:::when lang=ts

Pass `options` as the second argument of `stream`.

:::

:::when lang=py

Pass `cancel=cancel` and `timeout_ms=30_000` to `stream`, next to the request fields.

:::

:::when lang=rust

Stream from `limited` the way you stream from `router`.

:::

The timeout covers the whole call, including retries, failover and every read. When it runs out, the call fails with a `NetworkError` of subkind `Timeout`; see [Errors, retries and timeouts](/sdk/errors-and-retries). So set it from the time your longest reply takes to finish, not from the wait for the first event, or a long reply is cut off partway.

Next: [Conversations](/sdk/conversations) or [Errors, retries and timeouts](/sdk/errors-and-retries).
