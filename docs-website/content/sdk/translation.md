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

The Router checks the original request against each deployment. For example, one provider may let the model choose its reasoning effort under `best_effort` and report that change. Another provider of the same model may accept only specific effort levels. It must still support the level you asked for or have its own approved way to handle it.

When the Router changes a reasoning control, read the change's `reason` for an explanation. To compare values in code, use `reasoning.requested` and `reasoning.effective`. For example, if the model takes thinking levels, a request for `budgetTokens` of 1,024 can become `effort` of `low`. An empty effective object means the provider chooses its defaults. The report gives no numeric budget for a provider default.

Some hosts take a manual thinking budget but don't keep to it. The catalogue records, for each Messages host, whether it honours the budget, ignores it, or there is no evidence either way. Under `strict`, the Router sends a budget only to a host known to honour it. Under `best_effort`, it prefers those hosts. If none of them can take the request, it sends the budget unchanged to another host, and the fidelity report lists `provider.degradation.reasoning.thinking_budget_unhonoured`. Check the report before you rely on a budget to limit cost.

For `z-ai/glm-5.4` on Novita, a Messages budget without `output_config.effort` must be at least 2,048 tokens. You can send 1,024 with `high` effort. Treat these budgets as unenforced. If you need a ceiling, use `strict` with a provider that honours the budget. Novita refuses `medium` effort with enabled or adaptive thinking.

A Messages host can also take `output_config.effort` and ignore it. Under `strict`, the Router doesn't send an effort level to that host. Under `best_effort`, it can send a Messages caller's level unchanged, and the fidelity report lists `provider.degradation.reasoning.effort_unhonoured`.

The gateway includes these details in `x-tokedex-fidelity-v1` for counts, buffered replies and the opening headers of streams. Terminal stream events keep their existing format. If your client validates the header against a fixed schema, allow the optional `reasoning` field on each change.

In embedded mode, pass [[onResponseProjectionReport|on_response_projection_report|on_response_projection_report]] to see what the Router had to change in a buffered reply. The callback receives the final fidelity report only when the reply has something to report: state the Router omitted, or [something unusual in the provider's answer](#unusual-answers-from-a-provider). That can be just a note in `issues`, so check `degradations` before you treat the report as a loss. A stream carries the report on its last event or error. Only a Gemini stream has no field for it, so its report goes to the callback too. The earlier [[onFidelityDecision|on_fidelity_decision|on_fidelity_decision]] callback still describes each candidate before dispatch.

Chat Completions and Messages keep the visible summary and answer when a Responses provider also returns encrypted reasoning. The gateway reports the omitted encrypted content in the `x-tokedex-fidelity-v1` response header. In a stream, look for the report on a Chat chunk with empty `choices`, a Messages `message_delta`, or the terminal error. If an embedded stream throws, read `responseProjectionReport` on the TypeScript error, `response_projection_report` on the Python exception, or `raw["x-tokedex-fidelity-v1"]` on the Rust provider error.

If you send an assistant's `reasoning_content` back in Chat history, the selected route determines what the provider receives. Reviewed Chat hosts and xAI Responses routes can replay plain reasoning. OpenAI's own Chat API and Chat hosts that haven't been reviewed get the answer without it, and the report says so under `issues` (`provider.openai.reasoning_echo_omitted`). Other reviewed cross-dialect routes retain the assistant's answer, omit its unsigned reasoning, and report `provider.degradation.chat.reasoning_echo_omitted` at `$.messages` under both fidelity policies. When some of a model's providers can take the text back and others can't, as with MiniMax M3, Qwen4 35B A3B and `z-ai/glm-5.4`, `best_effort` tries the ones that can first, and `strict` uses only those. If you pin a provider that can't, `strict` refuses the request. Copilot sends the same text as `reasoning_text`, which no provider takes: the Router leaves it out and reports it with the same code. If an Anthropic or MiniMax response contains signed thinking, Chat returns the visible thinking and reports `provider.degradation.anthropic.thinking_signature_omitted` at `$.reasoning`. The gateway's buffered response header carries both observed omissions. A stream's opening header reports the history omission, and its terminal Chat chunk reports the omissions observed through completion.

When you switch models on Messages, the Router keeps thinking that the destination can replay. For example, two hosts of the same model can share signed thinking when they share a continuation domain. A tool call can still require its original host. A declared custom model can replay its own signed thinking only on the same provider and upstream model.

With `best_effort`, the Router removes an incompatible thinking block when the route permits it and reports `provider.degradation.anthropic.foreign_reasoning_state_dropped`. It keeps the visible reply, tool calls and results. This also applies to unsigned thinking sent to a catalogue Claude model. With `strict`, or when the route cannot omit the block, the Router refuses the request before dispatch.

Chat Completions and Responses follow the same policies when a conversation moves to another provider. With `best_effort`, the Router removes signed or encrypted reasoning that the new provider cannot read. It also removes the signature Gemini puts on a tool call in `extra_content`, and keeps the call and its result. The report lists a code such as `provider.degradation.openai.foreign_reasoning_state_dropped`, named after the API the new provider uses. Reasoning that the new provider encrypted itself goes back to it unchanged. With `strict`, the Router refuses the history before dispatch.

A Responses provider client used without the Router follows the same policies for another provider's signatures. With `best_effort`, it sends a tool call without its signature and reports `provider.openai.tool_call_signature_omitted`. It sends reasoning text the same way and reports `provider.openai.reasoning_signature_omitted`. With `strict`, it refuses both.

On Responses, a function or custom tool call and its result can carry a `caller`, which says whether the model or a program made the call. The Router returns it as OpenAI sent it, buffered and streamed, so you can send the whole turn back unchanged. What happens next depends on who made the call:

- **The model**, `{"type": "direct"}`. The conversation can continue on any provider. OpenAI and Azure are sent the field. Other providers are sent the call without it, under both policies and with no entry in the fidelity report, because the call means the same without it.
- **A program**, `{"type": "program", "caller_id": "..."}`. Only OpenAI's and Azure's Responses APIs have a field for it. Under `best_effort`, another provider is sent the call without it, and the report says so ([what an earlier turn holds](#what-an-earlier-turn-holds)). `strict` tries only those two and refuses the request if neither serves the model.

The result of a function or custom tool call can also carry `created_by`, which says who made the result. You can send that back unchanged too. The Router sends the result without it to every provider, under both policies and with no entry in the fidelity report, because it changes nothing about what you ask for and OpenAI's own request has no field for it.

Chat Completions and Messages have no field for `caller` either. If you use one of them with a model that OpenAI's Responses API serves, you get the model's own calls as usual. A reply that holds a program's call fails as an invalid provider response, because your request can't have asked for one.

A provider can write text or reasoning after a tool call, or reasoning after text. A buffered Chat Completions message has one place each for reasoning, text and tool calls, so it can't show that order. This affects models served through a provider's Messages, Responses, Gemini or Bedrock Converse API:

- **`best_effort`** returns everything the provider wrote. Text goes in `content`, reasoning in `reasoning_content` and calls in `tool_calls`, each in its original order. The fidelity report lists `provider.degradation.chat.block_order_changed` at `$.output`. Send the message back with your tool results as usual. The provider then sees the text before the calls.
- **`strict`** refuses the reply. The provider has already answered by then, so it can bill the call.
- **Streams** send each chunk in the order the provider wrote it under both policies, so the report doesn't list this change. If your code joins the chunks into one message, it loses the order too.

The Router never moves thinking that must go back to the provider in its original position, such as MiniMax's signed thinking. If that thinking follows text or a tool call, both policies refuse the reply. Use the provider's own API to keep the order.

Chat Completions and Responses let you set an image's `detail`. The Router can't pass it to a model served through a provider's Messages API, such as Claude, to Gemini or to Amazon Bedrock's Converse. If you set `low` or `high` for one of these models, `strict` refuses the request before dispatch. `best_effort` sends the image without the setting and reports `provider.degradation.<provider>.image_detail_omitted`, such as `provider.degradation.anthropic.image_detail_omitted`. If another provider of the model takes the setting, the request goes there first. Both policies refuse `original`, for these models, for xAI and for any model on another provider's Chat Completions API that hasn't been tested with it. `auto` works as usual.

These work the same way: `strict` refuses the request where the provider has no place for them, and `best_effort` leaves them out and reports it.

| What you send | Where it can't go | Code in the fidelity report |
| --- | --- | --- |
| `name` on a Chat Completions system, developer, user or assistant message | Every provider API except Chat Completions. A few Chat Completions hosts don't take it either, such as Mistral. | `provider.degradation.<provider>.message_name_omitted` |
| `name` on a Chat Completions tool message, if it isn't the name of the function that was called | Every provider API | `provider.degradation.<provider>.message_name_omitted` |
| `cache_control` on a Chat Completions message, content part or tool | Every provider API except Messages | `provider.degradation.<provider>.cache_control_omitted` |
| `strict: true` on a function tool | Gemini and Amazon Bedrock's Converse, where a call may not match its schema. Check the arguments before you use them. | `provider.degradation.<provider>.strict_tool_schema_omitted` |
| A field the Router doesn't know, in a Chat Completions message, content part or tool call, or in a Responses `input` item | Chat Completions fields: every provider API. Responses fields: every provider API except Responses. | `provider.degradation.<provider>.unknown_field_omitted` |

`cache_control` on a message marks the end of that message: its last tool call, or else its last content part.

### What an earlier turn holds

An answer can hold more than text and tool calls, and the next model may have no place for it. You didn't write that part for this model, so `best_effort` keeps the conversation going: it leaves the part out, sends any text in it as ordinary text and reports `provider.degradation.<provider>.conversation_detail_omitted`. `relatedPaths` says where each part was, with `*` for a position in a list. `strict` refuses a provider that can't take it.

| An earlier turn holds | A provider with no place for it is sent |
| --- | --- |
| A refusal | Its text |
| A citation of a web page | The text, with the address of the page after it. Citations of other sources are left out |
| A web search | What was searched and the public pages it returned, as text |
| A call to a custom tool, or to a tool in a namespace, and its result | Both as text, unless the Router can send them as a call to a [function](#custom-tools) |
| A tool call and its result, when a Bedrock Converse request declares no tools | Both as text |
| The program that made a tool call | The call without it |
| An image or a file in a tool result, for an API that takes only text there | A line saying what the tool also returned |
| `detail` on a PDF | The file without it |
| A block that only another API has, such as a server tool's result | Nothing |

A provider that has a place for the part is sent it unchanged. The Router decides this for each provider of the model, so an earlier search or tool call never limits which provider answers. The report describes the provider that answered. A tool this turn still offers is different: only a provider that can take the tool is used.

If the first provider fails, the Router can move the turn to any provider that keeps at least as much of your request. It can also move to one that has no place for an earlier search, tool call or refusal, or for a system or developer message after the first turn. It returns the first provider's error if every other provider would lose something else that the first one kept:

- signed or encrypted reasoning
- a setting or a schema for this turn, such as the reasoning effort

An image, a document or audio for a model that can't take it is refused under both policies, because the model would answer about something it never saw. A provider client you call without the Router, such as `cohere()`, refuses it too, before it calls the provider. If the catalogue doesn't list your model, tell the client what the model takes with [[inputModalities|input_modalities|input_modalities]].

When a Chat Completions or Responses request goes to Messages, Gemini or Bedrock Converse, a system or developer message after the first turn can't stay a message of its own. `best_effort` sends it as text in the user turn beside it and reports `provider.degradation.<provider>.non_leading_instruction_hoisted`, and `strict` refuses the request.

Some settings are left out and lose nothing, so both policies serve them. The report lists each one under `issues` as `native`:

- **`strict: true` on a JSON schema** sent to Claude, Gemini or Cohere. Their APIs have no such field, and sending the schema already asks for an answer that matches it (`json_schema_strict_implied`).
- **`include: ["reasoning.encrypted_content"]`** on Responses for a model served through a provider's Messages API or Amazon Bedrock's Converse. The signature on the model's reasoning comes back as `encrypted_content` (`reasoning_state_in_signatures`).
- **`name` on a Chat Completions tool message** that repeats the name of the function that was called. The call it answers already carries that name (`tool_result_name_implied`).
- **`status` on a Responses item you send back**, when it is `in_progress` or `incomplete`. OpenAI and Azure are sent it. Other providers get the whole item without it (`item_status_omitted`). `completed` is what an item without a `status` means, so it needs no entry.
- **`is_error: true` on a Messages tool result** for a model served through a provider's Chat Completions, Responses or Cohere API. None of them has such a field, so the result goes with `Error: ` before its text (`tool_error_flag_inlined`, listed as `lossless_transform`).
- **A raw field in a canonical request's `promptCache.extensions["anthropic.messages"]`**, for a model served through a provider's Messages API. The hint becomes a plain cache marker, so the request goes without the field (`cache_field_omitted`). Where the provider takes no cache hint, the report covers the whole hint and doesn't list its raw fields.
- **`strict` that the `tool()` helper set** because your schema fits it, in embedded mode, for a provider with no strict mode, such as Gemini or Bedrock Converse. You didn't ask for it, so `strict` serves the request. In gateway mode the gateway can't tell who set it, so the table above applies, as it does if you set `strict: true` yourself. To use such a model with `tool()` through a gateway, keep the default `best_effort`.

What happens to a field the Router doesn't know depends on where it is:

- **In the conversation**, it is left out and reported, as in the table above. The report lists where each one was, with `*` for a position in a list, such as `$.messages[*].my_field`. An assistant message's reasoning and signatures are different, because the next turn can depend on them. [Moving to another model](#fields-with-no-equivalent) says what happens to those.
- **In a setting**, such as `tools`, `tool_choice` or `response_format`, both policies refuse the request and the error names the field, because it may ask for something you need.
- **Anywhere in a Responses request**, a provider's own Responses API is sent the field unchanged.

The same rule covers the raw fields a canonical request holds in `extensions`, under the name of the provider's own API, such as `extensions["anthropic.messages"]`. On a message, a content part, a tool call or a tool result, `best_effort` leaves out a field that API has no place for and reports it, and `strict` refuses it. On a tool or another setting, the field is sent, or refused by name under both policies.

A setting that asks for nothing is accepted without a report: a field set to `null`, an empty list, or a value that means the same as leaving the field out. `service_tier: "auto"` leaves the tier to the provider, so no provider refuses it. Codex's `client_metadata` is a label, so other providers get the request without it.

Responses takes conversation items in `instructions` as well as in `input`. They are translated the same way in both, with one exception: reasoning that only another provider can read is refused in `instructions`, even under `best_effort`.

If you need to replay signed thinking or encrypted reasoning, use an API and model that can return and accept that state. Check the fidelity report even under `strict` for the omissions described above.

## Replies that never match your schema

When Claude ends a turn with `schema_enforcement_failed`, the output never matched a strict tool or a JSON schema in your request. [Discard the whole turn](https://platform.claude.com/docs/en/build-with-claude/structured-outputs/output-that-never-matches), even if the text looks valid. The provider bills the turn. The Router doesn't retry it or try another provider.

**Messages** returns the native `stop_reason`. Leave the turn out of the conversation and don't run its tool calls. In a stream, the last tool call's block can stay open with its input cut short.

**Responses, Chat Completions and Gemini** return an incomplete reply under both `strict` and `best_effort` if the turn contains no tool call for you to run. The reply includes the text received so far. Check the reason before using that text.

| API | Incomplete ending | Where to find the reason |
| --- | --- | --- |
| Responses | `incomplete_details.reason` is `max_output_tokens` | Read `x-tokedex-fidelity-v1` on the response or on the `response.incomplete` event itself. Codex shows only `max_output_tokens`. |
| Chat Completions | `finish_reason` is `length` | Read `x-tokedex-fidelity-v1` beside `choices` in the reply or on the last chunk, where `choices` is empty. |
| Gemini | `finishReason` is `MAX_TOKENS` | Read the candidate's `finishMessage` in the reply or last chunk. Google's TypeScript SDK 2.21.0 drops this field. Version 3.12.0 exposes it. |

The fidelity report lists `schema_enforcement_failed` as the degradation's `source`. For buffered replies, the gateway also sends the report in the `x-tokedex-fidelity-v1` response header. If you store a Responses reply, `previous_response_id` carries your input forward and leaves out the failed output.

If the turn contains a completed or interrupted tool call for you to run, these three APIs return an error. An embedded Router raises a `FidelityError` at `$.termination`. The gateway returns `422` with code `unsupported` or ends the stream with that error. On every API, including Messages, a tool run stops with the same error and runs none of the calls. Without a call it returns the incomplete reply and leaves it out of the replay history.

**Some events can arrive together.** On Responses and Gemini, a stream can't take back a completed tool call. If your request has a strict tool or a JSON schema and a provider's Messages API serves it, the Router keeps the first completed tool call and everything after it until the turn ends. Everything before that call streams as usual. Streams from other provider APIs don't wait.

## Unusual answers from a provider

A provider can add a stop reason, a stream event or a field before Tokedex knows about it, or leave out the token usage. You have already paid for that answer, so the Router returns it and the fidelity report says what was unusual. `strict` and `best_effort` do the same here.

| The provider sends | You get | In the report |
| --- | --- | --- |
| A stop reason Tokedex doesn't know | The whole reply. On the provider's own API, the reason as the provider sent it. On another API, the usual value for a finished reply: `stop` on Chat Completions, `end_turn` on Messages and `completed` on Responses | `provider.degradation.answer.stop_reason_replaced`, with the provider's reason in `source` |
| A stop reason that says a tool was called, without the call | The rest of the reply, with the usual value for a finished one, so you never wait for a call that isn't there | `provider.degradation.answer.stop_reason_replaced` |
| No token usage, `null` or an empty object | The reply without usage. Messages requires counts, so they read 0 | `provider.degradation.answer.usage_unknown` |
| Content your API has no field for beside text it has, such as audio in a Chat Completions reply | The rest of the reply | `provider.degradation.answer.content_omitted`, with where it was in `relatedPaths` |
| A stream event Tokedex doesn't know | The reply without that event. A Responses stream from a Responses provider keeps it | `provider.answer.unknown_events` |
| A field Tokedex doesn't know inside a message, a content part or a tool call | The reply without that field | `provider.answer.unknown_members`, with where it was in `relatedPaths` |

The first four are in `degradations`. The last two are in `issues`: nothing you asked for is lost, so `fidelity` stays as it was. A field Tokedex doesn't know anywhere else, such as a cost or a timing beside the message, is left out and not reported.

A count of 0 with `usage_unknown` in the report doesn't mean the call was free. Check for that code before you add up usage yourself.

The Router still returns an error when it can't tell what the provider said, such as an unknown kind of content or a usage count below zero. It also returns one when your API can't hold something in the answer. If your request asked for it, the error is `422` `unsupported`, and an API that has a place for it can return the answer. If it didn't, such as a call to a tool you never declared, the provider's response is invalid: the gateway returns `502` `invalid_upstream_response`, which you can retry. A streamed Gemini GenerateContent reply has no field for the report, so in that case use the callback.

## Changes best_effort makes

Each model has its own short list of changes on each API. For example, `best_effort` can:

:::when api=responses

- leave out `prompt_cache_key` for a provider with no such field;
- leave out a reasoning `summary` that the model cannot return;
- send a [custom tool](#custom-tools) as a function that takes one string.

:::

:::when api=chat

- send a [custom tool](#custom-tools) as a function that takes one string;
- leave out a message's `name`, or `cache_control` on a message, content part or tool, for a provider with no such field;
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
- Gemini takes a required choice only when the request declares a function. Without one, the Router refuses the request and names `$.toolChoice`. It still sends a request with `parallel_tool_calls: false` and no function, because the model has nothing to call.
- When a request has several settings a provider refuses, the refusal names each of them, so changing what it names does not lead to a second refusal.

To check a model, send the choice under `strict`. If the request succeeds, the provider honours it.

For `minimax/minimax-m3.1-flash` on DigitalOcean, let the model choose when to call a tool. If you require a particular function or need one call at a time, the Router skips DigitalOcean under both policies.

With `multiverse-computing/quasar-1.2-358b`, the provider can return several tool calls even when you disable parallel calls. Chat Completions forwards the setting under `best_effort` and reports `parallel_false_unhonoured`. Under `strict`, or when you use Responses or Messages, the Router refuses the setting before dispatch. Choose another model if your application needs one call at a time.

For `z-ai/glm-5.4`, Bitdeer, DeepInfra, Parasail and Wafer support `low`, `high` and `max` reasoning effort. Choose another provider if you need to turn reasoning off.

The Router skips Multiverse Computing for `z-ai/glm-5.4` when you set `parallel_tool_calls: false` under either policy. The provider can return several calls even with that setting. On Nebius, use a supported reasoning effort with a required or named tool choice. The provider can return text alone when reasoning is off.

:::when api=responses,chat

## Custom tools

A custom tool takes free text instead of JSON arguments. OpenAI's models that have custom tools receive yours unchanged, under either policy. Most other models only have functions, so choose `best_effort` to use custom tools with them. The Router sends a function with one string called `input`, then gives you a custom call with the model's text, name and call ID. Send your result back as you would to OpenAI.

- **Leave out grammars, and check the input yourself.** A function accepts any text, so it cannot enforce a grammar. Most models get your grammar as a description of the input, which they may not follow. Some refuse a grammar before the call. Leave `format` out or set it to `text`.
- **Give each tool its own name.** A model that receives a custom tool as a function answers with the tool's name only. If a function or another custom tool has the same name, the request is refused before the call. The error names the second tool, such as `$.tools[1].name`.
- **Keep `best_effort` for translation.** The default permits reviewed translations. Every translated custom tool is refused under `strict`.
- **Confirm the change.** The fidelity report has a code that ends in `custom_tool_as_string_function`, such as `provider.degradation.openai.custom_tool_as_string_function`. A model that took the tool unchanged reports no such code.

A router skips the models that cannot take your custom tool or its grammar, on the first attempt and on fallback. If none can, it refuses the request before it calls a provider.

:::

## Web search

In embedded mode, the Router translates your search request for the selected provider. When you connect to the [gateway](/gateway/models#check-web-search-support), the gateway does this work. Both check each fallback separately. A model may support search on one provider and refuse it on another.

For Qwen4 35B A3B on Alibaba, use the default `best_effort` policy and automatic tool selection. Search can send live queries to the public web and incur fees, even if you request cached search. The Router refuses search if you choose `strict`.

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

For a [custom model](/sdk/custom-models) on a catalogue provider, including an unlisted model, `best_effort` can send the tool if the selected API allows it. The report includes `provider.degradation.hosted_web_search_unverified` because Tokedex has no evidence that your model runs web search. An unchanged tool carries only that search warning. If the Router changes cached access to live access, it also reports `provider.degradation.responses.cached_search_as_live_search`. With `strict`, the Router refuses the request before contacting the provider.

If you use an Anthropic client without the Router, a canonical `web_search` tool can carry a `userLocation`, which Claude is sent as `user_location`. The client refuses `filters` and `searchContextSize` by name. To limit the domains, set `allowed_domains` or `blocked_domains` in the tool's `extensions["anthropic.messages"]`.

Without the Router, the Anthropic client returns each search as a `web_search_call`, each citation as an annotation on the text it supports, and what Claude's other server tools produce, such as a fetched page, as an `opaque` item. Send those output items back unchanged on the next turn, because they hold results that Claude needs.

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

With [[api-name]], the Router uses `best_effort` when you omit the policy, both embedded and through a gateway. Only approved changes are allowed. Check the fidelity report before relying on a result. The Router may omit another provider's signed reasoning history or translate a cached search into a public query that incurs a fee.

If a route only supports `strict`, the report shows `strict` even when you asked for `best_effort`. The route must preserve the requested behaviour.

For a [router](/sdk/models#routers) such as `aa/fastest`, set `strict` to require the same behaviour on every attempt, including fallback.

When you upgrade, set `strict` explicitly if your application depends on refusals for requests that would need an approximation.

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
