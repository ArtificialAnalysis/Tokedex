---
title: Generate text
description: Send a request on OpenAI Responses, OpenAI Chat Completions, Anthropic Messages or Gemini GenerateContent, read the reply, and set instructions and generation settings.
apis: [responses, chat, messages, gemini]
---

# Generate text

Send a prompt with instructions and settings in the API your code already uses, and read the model's answer.

:::when api=responses

```ts tab=gen-open-responses
import { Router } from '@tokedex/sdk';

const router = new Router();

const response = await router.responses.create({
  model: '{{models.openai}}',
  instructions: 'Answer with a number only.',
  input: 'What is 2 + 2?',
});
for (const item of response.output) {
  if (item.type !== 'message') continue;
  for (const part of item.content) if (part.type === 'output_text') console.log(part.text);
}
```

```python tab=gen-open-responses
from tokedex import Router

with Router() as router:
    response = router.responses.create(
        model="{{models.openai}}",
        instructions="Answer with a number only.",
        input="What is 2 + 2?",
    )
    print(response.output_text)
```

```rust tab=gen-open-responses
use tokedex::{Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let mut request = wire::ResponsesRequest::new("{{models.openai}}", "What is 2 + 2?");
    request.instructions = wire::Presence::Value("Answer with a number only.".into());
    let response = router.responses().create(request).await?;
    println!("{}", response.output_text());
    Ok(())
}
```

:::

:::when api=chat

```ts tab=gen-open-chat
import { Router } from '@tokedex/sdk';

const router = new Router();

const completion = await router.chat.completions.create({
  model: '{{models.openai}}',
  messages: [
    { role: 'system', content: 'Answer with a number only.' },
    { role: 'user', content: 'What is 2 + 2?' },
  ],
});
console.log(completion.choices[0]?.message.content);
```

```python tab=gen-open-chat
from tokedex import Router

with Router() as router:
    completion = router.chat.completions.create(
        model="{{models.openai}}",
        messages=[
            {"role": "system", "content": "Answer with a number only."},
            {"role": "user", "content": "What is 2 + 2?"},
        ],
    )
    print(completion.choices[0].message.content)
```

```rust tab=gen-open-chat
use tokedex::{Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let system = wire::Message {
        role: "system".into(),
        content: Some("Answer with a number only.".into()),
        fields: Default::default(),
    };
    let messages = vec![system, wire::Message::user("What is 2 + 2?")];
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

```ts tab=gen-open-messages
import { Router } from '@tokedex/sdk';

const router = new Router();

const message = await router.messages.create({
  model: '{{models.openai}}',
  system: 'Answer with a number only.',
  messages: [{ role: 'user', content: 'What is 2 + 2?' }],
});
for (const block of message.content) if (block.type === 'text') console.log(block.text);
```

```python tab=gen-open-messages
from tokedex import Router

with Router() as router:
    message = router.messages.create(
        model="{{models.openai}}",
        system="Answer with a number only.",
        messages=[{"role": "user", "content": "What is 2 + 2?"}],
    )
    for block in message.content:
        if block.type == "text":
            print(block.text)
```

```rust tab=gen-open-messages
use tokedex::{Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let messages = vec![wire::Message::user("What is 2 + 2?")];
    let mut request = wire::MessagesRequest::new("{{models.openai}}", messages);
    request.system = wire::Presence::Value("Answer with a number only.".into());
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

```ts tab=gen-open-gemini
import { Router } from '@tokedex/sdk';

const router = new Router();

const response = await router.generateContent.create({
  model: '{{models.google}}',
  systemInstruction: { parts: [{ text: 'Answer with a number only.' }] },
  contents: [{ role: 'user', parts: [{ text: 'What is 2 + 2?' }] }],
});
for (const part of response.candidates?.[0]?.content?.parts ?? []) if ('text' in part) console.log(part.text);
```

```python tab=gen-open-gemini
from tokedex import Router

with Router() as router:
    response = router.generate_content.create(
        model="{{models.google}}",
        system_instruction={"parts": [{"text": "Answer with a number only."}]},
        contents=[{"role": "user", "parts": [{"text": "What is 2 + 2?"}]}],
    )
    for candidate in response.candidates or []:
        print("".join(getattr(part, "text", "") for part in candidate.content.parts))
```

```rust tab=gen-open-gemini
use serde_json::json;
use tokedex::{Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let request: wire::GeminiRequest = serde_json::from_value(json!({
        "systemInstruction": { "parts": [{ "text": "Answer with a number only." }] },
        "contents": [{ "role": "user", "parts": [{ "text": "What is 2 + 2?" }] }],
    }))?;
    let response = router.generate_content().create("{{models.google}}", request).await?;
    for candidate in response.candidates.unwrap_or_default() {
        for part in candidate.content.map(|content| content.parts).unwrap_or_default() {
            println!("{}", part["text"].as_str().unwrap_or_default());
        }
    }
    Ok(())
}
```

:::

```text
4
```

It needs [[api responses=`OPENAI_API_KEY` | chat=`OPENAI_API_KEY` | messages=`OPENAI_API_KEY` | gemini=`GEMINI_API_KEY`]], and the call is billed by [[api responses=OpenAI | chat=OpenAI | messages=OpenAI | gemini=Google]]. Any other model takes the same request: change `model`. Most models are served on OpenAI Responses, OpenAI Chat Completions and Anthropic Messages; Gemini GenerateContent takes Google's Gemini and Gemma models only. See [Choose a model](/sdk/models).

:::when lang=rust api=gemini

Add `cargo add serde_json` to write the request as JSON.

:::

:::when api=gemini

Gemini model names and custom aliases occupy one URL path segment. They can contain ASCII letters, digits, dots, underscores and hyphens. For a function without an argument schema, omit `parameters` or pass `null`. When supplied, `parametersJsonSchema` must be an object.

Native Gemini responses preserve explicit nulls in optional candidate metadata such as `finishMessage` and `safetyRatings`. If a provider supplies a value of the wrong type, the gateway returns HTTP 502 and the embedded SDK raises a provider error.

Write against GenerateContent only when your code calls Google's models alone. If you may move to another provider's model later, prefer one of the other three APIs, so that the move is a change of `model` and not a rewrite.

:::

:::when lang=py

Use `Router` in a `with` block, or call `close()` when you are done, to release its connections.

:::

## Read the reply

The text is in [[api responses=`output` | chat=`choices[0].message.content` | messages=`content` | gemini=`candidates[0].content.parts`]], the token counts in [[api responses=`usage` | chat=`usage` | messages=`usage` | gemini=`usageMetadata`]], and why the model stopped in [[api responses=`status` | chat=`choices[0].finish_reason` | messages=`stop_reason` | gemini=`candidates[0].finishReason`]]. Every field has the name and shape that [[api-name]] gives it, in every language and whichever provider served the model.

:::when api=responses lang=ts

The text sits in the `output_text` parts of each `message` item, as the sample reads it.

:::

:::when api=responses lang=py,rust

[[output_text|output_text()]] joins the `output_text` parts of every `message` item for you.

:::

## Give the model instructions

The opening sample sets them in [[api responses=`instructions` | chat=a system message | messages=`system` | gemini=`systemInstruction`]]. Every provider receives them as its own system prompt.

:::when api=chat,messages

Keep all your instructions in [[api responses=`instructions` | chat=the first system message | messages=`system` | gemini=`systemInstruction`]]: a system message after the first turn reaches some providers as text in the next user turn; see [Translation between APIs](/sdk/translation).

:::

## Set length, temperature and reasoning

Length, temperature and reasoning are request fields, next to the prompt, with [[api-name]]'s own names:

- Most output tokens: [[api responses=`max_output_tokens` | chat=`max_completion_tokens` | messages=`max_tokens` | gemini=`generationConfig.maxOutputTokens`]].
- Temperature: [[api responses=`temperature` | chat=`temperature` | messages=`temperature` | gemini=`generationConfig.temperature`]].
- Reasoning effort: [[api responses=`reasoning.effort` | chat=`reasoning_effort` | messages=`output_config.effort` | gemini=`generationConfig.thinkingConfig`]].

Which values a model accepts depends on the model; see [Choose a model](/sdk/models). Leave out a field you do not mean to send. A field set to [[null|None]] can still be refused by a model that does not support it.

Leave out [[api responses=`max_output_tokens` | chat=`max_completion_tokens` | messages=`max_tokens` | gemini=`generationConfig.maxOutputTokens`]] and the model's own output limit applies. If you set one, leave room for reasoning: a reasoning model's thinking counts against the same limit, so a small one can end the reply before it starts. Either way, check why the model stopped before you use the text. A reply that reaches the limit ends mid-answer, and the field that says why the model stopped holds [[api responses=`incomplete` | chat=`length` | messages=`max_tokens` | gemini=`MAX_TOKENS`]].

:::when api=responses

The Router refuses `background: true`. To run work later, use [Batch jobs](/sdk/batch).

:::

Settings for the call itself, such as a timeout, are call options; see [Errors, retries and timeouts](/sdk/errors-and-retries).

:::when api=messages

Send Anthropic headers, such as `anthropic-beta`, in the [[headers|extra_headers|RequestOptions::headers]] call option.

:::

## Count tokens before sending

```ts tab=gen-count
const count = await router.messages.countTokens({
  model: '{{models.openai}}',
  messages: [{ role: 'user', content: 'What is 2 + 2?' }],
});
console.log(count.input_tokens, count.estimated, count.fidelity);
```

```python tab=gen-count
count = router.messages.count_tokens(
    model="{{models.openai}}", messages=[{"role": "user", "content": "What is 2 + 2?"}]
)
print(count.input_tokens, count.estimated, count.fidelity)
```

```rust tab=gen-count
use tokedex::wire;

let request = wire::MessagesRequest::new("{{models.openai}}", vec![wire::Message::user("What is 2 + 2?")]);
let count = router.messages().count_tokens(request).await?;
println!("{} {} {:?}", count.input_tokens, count.estimated, count.fidelity);
```

Counting is an Anthropic Messages call, and it works for any model that Messages serves. It generates nothing. `estimated` is true when the Router uses its own estimate because the provider has no counter or its counter is temporarily unavailable, such as when it returns a rate limit. Authentication errors and [timeouts](/sdk/errors-and-retries#set-a-timeout) (`Timeout`) still fail the count instead of returning an estimate.

In both embedded and gateway modes, read `count.fidelity` for the [fidelity report](/sdk/translation). Each entry in `degradations` explains a change. Ask for `best_effort` to get a report even when the list is empty. A missing report means the Router has no report to show. A malformed gateway report fails the call. Existing header and decision callbacks still work.

For an estimate, the report describes the settings the route accepted, even if the Router never contacted a provider. Counting does not reserve that route for generation.

Count a long prompt before you send it, to check that it fits the model's context window, since a prompt that does not fit fails the call with `ContextWindowExceeded`. Leave room below the limit when `estimated` is true, because the number is then approximate.

## Request and response types

:::when lang=ts

`@tokedex/sdk` exports the request type [[api responses=`ResponseRequest` | chat=`ChatCompletionRequest` | messages=`MessageRequest` | gemini=`GeminiRequest`]], the reply type [[api responses=`ResponseObject` | chat=`ChatCompletion` | messages=`MessageResponse` | gemini=`GeminiResponse`]] and the stream event type [[api responses=`ResponseStreamEvent` | chat=`ChatCompletionChunk` | messages=`MessageStreamEvent` | gemini=`GeminiResponse`]].

:::

:::when lang=py

A request is the method's keyword arguments. `tokedex.sdk.wire` holds the reply type [[api responses=`Response` | chat=`ChatCompletion` | messages=`Message` | gemini=`GeminiResponse`]], the stream event type [[api responses=`ResponseStreamEvent` | chat=`ChatCompletionChunk` | messages=`MessageStreamEvent` | gemini=`GeminiResponse`]] and typed request parts, such as [[api responses=`ResponseInputMessage` | chat=`ChatMessageParam` | messages=`MessageParam` | gemini=`GeminiContent`]].

:::

:::when lang=rust

`tokedex::wire` holds the request type [[api responses=`ResponsesRequest` | chat=`ChatCompletionsRequest` | messages=`MessagesRequest` | gemini=`GeminiRequest`]], the reply type [[api responses=`Response` | chat=`ChatCompletion` | messages=`MessagesResponse` | gemini=`GeminiResponse`]] and the stream event type [[api responses=`ResponseEvent` | chat=`ChatChunk` | messages=`MessagesEvent` | gemini=`GeminiResponse`]].

:::

Next: [Stream a reply](/sdk/streaming), [Conversations](/sdk/conversations) or [Structured output](/sdk/structured-output).
