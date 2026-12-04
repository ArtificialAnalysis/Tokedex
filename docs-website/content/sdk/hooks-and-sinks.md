---
title: Hooks and sinks
description: Change every call on your own routes with hooks, and log or measure every call with sinks.
---

# Hooks and sinks

Change each call your router makes with a hook, or record it with a sink. Both belong to the core package's [[createRouter|create_router]]; the `Router` object reports its calls to an [observer](/sdk/observability) instead.

```ts tab=hooks-open
import { chat, createRouter } from '@tokedex/core';
import { openai } from '@tokedex/openai';

const router = createRouter({
  routes: [{ provider: openai(), model: 'gpt-6-luna' }],
  hooks: {
    onPreSubmit: [
      (req) => ({ ...req, messages: [{ role: 'system', content: 'Answer in one word.' }, ...req.messages] }),
    ],
  },
});

const res = await chat(router, 'What is the capital of France?');
console.log(res.text);
```

```python tab=hooks-open
import asyncio

from tokedex.core import Hooks, Route, SystemMessage, chat, create_router
from tokedex.providers.openai import openai


def add_system_prompt(req, _ctx):
    system = SystemMessage(content="Answer in one word.")
    return req.model_copy(update={"messages": [system, *req.messages]})


async def main() -> None:
    router = create_router(
        routes=[Route(provider=openai(), model="gpt-6-luna")],
        hooks=Hooks(on_pre_submit=[add_system_prompt]),
    )
    res = await chat(router, "What is the capital of France?")
    print(res.text)


asyncio.run(main())
```

```rust tab=hooks-open
use std::sync::Arc;

use async_trait::async_trait;
use tokedex_core::chat::{ChatCallOptions, chat};
use tokedex_core::errors::RouterError;
use tokedex_core::hooks::{Hook, HookCtx};
use tokedex_core::router::{Route, RouterConfig, create_router};
use tokedex_core::types::{ChatRequest, Message};
use tokedex_openai::{OpenAiOptions, openai};

struct AddSystemPrompt;

#[async_trait]
impl Hook for AddSystemPrompt {
    async fn on_pre_submit(&self, mut req: ChatRequest, _ctx: &HookCtx) -> Result<ChatRequest, RouterError> {
        let system = Message::System { content: "Answer in one word.".into(), prompt_cache_breakpoint: None };
        req.messages.insert(0, system);
        Ok(req)
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let provider = Arc::new(openai(OpenAiOptions::default())?);
    let router = create_router(RouterConfig {
        routes: vec![Route { deployment_id: None, provider, model: "gpt-6-luna".into(), tags: None }],
        hooks: vec![Arc::new(AddSystemPrompt)],
        ..Default::default()
    })?;
    let res = chat(&router, "What is the capital of France?", ChatCallOptions::default()).await?;
    println!("{}", res.text);
    Ok(())
}
```

```text
Paris
```

It needs `OPENAI_API_KEY`, and the call is billed by OpenAI. Install the packages as in [Routes and failover](/sdk/routes-and-failover#install-the-core-package).

:::when lang=rust

It also needs `cargo add async-trait`.

:::

## Choose a hook or a sink

A hook runs inside the call and can change it: the request, the route, the response or what happens after an error. A sink receives events about the call, such as its model, token usage and duration, and cannot change it. Use a hook to redact, rewrite, cache or recover; use a sink to log or measure. Prefer a sink for anything that only records, because it never receives prompts or response text, and a sink that fails logs a warning where a hook that fails ends the call.

## Hook stages

| Stage | Runs | Can |
|---|---|---|
| [[onRouteSelect\|on_route_select]] | Before each attempt | Choose a different route |
| [[onPreSubmit\|on_pre_submit]] | Before each attempt, once the route's model is set | Return a changed request |
| [[onCacheLookup\|on_cache_lookup]] | After [[onPreSubmit\|on_pre_submit]] | Return a response, which skips the provider |
| [[onCompletion\|on_completion]] | After a successful attempt | Return a changed response |
| [[onError\|on_error]] | After a failed attempt | Answer, retry, or leave it to the router |
| [[onRetryAttempt\|on_retry_attempt]] | Before the router waits to retry | Observe the retry |
| [[onStreamStart\|on_stream_start]], [[onStreamTransform\|on_stream_transform]] | When a stream starts | Set up stream state, or wrap the whole stream |
| [[onChunk\|on_chunk]] | For each streamed delta | Change, drop or split it |
| [[onStreamEnd\|on_stream_end]] | When a stream closes | Clean up |

:::when lang=ts,py

Each stage takes a list of functions, which run in order.

:::

:::when lang=rust

A hook implements the `Hook` trait's method for each stage it uses, and `hooks` takes a list of them, which run in order.

:::

Every attempt starts from the request you passed, so the system message above is added once however often the router retries. If a hook throws, the call fails, so catch errors inside a hook whose work the call can do without.

[[emptyResponsePatch()|empty_response_patch()]] is a built-in [[onPreSubmit|on_pre_submit]] hook that fills blank messages for providers that reject them.

## Answer from a cache

```ts tab=hooks-cache
import type { ChatResponse } from '@tokedex/core';

const cache = new Map<string, ChatResponse>();
const keys = new Map<string, string>();

const cached = createRouter({
  routes: [{ provider, model: 'gpt-6-luna' }],
  hooks: {
    onCacheLookup: [
      (req, ctx) => {
        const key = JSON.stringify(req.messages);
        const hit = cache.get(key);
        if (hit !== undefined) return hit;
        keys.set(ctx.requestId, key);
        return undefined;
      },
    ],
    onCompletion: [
      (res, ctx) => {
        const key = keys.get(ctx.requestId);
        if (key !== undefined) cache.set(key, res);
        keys.delete(ctx.requestId);
        return res;
      },
    ],
    onError: [
      (_error, _req, ctx) => {
        keys.delete(ctx.requestId);
        return undefined;
      },
    ],
  },
});
```

```python tab=hooks-cache
import json

from tokedex.core import ChatResponse, Hooks, Route, create_router

cache: dict[str, ChatResponse] = {}
keys: dict[str, str] = {}


def lookup(req, ctx):
    key = json.dumps([m.model_dump(by_alias=True, mode="json") for m in req.messages])
    hit = cache.get(key)
    if hit is not None:
        return hit
    keys[ctx.request_id] = key
    return None


def store(res, ctx):
    key = keys.pop(ctx.request_id, None)
    if key is not None:
        cache[key] = res
    return res


def forget(_error, _req, ctx):
    keys.pop(ctx.request_id, None)


cached = create_router(
    routes=[Route(provider=provider, model="gpt-6-luna")],
    hooks=Hooks(on_cache_lookup=[lookup], on_completion=[store], on_error=[forget]),
)
```

```rust tab=hooks-cache
use std::collections::HashMap;
use std::sync::Mutex;

use async_trait::async_trait;
use tokedex_core::errors::RouterError;
use tokedex_core::hooks::{Hook, HookCtx, OnErrorDecision};
use tokedex_core::types::{ChatRequest, ChatResponse};

#[derive(Default)]
struct ResponseCache {
    entries: Mutex<HashMap<String, ChatResponse>>,
    keys: Mutex<HashMap<String, String>>,
}

#[async_trait]
impl Hook for ResponseCache {
    async fn on_cache_lookup(&self, req: &ChatRequest, ctx: &HookCtx) -> Result<Option<ChatResponse>, RouterError> {
        let key = serde_json::to_string(&req.messages).unwrap_or_default();
        if let Some(hit) = self.entries.lock().unwrap().get(&key).cloned() {
            return Ok(Some(hit));
        }
        self.keys.lock().unwrap().insert(ctx.request_id.clone(), key);
        Ok(None)
    }

    async fn on_completion(&self, res: ChatResponse, ctx: &HookCtx) -> Result<ChatResponse, RouterError> {
        if let Some(key) = self.keys.lock().unwrap().remove(&ctx.request_id) {
            self.entries.lock().unwrap().insert(key, res.clone());
        }
        Ok(res)
    }

    async fn on_error(&self, _err: &RouterError, _req: &ChatRequest, ctx: &HookCtx) -> Result<Option<OnErrorDecision>, RouterError> {
        self.keys.lock().unwrap().remove(&ctx.request_id);
        Ok(None)
    }
}
```

A cache hit returns straight from [[onCacheLookup|on_cache_lookup]]. On a miss, save the key by request ID so [[onCompletion|on_completion]] can store the provider response. The completion and error hooks both remove the temporary key. A retry looks up the cache again.

> **Tip:** Build the key from every part of the request that changes the answer, not only the messages as here, so a call with other tools or settings does not get another call's response. Limit the cache's size too: this one grows with every new request.

## Decide what happens after an error

```ts tab=hooks-error
const shortening = createRouter({
  routes: [{ provider, model: 'gpt-6-luna' }],
  hooks: {
    onError: [
      (err, req) => {
        if (err.kind === 'Provider' && err.subkind === 'ContextWindowExceeded') {
          return { action: 'retry', request: { ...req, messages: req.messages.slice(-1) } };
        }
        return undefined;
      },
    ],
  },
});
```

```python tab=hooks-error
from tokedex.core import Hooks, Route, create_router
from tokedex.core.hooks import RetryDecision


def retry_shorter(err, req, _ctx):
    if err.kind == "Provider" and err.subkind == "ContextWindowExceeded":
        return RetryDecision(request=req.model_copy(update={"messages": req.messages[-1:]}))
    return None


shortening = create_router(
    routes=[Route(provider=provider, model="gpt-6-luna")],
    hooks=Hooks(on_error=[retry_shorter]),
)
```

```rust tab=hooks-error
use async_trait::async_trait;
use tokedex_core::errors::{ProviderErrorSubkind, RouterError};
use tokedex_core::hooks::{Hook, HookCtx, OnErrorDecision};
use tokedex_core::types::ChatRequest;

struct RetryShorter;

#[async_trait]
impl Hook for RetryShorter {
    async fn on_error(&self, err: &RouterError, req: &ChatRequest, _ctx: &HookCtx) -> Result<Option<OnErrorDecision>, RouterError> {
        if let RouterError::Provider { subkind: ProviderErrorSubkind::ContextWindowExceeded, .. } = err {
            let mut shorter = req.clone();
            shorter.messages = req.messages.last().cloned().into_iter().collect();
            return Ok(Some(OnErrorDecision::Retry { request: Some(Box::new(shorter)) }));
        }
        Ok(None)
    }
}
```

When the conversation is too long for the model, this retries with only the latest message. Return a response to answer with it, a retry to try the same route again, which uses one of the call's attempts, or nothing to let the router [retry or fail over](/sdk/routes-and-failover#retries-and-failover). A cancelled call, a document the router cannot read and a provider reply it cannot parse skip [[onError|on_error]] and reach your code directly.

## Log every call

```ts tab=hooks-logging
import { LoggingSink } from '@tokedex/core';

const logged = createRouter({ routes: [{ provider, model: 'gpt-6-luna' }], sinks: [LoggingSink()] });
```

```python tab=hooks-logging
from tokedex.core import LoggingSink, Route, create_router

logged = create_router(routes=[Route(provider=provider, model="gpt-6-luna")], sinks=[LoggingSink()])
```

```rust tab=hooks-logging
use std::sync::Arc;

use tokedex_core::router::{Route, RouterConfig, create_router};
use tokedex_core::sinks::LoggingSink;

let logged = create_router(RouterConfig {
    routes: vec![Route { deployment_id: None, provider, model: "gpt-6-luna".into(), tags: None }],
    sinks: vec![Arc::new(LoggingSink::new())],
    ..Default::default()
})?;
```

```json
{"event":"response","requestId":"…","provider":"openai","model":"gpt-6-luna","durationMs":312,"finishReason":"stop","usage":{"inputTokens":9,"outputTokens":1,"totalTokens":10}}
```

:::when lang=ts,py

Each event writes one JSON line like this to standard output. To send the lines elsewhere, pass [[logger|log]] to `LoggingSink`.

:::

:::when lang=rust

Each event writes one line like this with `tracing`, at the `info` level. To send the lines elsewhere, use `LoggingSink::with_logger`.

:::

To send each call's telemetry to a collector instead, see [Observability](/sdk/observability).

## Write your own sink

```ts tab=hooks-sink
import type { Sink } from '@tokedex/core';

const metricsSink: Sink = {
  onResponse: (event) => {
    metrics.histogram('model.tokens', event.usage?.totalTokens ?? 0, { provider: event.provider });
    metrics.histogram('model.latency_ms', event.durationMs, { provider: event.provider });
  },
  onError: (event) => metrics.increment('model.errors', { provider: event.provider, kind: event.data.kind }),
};

const measured = createRouter({ routes: [{ provider, model: 'gpt-6-luna' }], sinks: [metricsSink] });
```

```python tab=hooks-sink
from tokedex.core import Route, Sink, create_router


class MetricsSink(Sink):
    def on_response(self, event) -> None:
        tokens = event.usage.total_tokens if event.usage else 0
        print(f"tokens={tokens} latency_ms={event.duration_ms}")

    def on_error(self, event) -> None:
        print(f"error provider={event.provider} kind={event.data.kind}")


measured = create_router(routes=[Route(provider=provider, model="gpt-6-luna")], sinks=[MetricsSink()])
```

```rust tab=hooks-sink
use std::sync::Arc;

use async_trait::async_trait;
use tokedex_core::errors::BoxError;
use tokedex_core::router::{Route, RouterConfig, create_router};
use tokedex_core::sinks::{ErrorEvent, ResponseEvent, Sink};

struct MetricsSink;

#[async_trait]
impl Sink for MetricsSink {
    async fn on_response(&self, event: &ResponseEvent) -> Result<(), BoxError> {
        let tokens = event.usage.as_ref().map_or(0, |usage| usage.total_tokens);
        println!("tokens={tokens} latency_ms={}", event.duration_ms);
        Ok(())
    }

    async fn on_error(&self, event: &ErrorEvent) -> Result<(), BoxError> {
        println!("error provider={}", event.provider);
        Ok(())
    }
}

let measured = create_router(RouterConfig {
    routes: vec![Route { deployment_id: None, provider, model: "gpt-6-luna".into(), tags: None }],
    sinks: vec![Arc::new(MetricsSink)],
    ..Default::default()
})?;
```

A sink implements only the methods it needs: [[onRequestStart|on_request_start]], [[onResponse|on_response]], [[onError|on_error]], [[onRetryAttempt|on_retry_attempt]], [[onStreamStart|on_stream_start]], [[onStreamChunk|on_stream_chunk]] and [[onStreamEnd|on_stream_end]]. The call waits for each one, so keep them quick: record the values and send them on your own schedule. If one fails, the SDK logs a warning and the call goes on.

## Data a sink receives

A sink receives metadata: the request ID, provider, model, timings, token usage, finish reason, and a summary of the request in counts and flags. It never receives prompts, messages, tool arguments or response text. An error event carries the provider's error message as sent, which can quote your request, so leave the message out of what a sink sends off your machine, as the metrics sink above does. Hooks, by contrast, receive the full request and response.

Next: [Routes and failover](/sdk/routes-and-failover) or [Observability](/sdk/observability).
