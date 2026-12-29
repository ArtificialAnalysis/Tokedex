---
title: API reference
description: Look up the gateway's endpoints for each client API, where your API key goes, the headers the gateway reads and returns, and what it does with each request field.
apis: [responses, chat, messages, gemini]
---

# API reference

Look up what the gateway serves on [[api-name]]: its endpoints, where your API key goes, the headers it reads and returns, and what it does with each request field.

:::when api=responses

| Method and path | Does |
| --- | --- |
| `POST /v1/responses` | Creates a response |

With `"stream": true`, the reply is server-sent events, each an `event:` line naming the type and a `data:` line, from `response.created` to `response.completed`, `response.incomplete` or `response.failed`, with no `[DONE]` line. Retrieving, deleting or cancelling a stored response, listing its input items, counting input tokens and compacting return `404`.

:::

:::when api=chat

| Method and path | Does |
| --- | --- |
| `POST /v1/chat/completions` | Creates a completion |

With `"stream": true`, the reply is `data:` lines, each a `chat.completion.chunk`, ending with `data: [DONE]`. The stored-completion endpoints, such as `GET /v1/chat/completions/{completion_id}`, return `404`.

:::

:::when api=messages

| Method and path | Does |
| --- | --- |
| `POST /v1/messages` | Creates a message |
| `POST /v1/messages/count_tokens` | Counts the input tokens of the same body and headers without generating, and returns `{"input_tokens": <count>}`. It takes a request from the key's rate limit and spends no budget |

With `"stream": true`, the reply is server-sent events, each an `event:` line naming the type and a `data:` line, from `message_start` to `message_stop`. `/v1/messages/batches` returns `404`.

:::

:::when api=gemini

| Method and path | Does |
| --- | --- |
| `POST /v1/models/{model}:generateContent` | Generates a response from the model the path names |
| `POST /v1/models/{model}:streamGenerateContent?alt=sse` | Streams it as `data:` lines, each a `GenerateContentResponse` |
| `POST /v1/models/{model}:countTokens` | Counts the input tokens of `{"contents": […]}`, or of a whole `{"generateContentRequest": {…}}`, without generating, and returns `{"totalTokens": <count>}`. It takes a request from the key's rate limit and spends no budget |
| `GET /v1/models`, `GET /v1/models/{model}` with `x-goog-api-key` | Lists the Gemini models your key can call, or one of them, as Gemini API `Model`s, all on one page. Without that header, `GET /v1/models` is the OpenAI-format list every API shares |
| `POST /upload/v1beta/files` with `x-goog-api-key` | Starts a resumable upload, as the SDK's `files.upload()` does, and answers with the gateway's own upload URL for the bytes. It is the one `v1beta` path served, because the SDK always uploads there |
| `GET /v1/files`, `GET /v1/files/{file}`, `DELETE /v1/files/{file}` with `x-goog-api-key` | Lists, reads or deletes the files your key uploaded, as Gemini API `File`s. Another key's file returns `404`. Without that header, `/v1/files` is not served |

The paths take no other query string: a `key` parameter, or a stream request without `alt=sse`, returns `404`, as do other model methods such as `:embedContent`, in Google's envelope. In the Google Gen AI SDK, set the base URL to the gateway's address and the API version to `v1`. The gateway serves Gemini only under Google's stable `v1`: a `/v1beta` path, which the SDK uses by default, returns `404` in Google's envelope with a message naming that setting. Context caches, embeddings and batches are not served.

An upload goes to Google under the gateway's own Google key, in the SDK's own chunks, each no larger than the gateway's request limit. Google keeps a file for 48 hours; each key's files count against limits the operator sets with `TOKEDEX_FILES_MAX_FILES_PER_KEY` and `TOKEDEX_FILES_MAX_BYTES_PER_KEY`, and an upload past them returns `413`. Every Files call takes a request from the key's rate limit and spends no budget. A prompt may name in `fileData.fileUri` only a file your key uploaded through the gateway: any other URI on Google's API host returns `403`, and such a prompt is served only by a model on that Google key.

The gateway ties files and unfinished uploads to the Google API key that opened them. After changing that key, upload again even if both keys belong to the same Google Cloud project. If the original key is restored, its unexpired files and uploads become available again.

Use the exact model ID from discovery in `{model}`, such as `{{models.google}}`. The slash may be literal, as Google's SDK sends it, or encoded once as uppercase `%2F`, as the Tokedex SDK sends it. The same rule applies to model lookups. The gateway decodes once and matches the ID exactly, including case, without inferring a maker. Double or mixed encoding, empty or extra segments, and dot segments are rejected. Custom model IDs added to the gateway remain addressable.

:::

You need: an API key (`tokedex_ik_…`), with [[api responses=`TOKEDEX_BASE_URL` | chat=`TOKEDEX_BASE_URL` | messages=`TOKEDEX_URL` | gemini=`TOKEDEX_URL`]] and `TOKEDEX_API_KEY` set as in [Connect your app](/gateway/connect-your-app#values-to-change). A request that reaches a model calls a provider and can incur charges.

## Choose an API

Use the API your client or agent already speaks: OpenAI Responses, OpenAI Chat Completions and Anthropic Messages each reach most models of every connected provider, so a new provider never needs a new API. Gemini GenerateContent serves Google's Gemini and Gemma models. Only OpenAI Responses keeps a conversation for you to continue with `previous_response_id`, and only Anthropic Messages and Gemini GenerateContent count input tokens.

## Shared endpoints

| Method and path | Does | Key |
| --- | --- | --- |
| `GET /v1/models` | Lists the model IDs your key can call, once for each client API that serves them; see [Find a model](/gateway/models) | `Authorization: Bearer` or `x-api-key` |
| `GET /v1/limits` | Returns every budget and rate limit that reaches your key; see [Budget refusals](/gateway/errors-and-limits#budget-refusals) | `Authorization: Bearer` or `x-api-key` |
| `POST /v1/keys/report-compromised` | Revokes a leaked API key or admin key, sent as `{"token": "<key>"}`. It answers `202` to every well-formed report, so the reply never says whether the key was live | None |
| `GET /healthz`, `GET /readyz`, `GET /version` | Say that the gateway is running, whether it is ready, and the environment and commit it was deployed with. `/readyz` answers `503` while a store it needs does not answer | None |
| `GET /control/v1/release` | Says which Tokedex release the gateway runs (`X.Y.Z`, or `source` for any other build), which catalogue it serves, whether that is the release's own catalogue, and in `update` whether a newer release is out. While one is, every control-plane reply to a signed-in caller carries a `Tokedex-Update` header naming it, and model requests never do. `tdx doctor` and the dashboard's Help show it | An access token, an admin key or a dashboard sign-in |
| `GET /api/hello` | Answers `200` with no body; Claude Code checks it before its first request | None |
| `POST /v1/batches`, `GET /v1/batches/{id}`, `POST /v1/batches/{id}/cancel`, `GET /v1/batches/{id}/results` | Batch jobs, which only a gateway started from a configuration file runs, with one of that file's virtual keys or its master key. On any other gateway an API key gets `403`. See [Batch jobs](/sdk/batch) in the SDK docs | `Authorization: Bearer` |

A gateway started from a configuration file takes that file's virtual keys and master key on every path that takes a key, and has no admin keys, key states, budgets, rate limits, `/v1/limits` or `report-compromised`. The rest of this page describes a gateway started without one.

## Authentication

:::when api=responses,chat

Send your API key as `Authorization: Bearer`. These paths do not read `x-api-key`, so a key sent only there gets `401`.

:::

:::when api=responses

```bash
curl -sS "$TOKEDEX_BASE_URL/responses" \
  -H "Authorization: Bearer $TOKEDEX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "{{models.openai}}",
    "input": [{ "role": "user", "content": "Reply with exactly the word \"hello\"." }]
  }'
```

:::

:::when api=chat

```bash
curl -sS "$TOKEDEX_BASE_URL/chat/completions" \
  -H "Authorization: Bearer $TOKEDEX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "{{models.openai}}",
    "messages": [{ "role": "user", "content": "Reply with exactly the word \"hello\"." }]
  }'
```

:::

:::when api=responses,chat

Sent without the header, the same request gets `401`:

```json
{"error":{"code":"invalid_api_key","message":"authentication failed","type":"invalid_request_error"}}
```

:::

:::when api=messages

Send your API key in `x-api-key`, as the Anthropic SDK does, or as `Authorization: Bearer`. If you send both, they must hold the same key, or the request gets `401`.

```bash
curl -sS "$TOKEDEX_URL/v1/messages" \
  -H "x-api-key: $TOKEDEX_API_KEY" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "{{models.openai}}",
    "messages": [{ "role": "user", "content": "Reply with exactly the word \"hello\"." }]
  }'
```

Sent without a key, the same request gets `401`:

```json
{"type":"error","error":{"code":"invalid_api_key","type":"authentication_error","message":"authentication failed"}}
```

:::

:::when api=gemini

Send your API key in `x-goog-api-key`, as the Google Gen AI SDK does, and no `Authorization` header: a request that carries both gets `401`.

```bash
curl -sS "$TOKEDEX_URL/v1/models/{{models.google}}:generateContent" \
  -H "x-goog-api-key: $TOKEDEX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "contents": [{ "role": "user", "parts": [{ "text": "Reply with exactly the word \"hello\"." }] }]
  }'
```

Sent without the header, the same request gets `401`:

```json
{"error":{"code":401,"status":"UNAUTHENTICATED","message":"authentication failed"}}
```

:::

The gateway checks the key before it reads the body. A missing, unknown or revoked key gets `401` `invalid_api_key`, and so do the master key and admin keys, which do not call models: [create an API key](/gateway/api-keys). A disabled, expired or suspended key gets `403` with its own code. The gateway calls providers with its own provider credentials and never forwards your key.

## Request headers

| Header | Does |
| --- | --- |
| `x-tokedex-fidelity-policy` | `strict` refuses unsupported fields with `422`; `best_effort` drops or approximates them where the model allows and reports changes in `x-tokedex-fidelity-v1`. Leave the header out or empty to use `best_effort`. The gateway still refuses unapproved changes. Any other value returns `400`. See [Check feature support](/gateway/models#check-feature-support) |
| `x-tokedex-provider` | Comma-separated provider IDs allowed to serve the request; `422` `provider_not_served` when none of them can. See [Choose a provider](/gateway/models#choose-a-provider) |
| `x-tokedex-provider-order` | Comma-separated provider IDs the request tries first, in that order; the model's other providers follow. A blank or malformed value, or an ID that names no provider, returns `400`. See [Prefer providers](/gateway/models#prefer-providers) |
| `x-tokedex-trajectory-id`, `x-tokedex-tags`, `x-tokedex-project-name`, `x-tokedex-trace-text`, `x-tokedex-trace` | Group, label and record the request; see [Make a request easy to find](/gateway/errors-and-limits#make-a-request-easy-to-find) |
| `x-request-id` | Ignored: the gateway makes each request's ID itself |

:::when api=messages

Anthropic Messages also reads these:

| Header | Does |
| --- | --- |
| `anthropic-version` | Optional. `2023-06-01` is the only value accepted; another returns `400` |
| `anthropic-beta` | Up to 16 comma-separated values of up to 64 characters each, or `400`. Forwarded to providers that serve Anthropic Messages (such as Anthropic, Amazon Bedrock or Google Vertex AI); a provider that rejects a value is skipped, or returns `422` if pinned. Other providers drop them under `best_effort` (reported in `x-tokedex-fidelity-v1`) or return `422` under `strict` |

:::

## Response headers

Each deployment must handle the original request, including on fallback. For example, if one provider can omit your reasoning effort under `best_effort`, that permission applies only to that provider. Check `x-tokedex-deployment` and `x-tokedex-fidelity-v1` together to see who served the request and which changes they made.

| Header | Sent on | Holds |
| --- | --- | --- |
| `x-request-id`, `request-id`, `x-tokedex-request-id` | Every response except from `report-compromised`, errors included | The request's ID, the same in all three |
| `x-tokedex-provider`, `x-tokedex-model` | Success | The provider that answered, after any fallback, and its name for the model |
| `x-tokedex-deployment`, `x-tokedex-strategy` | Most successes | The deployment that served and the routing strategy that chose it |
| `x-tokedex-fidelity-policy` | Success | The fidelity policy the gateway applied |
| `x-tokedex-fidelity-v1` | Success, when you asked for `best_effort` or the gateway changed the request | A JSON report of what it dropped or approximated |
| `x-tokedex-trust` | Success from a model on [your own model server](/gateway/custom-models) | `unreviewed` |
| `x-tokedex-ratelimit-limit`, `x-tokedex-ratelimit-remaining`, `x-tokedex-ratelimit-reset-ms` | Success, when the key has a rate limit | The key's requests-a-minute limit, remaining requests, and milliseconds until the limit is full again on the replica that answered |
| `x-tokedex-budget-remaining-usd` and the other `x-tokedex-budget-*` headers | Success, when a budget applies | The tightest of the key's and its holder's own budgets; see [Budgets](/gateway/budgets#when-a-budget-is-used-up) |
| `retry-after`, `retry-after-ms` | `429` | The wait in seconds and in milliseconds. A provider's `429` carries `retry-after` only when the provider sent one |
| `x-should-retry` | `402`, and `403` `price_unavailable` | `false`, so the OpenAI and Anthropic SDKs do not retry it |

:::when api=messages

A `count_tokens` response returns `input_tokens` in the body. The headers carry the request ID and `x-tokedex-fidelity-policy`. Look for `x-tokedex-token-count: estimated` when the gateway estimated the count.

:::

:::when api=gemini

A `countTokens` response returns `totalTokens` in the body. The headers carry the request ID and `x-tokedex-fidelity-policy`. Look for `x-tokedex-token-count: estimated` when the gateway estimated the count.

:::

:::when api=messages,gemini

Read `x-tokedex-fidelity-v1` on the count just as you would on a generation. Under the default `best_effort` policy, an empty `degradations` list confirms that the route reported no changes. Under `strict`, if no route can honor the requested controls, the gateway returns `422` before sending the request to a provider.

For example, if the route keeps high effort but drops a 1,024-token budget, the change in `degradations` includes this `reasoning` object.

```json
{
  "requested": { "mode": "manual", "effort": "high", "budgetTokens": 1024 },
  "effective": { "mode": "adaptive", "effort": "high" }
}
```

For an estimate, the report describes what the selected route accepted. A later generation can use a different route. Check its report too.

:::

## Request fields

The gateway sends the request to the model that serves it, translated where that provider's API differs. A field the model cannot take gets `422` `unsupported`, naming the field, or, where the fidelity policy allows, is dropped or approximated and reported in `x-tokedex-fidelity-v1`. Where a table below says a value returns `400`, the gateway refuses it itself with `invalid_request`, usually naming the field.

:::when api=responses,chat,messages

`model` is required. It names a model your key can call on [[api-name]]: a provider's model such as [[api responses=`{{models.openai}}` | chat=`{{models.openai}}` | messages=`{{models.openai}}` | gemini=`{{models.google}}`]], a [router](/gateway/router), or a model from [your own model server](/gateway/custom-models), which only a key that names it can call. The reply's `model` is the ID you sent.

:::

:::when api=gemini

The path names the model: one your key can call, as the Google SDK's `models.list()` shows, and `GET /v1/models` with `Authorization: Bearer` lists for `google.generate-content`.

:::

An ID this API does not serve returns `404` `model_not_found`, and one your key may not call returns `403` `permission_denied`; [Find a model](/gateway/models#missing-or-refused-models) says why each happens. A `task_type` field is accepted only as `"general"`, which changes nothing; another value returns `400`.

The body must be JSON, or it gets `400` `invalid_json`, and at most 12,000,000 bytes, inline files and images counted after base64 encoding, or it gets `413` `request_too_large`. The operator changes the limit with `TOKEDEX_MAX_REQUEST_BYTES`, and a [reverse proxy](/gateway/https#proxy-settings) in front needs one at least as large.

:::when api=responses

| Field | What the gateway does |
| --- | --- |
| `input` | A string or an array of input items |
| `stream` | `true` streams the response |
| `stream_options` | Takes `include_obfuscation` and `include_usage`; another key returns `400` |
| `store` | Left out or `true`, the gateway keeps the response for 24 hours by default, so `previous_response_id` can continue it. `false` keeps nothing |
| `previous_response_id` | Continues a response the gateway kept. Send the same API key and model ID: an ID that is missing, expired or another key's returns `404` `previous_response_not_found`, as does one kept before the gateway's model configuration changed or, on a gateway without Postgres or Redis, before it restarted. A model that cannot continue a response returns `400` `previous_response_unsupported` |
| `background` | `true` returns `400`; `false` and `null` ask for nothing |
| `text` | Its `format` is `text`, `json_object`, `json_schema` with `name` and `schema` and optionally `description` and `strict`, `grammar` with `syntax` (`lark` or `regex`) and `definition`, or `python`; another key returns `400` |
| `top_logprobs` | A number asks for log probabilities; `null` asks for none; another value returns `400` |
| `tools` with `web_search` or `web_search_preview` | `strict` requires native support for the requested [search settings](/gateway/models#check-web-search-support). For `web_search`, omitted `external_web_access` and `true` both request live search. Under `best_effort`, the gateway can translate automatic search and may use live search for a cached `web_search` request |
| The other fields of the OpenAI Responses API, such as `instructions`, `tool_choice`, `reasoning`, `include` and `max_output_tokens` | Sent to the model |
| A field the gateway doesn't know, at any level | Sent unchanged to a model on a provider's Responses API. For another model, one in an `input` item is left out and reported under `best_effort`, or returns `422` under `strict`; one anywhere else returns `422`, naming the field. `null` is accepted |

**After a signed web search**, repeat the same `tools` with `previous_response_id`. For manual replay, send the original input and all output items in order, including the opaque search IDs and signed reasoning. Keep the same API key, provider and model. A changed tool list or missing search state can return `422`. To continue without search, omit `previous_response_id` and start a new conversation with the visible answer and source URLs as text.

A field of the wrong type, such as a string in `temperature`, returns `400`, except a `stream`, `tools` or `instructions` of the wrong type, which the gateway ignores. The operator sets how long responses are kept with `TOKEDEX_CONTINUATION_TTL_SECONDS`.

:::

:::when api=chat

| Field | What the gateway does |
| --- | --- |
| `messages` | Required, with at least one message. Roles are `system`, `developer`, `user`, `assistant` and `tool`, and `developer` is read as `system`; another role returns `400` |
| User message `content` | A string, or `text`, `image_url`, `file` and `input_audio` parts; another part type returns `400` |
| `stream` | `true` streams the completion |
| `stream_options` | Takes only `include_usage`, a boolean; another key returns `400` |
| `max_completion_tokens`, `max_tokens` | When you send both, `max_completion_tokens` applies |
| `temperature`, `top_p`, `seed`, `logprobs`, `parallel_tool_calls` | Sent to the model |
| `top_logprobs` | Sent to the model with `logprobs: true`; without it, dropped |
| `stop` | A string or an array of strings; anything else returns `400`. The Router applies it itself for some models, including most that reason ([Stop sequences the Router applies](/sdk/translation#stop-sequences-the-router-applies)) |
| `tools` | `function` and `custom` tools; another type returns `400`. Send `x-tokedex-fidelity-policy: best_effort` to use a `custom` tool with a model that only has functions: it gets a function with one string, and you get a custom call back. A grammar `format` is then described to the model, not enforced. Some models refuse it, and a router skips them for one that takes it |
| `web_search_options` | Send `{}` at the top level for [web search](/gateway/models#check-web-search-support) with `best_effort` and automatic tool selection. Translation requires the default search settings |
| `tool_choice` | `auto`, `none`, `required`, or one named function or custom tool; another form returns `400` |
| `response_format` | `text`, `json_object`, or `json_schema` with a `json_schema.schema`; another type returns `400` |
| `reasoning_effort` | `none`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`; another value returns `400` |
| A field the gateway doesn't know in a message, content part or tool call | Left out and reported under `best_effort`; `422` under `strict`. `null` is accepted |
| A field the gateway doesn't know in `tools`, `tool_choice` or `response_format` | Returns `400`, naming the field. `null` is accepted |
| Any other field, such as `n`, `user`, `store`, `metadata`, `presence_penalty`, `frequency_penalty`, `logit_bias` or `service_tier` | Returns `400`, naming the fields. The field's own default, such as `n: 1`, `frequency_penalty: 0`, `service_tier: "auto"` or `null`, asks for nothing and is ignored |

The gateway ignores a value of the wrong type in `temperature`, `top_p`, `seed`, `max_completion_tokens`, `max_tokens`, `logprobs`, `top_logprobs` and `parallel_tool_calls`. It also ignores `target_provider`, and the `snippy` object with `enabled: false` that Copilot sends.

:::

:::when api=messages

| Field | What the gateway does |
| --- | --- |
| `messages` | Required, with at least one message. Roles are `user`, `assistant` and `system`; another role returns `400` |
| `max_tokens` | Optional. Left out, an Anthropic model gets its maximum output |
| `stream` | `true` streams the message; a value that is not a boolean returns `400` |
| `temperature`, `top_p` | Numbers; anything else returns `400` |
| `stop_sequences` | An array of strings; anything else returns `400`. The Router applies it itself for some models, including most that reason ([Stop sequences the Router applies](/sdk/translation#stop-sequences-the-router-applies)) |
| `tools` | Client tools (`name`, `input_schema`, `description`, `strict`, `cache_control`, `defer_loading`, `eager_input_streaming`). Other providers drop `defer_loading` under `best_effort` (or return `422` under `strict`) and return `422` for `eager_input_streaming`. [Supported web search versions](/gateway/models#check-web-search-support) require `best_effort` on a compatible model and return `422` under `strict`. Other `type` values return `400` |
| `system`, `tool_choice`, `thinking`, `output_config`, `metadata`, `context_management` | Sent to the model. A key inside them that the gateway does not know returns `400` |
| Any other field, such as `top_k` or `service_tier` | Sent unchanged to a model the gateway reaches over Anthropic's own API. Another model returns `400`, unless the value asks for nothing, such as `top_k: null` or `service_tier: "auto"` |

The gateway keeps your `output_config.format.schema` unchanged when it translates Messages to Chat Completions or Responses. It requests `strict: true` when your schema fits: every object is closed and requires every property, and each keyword is one the provider takes. For example, `oneOf`, `uniqueItems` and the `uri` format do not fit. For a schema with optional fields, it uses the provider's documented way to enforce them when available.

Under `strict`, the gateway skips providers that cannot guarantee the schema. If none remain, you get `422`. Choose a provider that supports optional fields, or set `additionalProperties` to `false` and list every property in `required` on each object if your application allows it.

Under the default `best_effort` policy, the gateway can send the unchanged schema without the flag where the catalogue allows it. If `x-tokedex-fidelity-v1` reports `provider.degradation.output.json_schema_unhonoured`, validate the reply before using it.

**After a signed web search**, send the assistant's entire `content` array in order. Keep `thinking`, `server_tool_use` and `web_search_tool_result` together with their original signatures and IDs. Use the same API key, provider, model and tools.

If you supply native history from outside the gateway, pin the original provider with `x-tokedex-provider`. If several deployments could still receive the history, including through fallback, the gateway returns `422` before sending it. For MiniMax, replay the gateway’s output. Raw MiniMax signatures lack the gateway’s provider marker and cannot identify their origin.

The provider can reject a changed prefix with `400`, even if the answer text matches. To recover, start a new conversation with the answer and source URLs as text.

:::

:::when api=gemini

| Field | What the gateway does |
| --- | --- |
| `contents` | The conversation, with roles `user` and `model` |
| `systemInstruction` | `{"parts": […]}` with text parts only, plus an optional `role`, which is ignored; another part type returns `400` |
| Parts | `text`, `inlineData` and `fileData`, the last two with an optional `mediaResolution` and, on a video, `videoMetadata`. A `model` turn may also hold the `executableCode`, `codeExecutionResult`, `toolCall` and `toolResponse` Parts a built-in tool returned, which go back to Gemini as they came |
| `generationConfig` | Takes `temperature`, `topP`, `topK`, `seed`, `presencePenalty`, `frequencyPenalty`, `maxOutputTokens`, `stopSequences`, `candidateCount`, `thinkingConfig`, `responseLogprobs`, `logprobs`, `mediaResolution` and `enableEnhancedCivicAnswers`, all sent to Gemini as given. `logprobs` without `responseLogprobs: true`, or another key, returns `400`. `presencePenalty`, `frequencyPenalty` and `responseLogprobs: true` return `422` before Gemini is called on a model that refuses them, which every Gemini and Gemma model in the catalogue does; the error names the fields to remove |
| Structured output | `responseMimeType` with `responseJsonSchema` or `responseSchema`, sent as given, so `text/x.enum` works too. A schema without `responseMimeType`, or both schemas, returns `400` |
| `responseModalities` | `["TEXT"]` only: the gateway returns text, so another modality returns `400` |
| `safetySettings` | Sent to Gemini as given, each with `category` and `threshold` |
| `tools` | `functionDeclarations`, and Google's built-in tools `googleSearch` (with an optional `timeRangeFilter`), `urlContext`, `codeExecution` and `googleMaps` (with an optional `enableWidget`), each sent to Gemini as given, after the functions. A model not granted a built-in tool returns `422`; another built-in tool, or a field Gemini refuses such as `excludeDomains`, returns `400`. Gemini's grounding, URL-context and code-execution results come back as Gemini returns them |
| `toolConfig` | `functionCallingConfig` with `mode` `AUTO`, `NONE` or `ANY`, and with `ANY` any number of `allowedFunctionNames`; `VALIDATED`, or names with another mode, returns `400`. With a built-in tool, also `retrievalConfig`, the location Maps and Search ground on, and `includeServerSideToolInvocations`, which Gemini needs before it takes built-in tools beside functions |
| `model`, `stream` | Return `400`: the path names the model and whether to stream |
| Any other field, such as `cachedContent` or `serviceTier` | Returns `400` |

:::

## Errors

:::when api=responses

Errors use OpenAI's envelope, `{"error": {"code", "message", "type"}}`. Inside a stream, an error is an `event: error` whose data holds `code`, `message` and `param`.

:::

:::when api=chat

Errors use OpenAI's envelope, `{"error": {"code", "message", "type"}}`. Inside a stream, an error is a `data: {"error": {…}}` line followed by `data: [DONE]`.

:::

:::when api=messages

Errors use Anthropic's envelope, `{"type": "error", "error": {"code", "type", "message"}}`, with the gateway's code in `error.code`. Inside a stream, an error is an `event: error` with the same body.

:::

:::when api=gemini

Errors use Google's envelope, `{"error": {"code", "status", "message"}}`, where `code` is the HTTP status. A refusal for the key's state or one of its limits adds a `details` entry of type `google.rpc.ErrorInfo`, whose `reason` is the gateway's code in capitals, such as `RATE_LIMITED`. Other refusals carry none of the gateway codes this page names: read the HTTP status and `error.status`. Inside a stream, an error is a `data:` line with the same body.

:::

:::when api=responses,chat,gemini

If Claude ends a turn with `schema_enforcement_failed`, discard the whole turn. The provider bills it. Under both policies, a completed or interrupted tool call for you to run causes a `422` error or ends the stream with an error. Without a call, you receive the text as an incomplete reply. Buffered replies include the `x-tokedex-fidelity-v1` response header.

:::

:::when api=responses

Look for `schema_enforcement_failed` in `x-tokedex-fidelity-v1` on the reply or the `response.incomplete` event. Codex shows only `max_output_tokens`. With `store: true`, `previous_response_id` replays your input and omits the failed output.

:::

:::when api=chat

The reply ends with `length`. Look for `schema_enforcement_failed` in `x-tokedex-fidelity-v1` beside `choices` or on the final chunk with empty `choices`.

:::

:::when api=gemini

The candidate with `finishReason: "MAX_TOKENS"` names `schema_enforcement_failed` in `finishMessage`. Google's TypeScript SDK 2.21.0 drops `finishMessage`.

:::

:::when api=messages

If a Claude model's output never matches a strict tool or a JSON schema in your request, the reply succeeds with `stop_reason: "schema_enforcement_failed"`. Discard the whole turn, including tool calls. [Replies that never match your schema](/sdk/translation#replies-that-never-match-your-schema) explains why.

:::

A path the gateway does not serve gets `404` before your key is checked: the OpenAI envelope with code `not_found` on a `POST`, and a plain-text body on other methods. An error before the first streamed event returns its own status and a JSON body. [Errors, limits and request IDs](/gateway/errors-and-limits) lists the codes and says which to retry.

## Recommendations

- **Send `x-tokedex-fidelity-policy: strict` when your code depends on a field,** such as structured output it parses, so a model that cannot honour it fails with `422` instead of dropping it.
- **Check each model ID in `GET /v1/models` with your app's key before you deploy,** since an ID can be served on one API and not another, and listing sends nothing to a provider.
- **Log [[api responses=`x-request-id` | chat=`x-request-id` | messages=`request-id` | gemini=`x-request-id`]] with your own errors,** since every response carries it, errors included, and **Observability** finds the request by it.

:::when api=responses

- **Send `store: false` when your client keeps its own history or makes a one-off request.** To continue a turn with client-managed history, send the earlier inputs and response `output` items in `input`. Kept responses count against your key's storage, and once it is full the gateway refuses requests that would keep one with `503` `continuation_capacity`.

:::

:::when api=messages

- **Count a large prompt with `count_tokens` and compare it with the model's `context_window` before you send it,** since a count generates nothing and spends no budget.

:::

:::when api=gemini

- **Count a large prompt with `countTokens` and compare it with the model's `inputTokenLimit` before you send it,** since a count generates nothing and spends no budget.

:::

Next: [Connect your app](/gateway/connect-your-app), [Find a model](/gateway/models) or [Errors, limits and request IDs](/gateway/errors-and-limits).
