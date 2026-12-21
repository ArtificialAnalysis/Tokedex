---
title: Translation between APIs
description: How the Router carries a request written in one API to a provider that speaks another, and how to choose what happens to a field with no equivalent.
apis: [responses, chat, messages]
---

# Translation between APIs

Send a request in the API you use to a model whose provider speaks another, and choose what happens to a field that has no equivalent there.

:::when api=responses

```ts tab=tr-open-responses
import { Router } from '@tokedex/sdk';

const router = new Router();
await router.responses.create(
  {
    model: '{{models.google}}',
    input: 'Name the capital of France in one word.',
    prompt_cache_key: 'geography',
  },
  {
    fidelity: 'best_effort',
    onFidelityDecision: (decision) => {
      for (const change of decision.degradations) console.log(change.path, change.code);
    },
  },
);
```

```python tab=tr-open-responses
from tokedex import Router
from tokedex.core.ir import FidelityDecision


def report(decision: FidelityDecision) -> None:
    for change in decision.degradations:
        print(change.path, change.code)


with Router() as router:
    router.responses.create(
        model="{{models.google}}",
        input="Name the capital of France in one word.",
        prompt_cache_key="geography",
        fidelity="best_effort",
        on_fidelity_decision=report,
    )
```

```rust tab=tr-open-responses
use std::sync::Arc;

use serde_json::json;
use tokedex::{FidelityDecision, FidelityPolicy, RequestOptions, Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?.with_options(RequestOptions {
        fidelity: Some(FidelityPolicy::BestEffort),
        on_fidelity_decision: Some(Arc::new(|decision: FidelityDecision| {
            for change in decision.degradations {
                println!("{} {}", change.path, change.code);
            }
        })),
        ..Default::default()
    });
    let request: wire::ResponsesRequest = serde_json::from_value(json!({
        "model": "{{models.google}}",
        "input": "Name the capital of France in one word.",
        "prompt_cache_key": "geography",
    }))?;
    router.responses().create(request).await?;
    Ok(())
}
```

```text
$.promptCache provider.degradation.google.prompt_cache_hint_omitted
```

It needs `GEMINI_API_KEY`, and the call is billed by Google. Google's API has no prompt cache key, so the Router left `prompt_cache_key` out, sent the rest and reported the change.

:::

:::when api=chat

```ts tab=tr-open-chat
import { Router } from '@tokedex/sdk';

const router = new Router();
await router.chat.completions.create(
  {
    model: '{{models.anthropic}}',
    messages: [{ role: 'user', content: 'How many users signed up today?' }],
    tools: [{ type: 'custom', custom: { name: 'run_sql', description: 'Run one SQL query.' } }],
  },
  {
    fidelity: 'best_effort',
    onFidelityDecision: (decision) => {
      for (const change of decision.degradations) console.log(change.path, change.code);
    },
  },
);
```

```python tab=tr-open-chat
from tokedex import Router
from tokedex.core.ir import FidelityDecision


def report(decision: FidelityDecision) -> None:
    for change in decision.degradations:
        print(change.path, change.code)


with Router() as router:
    router.chat.completions.create(
        model="{{models.anthropic}}",
        messages=[{"role": "user", "content": "How many users signed up today?"}],
        tools=[{"type": "custom", "custom": {"name": "run_sql", "description": "Run one SQL query."}}],
        fidelity="best_effort",
        on_fidelity_decision=report,
    )
```

```rust tab=tr-open-chat
use std::sync::Arc;

use serde_json::json;
use tokedex::{FidelityDecision, FidelityPolicy, RequestOptions, Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?.with_options(RequestOptions {
        fidelity: Some(FidelityPolicy::BestEffort),
        on_fidelity_decision: Some(Arc::new(|decision: FidelityDecision| {
            for change in decision.degradations {
                println!("{} {}", change.path, change.code);
            }
        })),
        ..Default::default()
    });
    let request: wire::ChatCompletionsRequest = serde_json::from_value(json!({
        "model": "{{models.anthropic}}",
        "messages": [{ "role": "user", "content": "How many users signed up today?" }],
        "tools": [{ "type": "custom", "custom": { "name": "run_sql", "description": "Run one SQL query." } }],
    }))?;
    router.chat().completions().create(request).await?;
    Ok(())
}
```

```text
$.tools provider.degradation.anthropic.custom_tool_as_string_function
```

It needs `ANTHROPIC_API_KEY`, and the call is billed by Anthropic. Anthropic Messages has no free-form custom tool, so the Router sent `run_sql` as a function that takes one string, and reported the change.

:::

:::when api=messages

```ts tab=tr-open-messages
import { Router } from '@tokedex/sdk';

const router = new Router();
await router.messages.create(
  {
    model: '{{models.google}}',
    system: [{ type: 'text', text: 'Answer in one word.', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: 'Name the capital of France.' }],
  },
  {
    fidelity: 'best_effort',
    onFidelityDecision: (decision) => {
      for (const change of decision.degradations) console.log(change.path, change.code);
    },
  },
);
```

```python tab=tr-open-messages
from tokedex import Router
from tokedex.core.ir import FidelityDecision


def report(decision: FidelityDecision) -> None:
    for change in decision.degradations:
        print(change.path, change.code)


with Router() as router:
    router.messages.create(
        model="{{models.google}}",
        system=[
            {"type": "text", "text": "Answer in one word.", "cache_control": {"type": "ephemeral"}}
        ],
        messages=[{"role": "user", "content": "Name the capital of France."}],
        fidelity="best_effort",
        on_fidelity_decision=report,
    )
```

```rust tab=tr-open-messages
use std::sync::Arc;

use serde_json::json;
use tokedex::{FidelityDecision, FidelityPolicy, RequestOptions, Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?.with_options(RequestOptions {
        fidelity: Some(FidelityPolicy::BestEffort),
        on_fidelity_decision: Some(Arc::new(|decision: FidelityDecision| {
            for change in decision.degradations {
                println!("{} {}", change.path, change.code);
            }
        })),
        ..Default::default()
    });
    let request: wire::MessagesRequest = serde_json::from_value(json!({
        "model": "{{models.google}}",
        "system": [{ "type": "text", "text": "Answer in one word.", "cache_control": { "type": "ephemeral" } }],
        "messages": [{ "role": "user", "content": "Name the capital of France." }],
    }))?;
    router.messages().create(request).await?;
    Ok(())
}
```

```text
$.promptCacheBreakpoint provider.degradation.google.cache_control_omitted
```

It needs `GEMINI_API_KEY`, and the call is billed by Google. Google's API has no cache breakpoint, so the Router left `cache_control` out, sent the rest and reported the change.

:::

:::when lang=rust

The samples also need `cargo add serde_json`.

:::

## Requests and replies across APIs

The Router translates your [[api-name]] request into the provider's API and translates the reply back. Even under `strict`, field names and formats can differ when the behaviour is the same. Gemini GenerateContent takes only Google's Gemini and Gemma models, which Google serves on that API.

## Fields with no equivalent

Start with `strict` when your code depends on a particular behaviour. If a provider cannot deliver it, the Router checks the other eligible providers before refusing the request.

- **Keep `strict`** and choose a model that supports the feature. If you can do without that feature, change or remove the setting in your request.
- **Choose `best_effort`** if you can accept a specific change, such as leaving out a prompt cache hint. The Router reports each change it makes.

Both policies refuse the request before dispatch if no eligible provider can carry it with the changes you allow.

When the Router changes a reasoning control, read the change's `reason` for an explanation. To compare values in code, use `reasoning.requested` and `reasoning.effective`. For example, if the model takes thinking levels, a request for `budgetTokens` of 1,024 can become `effort` of `low`. An empty effective object means the provider chooses its defaults. The report gives no numeric budget for a provider default.

The gateway includes these details in `x-tokedex-fidelity-v1` for counts, buffered replies and the opening headers of streams. Terminal stream events keep their existing format. If your client validates the header against a fixed schema, allow the optional `reasoning` field on each change.

Chat Completions and Messages keep the visible summary and answer when a Responses provider also returns encrypted reasoning. The gateway reports the omitted encrypted content in the `x-tokedex-fidelity-v1` response header. In a stream, look for the report on a Chat chunk with empty `choices`, a Messages `message_delta`, or the terminal error. If an embedded stream throws, read `responseProjectionReport` on the TypeScript error, `response_projection_report` on the Python exception, or `raw["x-tokedex-fidelity-v1"]` on the Rust provider error.

If you send an assistant's `reasoning_content` back in Chat history, the selected route determines what the provider receives. Reviewed Chat hosts and xAI Responses routes can replay plain reasoning. Other reviewed cross-dialect routes retain the assistant's answer, omit its unsigned reasoning, and report `provider.degradation.chat.reasoning_echo_omitted` at `$.messages` under both fidelity policies. If an Anthropic response contains signed thinking, Chat returns the visible thinking and reports `provider.degradation.anthropic.thinking_signature_omitted` at `$.reasoning`. The gateway's buffered response header carries both observed omissions. A stream's opening header reports the history omission, and its terminal Chat chunk reports the omissions observed through completion.

If you need to replay signed thinking or encrypted reasoning, use an API and model that can return and accept that state. Check the fidelity report even under `strict` for the omissions described above.

## Changes best_effort makes

Each model has its own short list of changes on each API. For example, `best_effort` can:

:::when api=responses

- leave out `prompt_cache_key` for a provider with no such field;
- leave out a reasoning `summary` that the model cannot return;
- send a [custom tool](#custom-tools) as a function that takes one string.

:::

:::when api=chat

- send a [custom tool](#custom-tools) as a function that takes one string;
- leave out `seed` for a model served on the Responses API, such as OpenAI's models, since Responses has no `seed`.

:::

:::when api=messages

- leave out `cache_control` breakpoints for a provider with no such field;
- leave out a `thinking` budget for `openai/gpt-6-luna`, which takes an effort level rather than a budget, so OpenAI uses its default effort.

:::

When the Router translates a tool, check that your client can read the arguments, match the result to the call and continue the conversation.

`best_effort` never relaxes a required or named `tool_choice`. The Router skips a model that might answer in text instead of making the call you required, including on fallback. If no model is left, it refuses the request before contacting a provider.

Under `best_effort`, pass [[onFidelityDecision|on_fidelity_decision|on_fidelity_decision]] as the opening sample does and log what it reports, so a dropped field shows in your logs and not only as a different answer.

## Required and named tool choices

A required or named `tool_choice` goes only to a provider whose reviewed facts say it honours that choice exactly, under either policy.

- A provider without that fact is skipped before any call, including on fallback. If no provider remains, the Router refuses the request and names `$.toolChoice`.
- A custom Chat Completions model has no such fact, so the Router refuses a required or named choice for it.
- `parallel_tool_calls: false` follows the same rule, with one exception. A provider known to accept it without always honouring it serves it under `best_effort`, but only on models reviewed for that loss. The Router then sends it unchanged and reports `provider.degradation.tools.parallel_false_unhonoured`. On other models `best_effort` does not help, and the Router refuses the request naming `$.parallelToolCalls`. The message says to send `best_effort` only where that would serve the request; otherwise leave `parallel_tool_calls` out.
- When a request has several settings a provider refuses, the refusal names each of them, so changing what it names does not lead to a second refusal.

To check a model, send the choice under `strict`. If the request succeeds, the provider honours it.

:::when api=responses,chat

## Custom tools

A custom tool takes free text instead of JSON arguments. OpenAI's models that have custom tools receive yours unchanged, under either policy. Most other models only have functions, so choose `best_effort` to use custom tools with them. The Router sends a function with one string called `input`, then gives you a custom call with the model's text, name and call ID. Send your result back as you would to OpenAI.

- **Leave out grammars, and check the input yourself.** A function accepts any text, so it cannot enforce a grammar. Most models get your grammar as a description of the input, which they may not follow. Some refuse a grammar before the call. Leave `format` out or set it to `text`.
- **Ask for `best_effort`.** Some models refuse custom tools if you leave the policy out, and every translated custom tool is refused under `strict`.
- **Confirm the change.** The fidelity report has a code that ends in `custom_tool_as_string_function`, such as `provider.degradation.openai.custom_tool_as_string_function`. A model that took the tool unchanged reports no such code.

A router skips the models that cannot take your custom tool or its grammar, on the first attempt and on fallback. If none can, it refuses the request before it calls a provider.

:::

## Web search

In embedded mode, the Router translates your search request for the selected provider. When you connect to the [gateway](/gateway/models#check-web-search-support), the gateway does this work. Both check each fallback separately. A model may support search on one provider and refuse it on another.

For Qwen4 35B A3B on Alibaba, explicitly select `best_effort` and use automatic tool selection. Search can send live queries to the public web and incur fees, even if you request cached search. The Router refuses search if you omit the policy or choose `strict`.

Use automatic tool selection for the widest support. Omit the search declaration to switch search off. If you keep the declaration and set `tool_choice` to `none`, the provider must accept the tool and prevent it from running. The Router refuses the request if no route can do both.

:::when api=responses

Send `"tools": [{"type": "web_search"}]`. You request live search whether you omit `external_web_access` or set it to `true` on the tool. With `best_effort`, the Router can translate this to a provider's own tool, such as DeepSeek's `deepseek_web_search` or Google Search on Gemini.

**Use `strict` if search must stay within a cache.** Setting `external_web_access` to `false` requests cached search. With `best_effort`, a supported translation can turn this into a live search. Look for `provider.degradation.responses.cached_search_as_live_search` in the fidelity report.

Look for a completed `web_search_call` with a `search` action in `output`. Inspect `action.sources` for returned sources and the answer's `url_citation` annotations for inline citations. A provider can return sources without citing them in the answer. In a stream, check the final response in `response.completed`.

:::

:::when api=chat

Send `"web_search_options": {}` at the top level. Translation requires the default search settings. Look for source URLs in the assistant message's `annotations`. A URL in plain text alone does not prove that the model searched.

:::

:::when api=messages

Add `{"type": "web_search_20250305", "name": "web_search"}` to `tools`. Use a provider that supports your controls if you set `max_uses`, `allowed_domains` or `blocked_domains`. Inspect the `web_search_tool_result` paired with each `server_tool_use` by ID. Check for an error before using the results. Text blocks can carry citations separately.

:::

Live queries can reach the public web and incur fees. With `strict`, the Router refuses a translation that would change search behaviour. With `best_effort`, it reports an approved translation as `provider.degradation.hosted_web_search_translated`. Read [[onFidelityDecision|on_fidelity_decision|on_fidelity_decision]] in embedded mode or the `x-tokedex-fidelity-v1` response header on the gateway. The report describes the request. The model decides whether to search.

## Stop sequences the Router applies

The Router applies your stop sequences itself, and never sends them to the provider, when:

- the model is on the Responses API, which has no stop sequences, as every OpenAI model is;
- the model reasons and is served on Chat Completions or Messages. Many providers match a stop sequence inside the model's reasoning too and end the reply before it writes any answer; others ignore it. The exception is a model on a provider that tests showed ends only the answer at a stop sequence: the Router sends your stop sequences on to it. A model or provider not yet tested gets the Router's cut;
- the provider rejects stop sequences for that model.

:::when api=responses

A Chat Completions `stop` or a Messages `stop_sequences` sent to such a model is applied by the Router, as the Chat Completions and Messages versions of this page describe.

:::

:::when api=chat

When `stop` reaches such a model, the Router applies it under either policy:

- the answer ends just before the first stop sequence, which is not included, and `finish_reason` is `stop`;
- `logprobs` lists only the tokens that lie wholly within the answer you receive;
- with `n` above 1, each choice ends at its own first stop sequence, and one choice stopping leaves the others streaming;
- in a stream, the Router holds back the last few characters of text until it knows they don't start a stop sequence, and sends nothing after the match;
- tool calls and reasoning pass through unchanged, so the reasoning can contain the stop sequence.

:::

:::when api=messages

When `stop_sequences` reaches such a model, the Router applies it under either policy, and a request it otherwise sends as you wrote it goes without `stop_sequences`:

- the answer ends just before the first stop sequence, which is not included, `stop_reason` is `stop_sequence` and `stop_sequence` names the one that matched;
- in a stream, the Router holds back the last few characters of text until it knows they don't start a stop sequence, and sends nothing after the match;
- tool calls and thinking pass through unchanged, so the thinking can contain the stop sequence.

With `fallbacks`, the provider applies `stop_sequences` to whichever model serves, and the Router can't cut a reply the provider hands to another model. Your `stop_sequences` go to the provider only when the model you call and every model in `fallbacks` were tested to end only the answer at a stop sequence. Otherwise, and always with `"fallbacks": "default"` or a fallback credit, the request is refused before it is sent, with an error at `$.stop` naming stop sequences with provider-managed fallback. Drop `stop_sequences` or `fallbacks`, or name fallback models that keep them.

:::

The provider never sees the stop sequence, so it writes its whole answer and bills all of it, streamed or not. A stream ends when the provider's answer does, which can be well after the match: the Router reads the rest without sending it, for the usage the provider reports at the end. `usage` reports the tokens the provider counted, so it can be more than the text you receive. Set `max_tokens` to bound the cost and the wait. The fidelity report lists nothing for it, because you get the answer you asked for.

To check, ask for text that contains one of your stop sequences: the answer ends just before it, whichever of the Router or the provider applied it.

## Set the policy

```ts tab=tr-set
const bestEffort = { fidelity: 'best_effort' } as const;
const byHeader = { headers: { 'x-tokedex-fidelity-policy': 'best_effort' } };
```

```python tab=tr-set
best_effort = {"fidelity": "best_effort"}
by_header = {"extra_headers": {"x-tokedex-fidelity-policy": "best_effort"}}
```

```rust tab=tr-set
use tokedex::{FidelityPolicy, RequestOptions};

let best_effort = router.with_options(RequestOptions::default().fidelity(FidelityPolicy::BestEffort));
let by_header = router.with_options(RequestOptions::default().headers([(
    "x-tokedex-fidelity-policy".to_string(),
    "best_effort".to_string(),
)]));
```

:::when lang=ts

Pass either object as the call's second argument. It applies to that call only.

:::

:::when lang=py

Pass either as keyword arguments to the call, such as `router.chat.completions.create(**best_effort, …)`. It applies to that call only.

:::

:::when lang=rust

`with_options` returns a Router whose calls all use the options.

:::

The header does the same as the option, and a gateway reads it too. If either one says `strict`, the call is strict.

## Default policy

If you leave the policy unset, each provider uses its default for the model and [[api-name]]. Some approximations require you to set `best_effort` explicitly. A provider can still refuse a change under `best_effort`.

For a [router](/sdk/models#routers) such as `aa/fastest`, set `strict` to require the same behaviour on every attempt, including fallback.

The model list omits these defaults. Set the policy yourself if you need to know which changes you allow.

## Refusal errors

:::when api=responses

```ts tab=tr-refuse-responses
import { FidelityError } from '@tokedex/sdk';

try {
  await router.responses.create(
    { model: '{{models.google}}', input: 'Name the capital of France.', prompt_cache_key: 'geography' },
    { fidelity: 'strict' },
  );
} catch (error) {
  if (!(error instanceof FidelityError)) throw error;
  for (const issue of error.issues) console.log(issue.path, issue.feature);
}
```

```python tab=tr-refuse-responses
from tokedex.core.ir import FidelityError

try:
    router.responses.create(
        model="{{models.google}}",
        input="Name the capital of France.",
        prompt_cache_key="geography",
        fidelity="strict",
    )
except FidelityError as error:
    for issue in error.issues:
        print(issue.path, issue.feature)
```

```rust tab=tr-refuse-responses
use serde_json::json;
use tokedex::{Error, FidelityPolicy, RequestOptions, RouterError, wire};

let request: wire::ResponsesRequest = serde_json::from_value(json!({
    "model": "{{models.google}}",
    "input": "Name the capital of France.",
    "prompt_cache_key": "geography",
}))?;
let strict = router.with_options(RequestOptions::default().fidelity(FidelityPolicy::Strict));
if let Err(Error::Router(error)) = strict.responses().create(request).await {
    if let RouterError::FidelityError(refusal) = *error {
        for issue in refusal.issues {
            println!("{} {}", issue.path, issue.feature);
        }
    }
}
```

:::

:::when api=chat

```ts tab=tr-refuse-chat
import { FidelityError } from '@tokedex/sdk';

try {
  await router.chat.completions.create({
    model: '{{models.anthropic}}',
    messages: [{ role: 'user', content: 'Name the capital of France.' }],
    seed: 7,
  });
} catch (error) {
  if (!(error instanceof FidelityError)) throw error;
  for (const issue of error.issues) console.log(issue.path, issue.feature);
}
```

```python tab=tr-refuse-chat
from tokedex.core.ir import FidelityError

try:
    router.chat.completions.create(
        model="{{models.anthropic}}",
        messages=[{"role": "user", "content": "Name the capital of France."}],
        seed=7,
    )
except FidelityError as error:
    for issue in error.issues:
        print(issue.path, issue.feature)
```

```rust tab=tr-refuse-chat
use serde_json::json;
use tokedex::{Error, RouterError, wire};

let request: wire::ChatCompletionsRequest = serde_json::from_value(json!({
    "model": "{{models.anthropic}}",
    "messages": [{ "role": "user", "content": "Name the capital of France." }],
    "seed": 7,
}))?;
if let Err(Error::Router(error)) = router.chat().completions().create(request).await {
    if let RouterError::FidelityError(refusal) = *error {
        for issue in refusal.issues {
            println!("{} {}", issue.path, issue.feature);
        }
    }
}
```

Anthropic has no `seed`, and no policy lets the Router drop it, so this call is refused under either one.

:::

:::when api=messages

```ts tab=tr-refuse-messages
import { FidelityError } from '@tokedex/sdk';

try {
  await router.messages.create(
    {
      model: '{{models.google}}',
      system: [{ type: 'text', text: 'Answer in one word.', cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: 'Name the capital of France.' }],
    },
    { fidelity: 'strict' },
  );
} catch (error) {
  if (!(error instanceof FidelityError)) throw error;
  for (const issue of error.issues) console.log(issue.path, issue.feature);
}
```

```python tab=tr-refuse-messages
from tokedex.core.ir import FidelityError

try:
    router.messages.create(
        model="{{models.google}}",
        system=[
            {"type": "text", "text": "Answer in one word.", "cache_control": {"type": "ephemeral"}}
        ],
        messages=[{"role": "user", "content": "Name the capital of France."}],
        fidelity="strict",
    )
except FidelityError as error:
    for issue in error.issues:
        print(issue.path, issue.feature)
```

```rust tab=tr-refuse-messages
use serde_json::json;
use tokedex::{Error, FidelityPolicy, RequestOptions, RouterError, wire};

let request: wire::MessagesRequest = serde_json::from_value(json!({
    "model": "{{models.google}}",
    "system": [{ "type": "text", "text": "Answer in one word.", "cache_control": { "type": "ephemeral" } }],
    "messages": [{ "role": "user", "content": "Name the capital of France." }],
}))?;
let strict = router.with_options(RequestOptions::default().fidelity(FidelityPolicy::Strict));
if let Err(Error::Router(error)) = strict.messages().create(request).await {
    if let RouterError::FidelityError(refusal) = *error {
        for issue in refusal.issues {
            println!("{} {}", issue.path, issue.feature);
        }
    }
}
```

:::

The refusal is a `FidelityError`, raised before anything is sent. Each of its `issues` names a part of the request by its `path` and says which `feature` could not be carried. Remove or change that part, or allow `best_effort` when it may change it. Do not retry the same request: the refusal comes from the request, the model and the policy, so the same call is refused again.

:::when lang=ts

A refusal of a change that `best_effort` would make, such as a custom tool, can raise an error with kind `UnsupportedRequest` instead of `FidelityError`; its message names the part of the request.

:::

Next: [Choose a model](/sdk/models) or [Errors, retries and timeouts](/sdk/errors-and-retries).
