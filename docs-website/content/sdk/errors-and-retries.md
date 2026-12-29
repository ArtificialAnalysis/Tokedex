---
title: Errors, retries and timeouts
description: Tell a refused call from a failed one, know what the Router retries and when it moves to another provider, and set a timeout or cancel a call.
---

# Errors, retries and timeouts

Catch a failed call, tell what kind of failure it was, and decide what your code does next.

```ts tab=errors-open
import { Router, RouterError } from '@tokedex/sdk';

const router = new Router();

try {
  const response = await router.responses.create({
    model: '{{models.openai}}',
    input: 'Name the capital of France in one word.',
  });
  console.log(response.status);
} catch (error) {
  if (error instanceof RouterError) {
    const subkind = 'subkind' in error.data ? `.${error.data.subkind}` : '';
    console.log(`failed: ${error.data.kind}${subkind}`);
  } else if (error instanceof Error && 'kind' in error) {
    console.log(`refused: ${String(error.kind)}`);
  } else {
    throw error;
  }
}
```

```python tab=errors-open
from tokedex import Router
from tokedex.core import RouterError
from tokedex.engine import GatewayError

with Router() as router:
    try:
        response = router.responses.create(
            model="{{models.openai}}", input="Name the capital of France in one word."
        )
        print(response.status)
    except GatewayError as error:
        print(f"refused: {error.kind}")
    except RouterError as error:
        subkind = getattr(error.data, "subkind", None)
        print(f"failed: {error.data.kind}" + (f".{subkind}" if subkind else ""))
```

```rust tab=errors-open
use tokedex::{Error, Router, RouterError, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let request = wire::ResponsesRequest::new("{{models.openai}}", "Name the capital of France in one word.");
    match router.responses().create(request).await {
        Ok(response) => println!("{}", response.status),
        Err(Error::Routing(refusal)) => println!("refused: {:?}", refusal.kind),
        Err(Error::Router(error)) => match *error {
            RouterError::Provider { subkind, .. } => println!("failed: Provider.{subkind:?}"),
            RouterError::Network { subkind, .. } => println!("failed: Network.{subkind:?}"),
            other => println!("failed: {other}"),
        },
        Err(other) => return Err(other.into()),
    }
    Ok(())
}
```

```text
failed: Provider.RateLimit
```

That is what it prints when OpenAI answers with a rate limit. With no `OPENAI_API_KEY` set, it prints `refused: NotFound`, and when the call succeeds, `completed`, billed by OpenAI.

- **Refused** means the Router did not send the call: the model is unknown, its key is missing, or the request asks for something the model cannot do. Nothing is billed. Most refusals carry a `kind`; [the list below](#router-refusals) has the rest.
- **Failed** means the provider or the network failed and no other provider could take the call. The error is a `RouterError` whose kind and subkind, such as `Provider.RateLimit`, name what failed. A `Provider` failure is `Authentication`, `PermissionDenied`, `RateLimit`, `ContextWindowExceeded`, `BadRequest`, `ServerError`, `ServiceUnavailable`, `ContentRisk` or `SafetyBlocked`. A `Network` failure is `Timeout`, `Abort`, `ConnectionRefused`, `DnsFailure` or `Other`.

Fix a refusal rather than retrying it: nothing was sent, and the same request is refused again. Retry a failure yourself only when it is `Provider.RateLimit`, `Provider.ServerError`, `Provider.ServiceUnavailable` or a `Network` failure other than `Abort` or a `Timeout` from your own timeout, and only after a wait: the Router has already tried every provider it could, and each retry is a new provider request. Fix the request or the key after any other failure.

A failed tool raises its own error, and so does a reply that does not match your schema; see [Structured output](/sdk/structured-output).

:::when lang=ts

In TypeScript, a missing provider key raises an error with `kind: 'NotFound'` that is not a `GatewayError`, so the sample checks `kind` rather than the class.

:::

## Retries and provider fallback

- A model can be served by several providers or provider accounts. When an attempt fails with a rate limit, a provider server error, a rejected provider key or a network failure, the Router moves to the next one that serves the model, up to the attempts the model allows.
- Before any output reaches you, a provider's HTTP 404 triggers fallback even if the body is empty or gives no model ID. The call ends if the request uses a private model or a provider resource such as a stored response, file or container. It also ends if the 404 response names a different model in `model` or `model_id`, or a parameter other than `model` in `param`. A structured route or path error, malformed JSON or an unreadable body also ends the call. On a server URL you supply, fallback requires a structured model-not-found signal. Message text alone never decides fallback. If you use a custom provider, check its base URL when you see a 404 in the attempt log.
- A refusal, a [fidelity error](/sdk/translation) and a cancellation end the call at once.
- When no attempt succeeds, you get the error of the failure, such as [[RateLimitError|RateLimitError|RouterError::Provider]].
- Through a gateway, the gateway does this on its side; see [Run through a gateway](/sdk/gateway).
- Retries and moving between providers apply to a Router that calls providers itself; a router you build from your own routes retries differently. See [Routes and failover](/sdk/routes-and-failover).

## Set a timeout

```ts tab=errors-timeout
const response = await router.responses.create(
  { model: '{{models.openai}}', input: 'Summarise the plot of Hamlet.' },
  { timeoutMs: 30_000 },
);
```

```python tab=errors-timeout
response = router.responses.create(
    model="{{models.openai}}", input="Summarise the plot of Hamlet.", timeout_ms=30_000
)
```

```rust tab=errors-timeout
use std::time::Duration;

use tokedex::{RequestOptions, wire};

let patient = router.with_options(RequestOptions::default().timeout(Duration::from_secs(30)));
let request = wire::ResponsesRequest::new("{{models.openai}}", "Summarise the plot of Hamlet.");
let response = patient.responses().create(request).await?;
```

The timeout covers the whole call, including every attempt, moving to another provider, a stream's reads, and every model call and tool of a [[runTools|run_tools]] run. A [[streamTools|stream_tools]] run starts the timeout at your first read.

:::when lang=ts

On timeout, an embedded Router raises a `NetworkError` with subkind `Timeout`. Through a gateway, the SDK raises a `DOMException` named `TimeoutError`.

:::

:::when lang=py,rust

On timeout, the Router raises a network error with subkind `Timeout` in both modes.

:::

The Router also plans with it. When a provider fails a [follow-up turn](/sdk/models#order-the-providers) and asks to be retried after a wait longer than the time left, the call moves to the next provider at once rather than wait. Through a gateway, the timeout ends the call on your side only; the gateway retries by its own rules.

:::when lang=ts

Set the timeout with `timeoutMs` rather than a `signal` from `AbortSignal.timeout(ms)`. A signal ends the call when it fires, but the Router cannot tell from it when that will be, so a follow-up turn can start a wait that the signal then cuts short instead of moving to the next provider. You can pass a `signal` beside `timeoutMs` to cancel the call early. A `runTools` or `streamTools` run takes `timeoutMs` in its run options, beside `model` and `tools`, and its `signal` in its call options.

:::

Set a timeout on every call that a person or a job waits on, so a call that keeps moving between providers ends when you choose. Size it for the whole call, not one reply: a value that fits one reply can end a fallback, a long stream or a tool run early.

## Cancel a call

```ts tab=errors-cancel
const controller = new AbortController();
setTimeout(() => controller.abort(), 5_000);

await router.responses.create(
  { model: '{{models.openai}}', input: 'Summarise the plot of Hamlet.' },
  { signal: controller.signal },
);
```

```python tab=errors-cancel
import threading

from tokedex.core import CancelToken

cancel = CancelToken()
threading.Timer(5, cancel.abort).start()

router.responses.create(model="{{models.openai}}", input="Summarise the plot of Hamlet.", cancel=cancel)
```

```rust tab=errors-cancel
use tokedex::{CancellationToken, RequestOptions, wire};

let cancel = CancellationToken::new();
let trigger = cancel.clone();
tokio::spawn(async move {
    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    trigger.cancel();
});

let cancellable = router.with_options(RequestOptions::default().cancel(cancel));
let request = wire::ResponsesRequest::new("{{models.openai}}", "Summarise the plot of Hamlet.");
cancellable.responses().create(request).await?;
```

Cancel from anywhere in your program, here after five seconds. Cancellation ends the call immediately, including any retries or provider fallback.

:::when lang=ts

An embedded Router raises a `NetworkError` with subkind `Abort`. Through a gateway, the SDK propagates the signal's reason. Calling `abort()` without a reason raises a `DOMException` named `AbortError`.

:::

:::when lang=py

An embedded Router raises a `NetworkError` with subkind `Abort`. Through a gateway, cancelling with `CancelToken` raises `asyncio.CancelledError`.

:::

:::when lang=rust

Cancellation raises a network error with subkind `Abort` in both modes.

:::

## Gateway errors

:::when lang=ts

When the gateway answers with an error, the call raises a `GatewayHttpError`, with the HTTP status in `status`, the gateway's message in `message`, its error code in `code` and the whole error object in `error`.

:::

:::when lang=py

When the gateway answers with an error, the call raises an `httpx2.HTTPStatusError`, with the status in `error.response.status_code` and the gateway's error object in `error.response.json()`.

:::

:::when lang=rust

A gateway error is `tokedex::Error::Router` holding a `RouterError::Provider`, whose subkind follows the status, such as `RateLimit` for `429`.

:::

Find the call under **Observability** by the request ID that [[onResponseHeaders|on_response_headers]] receives. Retry only the codes that [Errors and limits](/gateway/errors-and-limits#retryable-errors) marks as retryable, because the Router does not retry an error the gateway sends back.

## Stream failures

Until the first event reaches your code, the Router can still move the call to another provider. After that, a failure is raised from your loop, so put the whole loop inside your error handling. A stream that closes before its API's final event fails too.

:::when lang=ts

Through a gateway, a stream error raises `GatewayHttpError`.

:::

:::when lang=py

Through a gateway, an error event raises `httpx2.HTTPStatusError`, whose response holds the failing event. If the stream closes before its terminal event, iteration raises `ValueError`. Catch both around the whole loop.

:::

:::when lang=rust

Through a gateway, a stream error is a `RouterError`, as it is for a call.

:::

## Router refusals

:::when lang=ts

- An unknown model ID: `GatewayError` with kind `NotFound`.
- A model whose provider has no key: an error with kind `NotFound` that is not a `GatewayError`.
- An image or a file the model cannot take: `GatewayError` with kind `CapabilityUnsupported`.
- `background: true`: `GatewayError` with kind `BadRequest`.
- A field the model's API cannot carry under the call's fidelity policy: `FidelityError`, whose `issues` name each field.
- A field with an invalid value: an error whose message names the field. It is a `TypeError` on `router.responses` and an `Error` named `WireParseError` on the other APIs, and neither is a `GatewayError`.

- A `providers` pin that none of the named providers can serve: `ProviderNotServedError`, whose `providers` lists the ones that can. A malformed pin is a `TypeError`.
:::

:::when lang=py

- An unknown model ID, or a model whose provider has no key: `GatewayError`, from `tokedex.engine`, with kind `NotFound`.
- `background=True`: `GatewayError` with kind `BadRequest`.
- A field the model's API cannot carry under the call's fidelity policy, or an image or a file the model cannot take: `FidelityError`, from `tokedex.core.ir`, whose `issues` name each field.
- A field with an invalid value: a `ValueError` that names the field.

- A `providers` pin that none of the named providers can serve: `ProviderNotServedError`, whose `providers` lists the ones that can. A malformed pin is a `ValueError`.
:::

:::when lang=rust

- An unknown model ID, or a model whose provider has no key: `Error::Routing` holding a `GatewayError` with kind `NotFound`.
- `background: true`: `Error::Routing` with kind `BadRequest`.
- A field the model's API cannot carry under the call's fidelity policy, or an image or a file the model cannot take: `RouterError::FidelityError` inside `Error::Router`, whose `issues` name each field.

- A `providers` pin that none of the named providers can serve: `Error::ProviderNotServed`, whose `providers` lists the ones that can. A malformed pin is `Error::Routing` with kind `BadRequest`.
:::

## Report a problem

[Open an issue on GitHub](https://github.com/ArtificialAnalysis/tokedex/issues/new) to report a bug, request a feature or point out a problem in these docs. Include the language, the SDK version, a short program that shows the problem and the error it raises. Remove keys and prompt text first: issues are public.

Tokedex does not accept pull requests, so an issue is also the way to suggest a change. [Contributing](https://github.com/ArtificialAnalysis/tokedex/blob/main/CONTRIBUTING.md) has the full guidelines.

Next: [Run through a gateway](/sdk/gateway), [Routes and failover](/sdk/routes-and-failover) or [Observability](/sdk/observability).
