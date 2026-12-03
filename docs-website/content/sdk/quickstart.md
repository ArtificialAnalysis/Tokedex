---
title: SDK quickstart
description: Install the Tokedex SDK, set one provider key and make your first model call in TypeScript, Python or Rust.
apis: [responses, chat, messages, gemini]
---

# SDK quickstart

Install the SDK, set one key and get your first reply from a model, in about five minutes.

## Install the SDK

:::when lang=ts

Use a supported Node.js LTS release (see `engines` in [`package.json`](https://github.com/ArtificialAnalysis/Tokedex/blob/main/typescript/package.json)) and an ESM project, with `"type": "module"` in `package.json`. While the npm packages are restricted, authenticate with an npm account or token that has read access to the `@tokedex` packages before installing.

:::

In your project directory, add the SDK:

```ts tab=qs-install check=command
npm install @tokedex/sdk
npm install --save-dev tsx
```

```python tab=qs-install check=command
uv add tokedex
```

```rust tab=qs-install check=command
cargo add tokedex
cargo add tokio --features macros,rt-multi-thread
```

:::when lang=py

It needs Python 3.11 or later and [uv](https://docs.astral.sh/uv/).

:::

:::when lang=rust

It needs Rust 1.88 or later.

:::

## Set a provider key

:::when api=responses,chat,messages

```bash
export OPENAI_API_KEY='<your-openai-api-key>'
```

:::

:::when api=gemini

```bash
export GEMINI_API_KEY='<your-gemini-api-key>'
```

:::

The Router reads each provider's key from the environment when a call needs it. [Provider keys](/sdk/provider-keys) lists every provider's variable.

> **Tip:** Keep provider keys in the environment, never in your source code. Your program then holds no secret, and a key cannot reach version control with it.

## Write a first program

:::when api=responses

```ts tab=qs-call-responses
import { Router } from '@tokedex/sdk';

const router = new Router();

const response = await router.responses.create({
  model: '{{models.openai}}',
  input: 'Reply with exactly the word "hello".',
});
for (const item of response.output) {
  if (item.type !== 'message') continue;
  for (const part of item.content) if (part.type === 'output_text') console.log(part.text);
}
```

```python tab=qs-call-responses
from tokedex import Router

with Router() as router:
    response = router.responses.create(
        model="{{models.openai}}", input='Reply with exactly the word "hello".'
    )
    print(response.output_text)
```

```rust tab=qs-call-responses
use tokedex::{Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let request = wire::ResponsesRequest::new("{{models.openai}}", r#"Reply with exactly the word "hello"."#);
    let response = router.responses().create(request).await?;
    println!("{}", response.output_text());
    Ok(())
}
```

:::

:::when api=chat

```ts tab=qs-call-chat
import { Router } from '@tokedex/sdk';

const router = new Router();

const completion = await router.chat.completions.create({
  model: '{{models.openai}}',
  messages: [{ role: 'user', content: 'Reply with exactly the word "hello".' }],
});
console.log(completion.choices[0]?.message.content);
```

```python tab=qs-call-chat
from tokedex import Router

with Router() as router:
    completion = router.chat.completions.create(
        model="{{models.openai}}",
        messages=[{"role": "user", "content": 'Reply with exactly the word "hello".'}],
    )
    print(completion.choices[0].message.content)
```

```rust tab=qs-call-chat
use tokedex::{Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let messages = vec![wire::Message::user(r#"Reply with exactly the word "hello"."#)];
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

```ts tab=qs-call-messages
import { Router } from '@tokedex/sdk';

const router = new Router();

const message = await router.messages.create({
  model: '{{models.openai}}',
  messages: [{ role: 'user', content: 'Reply with exactly the word "hello".' }],
});
for (const block of message.content) if (block.type === 'text') console.log(block.text);
```

```python tab=qs-call-messages
from tokedex import Router

with Router() as router:
    message = router.messages.create(
        model="{{models.openai}}",
        messages=[{"role": "user", "content": 'Reply with exactly the word "hello".'}],
    )
    for block in message.content:
        if block.type == "text":
            print(block.text)
```

```rust tab=qs-call-messages
use tokedex::{Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let messages = vec![wire::Message::user(r#"Reply with exactly the word "hello"."#)];
    let request = wire::MessagesRequest::new("{{models.openai}}", messages);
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

```ts tab=qs-call-gemini
import { Router } from '@tokedex/sdk';

const router = new Router();

const response = await router.generateContent.create({
  model: '{{models.google}}',
  contents: [{ role: 'user', parts: [{ text: 'Reply with exactly the word "hello".' }] }],
});
for (const part of response.candidates?.[0]?.content?.parts ?? []) {
  if ('text' in part && !part.thought) console.log(part.text);
}
```

```python tab=qs-call-gemini
from tokedex import Router
from tokedex.sdk.wire import GeminiTextPart

with Router() as router:
    response = router.generate_content.create(
        model="{{models.google}}",
        contents=[{"role": "user", "parts": [{"text": 'Reply with exactly the word "hello".'}]}],
    )
    for candidate in response.candidates or []:
        if candidate.content is None:
            continue
        for part in candidate.content.parts:
            if isinstance(part, GeminiTextPart) and not part.thought:
                print(part.text)
```

```rust tab=qs-call-gemini
use serde_json::json;
use tokedex::{Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let request: wire::GeminiRequest = serde_json::from_value(json!({
        "contents": [{ "role": "user", "parts": [{ "text": "Reply with exactly the word \"hello\"." }] }],
    }))?;
    let response = router.generate_content().create("{{models.google}}", request).await?;
    for candidate in response.candidates.unwrap_or_default() {
        for part in candidate.content.map(|content| content.parts).unwrap_or_default() {
            if part["thought"].as_bool() != Some(true)
                && let Some(text) = part["text"].as_str()
            {
                println!("{text}");
            }
        }
    }
    Ok(())
}
```

:::

Save it as [[hello.ts|hello.py|src/main.rs]]. It sends one [[api-name]] request and prints the reply's text.

In a larger program, create one Router when the program starts and reuse it for every call, so its connections are reused rather than opened for each call.

:::when api=responses

The Router also holds the conversation turns it stores, which a new Router cannot find.

:::

:::when lang=rust api=gemini

Add `cargo add serde_json` to write the request as JSON.

:::

## Run the program

```ts tab=qs-run check=command
npx tsx hello.ts
```

```python tab=qs-run check=command
uv run python hello.py
```

```rust tab=qs-run check=command
cargo run
```

```text
hello
```

The call uses your [[api responses=OpenAI | chat=OpenAI | messages=OpenAI | gemini=Google]] account and can incur charges.

## Call the Router from async code

:::when lang=ts,rust

Every call is already asynchronous: you `await` it.

:::

:::when lang=py

Use `AsyncRouter` in an `async with` block and `await` each call. It takes the same arguments as `Router`, and every other line stays the same. Avoid `Router` in async code: each of its calls blocks the thread until the reply arrives, which stalls your event loop.

:::

Next: [SDK overview](/sdk), [Generate text](/sdk/generate-text) or [Run through a gateway](/sdk/gateway).
