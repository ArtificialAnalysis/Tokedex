# Changelog

This changelog tracks notable changes to the Tokedex Rust SDK. It follows
[Keep a Changelog](https://keepachangelog.com/).

## [Unreleased]

- Under best effort, a conversation reaches a provider without the parts of it
  that the provider's API has no place for. Before, one such part refused the
  whole request. Every text is kept, and the fidelity report says so once, with
  `provider.degradation.<family>.conversation_detail_omitted` at `$.input` and
  the kinds of place in `relatedPaths`. Strict still refuses each at its place.
  - A refusal, a past web search, and a past tool call or result the API can't
    be sent become ordinary text. A cited page's address follows the text that
    cited it.
  - The program that made a tool call, a PDF's page resolution, a token's
    probabilities, another provider's own item or signature, and reasoning
    inside a message are left out.
  - On Converse, a tool's image is named in the result instead.
  - This is decided for each provider of a model. An earlier web search or
    custom tool call no longer keeps a turn that doesn't ask for the tool from
    the providers that can't take it back, first or as a fallback.
  - After a failure, a turn can now move to a provider that loses less than the
    first one did, and to one that sends a later instruction as the user's
    text.

- **Breaking:** `cohere()` refuses an image for a model the catalogue lists as
  text only before it asks Cohere, as the other provider clients do. For a
  model the catalogue doesn't list, set `CohereOptions::input_modalities`.

- **Breaking:** Reasoning written inside an assistant message is refused on
  OpenAI's and xAI's Responses APIs under strict, and left out under best
  effort. Both APIs reject it. Reasoning as an item of its own is unchanged.

- A reasoning item with an id the SDK made up itself is sent to a Responses
  provider without that id, which the provider would not find.

- A setting whose value is null asks for nothing, on every provider API. It is
  sent as null to OpenAI's and xAI's Responses APIs and to Messages, and left
  out elsewhere. A null prompt cache mode or lifetime is always left out.
  Before, some were refused.

- The parts Gemini's own tools add to an answer (the code it ran, what that
  printed, and each server-side tool call and its response) reach a Gemini
  caller, buffered and streamed. They can be sent back, also to a Group that
  doesn't offer the tool. Before, they failed the answer. A streamed Gemini answer now also gives a Gemini caller its images
  and files.

- Claude's other server tools and MCP, which a caller turns on with raw fields,
  can be used from the Anthropic client without the Router, buffered and
  streamed, and their calls and results are sent back unchanged. Before, their
  answers failed.

- An answer sent back as history gives the same next request whether it was
  streamed or not. Claude's own search call and result, xAI's items and
  Cohere's tool plan are kept in both.

- Smaller requests that are now served on a provider client used without the
  Router: `reasoning.includeThoughts` on its own for Gemini,
  `reasoning.effort: "none"` for Cohere, audio for OpenAI's Chat Completions
  API, raw fields on `reasoning`, custom tools and tool calls for Responses
  providers, and a prompt cache hint on a Chat host nobody reviewed, which is
  left out with `provider.degradation.openai.prompt_cache_hint_omitted`.

- A conversation that another provider signed, such as Gemini's or Claude's, can
  now continue on OpenAI's own Responses models under best effort. The foreign
  signature or signed reasoning is left out, and the fidelity report says so
  with `provider.degradation.openai.foreign_reasoning_state_dropped`. Before,
  it was refused. Strict still refuses it before any provider call.

- The Anthropic client used without the Router sends Claude's `web_search` tool,
  with its `userLocation` and the `max_uses`, `allowed_domains`,
  `blocked_domains` and `cache_control` in its `extensions["anthropic.messages"]`.
  Before, it refused the tool. Each search comes back as a `web_search_call` and
  each citation as a `provider_citation`, buffered and streamed, and both are
  sent back to Claude unchanged on the next turn. As in the TypeScript SDK,
  strict refuses web search as the forced tool.

- Output the request did not ask for, such as code a provider ran on its own, a
  picture or audio, is an invalid provider response when the client API has no
  place for it. A stream fails the same way.
  Before, a Chat Completions or Messages caller got a `FidelityError`, which
  reads as a mistake in the request.

- **Breaking:** Embedded mode handles a field it has no name for by where it
  is, as in the TypeScript SDK:
  - In a setting, such as a tool, `text` or `reasoning`, the field is refused
    by name. A Chat Completions caller gets this error on every provider, and a
    Responses caller on every provider API but Responses.
  - In a message, tool call or tool result, best effort sends the conversation
    without the field and reports
    `provider.degradation.<family>.unknown_field_omitted` with the places it
    was in. Strict refuses.
  - A Responses provider is still sent what a Responses caller added, now also
    inside messages, tool calls and their parts. A raw `stream` field that
    contradicts the call no longer overrides how the answer is delivered. Best
    effort leaves it out with `provider.<family>.raw_stream_omitted` on Chat
    Completions and Messages. Strict and every other API refuse it.
  - An unknown field inside an `input_audio` part is an error.

- **Breaking:** Reasoning, signatures and other state that a Chat Completions
  history carries, and that the request to the provider has no field for, are
  now refused on Chat hosts too. The Router's own `reasoning_details` are read
  back, and replayed only to the provider and model that wrote them. A Chat
  host that takes no reasoning text back is sent the answer without it, with a
  `provider.openai.reasoning_echo_omitted` note.

- Conversation items in a Responses request's `instructions` reach Responses
  and Bedrock Converse providers ahead of the input. Before, they were
  refused. They are still refused beside `previous_response_id`,
  `conversation` or `prompt`, which would come between them and the input.

- What a hosted tool, or a replayed call or result of one, holds is sent as the
  caller spelled it. Before, every name inside it was changed to snake case, so
  an MCP tool's schema or a shell command's environment arrived altered. The
  same goes for `outputConfig`, context management edits and raw options sent
  to Messages providers.
  - Replayed shell, MCP, file search, computer, Code Interpreter and patch
    calls, a Code Interpreter container's `file_ids`, and a field a hosted tool
    has no name for, such as `input_image_mask`, are no longer refused.
  - `providerOptions.anthropic.outputConfig` may hold more than `effort`. It
    still can't replace what the request itself sets.

- The `status` of a tool call or result sent back reaches OpenAI and Azure
  when it says the item is unfinished. Every other provider's report notes
  `provider.<family>.item_status_omitted`.

- An answer with something nobody has described is returned instead of failing
  the call, as in the TypeScript SDK. The fidelity report says what was unusual:
  - a stop reason the SDK doesn't know. The provider's own API returns it as
    sent, and another API returns its usual value for a finished reply.
  - a stop reason that says a tool was called, without the call. Chat
    Completions and Messages return their usual value for a finished reply.
  - no token usage, `null` or an empty object. Messages requires counts, so they
    read 0.
  - a stream event the SDK doesn't know, which is left out.
  - a field the SDK doesn't know inside a message, a content part or a tool
    call, which is left out.
  - content no client API has a field for, such as audio in a Chat Completions
    reply.

- **Breaking:** a Messages answer with half its token usage is refused. Before,
  the missing count was read as unknown without a report. A stream can count its
  input as it starts and its output as it ends.

- A streamed Gemini reply holds the images and files the model returned. Before,
  they were left out.

- **Breaking:** Canonical requests are refused when they ask for something the
  provider's API has no field for, on every provider API, as in the TypeScript
  SDK. Before, these were dropped without a report:
  - `providerOptions` for another provider, or under a name no provider reads.
    Flat Chat requests still leave them out, and now report it on Chat hosts
    and Gemini too.
  - image detail `original` on Chat hosts and xAI models not reviewed for it.
  - the `caller` of a replayed tool call or result, where it names a program,
    under strict. OpenAI's and Azure's Responses APIs are now sent it. A call
    the model made itself (`{"type": "direct"}`) is served anywhere.
  - `prompt`, `conversation`, `background`, audio output, reasoning `context`
    and `mode`, and unknown `include` values on xAI.
  - `previousResponseId`, `store: true` and reasoning controls the API lacks,
    on a provider client used without the Router.

- **Breaking:** A provider's encoder checks that it sent every field of a
  canonical request, and refuses what it did not send by name, such as
  `$.tools[0].outputSchema`. Before, these were dropped without a report:
  - a function's `outputSchema`, `allowedCallers` and `deferLoading` outside
    the Responses API, and an answer format the API has no field for.
  - `promptCache.mode`, `ttl` and `extensions` on the OpenAI Chat client, which
    refuses the whole hint.
  - any field the canonical request does not define.

- A raw field in `promptCache.extensions["anthropic.messages"]`, which Messages
  is sent without, is named in the report
  (`provider.anthropic.cache_field_omitted`). Before, it was dropped without one.

- **Breaking:** Raw fields, under a provider's name in `providerOptions.other`
  or in the `extensions` of the API, are sent, or refused by name. Before, those
  on tools were mostly dropped, and so was everything in
  `extensions["openai.chat"]`, which is now refused. On a message, a content
  part, a tool call or a tool result, best effort leaves out a raw field the API
  has no place for and reports it (`unknown_field_omitted`), and strict refuses
  it. A raw field that would replace one already in the body is refused, as is a
  raw `model`. A Group refuses raw tools, tool choices and
  response formats, which it admits by their canonical fields.

- **Breaking:** A provider client used without the Router refuses a request
  that loses something no reviewed rule allows. Before, Gemini turned
  `reasoning.effort: "none"` into the lowest effort, even under strict.

- Under best effort, Gemini is told to make one call at a time when
  `parallelToolCalls` is false. Before, a Gemini client used without the Router
  reported this and didn't send it.

- `serviceTier: "auto"` is accepted on Bedrock's Converse and on Cohere, as it is
  on every other API.

- A failed tool result (`isError`) reaches Cohere as text that starts with
  `Error:`, and the report says so. Before, the failure was dropped.

- A Responses provider client used without the Router takes a tool call that
  another provider signed. Best effort sends the call without the signature and
  reports `provider.openai.tool_call_signature_omitted`. Strict refuses it at
  `$.input[N].providerState`, as both policies did before. A signature on
  anything else the assistant wrote is left out with a
  `provider.openai.text_signature_omitted` note.

- **Breaking:** A provider client used without the Router refuses
  `reasoning.effort: "minimal"` for Claude, whose lowest effort is `low`
  (`provider.fidelity.anthropic.reasoning_effort_raised`). Before, `minimal` was
  sent as it was.

- A single `stop` string reaches Anthropic's Messages API and Gemini as the
  list they require.

- Audio and video reach the Chat hosts that take them from a provider client
  used without the Router. Before, they were refused.

- **Breaking:** On xAI's Responses API, tools and tool choices xAI does not
  serve are refused before the request is sent, as in the TypeScript SDK.
  Before, they were sent:
  - an `allowed_tools` or hosted tool choice.
  - hosted tools such as `code_interpreter` and `local_shell`, on a provider
    client used without the Router. Best effort still sends a plain
    `web_search` whose tool choice is absent or `auto`.
  - two tools with one name. The refusal names the second tool.

- **Breaking:** `FunctionCallOutputItem` has a `created_by` field, and a hosted
  item keeps OpenAI's own spelling inside `action`, `operation`, `caller` and
  the other members whose content the provider or the caller defines. Before,
  names inside them were changed to camelCase, so a Responses client got
  `workingDirectory` where OpenAI sent `working_directory`.

- A Responses reply holds every hosted item with every member OpenAI sent.
  Before, a reply with `tools[].output_schema` or `allowed_callers` failed.

- A Gemini client gets a refusal where Gemini's API has no form for part of the
  answer: a custom tool call, or a function call that names a program or a
  namespace. Before, these were dropped without a report.

- **Breaking:** On Anthropic's Messages API, two function tools with one name are
  refused before the request is sent, as in the TypeScript SDK. Before, both
  were sent. The refusal names the second tool, and now does so for a function
  and a custom tool with one name too.

- **Breaking:** A tool that takes a custom tool's name is refused by its position,
  such as `$.tools[1].name`, on every API that is sent a custom tool as a
  function, as in the TypeScript SDK. Before, the refusal named `$.tools`. On
  Cohere, Bedrock Converse and Responses hosts other than xAI, a custom tool no
  longer stops two functions from sharing another name.

- xAI's Responses API is no longer sent `toolChoice: "auto"` or
  `parallelToolCalls` when a request declares no tools, as in the TypeScript
  SDK. xAI refuses both there, and Codex's compaction request sets them. An
  empty `tools` list and any other tool choice are still sent.

- A Responses reply spells the `caller` of a tool call as OpenAI does, so a
  program's call has `caller_id`, not `callerId`, and can be sent straight
  back. A Chat or Messages reply no longer fails when OpenAI marks a call as
  the model's own.

- xAI is no longer sent `metadata`, which it refuses. Strict requests that set
  it are refused, and best effort reports the loss.
  The same goes for cache settings other than the key, in typed fields or in the
  raw `openai.responses` extension.

- Fields in a request's raw `openai.responses` extension reach OpenAI and xAI.
  Before, every one was refused as a conflict with itself.

- Chat hosts reached through the Router are sent the raw options under
  `providerOptions.other.openai`. Before, they were dropped.

- A refusal lists its reasons, and a decision its losses, in the order the
  TypeScript SDK does.

- Embedded mode no longer drops these Chat Completions fields without a word:
  `name` on a tool message or on an assistant message with no content, and
  `cache_control` on a message, a tool or an assistant's text. A Messages
  provider is sent every `cache_control`. Any other provider leaves it out,
  and a name it has no field for, with a report under best effort, and is
  refused under strict. A tool message named after the function it answers
  loses nothing, so both policies serve it with a
  `tool_result_name_implied` note.

- **Breaking:** A request that declares no function is treated as in the
  TypeScript SDK:
  - Gemini and Vertex AI requests with `toolChoice: "required"` or
    `allowed_tools`, and no function to call, are refused. Before, they were
    sent without the choice, and nothing reported it.
  - Gemini and Vertex AI requests with `parallelToolCalls: false` are sent when
    they declare no function. Before, they were refused, although the model
    could make no call.

- `strict` on a JSON schema answer from an Anthropic provider is sent on the
  tool that gets that answer. Before, it was dropped.

- `cache_control` on a Messages web search tool, on a past search and on the
  text inside a tool result is no longer refused or dropped. Messages providers
  are sent it, and any other provider's report lists it. A past search
  translated for a Messages model keeps one mark, so a request that marks both
  the search and its result is refused.

- **Breaking:** `FunctionCallItem`, `CustomToolCallItem`, `CustomTool` and
  `ContentPart::OutputText` have a `prompt_cache_breakpoint` field. The Chat
  wire types have `cache_control` in the same places, and `Tool::Chat` holds a
  `Box`.

- Embedded mode treats a request field as left out when its value asks for what
  leaving it out gives, as the gateway does. Examples are `n: 1`,
  `frequency_penalty: 0`, `store: false` and `stop: null` on Chat Completions,
  `background: false`, `include: []` and a null `reasoning` member on
  Responses, `service_tier: "auto"`, `fallbacks: []`, `speed: "standard"` and
  a null `cache_control` on Messages, and a zero penalty on Gemini. Before,
  many were refused or reported, or were sent to a provider that has no use
  for them. Messages providers still receive the caller's body as sent.

- **Breaking:** On Messages, a tool's `eager_input_streaming` must be a
  boolean. Only `true` is refused on providers that cannot stream tool input
  that way.

- **Breaking:** A tool result sent back with a provider's signature, encrypted
  reasoning or compaction is refused only when more than one provider key
  would be sent that state. A provider that cannot read it does not count, nor
  does a GLM or Qwen host on Messages, which takes thinking under any key.
  Before, a model on several keys refused every signature, whoever could read
  it, but let through a compaction, a signed reasoning summary and state in
  the instructions, which are now held to the same rule.

- Under best effort, Cohere is sent history without another provider's signed
  reasoning or tool call signature, and the drop is reported. Before, the
  request was refused.

- **Breaking:** When a provider reports that its response failed, Chat
  Completions and Messages callers get `RouterError::Provider` with the
  provider's code and message. Before, they could get a fidelity error or an
  empty answer. The Router retries the call or tries the next provider while
  nothing has reached the caller. Responses callers still receive the failed
  response, and Gemini callers its finish reason. An `error` event from a
  Messages provider now has the same subkind and status after output starts
  as before it.

- **Breaking:** A Chat Completions or Messages stream now ends in an error
  when a provider cuts its answer short without a reason the SDK knows.

- **Breaking:** A Responses call ends in an error when Gemini answers with an
  image or a file, which Responses has no output part for. Before, the reply
  succeeded with an `output_media` part that the API does not define, and
  its text could be empty.

- **Breaking:** Embedded mode refuses fields the provider's API cannot carry
  instead of dropping them, as the gateway does. On Chat Completions, Messages
  and Gemini this covers `conversation`, `background`, audio `modalities`,
  `truncation: "auto"`, `moderation` and a PDF's `detail`. It also covers
  `service_tier` and `text.verbosity` on Chat Completions and Gemini. A null
  or default value is still accepted.

- **Breaking:** A Messages request that replays a tool call signed by Gemini
  is refused on every provider except Gemini. Before, the signature was
  dropped with a report.

- A `cache_control` on an assistant text, tool call or tool result block now
  reaches Messages providers when the request is rebuilt for them. Elsewhere
  it is reported under best effort and refused under strict. A document's
  `context`, and citations left out of history, are now reported on Chat
  Completions and Gemini too.

- Under best effort, Gemini receives a custom tool's grammar as the
  description of its string input instead of refusing the tool.

- **Breaking:** A message's `name` no longer reaches OpenAI Responses
  providers, which have no field for it. Everywhere a name cannot go, best
  effort now sends the message without it and reports
  `provider.degradation.<family>.message_name_omitted`, and strict refuses.
  Before, Gemini, Bedrock, Cohere and some Chat Completions hosts refused a
  named message in both modes, and Messages providers dropped the name
  without a report. Chat Completions hosts that take a name still get it.

- A Chat Completions caller's `name` on a system, user or assistant message
  and `cache_control` on a content part are now read rather than refused or
  dropped.

- **Breaking:** A Chat Completions system or developer message with a part
  that is not text is refused. Before, the part was dropped.

- **Breaking:** Strict mode refuses a `strict: true` function tool on Gemini
  and Bedrock Converse, which are not sent it. Best effort sends the tool and
  reports `provider.degradation.<family>.strict_tool_schema_omitted`. Before,
  Converse refused it in both modes. A tool that only the SDK's tool helper
  marked strict is served in both, with a note.

- The fidelity report now notes when a `strict` response schema is already
  implied by the provider's API, and when encrypted reasoning comes back as
  signatures. Neither note blocks the request.

- **Breaking:** Strict mode refuses an image whose `detail` is `low` or
  `high` on a model served over a Messages API, such as Claude, or on Gemini.
  Best effort sends the image without the setting and reports
  `provider.degradation.anthropic.image_detail_omitted` or
  `provider.degradation.google.image_detail_omitted`. Both modes refuse
  `original` there. Before, the setting was dropped without a report.

- **Breaking:** Provider-hosted custom models now prefer Messages, then
  Responses, then Chat Completions. Without a request limit or a declared
  output ceiling, automatic selection skips Messages. Use `with_protocol`
  to keep a specific API. Add `api_selection: None` to `Served` literals.

- Under best effort, a buffered Chat Completions reply can now carry text or
  reasoning that a Messages, Responses, Gemini or Bedrock provider wrote after
  a tool call or after text. The fidelity report lists
  `provider.degradation.chat.block_order_changed`. Strict mode still refuses
  the reply. Neither mode moves thinking the provider needs back in place.

- A Chat Completions caller can send back a turn in which Gemini wrote text
  after a signed tool call. Before, the next request was refused because the
  text no longer matched the recorded turn.

- **Breaking:** `UpstreamErrorBody` has a new public field, `not_found`.
  Set it to `None` in struct literals when no 404 classification is available.

- Before output starts, a provider's HTTP 404 moves the call to the next
  provider even if the body is empty. The call ends if the request uses a
  private model or a provider resource such as a stored response, file or
  container, or if a structured error field names another model or a
  parameter other than `model`. A route or path error in structured fields,
  malformed JSON or an unreadable body also ends the call. For a custom
  server URL, fallback requires a structured model-not-found signal.

- Embedded Messages and Responses calls now return opaque IDs for web
  searches run by a Messages provider. To replay a signed turn, keep its
  IDs and tools unchanged and use the same owner and process. The Router
  restores the private results only for the deployment that issued them.
  Messages continuations reject separated signed search calls and results
  and enforce `max_uses` across the whole turn, including failed searches.

- An embedded request with a tool namespace now identifies missing function
  support or a required tool choice when either prevents the request. Strict
  mode continues to refuse flattening a namespace.

- `RequestOptions::on_response_projection_report` receives what a buffered reply
  lost, and what was unusual about the provider's answer, in embedded mode. The
  report can hold only a note, so check `degradations` before treating it as a
  loss. A stream carries its report itself, except Gemini's, which has no field
  for it and calls the observer too. Set it to `None` when constructing all the
  fields explicitly.

- **Breaking:** `tokedex_codecs::canonical::encode_admitted_request` takes the
  caller's original request as its fourth argument. This keeps automatic
  prompt caching on the last declared function when another tool is
  translated to a string function. The Router handles this internally.
- Chat Completions maps a custom tool call from Gemini to a public ID.
  Pass back the same ID and exact input with the tool result. A changed
  input is refused before the next provider call.

- When Anthropic ends a turn with `schema_enforcement_failed`, Messages keeps
  the native stop reason. Under either policy, Chat Completions and Responses
  return incomplete replies with `x-tokedex-fidelity-v1`, and Gemini uses
  `finishMessage`. A completed or interrupted client tool call still causes a
  fidelity error on those APIs and in every tool run. Call-free tool runs end
  with `Incomplete` and skip output validation. Stored Responses turns retain
  the input alone. The provider bills the turn once.
- A tool call that Anthropic leaves unfinished when a stream ends with
  `schema_enforcement_failed` or `max_tokens` is never reported as completed. It
  stays out of the final response's `output`, and Messages callers see its block stay
  open. An unfinished call before any other stop reason is a malformed reply.
- Responses and Google streams served by a Messages provider hold back the first
  completed tool call, and every event after it, until the turn's ending is known,
  when the request has a strict tool or a JSON schema. These events can arrive
  together at the end. Streams from other provider APIs are not held.
- Anthropic refusals with the `cryptanalysis` category are accepted. Only Messages
  callers see the category, in `stop_details.category`. Chat Completions reports the
  refusal as `finish_reason: "content_filter"`, Responses as
  `incomplete_details.reason: "content_filter"` and Google as
  `finishReason: "SAFETY"`.

- `ProviderNotServed` recommends only providers that have a key here and
  admit the request as sent, so pinning one never meets that provider's own
  refusal. When none does, `providers` is empty, the message says
  "Providers that can serve it here: none." and adds what the providers with
  keys refuse.

- A member that refuses `parallel_tool_calls: false`, a forced tool choice or
  a JSON response format now also names whatever else in the request it
  refuses, in the same `FidelityError`, so removing one setting never meets
  a second refusal.

- Set `AWS_BEDROCK_WORKLOAD_IDENTITY` and bind a projected token source to
  sign Bedrock requests with a temporary regional STS session. The role
  takes precedence over the static key pair, session token and API key.

- Google Vertex AI accepts `VERTEX_WORKLOAD_IDENTITY` with an OIDC token
  from a private file. Set `serviceAccountEmail` to impersonate a service
  account. A failed exchange never falls back to the service-account key.

- **Breaking:** `InputTokenCount` now owns an optional `fidelity` decision
  in embedded and gateway modes. Borrow it or use `.clone()` where you
  relied on `Copy`. Add `fidelity` to struct literals and use `..` in patterns
  that ignore it. `FidelityDegradation` also gains optional `reasoning` with
  the requested and effective settings. An absent report does not establish
  that all controls were preserved.

- **Breaking:** Embedded routing refuses hosted search before dispatch when
  a route cannot preserve or translate it. Under `best_effort`, approved
  routes can translate automatic searches from Responses, Chat Completions
  and Messages to the provider’s own search tool.
  The SDK now translates `web_search` with `"external_web_access": true`
  the same way as when you omit the field. Both request live search.
  This can send queries to the public web and incur fees. The fidelity report
  discloses when cached search becomes live. Use `strict` for cache-only search.
- Embedded Chat Completions now preserves custom tools, named choices and
  matching results through buffered and streaming requests. Translating a
  custom tool to a string-input function requires best-effort fidelity.
- Workload identity federation for OpenAI, Anthropic and Azure. Declare an identity
  source with `RouterBuilder::identity_source` (a name, the binding it serves
  and an async `read` of the current identity token), and set a principal in
  `OPENAI_WORKLOAD_IDENTITY`, `ANTHROPIC_WORKLOAD_IDENTITY` or
  `AZURE_WORKLOAD_IDENTITY` (Microsoft Entra) that names it. The
  Router exchanges it for a short-lived token and sends it as
  `Authorization: Bearer` in place of the key. A principal that is set is
  used and the key beside it is ignored: a principal that fails never falls
  back to the key.
- An engine serves the bundled catalogue without re-running its
  installed-authority validation, which the crates' tests run instead, so the
  first `Router` in a process starts sooner. Loading still checks every seal and
  link of the bundled assets, and an authority passed to `RouterOptions` is
  validated as before.
- Use `nullable_schema` to include a required field that accepts JSON null in
  typed structured output.
- **Breaking: unlisted models use a provider list.** Pass the upstream model ID
  as written and set `RouterBuilder::providers` or `RequestOptions::providers`
  on the embedded Router. This replaces the `passthrough/` model syntax. A
  call's typed list replaces the Router default and the provider header can
  narrow it. The SDK tries eligible providers in list order, applies the usual
  provider preference and visit budget, and keeps a stored turn on its serving
  deployment. Exact catalogue and declared addresses keep their regular
  routing. The embedded `RouterOptions` adds a `providers` field.
- **Breaking: provider order.** `RequestOptions::provider_order` names the
  providers a call prefers, most preferred first (the `x-tokedex-provider-order`
  header through a gateway). Each Group the call reaches tries their deployments
  first, then the rest in the model's own order; a named provider that cannot
  serve is passed over, and the order never widens what a pin or policy allows. An
  id that is no provider here is refused as `invalid_request` naming the header,
  and so is a malformed header given without the option, as the pin header is. A
  malformed option, including a Batch submission's, a malformed header beside the
  option, or an option and a header naming different orders, is refused locally
  as an invalid configuration in both modes. Header names that differ only in
  case are one header, as repeated HTTP header lines are: the order and pin
  values join in the order they were set, with `", "`, before they are read,
  compared with the option or sent; before, only one of the values was used.
  `RequestOptions::headers` and `GatewayOptions::headers` are now `IndexMap`s,
  which keep that order, rather than `BTreeMap`s.
  `RouterBuilder::provider_order(model, ids)`
  (the `EngineOptions::provider_order` map) and
  `GatewayOptions::provider_order(model, ids)` set an order per model id, which a
  call's own order replaces and which replaces a default header in gateway mode.
  `BatchCallOptions::provider_order` orders a Batch submission. A custom model
  on a server URL checks the order and then ignores it. `RequestOptions`, `GatewayOptions`,
  `BatchCallOptions`, `CallOptions` and `EngineOptions` gain a field, so struct
  literals need updating, and `CompiledEngine::batch_target` takes the order.
  Batch reads no longer send a pin or order given in their call options.
- **Follow-up turns retry in place.** A request carrying earlier turns (assistant
  output, tool calls or results, a previous response or a continuation) retries the
  same deployment before it fails over, so the provider's prompt cache is kept: the
  Group's routing strategy's `followUpRetry` sets the tries per deployment, the
  backoff between them and the longest `Retry-After` waited for. Credential and
  account refusals, request refusals and committed streams move on at once, and
  so does a deployment running a provider-managed Messages fallback chain
  (`fallbacks` or a credit token). A retry that cannot be prepared ends the visit
  on the provider's failure. A continuation bound to one deployment retries it
  and never fails over. In-place retries spend no visit budget, no request makes
  more than 16 native calls, and each retry's `retry-attempt` lifecycle event
  reports the wait it took.
  `EngineOptions::sleep` replaces the backoff timer. `is_follow_up_turn`,
  `follow_up_retry_wait` and `effective_provider_order` expose the rules the
  shared conformance vectors pin.
- **Breaking: a custom model on a catalogue provider.** `CustomModel::on_provider(model,
  provider, upstream_model)` serves a model a catalogue provider lacks through that
  provider's reviewed API, with its key by the name the catalogue gives it, under the
  provider's own id, so a provider pin names it. It takes text and tools, and the
  inputs `with_inputs` lists (`CustomInput::Image`, `CustomInput::File`).
  `CustomModel` gains the public fields `provider` and `inputs`, so struct literals
  need updating.

- **Several providers can serve one embedded custom model ID.** Each provider
  uses its own reviewed API, credentials and fidelity rules. Declare an optional
  routing price with `RouterBuilder::custom_model_with_price` or
  `Router::with_custom_model_prices`. The Router tries priced members by their
  blended input and output rates before unpriced members. Provider IDs break
  ties. Provider order and pins apply to fresh requests, and continuations stay
  with the member that started them.

- **Breaking: a provider-hosted custom model uses its provider's only API.**
  `CustomModel.protocol` is now `Option<CustomProtocol>`. Unset, a model on a server
  still speaks Chat Completions; a model on a provider speaks the provider's only API,
  and a provider with several (OpenAI, xAI, MiniMax) asks for one with
  `with_protocol`, as TypeScript and Python do. Code that assigns the field wraps the
  value in `Some`.

- **A provider-hosted custom model answers every client API.** Chat Completions,
  Responses and Messages clients all reach it: its own API natively, the other two
  translated to it through the projection a catalogue Group uses, and `models()`
  lists it on all three. It is served at best effort within the losses every
  reviewed model on its provider's API is approved for, narrowed to each client
  API's projection, and strict when there are none; strict refuses any loss. It
  forwards an explicit reasoning effort when the reviewed adapter and client API
  can encode it. A request outside this range fails before dispatch and lists the
  available levels. A route without an effort binding still reports an approved
  omission or refuses the request. Models on a server URL answer only on their
  own API and apply the text-and-tools Messages body limits and beta refusal.
  `MessagesRequestSnapshot::assert_text_tools_with` is removed and
  `assert_text_tools` is the server-URL check.

- **Typed reasoning controls on custom models.** Server URLs forward explicit
  Chat effort, Responses effort, summary and context, and Messages effort and
  thinking settings on the declared API. Provider-hosted models can send
  Responses summary and context, Messages manual and adaptive thinking, and
  Gemini budget and thought inclusion through their installed native contracts.

- **OpenAI and Azure OpenAI Responses in one Group.** Each host refuses the
  other's encrypted reasoning items with HTTP 400 `invalid_encrypted_content`, so
  the OpenAI Responses classifier marks that refusal `signed_state_rejected`. A
  Group on `openai.responses` may hold members from more than one continuation
  domain and retries a marked refusal on its next member, as Gemini's Groups do.
  The `azure.responses.conversation` domain reads OpenAI's reasoning and audio
  state. Every Responses host now scopes the caller's `prompt_cache_key` to the
  owner, as OpenAI and xAI already did.
- **Breaking: Gemini on Google AI Studio and Vertex in one Group.** Each host
  refuses the other's thought signature with HTTP 400 `INVALID_ARGUMENT`, so the
  Google classifier marks that refusal `signed_state_rejected`
  (`signedStateRejected` in error data). A Group on `google.generate-content` may
  hold members from both continuation domains; it retries a marked refusal on its
  next member within the attempt budget and, addressed directly rather than
  through a ModelGroup, admits unleased client-held state across its credentials.
  A missing signature is not marked, so it is not retried.
  `RouterError::Provider`, `RouterErrorData::Provider` and
  `HttpErrorClassification` gain the field, so struct literals and exhaustive
  patterns need updating.
- **A beta Bedrock refuses is routed elsewhere.** A Messages deployment's compiled
  `nativeTransport.messagesEnvelope.refusedBetas` lists the `anthropic-beta` values
  its host answers with HTTP 400; Bedrock InvokeModel's lists
  `prompt-caching-scope-2026-01-05`, which the Anthropic API and Azure accept. A
  request carrying a listed beta is unsupported on that deployment: a Group serves
  it from another member, and a call pinned there fails with a request-phase
  `FidelityError` naming `$.headers.anthropic-beta` before anything is sent.
- **Embedded streams match the gateway on tool loops.** A Messages upstream's
  block ends at its own `content_block_stop`, so a Messages stream stops each block
  before the next starts and a Responses stream finishes each function call before
  the next is added; empty Messages text and thinking deltas are kept, and its
  reasoning items open `in_progress`. A Chat upstream's empty argument fragment is
  no delta, and its stream's `created` is the first choice chunk's. Buffered Chat
  Completions write tool arguments compactly, as the gateway does, and a host that
  sends a named tool choice as `required` reports it as a lossless transform.
- **Breaking: provider pins.** `RequestOptions::providers` names the providers
  allowed to serve a call (the `x-tokedex-provider` header through a gateway); only
  they are tried, and when none can serve, the call fails with the new
  `Error::ProviderNotServed`, which lists the providers that can, the same in both
  modes. `RequestOptions::on_served` hears the serving provider as `Served`. A pinned
  `Router::with_options` handle also pins tool runs. `BatchCallOptions::providers`
  pins a Batch submission, which a pin no provider can serve refuses with the new
  `BatchClientError::ProviderNotServed`. `Error`, `BatchClientError`, `EngineError`,
  `RequestOptions` and `BatchCallOptions` gain a variant or field, so exhaustive
  matches and struct literals need updating, and `CompiledEngine::batch_target`
  takes the pin.
- **Breaking: client-first Rust SDK.** Start with `Router::builder().build()?`.
  Resource methods take one typed request; apply cancellation, timeout and fidelity
  through `with_options(RequestOptions)`. Use `responses().parse::<T>` for typed
  Responses output and `generate_content().create/stream` for Gemini.
  Tool orchestration takes a `RunRequest` through explicit free functions. Buffered methods and
  Chat/Responses streams share `tokedex::Error`.
- **Breaking: typed output and stream models.** `OutputItem` requires an ID,
  `AssistantMessage` fixes its role, and `CanonicalStreamEvent` exposes a
  `StreamEvent` enum. Canonical JSON and replay contracts are unchanged.
- **Breaking: explicit advanced namespaces.** Provider factories live under
  `providers`, caller-routed operations and transports under `core`, canonical
  helpers under `ir`, continuation stores under `router`, stream helpers under
  `stream_utils`, telemetry under `telemetry`, and the specialized namespaced
  helper under `direct`. The crate root retains client configuration, requests,
  results, errors, streams and common input types. `direct::chat` accepts
  `ChatRequest` rather than a duplicate `NamespacedChat` builder.
- **Lifecycle and credentials.** Tool runs observe cancellation between callbacks,
  canonical secrets stay scoped to canonical Responses methods, and Batch
  configuration Debug output redacts credentials.
- **SDK parity.** Reviewed model groups rank at the requested reasoning effort,
  attachment downloads have an independent transport, and continuation writes are
  fallible and bounded. Successful responses and stream terminals wait for commit.
- **Typed finalization.** Tool-run output validates the full native schema, and
  callbacks and local deserialization remain inside the operation deadline.
- **Lazy stream deadlines.** Every client stream starts its timeout budget on the
  first poll. Once started, the same budget covers model calls, tools, schema work
  and consumer pauses. Cancellation before polling still prevents dispatch.
- **Breaking: typed run-result invariants.** `OutputRunResult<T>` owns its
  termination reason; payloads no longer expose a separate `termination_reason`
  field. Read it through the enum's `termination_reason()` method. `MaxSteps`
  carries `MaxStepsOutputRunResult`. Deserialization follows the existing wire
  discriminator, requires completed output of type `T`, and rejects output on
  exhausted runs. Valid result and stream-event JSON is unchanged.
- **Observer route identity.** Buffered and streamed calls retain prepared route
  indexes when earlier candidates fail before dispatch. Per-route attempt counts
  and native dispatch budgets count actual sends.


- **`tokedex` serves the compiled catalogue.** `Router` no longer wraps
  caller-chosen routes: each call names a catalogue or custom model, and
  `tokedex-engine` handles routing, admission, health and continuation. Use
  `core::router::create_router` for explicit routes. See
  [the SDK crate](./crates/tokedex).
- **Router behaviour follows the TypeScript reference.** Stored turns are retained
  for 24 hours in a bounded default store, Chat stores a turn only on the Responses
  dialect, a refused credential or account gives way to the next member, `models()`
  lists Groups, ModelGroups then custom models, and a custom server can be named by
  its `/v1` URL. `router::gateway_error()` reads the kind of a Router refusal from a
  `RouterError`.
- **Telemetry refuses redirects.** `OtelHttpDrain` and the AA ingest transport no
  longer follow them, so a vendor key header and the telemetry payload reach only
  the configured endpoint. `OtelHttpDrain::export` now fails on any non-2xx status,
  including 3xx.
- **Telemetry takes an optional collector token, not an AA API key (breaking).**
  `TokedexTelemetryOptions::new()` takes no arguments; set `.collector_token(…)` (field
  `collector_token: Option<String>`) to send `Authorization: Bearer <token>` to the
  endpoint, or leave it unset to send no `Authorization` header. `api_key` is gone,
  and `TelemetryTransport::send` now takes `collector_token: Option<&str>`.

A fidelity pass auditing the Rust port against the TypeScript reference
(`typescript/packages/*`) and closing the behavior-affecting divergences it
surfaced. Each item was confirmed against the TS source; all five were Rust-only
(the TS reference already behaved correctly), so no TypeScript changes were
warranted.

### Changed

- **BREAKING — the config store holds no readable credential (the
  Rust ports of the verifier-only master and virtual keys).** `server.masterKey` becomes
  `server.masterKeyVerifier`, a one-way `hmac1:v1:<hex>` digest under the
  install's verifier root — the same construction the virtual keys already used.
  The master key is CHECK-ONLY: nothing in the process ever needs its plaintext
  back, so storing it reversibly bought a capability nothing used and paid for it
  with a recoverable secret at rest. A plaintext `server.masterKey` is now a hard
  configuration error, and so is a non-`hmac1:` value under the new name (that is
  what a renamed plaintext key looks like). `authenticate`, `require_master_key`
  (control plane, events plane, observability read plane) and the observability
  key LABEL all check through `verify_master_key`, which is constant-time —
  `require_master_key` was a plain `!=` on the credential that opens the entire
  control plane.
- **BREAKING — `virtualKeys[].key` is gone, with no compatibility window.** A
  window is precisely a period during which a live bearer token sits readable in
  `config.json`. `keyId` + `verifier` is the only shape; the schema rejects a raw
  `key` in the store file, the declarative file, and (by the type having no such
  field) the embed surface.
- **BREAKING — the `AA_ROUTER_VIRTUAL_KEY_VERIFIER` flag is DELETED.** It gated
  the verifier path and defaulted OFF, which meant a key the gateway's own CLI
  had just minted did not authenticate unless an operator set an undocumented
  environment variable, while a plaintext credential in `config.json` did. A flag
  that can re-enable a plaintext credential path is itself the defect.
- **BREAKING — `server.basicAuth` and its middleware are removed.** It admitted
  requests by rewriting `Authorization` to `Bearer <masterKey>`, which needs a
  plaintext that no longer exists, and it persisted its own username/password in
  the clear in the same file. A config still declaring it fails to boot rather
  than silently losing an auth mechanism.
- **MIGRATION happens in `FileStore::read`, not at boot.** `read` is the single
  funnel every consumer goes through, so no CLI verb can leave the plaintext
  behind. A legacy `server.masterKey` is CONVERTED (the operator's key keeps
  working) and the file rewritten; a legacy `virtualKeys[].key` is DESTROYED
  into a reissue-required TOMBSTONE with a fresh id — hashing it would silently
  re-bless a credential that sat readable at rest under a scheme whose contract
  says the token was never stored. A document carrying both master-key spellings
  is refused rather than guessed at. Write failures propagate: fail closed.

### Added

- **`auth::master_key`** — `compute_master_key_verifier` / `verify_master_key` /
  `is_master_key_verifier`, the check-only credential's stored form.
- **`tests/release_runtime_scan.rs`** — drives the BUILT binary
  (`CARGO_BIN_EXE_aa-router-gateway`) against a throwaway `$HOME`: a legacy
  store migrates through a plain CLI verb, no sentinel survives in any file the
  binary writes (paired with the migrated master key still authenticating), a
  CLI-minted virtual key authenticates with NO environment variable set, and the
  retired flag is inert set every way it was ever accepted.

- **New crate `tokedex` — the batteries-included facade** (port of
  `tokedex`; see [the SDK crate](./crates/tokedex)).
  Adds the namespaced `chat(NamespacedChat…)` entrypoint (parse
  `"provider/model"` → registry provider → single-route core router → delegate),
  the OO `Router` struct (optional per-route models, per-call model override, and
  route-select hook re-wrapping), and the `xai` fixed-endpoint OpenAI-compatible
  preset. Re-exports the functional core plus the provider/stream/telemetry
  crates so one dependency covers the common surface. Facade validation errors
  are `RouterError::Configuration { subkind: InvalidConfig, .. }` with the
  message strings pinned by the shared `conformance/vectors/sdk/` suite.

### Changed

- **(Breaking, Rust API) `ChunkOutcome.deltas` is now `Option<Vec<ChatDelta>>`**
  (was `Vec<ChatDelta>`). This lets the `on_chunk` hook represent every shape the
  TS `consumeHookResult` supports:
  - `None` → KEEP the original input delta unchanged (the TS state-only
    passthrough, `{ state }` / `{}`). Previously an empty `Vec` was the only
    "no replacement" value and was treated as a drop, so a state-only patch
    silently dropped the delta.
  - `Some(v)` → REPLACE the input with `v` (empty `v` drops it).

  New constructors: `ChunkOutcome::keep_with_state(patch)` (keep + patch state)
  and `ChunkOutcome::dropped()` (explicit 1→0 drop); `passthrough(delta)` is
  unchanged. The change is contained to `tokedex-core` (no provider or gateway
  code constructs `ChunkOutcome`).

### Fixed

- **Retry-After: the HTTP-date form is now honored.** `parse_retry_after_ms` only
  parsed the numeric-seconds form and returned `None` for an HTTP-date value,
  dropping the server-advised delay; it now parses the RFC 7231 HTTP-date forms
  (`max(0, target - now)`), matching the TS `Date.parse` path. The three
  previously-independent provider copies are consolidated into one
  `tokedex_core::retry::parse_retry_after_ms` (with an injectable-clock
  `parse_retry_after_ms_at` for deterministic tests); `httpdate` moved to
  `tokedex-core`, leaving `tokedex-google` core-only per the architecture.
- **Gateway auth: `Bearer` scheme is now case-insensitive with flexible
  whitespace.** `extract_bearer` (data-plane) and `require_master_key`
  (control-plane) accepted only `"Bearer "`/`"bearer "` with a single space,
  rejecting `BEARER`/mixed-case/tab-separated headers that the TS
  `/^Bearer\s+(.+)$/i` accepts. Both sites now share one `split_bearer` helper.
- **Anthropic request bodies: provider-options/extra lane keys now override
  colliding canonical fields and never emit duplicate JSON keys.** The
  `#[serde(flatten)]` lane could serialize a key twice (and fail to override)
  under a streaming serializer when it collided with a canonical field; a
  hand-written `Serialize` now builds the body as a map with the lane overlaid
  last, matching the TS `{ ...canonical, ...providerOpts, ...extra }` spread.
- **Control-plane CLI rejects unknown flags.** `parse_flags` silently ignored
  unrecognized `--flags`; it now enforces a per-verb allow-list and rejects
  unknown flags, matching the TS `node:util parseArgs` strict behavior.
- **Lifecycle and telemetry timestamps now emit millisecond precision**
  (`…SS.mmmZ`), matching JavaScript `Date.toISOString()`. `now_iso8601` emitted
  second precision and the telemetry clock hard-coded `.000`.

### Docs

- `conformance/README.md` updated: the vectors are no longer a placeholder — they
  are generated by the TS exporter and consumed by the Rust port today (see
  `conformance/VECTORS.md`).
