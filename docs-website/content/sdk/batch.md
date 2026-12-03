---
title: Batch jobs
description: Submit many requests as one job on a provider's Batch API with router.batches, then check the job, read its results or cancel it.
apis: [responses, chat, messages, gemini]
---

# Batch jobs

Run many independent requests as one job on the provider's own Batch API, for work that does not need an answer right away.

:::when api=responses

```ts tab=batch-open-responses
import { Router } from '@tokedex/sdk';

const router = new Router();

const job = await router.batches.create({
  model: '{{models.openai}}',
  operation: 'responses',
  items: [
    { customId: 'france', body: { input: 'Name the capital of France in one word.' } },
    { customId: 'japan', body: { input: 'Name the capital of Japan in one word.' } },
  ],
});
// Store job.id: it is the only way back to this job.
console.log(job.native.status);
```

```python tab=batch-open-responses
from tokedex import Router
from tokedex.sdk.batch import BatchItem

with Router() as router:
    job = router.batches.create(
        model="{{models.openai}}",
        operation="responses",
        items=[
            BatchItem(custom_id="france", body={"input": "Name the capital of France in one word."}),
            BatchItem(custom_id="japan", body={"input": "Name the capital of Japan in one word."}),
        ],
    )
    # Store job.id: it is the only way back to this job.
    print(job.native.get("status"))
```

```rust tab=batch-open-responses
use serde_json::json;
use tokedex::{BatchItem, BatchOperation, BatchSubmission, Router};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let submission = BatchSubmission {
        model: "{{models.openai}}".into(),
        operation: BatchOperation::Responses,
        items: vec![
            BatchItem { custom_id: "france".into(), body: json!({ "input": "Name the capital of France in one word." }) },
            BatchItem { custom_id: "japan".into(), body: json!({ "input": "Name the capital of Japan in one word." }) },
        ],
        client_dialect_id: None,
    };
    let job = router.batches().create(&submission, Default::default()).await?;
    // Store job.id: it is the only way back to this job.
    println!("{}", job.native.get("status").and_then(|status| status.as_str()).unwrap_or_default());
    Ok(())
}
```

```text
validating
```

:::

:::when api=chat

```ts tab=batch-open-chat
import { Router } from '@tokedex/sdk';

const router = new Router();

const job = await router.batches.create({
  model: '{{models.openai}}',
  operation: 'chat.completions',
  items: [
    { customId: 'france', body: { messages: [{ role: 'user', content: 'Name the capital of France in one word.' }] } },
    { customId: 'japan', body: { messages: [{ role: 'user', content: 'Name the capital of Japan in one word.' }] } },
  ],
});
// Store job.id: it is the only way back to this job.
console.log(job.native.status);
```

```python tab=batch-open-chat
from tokedex import Router
from tokedex.sdk.batch import BatchItem

with Router() as router:
    job = router.batches.create(
        model="{{models.openai}}",
        operation="chat.completions",
        items=[
            BatchItem(
                custom_id=country,
                body={"messages": [{"role": "user", "content": f"Name the capital of {name} in one word."}]},
            )
            for country, name in [("france", "France"), ("japan", "Japan")]
        ],
    )
    # Store job.id: it is the only way back to this job.
    print(job.native.get("status"))
```

```rust tab=batch-open-chat
use serde_json::json;
use tokedex::{BatchItem, BatchOperation, BatchSubmission, Router};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let ask = |country: &str| json!({ "messages": [{ "role": "user", "content": format!("Name the capital of {country} in one word.") }] });
    let submission = BatchSubmission {
        model: "{{models.openai}}".into(),
        operation: BatchOperation::ChatCompletions,
        items: vec![
            BatchItem { custom_id: "france".into(), body: ask("France") },
            BatchItem { custom_id: "japan".into(), body: ask("Japan") },
        ],
        client_dialect_id: None,
    };
    let job = router.batches().create(&submission, Default::default()).await?;
    // Store job.id: it is the only way back to this job.
    println!("{}", job.native.get("status").and_then(|status| status.as_str()).unwrap_or_default());
    Ok(())
}
```

```text
validating
```

:::

:::when api=messages

```ts tab=batch-open-messages
import { Router } from '@tokedex/sdk';

const router = new Router();

const ask = (country: string) => ({
  // Anthropic's Batch API requires max_tokens on every item.
  max_tokens: 128000,
  messages: [{ role: 'user', content: `Name the capital of ${country} in one word.` }],
});
const job = await router.batches.create({
  model: '{{models.anthropic}}',
  operation: 'messages',
  items: [
    { customId: 'france', body: ask('France') },
    { customId: 'japan', body: ask('Japan') },
  ],
});
// Store job.id: it is the only way back to this job.
console.log(job.native.processing_status);
```

```python tab=batch-open-messages
from tokedex import Router
from tokedex.sdk.batch import BatchItem

with Router() as router:
    job = router.batches.create(
        model="{{models.anthropic}}",
        operation="messages",
        items=[
            BatchItem(
                custom_id=country,
                body={
                    # Anthropic's Batch API requires max_tokens on every item.
                    "max_tokens": 128000,
                    "messages": [{"role": "user", "content": f"Name the capital of {name} in one word."}],
                },
            )
            for country, name in [("france", "France"), ("japan", "Japan")]
        ],
    )
    # Store job.id: it is the only way back to this job.
    print(job.native.get("processing_status"))
```

```rust tab=batch-open-messages
use serde_json::json;
use tokedex::{BatchItem, BatchOperation, BatchSubmission, Router};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let ask = |country: &str| json!({
        // Anthropic's Batch API requires max_tokens on every item.
        "max_tokens": 128000,
        "messages": [{ "role": "user", "content": format!("Name the capital of {country} in one word.") }],
    });
    let submission = BatchSubmission {
        model: "{{models.anthropic}}".into(),
        operation: BatchOperation::Messages,
        items: vec![
            BatchItem { custom_id: "france".into(), body: ask("France") },
            BatchItem { custom_id: "japan".into(), body: ask("Japan") },
        ],
        client_dialect_id: None,
    };
    let job = router.batches().create(&submission, Default::default()).await?;
    // Store job.id: it is the only way back to this job.
    let status = job.native.get("processing_status").and_then(|status| status.as_str());
    println!("{}", status.unwrap_or_default());
    Ok(())
}
```

```text
in_progress
```

:::

:::when api=gemini

```ts tab=batch-open-gemini
import { Router } from '@tokedex/sdk';

const router = new Router();

const ask = (country: string) => ({
  contents: [{ role: 'user', parts: [{ text: `Name the capital of ${country} in one word.` }] }],
});
const job = await router.batches.create({
  model: '{{models.google}}',
  operation: 'generateContent',
  items: [
    { customId: 'france', body: ask('France') },
    { customId: 'japan', body: ask('Japan') },
  ],
});
// Store job.id: it is the only way back to this job.
console.log((job.native.metadata as { state?: string } | undefined)?.state);
```

```python tab=batch-open-gemini
from tokedex import Router
from tokedex.sdk.batch import BatchItem

with Router() as router:
    job = router.batches.create(
        model="{{models.google}}",
        operation="generateContent",
        items=[
            BatchItem(
                custom_id=country,
                body={
                    "contents": [
                        {"role": "user", "parts": [{"text": f"Name the capital of {name} in one word."}]}
                    ]
                },
            )
            for country, name in [("france", "France"), ("japan", "Japan")]
        ],
    )
    # Store job.id: it is the only way back to this job.
    metadata = job.native.get("metadata")
    print(metadata.get("state") if isinstance(metadata, dict) else None)
```

```rust tab=batch-open-gemini
use serde_json::json;
use tokedex::{BatchItem, BatchOperation, BatchSubmission, Router};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let ask = |country: &str| json!({
        "contents": [{ "role": "user", "parts": [{ "text": format!("Name the capital of {country} in one word.") }] }],
    });
    let submission = BatchSubmission {
        model: "{{models.google}}".into(),
        operation: BatchOperation::GenerateContent,
        items: vec![
            BatchItem { custom_id: "france".into(), body: ask("France") },
            BatchItem { custom_id: "japan".into(), body: ask("Japan") },
        ],
        client_dialect_id: None,
    };
    let job = router.batches().create(&submission, Default::default()).await?;
    // Store job.id: it is the only way back to this job.
    let state = job.native.get("metadata").and_then(|metadata| metadata["state"].as_str());
    println!("{}", state.unwrap_or_default());
    Ok(())
}
```

```text
BATCH_STATE_PENDING
```

:::

:::when api=responses,chat

It needs `OPENAI_API_KEY`. The job runs at OpenAI and is billed at its Batch prices.

:::

:::when api=messages

It needs `ANTHROPIC_API_KEY`. The job runs at Anthropic and is billed at its Batch prices.

:::

:::when api=gemini

It needs `GEMINI_API_KEY`. The job runs at Google and is billed at its Batch prices.

:::

:::when lang=rust

Add `cargo add serde_json` to write each body as JSON.

:::

Each item has a unique [[customId|custom_id]] and a `body` in the format `operation` names, without `model`. `job.native` is the provider's own reply, so its fields differ between providers. Every item must be an independent, non-streaming request.

If submission returns `502` with `batch_provider_error`, the provider may have accepted the job before the reply was lost. Check the provider's console or Batch API and resubmit only after you confirm the first job was never created. Submitting twice can create two jobs, each billed at the provider's Batch prices.

The model's provider decides `operation`: a job runs on that provider's own Batch API, untranslated. So [[api responses=`{{models.openai}}` | chat=`{{models.openai}}` | messages=`{{models.anthropic}}` | gemini=`{{models.google}}`]] takes [[api-name]] items here, whichever API the rest of your code uses.

Use a Batch job for many requests whose answers can wait. Keep ordinary calls when someone waits for the answer or a request needs an earlier reply, because Batch items cannot stream or continue a conversation. Save the job ID somewhere durable as soon as the job is created: no call lists your jobs, so the ID is the only way back to one.

:::when api=messages

Give Anthropic items custom IDs of letters, digits, `_` and `-`, at most 64 characters, or the whole job is refused before it is sent.

:::

A job can be pinned to providers, as a single call can ([Pin a provider](/sdk/models#pin-a-provider)): pass `providers` in [[the second argument of router.batches.create|options=BatchCallOptions(providers=[...]) to router.batches.create|the BatchCallOptions of router.batches().create]]. The job is submitted only to a named provider. When none of them can run it, nothing is submitted and the call fails with [[`ProviderNotServedError`|`ProviderNotServedError`|`BatchClientError::ProviderNotServed`]], whose `providers` lists the ones that can.

An embedded Router uses its default `providers` list for Batch creation unless the request supplies its own list.

A job can prefer providers too ([Order the providers](/sdk/models#order-the-providers)): pass [[`providerOrder`|`provider_order`|`provider_order`]] in the same options, and the job is submitted to the first named provider that can run it. Without one, the Router's order for the model applies. Batch submissions are never retried in place.

## List models that run Batch jobs

```ts tab=batch-models
for (const model of await router.models.list()) {
  for (const batch of model.native_batch ?? []) {
    if (batch.available) console.log(model.id, model.client_dialect_id, batch.operation);
  }
}
```

```python tab=batch-models
for model in router.models.list():
    for batch in model.native_batch:
        if batch.available:
            print(model.id, model.client_dialect_id, batch.operation)
```

```rust tab=batch-models
for model in router.models().list().await? {
    for batch in model.native_batch.unwrap_or_default() {
        if batch.available {
            println!("{} {} {:?}", model.id, model.client_dialect_id, batch.operation);
        }
    }
}
```

Check `native_batch` before submitting a model's first job. It lists each `operation` and its reviewed `status` (`supported`, `unsupported` or `unverified`). The SDK and gateway use the catalogue to select the endpoint for that operation. Listing models makes no provider request.

A supported operation is `available` when your setup can submit it. If it is unavailable, read [[unavailableReason|unavailable_reason]]. For `credentials-unavailable`, set the provider's key. For `batch-configuration-unavailable`, check for a matching endpoint and any required [Batch settings](#provider-batch-settings). For other reasons, choose another model. The gateway also checks your key's Batch access. The provider can still refuse a job if your provider account lacks Batch access.


When a model lists the `operation` only on another API's row, pass that row's `client_dialect_id` as [[clientDialectId|client_dialect_id]].

## Check a job

```ts tab=batch-retrieve
const current = await router.batches.retrieve('<job-id>');
console.log(current.native);
```

```python tab=batch-retrieve
current = router.batches.retrieve("<job-id>")
print(current.native)
```

```rust tab=batch-retrieve
let current = router.batches().retrieve("<job-id>", Default::default()).await?;
println!("{:?}", current.native);
```

Pass the ID you stored, and repeat until the provider has finished.

:::when api=responses,chat

OpenAI has finished when `status` is `completed`, `failed`, `expired` or `cancelled`.

:::

:::when api=messages

Anthropic has finished when `processing_status` is `ended`.

:::

:::when api=gemini

Google has finished when `done` is `true`.

:::

## Read the results

```ts tab=batch-results
const result = await router.batches.results('<job-id>');
if (result.kind === 'file') console.log(await result.response.text());
else if (result.kind === 'inline') console.log(result.data);
else console.log(result.urls);
```

```python tab=batch-results
from tokedex.sdk.batch import BatchFileResult, BatchInlineResult

result = router.batches.results("<job-id>")
if isinstance(result, BatchFileResult):
    for line in result.response.iter_lines():
        print(line)
elif isinstance(result, BatchInlineResult):
    print(result.data)
else:
    print(result.urls)
```

```rust tab=batch-results
use tokedex::{BatchResult, StreamExt};

match router.batches().results("<job-id>", Default::default()).await? {
    BatchResult::File { mut response } => {
        while let Some(chunk) = response.body.next().await {
            print!("{}", String::from_utf8_lossy(&chunk?));
        }
    }
    BatchResult::Inline { data } => println!("{data}"),
    BatchResult::Downloads { urls } => println!("{urls:?}"),
}
```

The results come in the provider's form: a JSON Lines file to read to the end, inline records, or signed download links. For the error file, pass [[{ file: 'errors' }|file="errors"|BatchResultOptions { file: Some(BatchFile::Errors), .. }]]. Providers delete results on their own schedule, so read them early.

TypeScript exposes native Batch integers outside the safe `number` range as `bigint` in job metadata and inline results. Pass a `bigint` in an item body to send an exact JSON integer, for example `9007199254740993n` in a tool argument. The gateway preserves the integer digits in its HTTP response.

Rust's default JSON representation keeps integers from `i64::MIN` through `u64::MAX` exact. For wider integer tokens in Batch requests or results, enable the `arbitrary-precision` feature of `tokedex`. This activates `serde_json/arbitrary_precision` throughout the Rust dependency graph. In that mode, `serde_json` reserves the object key `$serde_json::private::Number` when it appears first in an object.

:::when api=responses,chat

An OpenAI job has an error file next to its output file, so read both, or items that failed go unnoticed.

:::

## Cancel a job

```ts tab=batch-cancel
const cancelled = await router.batches.cancel('<job-id>');
```

```python tab=batch-cancel
cancelled = router.batches.cancel("<job-id>")
```

```rust tab=batch-cancel
let cancelled = router.batches().cancel("<job-id>", Default::default()).await?;
```

It returns the job with the provider's status in `native`.

## Reopen a job from another process

The job ID is sealed with a receipt key, and only a Router with the same key and owner key opens it. The SDK creates the key on first use in a private file that every process you run as the same user shares: `$XDG_STATE_HOME/tokedex/batch-receipt.key`, `~/.local/state/tokedex/batch-receipt.key` on macOS and Linux, or `%LOCALAPPDATA%\tokedex\batch-receipt.key` on Windows. Back it up.

```ts tab=batch-receipt
import { Router } from '@tokedex/sdk';

const shared = new Router({
  batch: { receiptSecret: process.env['BATCH_SECRET']!, ownerKey: 'team-a' },
});
```

```python tab=batch-receipt
import os

from tokedex import Router

shared = Router(batch_receipt_secret=os.environ["BATCH_SECRET"], batch_owner_key="team-a")
```

```rust tab=batch-receipt
use tokedex::{Router, RouterOptions};

let shared = Router::new(RouterOptions {
    batch_receipt_secret: Some(std::env::var("BATCH_SECRET")?),
    batch_owner: Some("team-a".into()),
    ..Default::default()
})?;
```

Across machines, or in containers without a persistent disk, give every process the same long random secret, here or in `TOKEDEX_BATCH_RECEIPT_SECRET`; the option wins over the variable, and both over the file. Set it before the first job, because a job ID opens only under the key that sealed it, and a later change strands earlier jobs.

A job opens only under the owner key that submitted it, `embedded` by default. A job ID works for 30 days, under the same receipt key and owner key, and while the model's provider settings stay the same.

[Through a gateway](/sdk/gateway), the same calls run on the gateway, which holds the provider keys and the receipt key. This needs a gateway started from a configuration file, which the Helm chart and the published image do not run.

## Provider Batch settings

| Provider | Setting | Value |
|---|---|---|
| Fireworks | [[batch.fireworksAccountId\|fireworks_account_id]] | The Fireworks account that owns the job's datasets |
| Xiaomi | [[batch.xiaomiBatchOrigin\|xiaomi_batch_origin]] | The regional Batch origin from your Xiaomi console |

Set it when you create the Router, as with the receipt secret.

## Batch errors

A failed call raises [[BatchClientError|BatchClientError|BatchClientError::Response]], with an HTTP-style `status` and a `code`:

| `status` | `code` | Cause |
|---|---|---|
| `400` | `invalid_request` | The submission is invalid. |
| `400` | `batch_unsupported` | No provider of the model takes Batch jobs for this request. |
| `404` | `model_not_found` | The model is unknown, or its provider has no key. |
| `404` | `batch_not_found` | The job ID is unknown or expired. |
| `404` | `batch_file_unavailable` | That result file does not exist. |
| `409` | `batch_results_unavailable` | The results are not ready. |
| `501` | `batch_cancel_unavailable` | The provider cannot cancel jobs, such as Fireworks. |
| `502` | `batch_provider_error` | The provider's reply was invalid, or the call failed another way. |

Through a gateway, `status` and `code` are the gateway's own.

Next: [Run through a gateway](/sdk/gateway), [Choose a model](/sdk/models) or [Errors, retries and timeouts](/sdk/errors-and-retries).
