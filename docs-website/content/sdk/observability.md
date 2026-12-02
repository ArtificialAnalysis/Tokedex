---
title: Observability
description: See which provider and model the Router chose for each call, how long it took and how it failed, send call metadata to your own collector, or read the gateway's records instead.
---

# Observability

Watch each call the Router makes: the provider and model it chose, each attempt, and how the call ended.

```ts tab=observe-open
import { Router } from '@tokedex/sdk';

const router = new Router({
  observer: (event) => console.log(event.stage, event.providerName, event.model),
});

for (const model of ['openai/gpt-6-luna', 'anthropic/claude-haiku-5.5']) {
  await router.responses.create({ model, input: 'Name the capital of France in one word.' });
}
```

```python tab=observe-open
from typing import Any

from tokedex import Router


def show(event: Any) -> None:
    print(event["stage"], event["providerName"], event["model"])


with Router(observer=show) as router:
    for model in ["openai/gpt-6-luna", "anthropic/claude-haiku-5.5"]:
        router.responses.create(model=model, input="Name the capital of France in one word.")
```

```rust tab=observe-open
use std::sync::Arc;

use tokedex::{Router, wire};
use tokedex_core::observers::LifecycleEvent;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder()
        .observer(Arc::new(|event: &LifecycleEvent| {
            if let LifecycleEvent::Canonical { base, event } = event {
                println!("{:?} {} {}", event.stage, base.provider_name, base.model);
            }
        }))
        .build()?;
    for model in ["openai/gpt-6-luna", "anthropic/claude-haiku-5.5"] {
        let request = wire::ResponsesRequest::new(model, "Name the capital of France in one word.");
        router.responses().create(request).await?;
    }
    Ok(())
}
```

:::when lang=ts,py

```text
route-select openai gpt-6-luna
pre-submit openai gpt-6-luna
completion openai gpt-6-luna
route-select anthropic claude-haiku-5-5
pre-submit anthropic claude-haiku-5-5
completion anthropic claude-haiku-5-5
```

:::

:::when lang=rust

```text
RouteSelect openai gpt-6-luna
PreSubmit openai gpt-6-luna
Completion openai gpt-6-luna
RouteSelect anthropic claude-haiku-5-5
PreSubmit anthropic claude-haiku-5-5
Completion anthropic claude-haiku-5-5
```

:::

:::when lang=ts

It needs `OPENAI_API_KEY` and `ANTHROPIC_API_KEY`, and each call is billed by its provider. Run it with `npx tsx observe.ts`.

:::

:::when lang=py

It needs `OPENAI_API_KEY` and `ANTHROPIC_API_KEY`, and each call is billed by its provider. Each event is a dictionary with the field names shown in TypeScript.

:::

:::when lang=rust

It needs `OPENAI_API_KEY` and `ANTHROPIC_API_KEY`, and each call is billed by its provider. Add `cargo add tokedex-core` for the event types. Every event from a Router is `LifecycleEvent::Canonical`, with the shared fields in `base`.

:::

The observer hears every call in the order it happens, whichever API the call uses.

Use an observer with the `Router` object. With a router you build from your own routes, use an observer or the [telemetry sink](#use-the-sdks-telemetry-sink), since only such a router takes sinks. Use the gateway's dashboard when the Router [runs through a gateway](#through-a-gateway), which takes no observer.

## Observer stages

| Stage | When |
|---|---|
| `route-select` | The Router has chosen a provider and model for an attempt |
| `pre-submit` | The request is about to go to the provider |
| `stream-start`, `chunk`, `stream-end` | A stream opens, delivers each event to your code, and closes |
| `completion` | The call finished, with the result and its duration |
| `error` | An attempt failed, with the error's kind and subkind and its duration |
| `retry-attempt` | The Router is about to try the same provider again, with the error and the wait before the next try |

When an attempt fails and the Router moves to another provider, an `error` event is followed by a new `route-select`. On a follow-up turn of a conversation, the Router can first try the same provider again ([Order the providers](/sdk/models#order-the-providers)): the `error` event is then followed by `retry-attempt`, whose [[backoffMs|backoffMs|backoff_ms]] is the wait in milliseconds. The Router never answers from a cache, so it never sends `cache-lookup`.

## Event fields

Every event names the `stage`, the [[providerName|providerName|provider_name]], the `model`, the attempt number and a [[requestId|requestId|request_id]] that stays the same for every event of one call. `pre-submit` carries the request, `completion` the result and `error` the error's data, so an observer sees prompts and response text. Keep it in your own process.

:::when lang=ts

An observer runs synchronously and the Router never waits for it. An observer that throws does not affect the call.

:::

:::when lang=py,rust

An observer runs synchronously, and one that fails does not affect the call.

:::

## Send events to your own collector

```ts tab=observe-collector
import { Router, type RouterLifecycleEvent } from '@tokedex/sdk';

const records: object[] = [];

const recorded = new Router({
  observer: (event: RouterLifecycleEvent) => {
    if (event.stage !== 'completion' && event.stage !== 'error') return;
    records.push({
      requestId: event.requestId,
      provider: event.providerName,
      model: event.model,
      durationMs: event.durationMs,
      error: event.stage === 'error' ? event.error.kind : undefined,
    });
  },
});

// On your own schedule, and once before your program exits:
await fetch(process.env['COLLECTOR_URL']!, { method: 'POST', body: JSON.stringify(records.splice(0)) });
```

```python tab=observe-collector
import os
from typing import Any

import httpx2

from tokedex import Router

records: list[dict[str, Any]] = []


def record(event: Any) -> None:
    if event["stage"] in ("completion", "error"):
        records.append(
            {
                "requestId": event["requestId"],
                "provider": event["providerName"],
                "model": event["model"],
                "durationMs": event["durationMs"],
                "error": event["error"]["kind"] if event["stage"] == "error" else None,
            }
        )


recorded = Router(observer=record)

# On your own schedule, and once before your program exits:
httpx2.post(os.environ["COLLECTOR_URL"], json=records)
records.clear()
```

```rust tab=observe-collector
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tokedex::Router;
use tokedex_core::observers::{LifecycleEvent, LifecycleStage};

let records: Arc<Mutex<Vec<Value>>> = Arc::default();
let sink = records.clone();
let recorded = Router::builder()
    .observer(Arc::new(move |event: &LifecycleEvent| {
        if let LifecycleEvent::Canonical { base, event } = event {
            if matches!(event.stage, LifecycleStage::Completion | LifecycleStage::Error) {
                sink.lock().unwrap().push(json!({
                    "requestId": base.request_id,
                    "provider": base.provider_name,
                    "model": base.model,
                    "durationMs": event.duration_ms,
                    "error": event.error.as_ref().map(|error| format!("{error:?}")),
                }));
            }
        }
    }))
    .build()?;

// On your own schedule, send records.lock().unwrap().drain(..) to your collector.
```

Copy only the fields you want to keep, as here, so prompts and response text stay in your process, and send the records away from the call path, because the observer runs synchronously.

## Use the SDK's telemetry sink

The telemetry sink attaches to a router you build yourself with the core package, from routes and provider clients you choose. It batches metadata about each call and posts it to your collector.

```ts tab=observe-telemetry
import { chat, createRouter } from '@tokedex/core';
import { openai } from '@tokedex/openai';
import { flushTelemetry, tokedexTelemetry } from '@tokedex/sdk';

const telemetry = tokedexTelemetry({ endpoint: process.env['TOKEDEX_TELEMETRY_ENDPOINT']! });
const coreRouter = createRouter({
  routes: [{ provider: openai(), model: 'gpt-6-luna' }],
  sinks: [telemetry.sink],
});

await chat(coreRouter, { messages: [{ role: 'user', content: 'Name the capital of France in one word.' }] });
await flushTelemetry(telemetry);
```

```python tab=observe-telemetry
import os

from tokedex.core import Route, chat, create_router
from tokedex.providers.openai import openai
from tokedex.telemetry import TokedexTelemetryOptions, flush_telemetry, tokedex_telemetry

telemetry = tokedex_telemetry(
    TokedexTelemetryOptions(endpoint=os.environ["TOKEDEX_TELEMETRY_ENDPOINT"])
)
core_router = create_router(
    routes=[Route(provider=openai(), model="gpt-6-luna")], sinks=[telemetry.sink]
)

await chat(
    core_router,
    {"messages": [{"role": "user", "content": "Name the capital of France in one word."}]},
)
await flush_telemetry(telemetry)
```

```rust tab=observe-telemetry
use std::sync::Arc;

use tokedex::telemetry::{TokedexTelemetryOptions, flush_telemetry, tokedex_telemetry};
use tokedex_core::chat::{ChatCallOptions, chat};
use tokedex_core::router::{Route, RouterConfig, create_router};
use tokedex_core::types::{ChatRequest, Message};
use tokedex_openai::{OpenAiOptions, openai};

let telemetry = tokedex_telemetry(
    TokedexTelemetryOptions::new().endpoint(std::env::var("TOKEDEX_TELEMETRY_ENDPOINT")?),
)?;
let core_router = create_router(RouterConfig {
    routes: vec![Route {
        deployment_id: None,
        provider: Arc::new(openai(OpenAiOptions::default())?),
        model: "gpt-6-luna".into(),
        tags: None,
    }],
    sinks: vec![telemetry.sink()],
    ..Default::default()
})?;

let request = ChatRequest::builder()
    .model("gpt-6-luna")
    .messages(vec![Message::User { content: "Name the capital of France in one word.".into() }])
    .build();
chat(&core_router, request, ChatCallOptions::default()).await?;
flush_telemetry(&telemetry).await;
```

:::when lang=ts

It needs `npm install @tokedex/core @tokedex/openai`; `@tokedex/sdk` exports the telemetry functions.

:::

:::when lang=rust

It needs `cargo add tokedex-core tokedex-openai`; `tokedex` re-exports the telemetry crate as `tokedex::telemetry`.

:::

- **Options.** `endpoint`, your collector's URL, is required. [[collectorToken|collector_token]] goes to that URL only, as `Authorization: Bearer <token>`. [[maxBatch|max_batch]] (default `50`) and [[sampleRate|sample_rate]] (default `1`) set the batch size and the share of calls sent. Keep [[sampleRate|sample_rate]] at `1` unless your collector cannot take every call, because a lower rate leaves calls out of every count you draw from it.
- **What is sent.** Each batch is JSON with `sdk`, `schemaVersion`, `sentAt` and `events`: `request_start`, `response`, `error` and `retry_attempt`, with IDs, provider, model, timings, token usage and error kinds. No prompts, tool arguments or results, response text or error messages.
- **Flushing.** The sink posts when it holds [[maxBatch|max_batch]] events and has no timer, so flush on an interval and before your program exits. A failed post is dropped and never affects a call. Flush in your shutdown handler as well, so a normal exit loses nothing; only a crash loses the events since the last flush.

## Through a gateway

A Router that [runs through a gateway](/sdk/gateway) takes no observer: the gateway records each call, with its provider, model, token usage and errors, under **Observability** and **Usage** in its dashboard. Passing an observer with a gateway address fails. To find one of your calls there, read its request ID from [[onResponseHeaders|on_response_headers]], and tag or group calls with the `x-tokedex-tags` and `x-tokedex-trajectory-id` headers. To send the gateway's traces to your own collector, see [Export traces with OpenTelemetry](/gateway/export-traces).

Next: [Errors, retries and timeouts](/sdk/errors-and-retries), [Run through a gateway](/sdk/gateway) or [Hooks and sinks](/sdk/hooks-and-sinks).
