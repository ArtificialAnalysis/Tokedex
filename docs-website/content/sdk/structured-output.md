---
title: Structured output
description: Ask a model for JSON that matches your schema and get back a typed, validated value.
apis: [responses, chat, messages, gemini]
---

# Structured output

Describe the value you want as a type, and get it back from the model filled in and checked.

:::when api=responses

```ts tab=so-open-responses
import { Router } from '@tokedex/sdk';
import { z } from 'zod';

const Country = z.object({ capital: z.string(), currency: z.string() });

const router = new Router();
const response = await router.responses.parse({
  model: '{{models.openai}}',
  input: 'What is the capital of France, and its currency code?',
  textFormat: Country,
});
const country = response.outputParsed;
if (country !== null) console.log(country.capital, country.currency);
```

```python tab=so-open-responses
from pydantic import BaseModel

from tokedex import Router


class Country(BaseModel):
    capital: str
    currency: str


with Router() as router:
    response = router.responses.parse(
        model="{{models.openai}}",
        input="What is the capital of France, and its currency code?",
        text_format=Country,
    )
    country = response.output_parsed
    if country is not None:
        print(country.capital, country.currency)
```

```rust tab=so-open-responses
use schemars::JsonSchema;
use serde::Deserialize;
use tokedex::{Router, wire};

#[derive(Deserialize, JsonSchema)]
struct Country {
    capital: String,
    currency: String,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let request = wire::ResponsesRequest::new(
        "{{models.openai}}",
        "What is the capital of France, and its currency code?",
    );
    let response = router.responses().parse::<Country>(request).await?;
    if let Some(country) = response.output_parsed {
        println!("{} {}", country.capital, country.currency);
    }
    Ok(())
}
```

:::

:::when api=gemini

```ts tab=so-open-gemini
import { Router } from '@tokedex/sdk';
import { z } from 'zod';

const Country = z.object({ capital: z.string(), currency: z.string() });

const router = new Router();
const response = await router.responses.parse({
  model: '{{models.google}}',
  input: 'What is the capital of France, and its currency code?',
  textFormat: Country,
});
const country = response.outputParsed;
if (country !== null) console.log(country.capital, country.currency);
```

```python tab=so-open-gemini
from pydantic import BaseModel

from tokedex import Router


class Country(BaseModel):
    capital: str
    currency: str


with Router() as router:
    response = router.responses.parse(
        model="{{models.google}}",
        input="What is the capital of France, and its currency code?",
        text_format=Country,
    )
    country = response.output_parsed
    if country is not None:
        print(country.capital, country.currency)
```

```rust tab=so-open-gemini
use schemars::JsonSchema;
use serde::Deserialize;
use tokedex::{Router, wire};

#[derive(Deserialize, JsonSchema)]
struct Country {
    capital: String,
    currency: String,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let request = wire::ResponsesRequest::new(
        "{{models.google}}",
        "What is the capital of France, and its currency code?",
    );
    let response = router.responses().parse::<Country>(request).await?;
    if let Some(country) = response.output_parsed {
        println!("{} {}", country.capital, country.currency);
    }
    Ok(())
}
```

:::

:::when api=chat

```ts tab=so-open-chat
import { Router } from '@tokedex/sdk';
import { z } from 'zod';

const Country = z.object({ capital: z.string(), currency: z.string() });

const router = new Router();
const completion = await router.chat.completions.create({
  model: '{{models.openai}}',
  messages: [{ role: 'user', content: 'What is the capital of France, and its currency code?' }],
  response_format: {
    type: 'json_schema',
    json_schema: {
      name: 'country',
      strict: true,
      schema: {
        type: 'object',
        properties: { capital: { type: 'string' }, currency: { type: 'string' } },
        required: ['capital', 'currency'],
        additionalProperties: false,
      },
    },
  },
});
const country = Country.parse(JSON.parse(completion.choices[0]?.message.content ?? ''));
console.log(country.capital, country.currency);
```

```python tab=so-open-chat
from pydantic import BaseModel

from tokedex import Router


class Country(BaseModel):
    capital: str
    currency: str


with Router() as router:
    completion = router.chat.completions.create(
        model="{{models.openai}}",
        messages=[
            {"role": "user", "content": "What is the capital of France, and its currency code?"}
        ],
        response_format={
            "type": "json_schema",
            "json_schema": {
                "name": "country",
                "strict": True,
                "schema": {
                    "type": "object",
                    "properties": {"capital": {"type": "string"}, "currency": {"type": "string"}},
                    "required": ["capital", "currency"],
                    "additionalProperties": False,
                },
            },
        },
    )
    country = Country.model_validate_json(completion.choices[0].message.content or "")
    print(country.capital, country.currency)
```

```rust tab=so-open-chat
use serde::Deserialize;
use serde_json::json;
use tokedex::{Router, wire};

#[derive(Deserialize)]
struct Country {
    capital: String,
    currency: String,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let request: wire::ChatCompletionsRequest = serde_json::from_value(json!({
        "model": "{{models.openai}}",
        "messages": [{ "role": "user", "content": "What is the capital of France, and its currency code?" }],
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "country",
                "strict": true,
                "schema": {
                    "type": "object",
                    "properties": { "capital": { "type": "string" }, "currency": { "type": "string" } },
                    "required": ["capital", "currency"],
                    "additionalProperties": false,
                },
            },
        },
    }))?;
    let completion = router.chat().completions().create(request).await?;
    if let Some(wire::Content::Text(text)) = &completion.choices[0].message.content {
        let country: Country = serde_json::from_str(text)?;
        println!("{} {}", country.capital, country.currency);
    }
    Ok(())
}
```

:::

:::when api=messages

```ts tab=so-open-messages
import { Router } from '@tokedex/sdk';
import { z } from 'zod';

const Country = z.object({ capital: z.string(), currency: z.string() });

const router = new Router();
const message = await router.messages.create({
  model: '{{models.openai}}',
  messages: [{ role: 'user', content: 'What is the capital of France, and its currency code?' }],
  output_config: {
    format: {
      type: 'json_schema',
      schema: {
        type: 'object',
        properties: { capital: { type: 'string' }, currency: { type: 'string' } },
        required: ['capital', 'currency'],
        additionalProperties: false,
      },
    },
  },
});
const text = message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
const country = Country.parse(JSON.parse(text));
console.log(country.capital, country.currency);
```

```python tab=so-open-messages
from pydantic import BaseModel

from tokedex import Router


class Country(BaseModel):
    capital: str
    currency: str


with Router() as router:
    message = router.messages.create(
        model="{{models.openai}}",
        messages=[
            {"role": "user", "content": "What is the capital of France, and its currency code?"}
        ],
        output_config={
            "format": {
                "type": "json_schema",
                "schema": {
                    "type": "object",
                    "properties": {"capital": {"type": "string"}, "currency": {"type": "string"}},
                    "required": ["capital", "currency"],
                    "additionalProperties": False,
                },
            }
        },
    )
    text = "".join(block.text for block in message.content if block.type == "text")
    country = Country.model_validate_json(text)
    print(country.capital, country.currency)
```

```rust tab=so-open-messages
use serde::Deserialize;
use serde_json::json;
use tokedex::{Router, wire};

#[derive(Deserialize)]
struct Country {
    capital: String,
    currency: String,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let request: wire::MessagesRequest = serde_json::from_value(json!({
        "model": "{{models.openai}}",
        "messages": [{ "role": "user", "content": "What is the capital of France, and its currency code?" }],
        "output_config": {
            "format": {
                "type": "json_schema",
                "schema": {
                    "type": "object",
                    "properties": { "capital": { "type": "string" }, "currency": { "type": "string" } },
                    "required": ["capital", "currency"],
                    "additionalProperties": false,
                },
            },
        },
    }))?;
    let message = router.messages().create(request).await?;
    let text: String = message
        .content
        .iter()
        .filter_map(|block| match block {
            wire::ContentBlock::Text { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    let country: Country = serde_json::from_str(&text)?;
    println!("{} {}", country.capital, country.currency);
    Ok(())
}
```

:::

```text
Paris EUR
```

It needs [[api responses=`OPENAI_API_KEY` | chat=`OPENAI_API_KEY` | messages=`OPENAI_API_KEY` | gemini=`GEMINI_API_KEY`]], and the call is billed by [[api responses=OpenAI | chat=OpenAI | messages=OpenAI | gemini=Google]].

:::when lang=ts

Install Zod 4 with `npm install zod@4`.

:::

:::when lang=py

The SDK installs pydantic.

:::

:::when lang=rust

Add [[api responses=`cargo add schemars@0.8 serde --features serde/derive` | chat=`cargo add serde serde_json --features serde/derive` | messages=`cargo add serde serde_json --features serde/derive` | gemini=`cargo add schemars@0.8 serde --features serde/derive`]].

:::

:::when api=gemini

GenerateContent's own fields, `responseMimeType` with `responseJsonSchema` or an OpenAPI `responseSchema`, ask the model for matching JSON, but leave your code to check it. The typed helper, which writes the schema from your type and checks the reply in one call, is on OpenAI Responses. So call the Gemini model there, as here, and [[parse|parse|parse()]] does the rest.

:::

:::when api=chat,messages

The API's own schema field asks the model for matching JSON, and your code checks it. The typed helper, which does both in one call, is on OpenAI Responses. If you can choose the API for this call, use that helper, because it writes the schema from your type, so the two cannot drift apart. Otherwise keep a check like the one in the sample on every reply: the Router returns the text as the model wrote it.

:::

:::when api=responses,gemini

The schema must be an object that strict JSON Schema can express. Every field is required, so make a field that can be empty nullable. A map of arbitrary keys, a field of any type and a recursive type are refused before anything is sent. Run each new type once while you develop, so a refused schema shows up then, at no cost.

[[parse|parse|parse()]] does not stream, and it sets `text.format` itself, so a request that also sets `text.format` fails.

:::

:::when api=responses,gemini lang=py

```python tab=so-required-nullable
from pydantic import BaseModel


class Answer(BaseModel):
    comment: str | None
```

Use `Answer` as `text_format` to require `comment` and allow it to be `None`. Adding `= None` makes the field optional, so `parse()` rejects the schema before sending a request.

:::

:::when api=responses,gemini lang=rust

For a required nullable field such as `comment: Option<String>`, add `#[schemars(schema_with = "tokedex::nullable_schema::<String>")]`. This keeps the field in the schema and allows a JSON `null` value.

:::

:::when api=chat

With `strict: true`, list every property in `required` and set `additionalProperties` to `false`.

:::

:::when api=messages

The schema's top-level `type` must be `object`, and `output_config.format` takes only `json_schema`.

The SDK never changes your schema. When it translates Messages to Chat Completions or Responses, it requests `strict: true` for schemas that already fit: every object is closed and requires every property, and each keyword is one the provider takes. Nullable fields, enums, `$ref`, `pattern`, length and range limits fit. `oneOf`, `allOf`, `uniqueItems` and the `uri` format do not. Some providers enforce optional properties without the flag. Others support them with the flag. The SDK uses the setting verified for that deployment.

If you need the guarantee, use `strict`. If no provider can enforce the schema, choose a different provider or set `additionalProperties` to `false` and list every property in `required` on each object if that fits your application.

:::

## Replies with nothing to parse

:::when api=responses,gemini

[[outputParsed|output_parsed]] is [[null|None]] when the model refused, answered only with tool calls, or stopped early, for example at `max_output_tokens`. The refusal or the calls are in `output`, and a reply that stopped early has the status `incomplete`. Handle [[null|None]] as an expected outcome, and give `max_output_tokens` room for the whole object, because JSON cut off at the limit has nothing to parse.

:::

:::when api=responses,gemini lang=rust

The whole reply is in `response.response`.

:::

:::when api=chat

Parse `content` only when `finish_reason` is `stop`: `length` means the JSON was cut off, and `tool_calls` means the model asked for a tool instead. When the model refuses, `content` is [[null|None]] and `message.refusal` says why. After a `length`, raise `max_completion_tokens` before you send again, since a retry under the same limit can be cut off the same way.

:::

:::when api=messages

Parse the text only when `stop_reason` is `end_turn`: `max_tokens` means the JSON was cut off, and `tool_use` means the model asked for a tool instead. After a `max_tokens`, raise `max_tokens` in the request before you send again, since a retry under the same limit can be cut off the same way.

:::

## Replies that do not match the schema

:::when api=responses,gemini

```ts tab=so-mismatch-responses
import { StructuredOutputError } from '@tokedex/sdk';

const Country = z.object({ capital: z.string(), currency: z.string() });

try {
  await router.responses.parse({ model: '{{models.openai}}', input: 'Describe France.', textFormat: Country });
} catch (error) {
  if (!(error instanceof StructuredOutputError)) throw error;
  console.error(error.message);
}
```

```python tab=so-mismatch-responses
from pydantic import BaseModel, ValidationError


class Country(BaseModel):
    capital: str
    currency: str


try:
    router.responses.parse(model="{{models.openai}}", input="Describe France.", text_format=Country)
except ValidationError as error:
    print(error)
```

```rust tab=so-mismatch-responses
use schemars::JsonSchema;
use serde::Deserialize;
use tokedex::{Error, wire};

#[derive(Deserialize, JsonSchema)]
struct Country {
    capital: String,
    currency: String,
}

let request = wire::ResponsesRequest::new("{{models.openai}}", "Describe France.");
match router.responses().parse::<Country>(request).await {
    Err(Error::StructuredOutput(error)) => eprintln!("{error}"),
    other => println!("{}", other?.response.status),
}
```

:::

:::when api=responses,gemini

If the reply is invalid JSON or fails schema validation, the call raises [[StructuredOutputError|ValidationError|Error::StructuredOutput]] without sending another request. Provider and network failures still follow the Router's [retry and fallback policy](/sdk/errors-and-retries#retries-and-provider-fallback). If you retry a validation failure yourself, cap the attempts because each can incur another charge.

:::

:::when api=chat,messages

The check in the opening sample fails on invalid JSON at [[JSON.parse|model_validate_json|serde_json::from_str]] and on a schema mismatch at [[Country.parse|model_validate_json|serde_json::from_str]]. Your check runs after the Router returns the reply, so validation failures do not trigger another request. The Router's [retry and fallback policy](/sdk/errors-and-retries#retries-and-provider-fallback) applies to provider and network failures before you receive the reply. If you retry a validation failure yourself, cap the attempts because each can incur another charge.

:::

## Hosts that may ignore the schema

Some hosts accept a schema but answer in plain text. The catalogue records what is known about each one: it honours the schema, it ignores it, or there is no evidence either way. Under `strict`, the Router sends the schema only to a host known to honour it. If no such host serves the model, the request is refused before any call.

Under `best_effort`, the [default policy](/sdk/translation#default-policy), the Router picks a host that honours the schema when it can. It uses another host only when none that honours the schema can take the request at all, for example because you have no key for them or you named a provider. It never falls back to one after a host that honours the schema returns an error. When it does use one, the fidelity report lists `provider.degradation.output.json_schema_unhonoured`. Check the report, or validate the reply as shown above, before you trust a reply's shape. To have the request refused instead, [set the policy](/sdk/translation#set-the-policy) to `strict`. A host that rejects schemas outright never receives one under either policy.

## Use a model from another provider

:::when api=responses,gemini

```ts tab=so-provider-responses
const Country = z.object({ capital: z.string(), currency: z.string() });

const response = await router.responses.parse({
  model: '{{models.anthropic}}',
  input: 'What is the capital of France, and its currency code?',
  textFormat: Country,
});
```

```python tab=so-provider-responses
from pydantic import BaseModel


class Country(BaseModel):
    capital: str
    currency: str


response = router.responses.parse(
    model="{{models.anthropic}}",
    input="What is the capital of France, and its currency code?",
    text_format=Country,
)
```

```rust tab=so-provider-responses
use schemars::JsonSchema;
use serde::Deserialize;
use tokedex::wire;

#[derive(Deserialize, JsonSchema)]
struct Country {
    capital: String,
    currency: String,
}

let request = wire::ResponsesRequest::new(
    "{{models.anthropic}}",
    "What is the capital of France, and its currency code?",
);
let response = router.responses().parse::<Country>(request).await?;
```

Change the model ID and nothing else. The Router asks Anthropic for JSON that matches the schema in Anthropic's own terms, and [[parse|parse|parse()]] checks the answer as before.

A [custom model](/sdk/custom-models) works with [[parse|parse|parse()]] only when you declare it with the OpenAI Responses protocol. Through a gateway, [[parse|parse|parse()]] works the same: the gateway receives an ordinary Responses request, and the SDK checks the reply. See [Run through a gateway](/sdk/gateway).

:::

:::when api=chat,messages

Change `model` in the opening sample to [[api responses=`{{models.anthropic}}` | chat=`{{models.anthropic}}` | messages=`{{models.google}}` | gemini=`{{models.anthropic}}`]] and nothing else. The Router passes your schema to [[api responses=Anthropic | chat=Anthropic | messages=Google | gemini=Anthropic]] in that provider's own structured-output field, and your check runs as before.

:::

Next: [Generate text](/sdk/generate-text).
