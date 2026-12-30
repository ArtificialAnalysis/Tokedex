//! Ordered canonical item codecs shared by native provider and engine paths.
pub mod chat;
mod google_search;
pub(crate) const MESSAGES_SEARCH_TOOL: &str = "web_search_20250305";
pub(crate) mod messages_search;
mod reasoning_report;
mod xai_request;
mod xai_tools;
use messages_search::SearchReading;
pub use reasoning_report::report_reasoning_changes;

pub use crate::chat_scope::refuse_raw_chat_controls;
use crate::conversation_details::{Citations, Places};
use crate::message_name::Omits;
use crate::request_fields::asks_nothing;
pub use crate::request_fields::refuse_unsent_custom_fields;
pub use crate::request_issues::names_caller;
use crate::request_issues::{
    call_metadata_issue, custom_names, foreign_option_issues, google_allowed_functions,
    google_tool_choice_issues, in_report_order, original_image_detail_issues,
    standalone_control_issues,
};
pub use crate::request_issues::{shared_custom_tool_name_issues, shared_tool_name_issues};
use crate::responses_items::{
    assistant_message_after, in_assistant_message, known_output_type, opening_call, read_event,
    read_item, response_events, wire_name,
};
use crate::shared::unknown_event::carries_content;
use crate::shared::unknown_members::{
    CHAT, CHAT_SEARCH, GEMINI, MESSAGES, Place, RESPONSES, RESPONSES_DELTA, UnknownMembers,
};
use serde_json::{Value, json};
use std::borrow::Cow;
use tokedex_catalogue::Catalogue;
use tokedex_core::errors::RouterError;
use tokedex_core::ir::create_canonical_id;
use tokedex_core::types::{ChatDelta, ChatRequest, ChatResponse};

/// Scope a final OpenAI wire body's affinity key before authorization or dispatch.
pub fn scope_openai_prompt_cache(
    provider: &str,
    body: &mut Value,
    context: &tokedex_core::provider::RequestContext,
) -> Result<(), RouterError> {
    let Some(key) = body.get("prompt_cache_key").filter(|key| !key.is_null()) else {
        return Ok(());
    };
    // Standalone xAI Responses defaults to its provider scope; compiled calls supply the owner.
    let scope = context
        .prompt_cache_scope
        .as_deref()
        .or((provider == "xai").then_some("xai"));
    let (Some(key), Some(scope)) = (key.as_str(), scope) else {
        return Err(RouterError::Configuration {
            subkind: tokedex_core::errors::ConfigurationErrorSubkind::InvalidConfig,
            message: "a provider prompt-cache key requires a string key and a cache scope".into(),
            source: None,
        });
    };
    body["prompt_cache_key"] = json!(prompt_cache_affinity(
        provider,
        body["model"].as_str().unwrap_or(""),
        scope,
        key,
    ));
    Ok(())
}

/// Frame the provider, wire model, owner, and caller's key identically for body and header carriers.
pub fn prompt_cache_affinity(provider: &str, model: &str, scope: &str, key: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    for part in ["prompt-cache-affinity.v1", provider, model, scope, key] {
        hash.update((part.encode_utf16().count() as u32).to_be_bytes());
        for unit in part.encode_utf16() {
            hash.update(unit.to_be_bytes());
        }
    }
    format!("{:x}", hash.finalize())
}

/// Where the reviewed Chat host accepts a scoped cache key.
pub enum ChatCacheKeyCarrier {
    Header(&'static str),
    Body,
}

pub fn chat_cache_key_carrier(
    provider: &str,
    dialect: &str,
    reviewed_chat: bool,
) -> Result<Option<ChatCacheKeyCarrier>, RouterError> {
    if dialect != "openai.chat-completions" || !reviewed_chat {
        return Ok(None);
    }
    Ok(chat_host(provider)?.and_then(|host| {
        if host["promptCacheKeyBody"] == true {
            Some(ChatCacheKeyCarrier::Body)
        } else {
            host["promptCacheKeyHeader"]
                .as_str()
                .map(ChatCacheKeyCarrier::Header)
        }
    }))
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum MessagesThinkingOrigin {
    #[default]
    Anthropic,
    MiniMax,
}

impl MessagesThinkingOrigin {
    pub(crate) fn state_type(self) -> &'static str {
        match self {
            Self::Anthropic => "anthropic.thinking",
            Self::MiniMax => "minimax.thinking",
        }
    }
}

#[derive(Clone, Debug)]
pub struct NativePolicy {
    pub provider: String,
    pub dialect: String,
    pub model: String,
    /// Installed upstream identity for catalogue lookups, independent of the wire model.
    pub catalogue_model: Option<String>,
    pub max_output_tokens: Option<u64>,
    pub messages_wire: Option<Value>,
    /// Native Messages projections retain the caller's authored cache placement.
    pub caller_cache_placement: bool,
    /// The installed Messages implementation owns its opaque reasoning signatures.
    pub messages_thinking_origin: MessagesThinkingOrigin,
    pub request_contract_id: Option<String>,
    /// Sealed Chat execution grants plain replay even for an operator-named host.
    pub reviewed_chat: bool,
    /// TypeScript's compiled OpenAI-compatible lane (a reviewed host's compatible binding or a
    /// custom Chat model): Chat `reasoning` and `reasoning_content` must agree. Native OpenAI
    /// and native-endpoint Chat take `reasoning` without refusing.
    pub exact_reasoning_aliases: bool,
    /// Compiled operation's reviewed host media carriers; standalone hosts do not gain them.
    pub chat_media: Option<Value>,
    pub responses_cache: Option<Value>,
    /// The reviewed host row whose own Chat wire conventions apply, set from that row and never
    /// from a client's name, plus those its compiled operation binds (`compiled_chat_wire`).
    pub chat_wire: Option<Value>,
}

impl NativePolicy {
    /// Standalone clients have no compiled binding. For a compiled request,
    /// the implementation decides whether the provider's compatible host applies.
    fn compatible_chat_binding(&self) -> Option<bool> {
        (self.reviewed_chat || self.request_contract_id.is_some()).then_some(self.reviewed_chat)
    }

    /// The reviewed host row whose own Chat wire applies to this Chat policy, or null.
    fn chat_wire_row(&self) -> &Value {
        static NULL: Value = Value::Null;
        match &self.chat_wire {
            Some(host) if self.dialect == "openai.chat-completions" => host,
            _ => &NULL,
        }
    }

    /// One of the reviewed host's own Chat wire conventions, or null.
    fn chat_wire(&self, key: &str) -> &Value {
        &self.chat_wire_row()[key]
    }
}

/// The row keys that give a reviewed host its own Chat wire. Each carries secondary rules too:
/// `requestFields` refuses an inline PDF, non-text system content, assistant refusals and
/// tool-call `providerState`, takes no message name, and keeps system parts as text chunks;
/// `thinkingChunks` keeps an explicit empty answer; `reasoningReplayField: "thinking-chunk"`
/// keeps a thinking-only list beside `tool_calls`, and joins a call only to its own assistant
/// turn.
const CHAT_WIRE_CONVENTIONS: &[&str] = &[
    "webSearchTool",
    "instructionsRole",
    "seedField",
    "omitStreamOptions",
    "stringMessageContent",
    "thinkingChunks",
    "nativeFinishReasons",
    "objectCallArguments",
    "requestFields",
    "systemMessages",
];

/// Whether a reviewed host row declares its own Chat wire conventions.
pub fn own_chat_wire(row: &Value) -> bool {
    row["reasoningReplayField"] == "thinking-chunk"
        || CHAT_WIRE_CONVENTIONS
            .iter()
            .any(|key| row.get(*key).is_some())
}

/// The provider's reviewed host row when it declares its own Chat wire conventions.
pub fn chat_wire_host(provider: &str) -> Result<Option<Value>, RouterError> {
    Ok(chat_host(provider)?
        .filter(|row| own_chat_wire(row))
        .cloned())
}

impl tokedex_core::canonical_execution::CanonicalDecoder for NativeStreamDecoder {
    fn configure_chat_projection(&mut self) {
        self.flat_chat = true;
    }
    fn configure_request(&mut self, request: &Value) {
        self.request = request.clone();
    }
    fn push(&mut self, packet: &Value) -> Result<Vec<Value>, RouterError> {
        NativeStreamDecoder::push(self, packet)
    }
    fn done(&mut self) {
        NativeStreamDecoder::done(self);
    }
    fn accept_done(&mut self) -> Result<bool, RouterError> {
        NativeStreamDecoder::accept_done(self)
    }
    fn finish(&mut self) -> Result<(Vec<Value>, Value), RouterError> {
        NativeStreamDecoder::finish(self)
    }
}

/// Applies factory-owned native defaults through the same ordered codec path.
/// Request fields and per-call provider options take precedence.
pub fn bind_default_args(
    client: &mut tokedex_core::canonical_execution::CanonicalClient,
    defaults: Option<&serde_json::Map<String, Value>>,
) -> Result<(), RouterError> {
    let Some(defaults) = defaults.filter(|defaults| !defaults.is_empty()) else {
        return Ok(());
    };
    for key in defaults.keys() {
        if matches!(
            key.to_ascii_lowercase().as_str(),
            "headers" | "url" | "authorization" | "api_key" | "apikey"
        ) {
            return Err(unsupported(
                "$.defaultArgs",
                "native defaults cannot replace routing or transport fields",
            ));
        }
    }
    // Where max_tokens does not bound reasoning, a default one is refused, not folded into the cap.
    let unbounded_default = defaults.contains_key("max_tokens")
        && matches!(chat_host(&client.provider), Ok(Some(host)) if host["maxTokensDoesNotBoundReasoning"] == true);
    let unbounded_provider = client.provider.clone();
    let defaults = defaults.clone();
    let overlay = defaults_for_overlay(defaults.clone());
    let canonical_collision = defaults.keys().any(|key| {
        matches!(
            key.as_str(),
            "model" | "input" | "messages" | "contents" | "stream"
        )
    });
    #[cfg(feature = "anthropic")]
    let defaults_profile = client.profile.clone();
    #[cfg(feature = "anthropic")]
    let overlay_profile = client.profile.clone();
    let prepare = std::sync::Arc::new(move |request: &Value| -> Result<Value, RouterError> {
        if unbounded_default {
            return Err(tokedex_core::errors::mark_candidate_local_refusal(
                tokedex_core::errors::FidelityError::new(
                    vec![unbounded_max_tokens_issue(
                        "providerOptions.other",
                        &unbounded_provider,
                    )],
                    tokedex_core::errors::FidelityPhase::Request,
                ),
            )
            .into());
        }
        let mut request = request.clone();
        let generation = defaults.get("generationConfig").and_then(Value::as_object);
        for (native, canonical) in [
            ("n", "candidateCount"),
            ("candidateCount", "candidateCount"),
            ("temperature", "temperature"),
            ("top_p", "topP"),
            ("topP", "topP"),
            ("topK", "topK"),
            ("seed", "seed"),
            ("max_tokens", "maxOutputTokens"),
            ("max_completion_tokens", "maxOutputTokens"),
            ("max_output_tokens", "maxOutputTokens"),
            ("maxOutputTokens", "maxOutputTokens"),
            ("stop", "stop"),
            ("stop_sequences", "stop"),
            ("stopSequences", "stop"),
            ("parallel_tool_calls", "parallelToolCalls"),
            ("user", "user"),
        ] {
            if request.get(canonical).is_none()
                && let Some(value) = defaults
                    .get(native)
                    .or_else(|| generation.and_then(|values| values.get(native)))
            {
                request[canonical] = value.clone();
            }
        }
        if request.pointer("/reasoning/effort").is_none()
            && let Some(effort) = defaults.get("reasoning_effort")
        {
            request["reasoning"]["effort"] = effort.clone();
        }
        #[cfg(feature = "anthropic")]
        if request.get("toolChoice").is_none()
            && let Some(choice) = defaults.get("tool_choice")
            && defaults_profile(&request)?["dialect"] == "anthropic.messages"
        {
            let parallel = request.get("parallelToolCalls").cloned();
            crate::canonical_chat::lift_messages_tool_choice(&mut request, choice)?;
            if let Some(parallel) = parallel {
                request["parallelToolCalls"] = parallel;
            }
        }
        Ok(request)
    });
    let request_prepare = prepare.clone();
    let canonical_prepare: tokedex_core::canonical_execution::EncodeRequest =
        std::sync::Arc::new(move |request| {
            if canonical_collision {
                return Err(unsupported(
                    "$.defaultArgs",
                    "native defaults cannot replace canonical request fields",
                ));
            }
            request_prepare(request)
        });
    if let Some(chat) = &mut client.chat_projection {
        let previous = chat.prepare.clone();
        let native_defaults = chat.native_defaults.clone();
        let chat_prepare = if client.provider == "anthropic" {
            canonical_prepare.clone()
        } else {
            prepare.clone()
        };
        let chat_overlay = overlay.clone();
        chat.prepare = std::sync::Arc::new(move |request| {
            previous(&native_defaults(&chat_prepare(request)?, &chat_overlay)?)
        });
    }
    client.with_defaults = Some(canonical_prepare);
    let with_overlay = |encode: tokedex_core::canonical_execution::EncodeRequest| {
        let encode_prepare = prepare.clone();
        let overlay = overlay.clone();
        #[cfg(feature = "anthropic")]
        let overlay_profile = overlay_profile.clone();
        std::sync::Arc::new(move |request: &Value| {
            let effective = encode_prepare(request)?;
            let encoded = encode(&effective)?;
            let mut body = Value::Object(overlay.clone());
            #[cfg(feature = "anthropic")]
            if body.get("tool_choice").is_some()
                && overlay_profile(&effective)?["dialect"] == "anthropic.messages"
            {
                body.as_object_mut()
                    .expect("native defaults")
                    .remove("tool_choice");
            }
            merge_native(&mut body, encoded);
            Ok(body)
        }) as tokedex_core::canonical_execution::EncodeRequest
    };
    client.encode = with_overlay(client.encode.clone());
    if client.provider == "anthropic"
        && let Some(chat) = &mut client.chat_projection
    {
        chat.encode = with_overlay(chat.encode.clone());
    }
    let profile = client.profile.clone();
    let profile_prepare = prepare.clone();
    client.profile = std::sync::Arc::new(move |request| profile(&profile_prepare(request)?));
    if let Some((url, encode, decode)) = client.count_tokens.take() {
        client.count_tokens = Some((
            url,
            std::sync::Arc::new(move |request| encode(&prepare(request)?)),
            decode,
        ));
    }
    Ok(())
}
fn defaults_for_overlay(
    mut defaults: serde_json::Map<String, Value>,
) -> serde_json::Map<String, Value> {
    for key in [
        "n",
        "temperature",
        "top_p",
        "topP",
        "topK",
        "seed",
        "max_tokens",
        "max_completion_tokens",
        "max_output_tokens",
        "maxOutputTokens",
        "stop",
        "stop_sequences",
        "stopSequences",
        "parallel_tool_calls",
        "user",
        "reasoning_effort",
    ] {
        defaults.remove(key);
    }
    defaults
}
fn merge_native(target: &mut Value, source: Value) {
    if let (Some(target), Value::Object(source)) = (target.as_object_mut(), source) {
        for (key, value) in source {
            if key == "generationConfig" && target.get(&key).is_some_and(Value::is_object) {
                merge_native(target.get_mut(&key).expect("existing object"), value);
            } else {
                target.insert(key, value);
            }
        }
    }
}

/// Binds protocol callbacks to the shared provider-neutral HTTP executor.
pub fn native_client(
    provider: &str,
    authority_provider: &str,
    dialect: &str,
    origin: &str,
    api_key: Option<tokedex_core::provider_http::ApiKey>,
    headers: Option<&Vec<(String, String)>>,
) -> Result<tokedex_core::canonical_execution::CanonicalClient, RouterError> {
    use std::sync::Arc;
    let catalogue =
        Catalogue::bundled().map_err(|_| unsupported("$.model", "catalogue unavailable"))?;
    let reserved: &[&str] = match (authority_provider, dialect) {
        ("anthropic", _) => &[
            "authorization",
            "x-api-key",
            "anthropic-version",
            "anthropic-beta",
            "content-type",
        ],
        ("google", _) => &["authorization", "x-goog-api-key", "content-type"],
        ("openai", _) | ("xai", "openai.responses") => &["authorization", "content-type"],
        _ => &[],
    };
    let mut snapshot = std::collections::BTreeMap::<String, String>::new();
    for (name, value) in headers.into_iter().flatten() {
        if value.chars().any(|character| u32::from(character) > 255) {
            return Err(RouterError::Configuration {
                subkind: tokedex_core::errors::ConfigurationErrorSubkind::InvalidConfig,
                message: format!("{provider}(): headers must be valid HTTP headers"),
                source: None,
            });
        }
        let name = name.to_ascii_lowercase();
        if reserved.contains(&name.as_str()) {
            continue;
        }
        let value = value.trim_matches([' ', '\t']);
        snapshot
            .entry(name)
            .and_modify(|prior| {
                prior.push_str(", ");
                prior.push_str(value);
            })
            .or_insert_with(|| value.into());
    }
    let mut headers = snapshot;
    let manifest = catalogue.registries()["adapter"]["manifests"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|manifest| {
            manifest["adapterId"]
                == if authority_provider == "xai" && dialect == "openai.responses" {
                    "xai.responses"
                } else if authority_provider == "xai" {
                    "xai.chat-completions"
                } else {
                    dialect
                }
        });
    let profile = manifest
        .and_then(|manifest| manifest["operations"].as_array()?.first())
        .and_then(|operation| operation["authProfileId"].as_str())
        .map(|id| &catalogue.facts()["staticAuthProfiles"][id]);
    let auth_header = if api_key.is_some() {
        profile
            .and_then(|profile| profile["header"].as_str())
            .map(str::to_owned)
            .or_else(|| Some("authorization".into()))
    } else {
        None
    };
    let bearer = profile.is_none_or(|profile| profile["type"] == "bearer");
    if dialect == "anthropic.messages" {
        headers
            .entry("anthropic-version".into())
            .or_insert("2023-06-01".into());
    }
    let provider = provider.to_owned();
    let dialect = dialect.to_owned();
    let origin = origin
        .trim_end_matches('/')
        .trim_end_matches("/v1beta")
        .to_owned();
    let chat_wire = if dialect == "openai.chat-completions" {
        chat_wire_host(authority_provider)?
    } else {
        None
    };
    let stream_usage_option = chat_wire
        .as_ref()
        .is_none_or(|host| host["omitStreamOptions"] != true);
    let make_policy = |model: &str| NativePolicy {
        provider: provider.clone(),
        dialect: dialect.clone(),
        model: model.into(),
        catalogue_model: None,
        max_output_tokens: None,
        messages_wire: None,
        caller_cache_placement: false,
        messages_thinking_origin: MessagesThinkingOrigin::Anthropic,
        request_contract_id: None,
        reviewed_chat: false,
        exact_reasoning_aliases: false,
        // With no deployment to say what the model takes, the host's own carriers stand.
        chat_media: chat_wire
            .as_ref()
            .map(|host| host["mediaInput"].clone())
            .filter(Value::is_object),
        responses_cache: None,
        chat_wire: chat_wire.clone(),
    };
    let base_policy = make_policy("");
    let mut encoding = base_policy.clone();
    encoding.provider = authority_provider.into();
    let decoding = base_policy.clone();
    let streaming = base_policy;
    let invoking = decoding.clone();
    let model_streaming = streaming.clone();
    let option_namespace = provider.clone();
    let analysis_namespace = provider.clone();
    let profile_provider = authority_provider.to_owned();
    let profile_public = provider.clone();
    let profile_dialect = dialect.clone();
    let count_policy = encoding.clone();
    let count_origin = origin.clone();
    let count_tokens = match dialect.as_str() {
        "anthropic.messages" => Some((
            Arc::new(move |_: &str, _: bool| format!("{count_origin}/v1/messages/count_tokens"))
                as tokedex_core::canonical_execution::RequestUrl,
            Arc::new(move |request: &Value| {
                let mut policy = count_policy.clone();
                policy.model = request["model"].as_str().unwrap_or("").into();
                let mut body = messages_search::encode_client_request(request, &policy)?;
                for key in [
                    "max_tokens",
                    "temperature",
                    "top_p",
                    "top_k",
                    "stop_sequences",
                    "stream",
                ] {
                    body.as_object_mut().expect("body").remove(key);
                }
                Ok(body)
            }) as tokedex_core::canonical_execution::EncodeRequest,
            Arc::new(|raw: &Value| {
                raw["input_tokens"]
                    .as_u64()
                    .ok_or_else(|| unsupported("$.input_tokens", "invalid provider token count"))
            }) as tokedex_core::canonical_execution::DecodeTokenCount,
        )),
        "google.generate-content" => Some((
            Arc::new(move |model: &str, _: bool| {
                format!("{count_origin}/v1beta/models/{model}:countTokens")
            }) as tokedex_core::canonical_execution::RequestUrl,
            Arc::new(move |request: &Value| {
                let mut policy = count_policy.clone();
                policy.model = request["model"].as_str().unwrap_or("").into();
                let mut body = encode_request(request, &policy)?;
                body["model"] = json!(format!("models/{}", policy.model));
                Ok(json!({"generateContentRequest":body}))
            }) as tokedex_core::canonical_execution::EncodeRequest,
            Arc::new(|raw: &Value| {
                raw["totalTokens"]
                    .as_u64()
                    .ok_or_else(|| unsupported("$.totalTokens", "invalid provider token count"))
            }) as tokedex_core::canonical_execution::DecodeTokenCount,
        )),
        _ => None,
    };
    let multi_protocol = matches!(
        dialect.as_str(),
        "openai.chat-completions" | "google.generate-content"
    );
    let analysis_provider = authority_provider.to_owned();
    let analysis_public = provider.clone();
    let analysis_dialect = dialect.clone();
    let public_provider = authority_provider.to_owned();
    let public_dialect = dialect.clone();
    let chat_dialect = dialect.clone();
    let chat_host = provider.clone();
    // Flat Anthropic Chat places only caller-authored cache breakpoints.
    let chat_cache_policy = (chat_host == "anthropic" && chat_dialect == "anthropic.messages")
        .then(|| NativePolicy {
            caller_cache_placement: true,
            ..encoding.clone()
        });
    let url_dialect = dialect;
    let mut client = tokedex_core::canonical_execution::CanonicalClient {
        provider,
        // Every Responses host scopes the final body's key, as OpenAI does.
        prepare_body: (authority_provider == "openai" || url_dialect == "openai.responses")
            .then_some(scope_openai_prompt_cache),
        trusted_base_url: origin.clone(),
        request_authorizer: None,
        api_key,
        missing_key_message: None,
        auth_header,
        bearer,
        request_headers: (authority_provider == "anthropic").then(|| {
            Arc::new(
                |request: &Value, headers: &std::collections::BTreeMap<String, String>| {
                    let mut headers = headers.clone();
                    let mut betas = headers
                        .get("anthropic-beta")
                        .map(|value| {
                            value
                                .split(',')
                                .filter(|value| !value.is_empty())
                                .map(str::to_owned)
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default();
                    for beta in crate::file_reference::anthropic_betas(request) {
                        if !betas.contains(&beta) {
                            betas.push(beta);
                        }
                    }
                    if !betas.is_empty() {
                        headers.insert("anthropic-beta".into(), betas.join(","));
                    }
                    headers
                },
            ) as tokedex_core::canonical_execution::RequestHeaders
        }),
        headers,
        transport: tokedex_core::canonical_execution::CanonicalClient::default_transport(),
        classify_http_error: crate::shared::errors::native_http_error_classifier(
            &url_dialect,
            false,
        )?,
        count_tokens,
        document_fetch: None,
        with_defaults: Some(Arc::new(|request| {
            Ok(crate::inline_data::with_inline_data_urls(request))
        })),
        chat_projection: None,
        capture_raw: None,
        capture_raw_event: None,
        capture_secrets: Default::default(),
        // A host sent no stream_options (Mistral) has its stream asked for none.
        stream_usage_option,
        redact_decoded: None,
        decode_invocation: multi_protocol.then(|| {
            Arc::new(move |raw: &Value, model: &str| decode_invocation(raw, &invoking, model))
                as tokedex_core::canonical_execution::DecodeInvocation
        }),
        model_decoder: multi_protocol.then(|| {
            Arc::new(move |model: &str| {
                Box::new(NativeModelStreamDecoder::new(
                    model_streaming.clone(),
                    model.into(),
                ))
                    as Box<dyn tokedex_core::canonical_execution::CanonicalModelDecoder>
            }) as tokedex_core::canonical_execution::NewModelDecoder
        }),
        profile: Arc::new(move |request| {
            let mut profile = provider_profile(&profile_provider, &profile_dialect, request)?;
            if profile_provider != profile_public {
                profile["provider"] = json!(profile_public);
                profile["id"] = json!(format!("{profile_public}:openai-chat"));
            }
            Ok(profile)
        }),
        analyze: Some(Arc::new(move |request| {
            let mut request = request.clone();
            if analysis_dialect == "openai.chat-completions" {
                select_chat_options(&mut request, &analysis_namespace, &analysis_provider);
            }
            let mut report = analyze_native_request(
                &analysis_provider,
                &analysis_dialect,
                &tokedex_core::ir::CanonicalResponseRequest::from_value(request.clone())?,
            )?;

            if analysis_provider != analysis_public {
                for issue in &mut report.issues {
                    if issue.provider_profile_id.is_some() {
                        issue.provider_profile_id = Some(format!("{analysis_public}:openai-chat"));
                    }
                    // The caller's own options went under the name of the host's wire.
                    let (own, wire) = (
                        format!("$.providerOptions.other.{analysis_public}."),
                        format!("$.providerOptions.other.{analysis_provider}."),
                    );
                    if let Some(field) = issue.path.strip_prefix(&wire) {
                        issue.path = format!("{own}{field}");
                    }
                }
            }
            Ok(report)
        })),
        project_public: Some(Arc::new(move |response, request| {
            project_native_response(response, &public_provider, &public_dialect, request)
        })),
        url: Arc::new(move |model, stream| {
            format!(
                "{origin}{}",
                match url_dialect.as_str() {
                    "openai.responses" => "/v1/responses".into(),
                    "anthropic.messages" => "/v1/messages".into(),
                    "google.generate-content" => format!(
                        "/v1beta/models/{model}:{}{}",
                        if stream {
                            "streamGenerateContent"
                        } else {
                            "generateContent"
                        },
                        if stream { "?alt=sse" } else { "" }
                    ),
                    _ => "/v1/chat/completions".into(),
                }
            )
        }),
        encode: Arc::new(move |request| {
            let mut policy = encoding.clone();
            policy.model = request["model"].as_str().unwrap_or("").into();
            let mut request = request.clone();
            if policy.dialect == "openai.chat-completions" {
                select_chat_options(&mut request, &option_namespace, &policy.provider);
            }
            messages_search::encode_client_request(&request, &policy)
        }),
        decode: Arc::new(move |raw, model| {
            let mut policy = decoding.clone();
            policy.model = model.into();
            let search = if policy.dialect == "anthropic.messages" {
                SearchReading::Kept
            } else {
                SearchReading::Unread
            };
            decode_response_for(raw, &policy, model, search)
        }),
        decoder: Arc::new(move |model| {
            let mut policy = streaming.clone();
            policy.model = model.into();
            Box::new(NativeStreamDecoder::new(policy, model.into()).keeping_messages_searches())
        }),
    };
    if let Some(policy) = chat_cache_policy {
        client.chat_projection = Some(tokedex_core::canonical_execution::ChatProjection {
            encode: Arc::new(move |request| {
                let mut policy = policy.clone();
                policy.model = request["model"].as_str().unwrap_or_default().into();
                encode_request(request, &policy)
            }),
            analyze: client.analyze.clone(),
            prepare: Arc::new(crate::canonical_chat::anthropic_chat_request),
            native_defaults: Arc::new(|request, _| Ok(request.clone())),
        });
    } else if matches!(
        chat_dialect.as_str(),
        "openai.chat-completions" | "google.generate-content"
    ) {
        client.chat_projection = Some(crate::chat_scope::projection(
            &client,
            &chat_dialect,
            &chat_host,
        ));
    }
    if let Some(chat) = &mut client.chat_projection {
        let prepare = chat.prepare.clone();
        chat.prepare = Arc::new(move |request| {
            prepare(request).map(|request| crate::inline_data::with_inline_data_urls(&request))
        });
    }
    Ok(client)
}

/// Keeps the one bag of raw options the encoder reads: a host's own, or else `openai`.
fn select_chat_options(request: &mut Value, namespace: &str, provider: &str) {
    let Some(other) = request
        .pointer_mut("/providerOptions/other")
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    let selected = if other.get(namespace).is_some_and(|value| !value.is_null()) {
        namespace
    } else {
        "openai"
    };
    let own = other
        .get(selected)
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    for key in ["openai", namespace, provider] {
        other.remove(key);
    }
    if !own.is_empty() {
        // The encoder reads `openai` too, so a refusal names the bag as the caller did.
        let name = if selected == "openai" {
            "openai"
        } else {
            provider
        };
        other.insert(name.to_owned(), Value::Object(own));
    }
}

pub fn unsupported(path: &str, feature: &str) -> RouterError {
    tokedex_core::errors::mark_candidate_local_refusal(tokedex_core::errors::FidelityError::new(
        vec![tokedex_core::ir::unsupported(path, feature, None)],
        tokedex_core::errors::FidelityPhase::Request,
    ))
    .into()
}

/// Model-specific parameter domains are read from compiled operations.
pub fn provider_profile(
    provider: &str,
    dialect: &str,
    request: &Value,
) -> Result<Value, RouterError> {
    if dialect == crate::bedrock_converse::BEDROCK_CONVERSE {
        return Ok(crate::bedrock_converse::profile());
    }
    if dialect == crate::cohere::COHERE {
        return Ok(crate::cohere::profile());
    }
    let catalogue =
        Catalogue::bundled().map_err(|_| unsupported("$.model", "catalogue unavailable"))?;
    let model = request["model"].as_str().unwrap_or("");
    let deployment = catalogue.compiled()["deployments"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|deployment| {
            deployment["providerId"] == provider
                && deployment["upstreamModelId"] == model
                && deployment["operations"]
                    .as_array()
                    .is_some_and(|operations| {
                        operations
                            .iter()
                            .any(|operation| operation["providerDialectId"] == dialect)
                    })
        });
    let operation = deployment.and_then(|deployment| {
        deployment["operations"]
            .as_array()?
            .iter()
            .find(|operation| operation["providerDialectId"] == dialect)
    });
    let mut effort = operation
        .into_iter()
        .flat_map(|operation| {
            operation["effectiveBehaviorBindings"]
                .as_array()
                .into_iter()
                .flatten()
        })
        .flat_map(|binding| {
            binding["parameterBindings"]
                .as_array()
                .into_iter()
                .flatten()
        })
        .find(|binding| binding["parameterId"] == "reasoning.effort")
        .and_then(|binding| {
            catalogue.registries()["behaviorContract"]["parameterDomains"]
                .as_array()?
                .iter()
                .find(|domain| domain["parameterDomainId"] == binding["parameterDomainId"])
        })
        .map(|domain| domain["domain"]["values"].clone())
        .or_else(|| {
            catalogue
                .google_thinking_levels(model)
                .map(|levels| json!(levels))
        })
        .unwrap_or_else(|| json!([]));
    if dialect == "anthropic.messages"
        && deployment
            .is_some_and(|row| row["native"]["messagesWire"]["disabledThinking"] == "accepted")
        && let Some(named) = effort.as_array_mut()
        && !named.contains(&json!("none"))
    {
        named.push(json!("none"));
    }
    let key = if provider == "xai" && dialect == "openai.responses" {
        "xai.responses"
    } else {
        dialect
    };
    let mut profile = catalogue.facts()["protocolProfiles"][key].clone();
    if !profile.is_object() {
        return Err(unsupported(
            "$.model",
            "provider protocol profile is not installed",
        ));
    }
    profile["provider"] = json!(provider);
    if provider == "openai" {
        profile["id"] = json!(if dialect == "openai.responses" {
            "openai:responses"
        } else {
            "openai:chat_completions"
        });
    } else if dialect == "openai.chat-completions" {
        profile["id"] = json!(format!("{provider}:openai-chat"));
    } else if key == "openai.responses" {
        profile["id"] = json!(format!("{provider}:responses"));
    }
    // Admission forwards levels outside the binding to a model that ignores them.
    let ignores_effort =
        deployment.is_some_and(|row| row["native"]["messagesWire"]["reasoningEffort"] == "ignored");
    if (operation.is_some() && !ignores_effort) || dialect == "google.generate-content" {
        profile["reasoningEffort"] = json!({"named":effort});
    }
    Ok(profile)
}

/// A request after the Messages thinking rewrites, and the losses each one reports.
struct ThinkingRewrite {
    request: Value,
    adaptive_budgeted: bool,
    output_effort_omitted: bool,
    /// A thinking budget beside an output effort left out for a host that refuses the pair.
    budget_omitted: bool,
}

pub(crate) fn set_thinking_budget_field(body: &mut Value, wire: Option<&Value>) {
    let reads_field = wire
        .is_some_and(|wire| wire["thinkingBudgetField"] == "extra_params.thinking_token_budget");
    let budget = body["thinking"]["budget_tokens"].clone();
    if reads_field
        && body["thinking"]["type"] == "enabled"
        && budget.is_number()
        && body["extra_params"]["thinking_token_budget"].is_null()
    {
        body["extra_params"]["thinking_token_budget"] = budget;
    }
}

fn anthropic_thinking_for_policy(
    request: &Value,
    catalogue: &Catalogue,
    policy: &NativePolicy,
) -> Result<ThinkingRewrite, RouterError> {
    anthropic_thinking_request(request, catalogue, policy_messages_wire(catalogue, policy))
}

fn policy_messages_wire<'a>(
    catalogue: &'a Catalogue,
    policy: &'a NativePolicy,
) -> Option<&'a Value> {
    policy.messages_wire.as_ref().or_else(|| {
        catalogue
            .anthropic_messages_wire(policy.catalogue_model.as_deref().unwrap_or(&policy.model))
    })
}

/// Protocol notices accompany the shared profile-owned admission decision.
fn anthropic_thinking_request(
    request: &Value,
    catalogue: &Catalogue,
    wire: Option<&Value>,
) -> Result<ThinkingRewrite, RouterError> {
    let unchanged = |request: Value| ThinkingRewrite {
        request,
        adaptive_budgeted: false,
        output_effort_omitted: false,
        budget_omitted: false,
    };
    let mut result = request.clone();
    let reasoning = &request["reasoning"];
    if !reasoning.is_object()
        || reasoning
            .as_object()
            .is_some_and(|fields| fields.values().all(Value::is_null))
    {
        return Ok(unchanged(result));
    }
    if wire.is_none()
        && reasoning
            .get("budgetTokens")
            .is_some_and(|value| !value.is_null())
        && reasoning
            .get("mode")
            .is_none_or(|mode| mode.is_null() || mode == "manual")
        && reasoning.get("effort").is_none_or(Value::is_null)
    {
        return Ok(unchanged(result));
    }
    let wire =
        wire.ok_or_else(|| unsupported("$.reasoning", "model has no reviewed thinking contract"))?;
    if reasoning
        .get("budgetTokens")
        .is_some_and(|value| !value.is_null())
        && wire["thinkingBlock"] == "absent"
    {
        return Err(unsupported(
            "$.reasoning.budgetTokens",
            "model has no manual thinking block",
        ));
    }
    let mut output_effort_omitted = false;
    let mut budget_omitted = false;
    if reasoning["mode"] == "adaptive"
        && reasoning
            .pointer("/extensions/anthropic.messages/budget_tokens")
            .is_some_and(Value::is_number)
    {
        let budget = reasoning["extensions"]["anthropic.messages"]["budget_tokens"].clone();
        let extension = result["reasoning"]["extensions"]["anthropic.messages"]
            .as_object_mut()
            .expect("thinking extension");
        extension.remove("budget_tokens");
        if extension.is_empty() {
            result["reasoning"]["extensions"]
                .as_object_mut()
                .expect("extensions")
                .remove("anthropic.messages");
        }
        if result["reasoning"]["extensions"]
            .as_object()
            .is_some_and(|fields| fields.is_empty())
        {
            result["reasoning"]
                .as_object_mut()
                .expect("reasoning")
                .remove("extensions");
        }
        // A host that takes adaptive thinking gets the adaptive form; one that
        // refuses the pair loses the budget it would otherwise also refuse.
        budget_omitted =
            wire["adaptiveThinking"] == "accepted" && wire["budgetWithEffort"] == "refused";
        if wire["adaptiveThinking"] != "accepted" {
            result["reasoning"]["mode"] = json!("manual");
            result["reasoning"]["budgetTokens"] = budget;
            if reasoning
                .get("effort")
                .is_some_and(|value| !value.is_null())
                && wire["outputEffort"] != "accepted"
            {
                result["reasoning"]
                    .as_object_mut()
                    .expect("reasoning")
                    .remove("effort");
                output_effort_omitted = true;
            }
        }
    }
    // A host that refuses a thinking budget beside an output effort gets
    // adaptive thinking at that effort, as Messages ingress gives the pair.
    let option_effort = result
        .pointer("/providerOptions/anthropic/outputConfig/effort")
        .cloned();
    let stated_effort = result["reasoning"]
        .get("effort")
        .filter(|value| !value.is_null())
        .cloned()
        .or(option_effort.clone());
    let output_effort = stated_effort
        .as_ref()
        .and_then(Value::as_str)
        .filter(|effort| *effort != "none");
    if let Some(effort) = output_effort
        && wire["refusedEffortWithThinking"] == effort
        && (result["reasoning"]["mode"] == "adaptive"
            || !result["reasoning"]["budgetTokens"].is_null())
    {
        return Err(unsupported(
            "$.reasoning.effort",
            &format!("output effort \"{effort}\" alongside a thinking block"),
        ));
    }
    if output_effort.is_none()
        && let Some(minimum) = wire["minimumThinkingBudgetWithoutEffort"].as_u64()
        && let Some(budget) = result["reasoning"]["budgetTokens"].as_f64()
        && budget < minimum as f64
    {
        return Err(unsupported(
            "$.reasoning.budgetTokens",
            &format!("thinking budget without an output effort must be at least {minimum}"),
        ));
    }
    if wire["budgetWithEffort"] == "refused"
        && result["reasoning"]
            .get("budgetTokens")
            .is_some_and(|value| !value.is_null())
        && output_effort.is_some()
    {
        if wire["adaptiveThinking"] != "accepted" {
            return Err(unsupported(
                "$.reasoning.budgetTokens",
                "a thinking budget beside an output effort, on a host that takes neither the pair nor adaptive thinking",
            ));
        }
        let fields = result["reasoning"].as_object_mut().expect("reasoning");
        fields.remove("budgetTokens");
        fields.insert("mode".into(), json!("adaptive"));
        fields.insert("effort".into(), stated_effort.expect("stated effort"));
        if option_effort.is_some()
            && let Some(config) = result
                .pointer_mut("/providerOptions/anthropic")
                .and_then(Value::as_object_mut)
        {
            config.remove("outputConfig");
        }
        budget_omitted = true;
    }
    let reasoning = &result["reasoning"];
    // A raw Responses field is refused by name, whatever the effort.
    let extended = reasoning["extensions"]
        .as_object()
        .is_some_and(|held| held.keys().any(|dialect| dialect != "openai.responses"));
    if reasoning["effort"] == "none"
        && (reasoning.get("mode").is_some_and(|v| !v.is_null())
            || reasoning.get("budgetTokens").is_some_and(|v| !v.is_null())
            || extended)
    {
        return Err(unsupported(
            "$.reasoning",
            "disabled thinking cannot be combined with a mode, budget or extensions",
        ));
    }
    if reasoning.get("budgetTokens").is_some_and(|v| !v.is_null())
        && reasoning.get("effort").is_some_and(|v| !v.is_null())
        && wire["outputEffort"] != "accepted"
    {
        return Err(unsupported(
            "$.reasoning.effort",
            "model has no output effort beside a manual token budget",
        ));
    }
    let adaptive = reasoning["mode"] == "adaptive"
        && reasoning.get("budgetTokens").is_none_or(Value::is_null)
        && wire["adaptiveThinking"] != "accepted";
    let named = reasoning.get("mode").is_none_or(Value::is_null)
        && reasoning.get("budgetTokens").is_none_or(Value::is_null)
        && reasoning["effort"].is_string()
        && reasoning["effort"] != "none"
        && wire["outputEffort"] != "accepted";
    if reasoning["mode"] == "manual" && reasoning.get("budgetTokens").is_none_or(Value::is_null) {
        return Err(unsupported(
            "$.reasoning.budgetTokens",
            "manual thinking requires a token budget",
        ));
    }
    if !adaptive && !named {
        return Ok(ThinkingRewrite {
            request: result,
            adaptive_budgeted: false,
            output_effort_omitted,
            budget_omitted,
        });
    }
    if wire["thinkingBlock"] == "absent" {
        return Err(unsupported(
            "$.reasoning",
            "model has no manual thinking block",
        ));
    }
    let effort = reasoning
        .get("effort")
        .filter(|value| !value.is_null())
        .unwrap_or(&catalogue.facts()["anthropic"]["adaptiveDefaultEffort"]);
    let tiers = &catalogue.facts()["anthropic"]["manualEffortBudgetTokens"];
    let tier = tiers
        .get(effort.as_str().unwrap_or(""))
        .and_then(Value::as_u64);
    // Above the reviewed ladder, the budget can be capped only when
    // output_config.effort still carries the requested depth on the wire.
    let carries_effort =
        adaptive && reasoning["effort"].is_string() && wire["outputEffort"] == "accepted";
    if tier.is_none() && !carries_effort {
        return Err(unsupported(
            "$.reasoning.effort",
            "requested effort has no reviewed manual thinking tier",
        ));
    }
    let maximum = request["maxOutputTokens"].as_f64().or_else(|| {
        request["model"]
            .as_str()
            .and_then(|model| catalogue.anthropic_max_output_tokens(model))
            .map(|limit| limit as f64)
    });
    let budget = tiers
        .as_object()
        .into_iter()
        .flat_map(|mapping| mapping.values())
        .filter_map(Value::as_u64)
        .filter(|budget| tier.is_none_or(|tier| *budget <= tier))
        .filter(|budget| maximum.is_none_or(|maximum| (*budget as f64) < maximum))
        .max()
        .ok_or_else(|| {
            unsupported(
                "$.maxOutputTokens",
                "maximum leaves no room for a reviewed thinking tier",
            )
        })?;
    result["reasoning"]["budgetTokens"] = json!(budget);
    if adaptive {
        result["reasoning"]["mode"] = json!("manual");
    }
    if named || wire["outputEffort"] != "accepted" {
        result["reasoning"]
            .as_object_mut()
            .expect("reasoning")
            .remove("effort");
    }
    Ok(ThinkingRewrite {
        request: result,
        adaptive_budgeted: adaptive,
        output_effort_omitted,
        budget_omitted,
    })
}

/// What a Messages caller's document asks for beyond its bytes, on an API with no field for it.
fn document_analysis(
    request: &Value,
    dialect: &str,
    profile: &Value,
    policy: tokedex_core::ir::FidelityPolicy,
) -> Result<tokedex_core::ir::FidelityReport, RouterError> {
    use tokedex_core::ir::{Fidelity, fidelity_report};
    let (family, target) = match dialect {
        "openai.responses" => ("openai", "The Responses API"),
        "openai.chat-completions" => ("openai", "Chat Completions"),
        "google.generate-content" => ("google", "Gemini"),
        _ => return Ok(fidelity_report(vec![], policy, vec![])),
    };
    let mut contexts = Vec::new();
    let mut citations = Vec::new();
    let mut replayed = Vec::new();
    for root in ["instructions", "input"] {
        for (index, item) in request[root].as_array().into_iter().flatten().enumerate() {
            for carrier in ["content", "output"] {
                for (part_index, part) in item[carrier].as_array().into_iter().flatten().enumerate()
                {
                    let path = format!("$.{root}[{index}].{carrier}[{part_index}]");
                    if matches!(part["type"].as_str(), Some("input_file" | "input_image")) {
                        if part
                            .pointer("/extensions/anthropic.messages/context")
                            .is_some_and(Value::is_string)
                        {
                            contexts.push(format!("{path}.extensions.anthropic.messages.context"));
                        }
                        if part.pointer("/extensions/anthropic.messages/citations/enabled")
                            == Some(&Value::Bool(true))
                        {
                            citations
                                .push(format!("{path}.extensions.anthropic.messages.citations"));
                        }
                    }
                    if item["type"] == "message"
                        && item["role"] == "assistant"
                        && part["type"] == "output_text"
                        && part["annotations"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .any(|annotation| {
                                annotation["type"] == "provider_citation"
                                    && annotation["dialect"] == "anthropic.messages"
                            })
                    {
                        replayed.push(format!("{path}.annotations"));
                    }
                }
            }
        }
    }
    let mut issues = Vec::new();
    if !contexts.is_empty() {
        let sent = if contexts.len() == 1 {
            "one document's context is".into()
        } else {
            format!("{} documents' contexts are", contexts.len())
        };
        let mut issue = tokedex_core::ir::unsupported(&contexts[0], "document context", None);
        issue.code = Some(format!("provider.{family}.document_context_inlined"));
        issue.fidelity = Fidelity::LosslessTransform;
        issue.reason = Some(format!(
            "{target} has no document context field, so {sent} sent as text just before the document."
        ));
        issues.push(issue);
    }
    if !replayed.is_empty() {
        let sent = if replayed.len() == 1 {
            "one cited text is".into()
        } else {
            format!("{} cited texts are", replayed.len())
        };
        let mut issue = tokedex_core::ir::unsupported(&replayed[0], "replayed citations", None);
        issue.code = Some(format!("provider.{family}.replayed_citations_omitted"));
        issue.fidelity = Fidelity::LosslessTransform;
        issue.reason = Some(format!(
            "{target} takes no citations in history, so {sent} replayed without them."
        ));
        issues.push(issue);
    }
    let mut report = fidelity_report(issues, policy, vec![]);
    if !citations.is_empty() {
        let asked = if citations.len() == 1 {
            "a document asks".into()
        } else {
            format!("{} documents ask", citations.len())
        };
        let mut issue = tokedex_core::ir::unsupported("$.input", "document citations", None);
        issue.code = Some(format!(
            "provider.degradation.{family}.document_citations_omitted"
        ));
        issue.related_paths = Some(citations);
        issue.reason = Some(format!(
            "{asked} for citations, which only an Anthropic Messages upstream returns; {target} cannot."
        ));
        let extra = tokedex_core::ir::apply_provider_degradations(
            profile,
            &std::collections::BTreeSet::from(["document.citations".into()]),
            vec![issue],
            policy,
        )?;
        report.fidelity = report.fidelity.max(extra.fidelity);
        report.issues.extend(extra.issues);
        report.degradations.extend(extra.degradations);
    }
    Ok(report)
}

fn located_input_parts(request: &Value) -> impl Iterator<Item = (&Value, String, bool)> {
    ["instructions", "input"]
        .into_iter()
        .flat_map(move |field| {
            request[field]
                .as_array()
                .into_iter()
                .flatten()
                .enumerate()
                .flat_map(move |(index, item)| {
                    let carrier = match item["type"].as_str() {
                        Some("message") => "content",
                        Some("function_call_output" | "custom_tool_call_output") => "output",
                        _ => "",
                    };
                    item[carrier]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .enumerate()
                        .map(move |(part, value)| {
                            (
                                value,
                                format!("$.{field}[{index}].{carrier}[{part}]"),
                                carrier == "output",
                            )
                        })
                })
        })
}

fn file_name_issues(request: &Value, dialect: &str) -> Vec<tokedex_core::ir::FidelityIssue> {
    use tokedex_core::ir::{Fidelity, FidelityIssue};
    let (code, reason) = match dialect {
        "openai.responses" => (
            "provider.openai.file_name_omitted",
            "The Responses API takes a file name only beside inline bytes, and sends an image file as an image",
        ),
        "openai.chat-completions" => (
            "provider.openai.file_name_omitted",
            "Chat Completions takes a file name only beside inline document bytes, and sends an image, audio or video file in that medium's own part",
        ),
        "anthropic.messages" => (
            "provider.anthropic.file_name_omitted",
            "Anthropic sends an image file as an image block, which has no title",
        ),
        "google.generate-content" => (
            "provider.google.file_name_omitted",
            "Gemini file parts have no name field",
        ),
        _ => return vec![],
    };
    let mut paths = Vec::new();
    for (part, path, _) in located_input_parts(request) {
        if part["type"] != "input_file" || part["filename"].as_str().is_none_or(str::is_empty) {
            continue;
        }
        let image = part["source"]["mediaType"]
            .as_str()
            .is_some_and(|media| media.trim().to_ascii_lowercase().starts_with("image/"));
        let omitted = match dialect {
            "openai.responses" => part["source"]["type"] != "base64" || image,
            "google.generate-content" => true,
            "openai.chat-completions" => {
                image
                    || part["source"]["type"] == "file_id"
                    || part["source"]["mediaType"].as_str().is_some_and(|mime| {
                        mime.trim().to_ascii_lowercase().starts_with("audio/")
                            || mime.trim().to_ascii_lowercase().starts_with("video/")
                    })
            }
            _ => image,
        };
        if omitted {
            paths.push(format!("{path}.filename"));
        }
    }
    let Some(path) = paths.first() else {
        return vec![];
    };
    let sent = if paths.len() == 1 {
        "one file is sent without its name".into()
    } else {
        format!("{} files are sent without their names", paths.len())
    };
    vec![FidelityIssue {
        code: Some(code.into()),
        path: path.clone(),
        related_paths: None,
        feature: "file name".into(),
        fidelity: Fidelity::Native,
        reason: Some(format!("{reason}, so {sent}.")),
        provider_profile_id: None,
    }]
}

pub fn encrypted_reasoning_requested(request: &Value) -> bool {
    request["include"]
        .as_array()
        .is_some_and(|values| values.len() == 1 && values[0] == "reasoning.encrypted_content")
}

#[derive(Debug, PartialEq, Eq)]
pub enum ChatReasoningReplay {
    Text(String),
    Mismatch,
}

/// Public xAI identity takes precedence over a decoder's OpenAI reference kind.
pub fn xai_reasoning_origin(item: &Value) -> bool {
    if item["type"] != "reasoning" && item["type"] != "item_reference" {
        return false;
    }
    item["id"]
        .as_str()
        .is_some_and(|id| id.starts_with("rs_xai_"))
        || item["type"] == "reasoning"
            && item["providerState"][0]["type"] == "openai.reasoning"
            && item["providerState"][0]["itemId"]
                .as_str()
                .is_some_and(|id| id.starts_with("rs_xai_"))
}

fn xai_reasoning_reference(item: &Value) -> bool {
    let state = item["providerState"]
        .as_array()
        .and_then(|states| states.first());
    item["type"] == "reasoning"
        && xai_reasoning_origin(item)
        && state.is_none_or(|state| {
            state["type"] == "openai.reasoning" && state.get("encryptedContent").is_none()
        })
        && item["encryptedContent"].as_str().is_none_or(str::is_empty)
}

fn xai_foreign_reasoning_state(item: &Value) -> bool {
    if item["type"] == "compaction" || item["type"] == "context_compaction" {
        return true;
    }
    item["type"] == "reasoning"
        && !xai_reasoning_reference(item)
        && item["providerState"]
            .as_array()
            .and_then(|states| states.first())
            .map_or_else(
                || {
                    item["encryptedContent"]
                        .as_str()
                        .is_some_and(|value| !value.is_empty())
                },
                |state| state["type"] != "xai.reasoning",
            )
}

fn xai_foreign_reasoning_issue(
    profile: &Value,
) -> Result<tokedex_core::ir::FidelityIssue, RouterError> {
    let rule = profile["degradations"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|rule| rule["source"] == "xai.foreign_reasoning_state")
        .ok_or_else(|| unsupported("$.profile.degradations", "missing xAI replay admission"))?;
    serde_json::from_value(json!({"code":rule["code"],"path":rule["path"],"feature":rule["feature"],"fidelity":"unsupported","reason":rule["reason"]}))
        .map_err(|_| unsupported("$.profile.degradations", "invalid xAI replay admission"))
}

/// Whether a reasoning item's summary says anything: Kimi Code replays an empty one.
fn has_summary_text(item: &Value) -> bool {
    item["summary"]
        .as_array()
        .is_some_and(|summary| summary.iter().any(|part| part["text"].as_str() != Some("")))
}

/// Visible Chat history and canonical plain envelopes are not opaque provider state.
pub fn chat_reasoning_replay(item: &Value, include_requested: bool) -> Option<ChatReasoningReplay> {
    use base64::Engine as _;
    let content = item["content"].as_array()?;
    if item["type"] != "reasoning"
        || content
            .iter()
            .any(|part| part.get("providerState").is_some())
    {
        return None;
    }
    let encrypted = item
        .get("encryptedContent")
        .filter(|value| !value.is_null());
    if let Some(states) = item.get("providerState") {
        let states = states.as_array()?;
        if states.len() != 1
            || states[0]["type"] != "openai.reasoning"
            || states[0].get("itemId") != item.get("id")
            || states[0]
                .get("encryptedContent")
                .filter(|value| !value.is_null())
                != encrypted
        {
            return None;
        }
    }
    let visible: String = content
        .iter()
        .map(|part| part["text"].as_str().unwrap_or(""))
        .collect();
    // OpenCode echoes the envelope's text as its summary, Grok Build as summary and content.
    let summary: Option<String> = has_summary_text(item).then(|| {
        item["summary"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|part| part["text"].as_str().unwrap_or(""))
            .collect()
    });
    let Some(encrypted) = encrypted else {
        return (summary.is_none() && !content.is_empty())
            .then_some(ChatReasoningReplay::Text(visible));
    };
    if !include_requested {
        return None;
    }
    let prefix = "tokedex.plain-reasoning.v1:";
    let encoded = encrypted.as_str()?.strip_prefix(prefix)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .ok()?;
    let text = String::from_utf8(bytes).ok()?;
    // The reference TextDecoder strips a leading BOM, so such bytes cannot
    // survive the canonical envelope's exact decode/re-encode custody check.
    if text.starts_with('\u{feff}') {
        return None;
    }
    if base64::engine::general_purpose::STANDARD.encode(text.as_bytes()) != encoded {
        return None;
    }
    if summary.is_some_and(|summary| summary != text) {
        return None;
    }
    Some(if !content.is_empty() && visible != text {
        ChatReasoningReplay::Mismatch
    } else {
        ChatReasoningReplay::Text(text)
    })
}

#[derive(Default)]
struct MessagesAssistantGroups {
    previous: Option<String>,
    closed: std::collections::BTreeSet<String>,
}

impl MessagesAssistantGroups {
    fn observe(
        &mut self,
        role: &str,
        group: Option<&str>,
    ) -> Option<tokedex_core::ir::FidelityIssue> {
        if role == "assistant" {
            if group.is_some() && self.previous.as_deref() == group {
                return None;
            }
            if group.is_some_and(|group| self.closed.contains(group)) {
                return Some(tokedex_core::ir::unsupported(
                    "$.input",
                    "split assistantMessageId group",
                    None,
                ));
            }
        }
        if let Some(previous) = self.previous.take() {
            self.closed.insert(previous);
        }
        self.previous = if role == "assistant" {
            group.map(str::to_owned)
        } else {
            None
        };
        None
    }
}

fn messages_reasoning_issue(
    item: &Value,
    path: &str,
    origin: MessagesThinkingOrigin,
) -> Option<tokedex_core::ir::FidelityIssue> {
    if item["type"] == "function_call"
        && (names_caller(item)
            || item.get("namespace").is_some()
            || item.get("providerState").is_some())
    {
        return Some(tokedex_core::ir::unsupported(
            path,
            "function call metadata/replay state",
            None,
        ));
    }
    if item["type"] != "reasoning" {
        return None;
    }
    let state = &item["providerState"][0];
    let encrypted = item
        .get("encryptedContent")
        .is_some_and(|value| !value.is_null());
    let (suffix, feature, code, reason) = if state["type"] == "openai.reasoning" || encrypted {
        (
            if item.get("providerState").is_some() {
                ".providerState"
            } else {
                ".encryptedContent"
            },
            "OpenAI encrypted reasoning or compaction replay state",
            Some("provider.fidelity.anthropic.encrypted_reasoning_replay"),
            Some(
                "Anthropic cannot interpret or replay OpenAI encrypted reasoning or compaction state.",
            ),
        )
    } else if state["type"] == "xai.reasoning" {
        (
            ".providerState",
            "xAI encrypted reasoning replay state",
            Some("provider.fidelity.anthropic.encrypted_reasoning_replay"),
            Some("Anthropic cannot interpret or replay xAI encrypted reasoning."),
        )
    } else if item.get("providerState").is_some()
        && state["type"] != origin.state_type()
        && !(origin == MessagesThinkingOrigin::Anthropic
            && state["type"] == "anthropic.redacted_thinking")
    {
        (
            ".providerState",
            "foreign signed reasoning state",
            None,
            None,
        )
    } else if item.get("providerState").is_none()
        && item["summary"]
            .as_array()
            .is_some_and(|summary| !summary.is_empty())
    {
        (
            ".summary",
            "OpenAI reasoning-summary replay",
            Some("provider.fidelity.anthropic.reasoning_summary_replay"),
            Some(
                "Anthropic cannot replay an OpenAI Responses reasoning-summary item as native history.",
            ),
        )
    } else if item["content"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|part| part.get("providerState").is_some())
    {
        (
            ".content",
            "content-level replay state on Anthropic reasoning",
            None,
            None,
        )
    } else if state["type"] == origin.state_type()
        && item["content"]
            .as_array()
            .is_some_and(|parts| parts.len() > 1)
    {
        (
            ".content",
            "signed Anthropic thinking block shape",
            None,
            None,
        )
    } else if state["type"] == "anthropic.redacted_thinking"
        && item["content"]
            .as_array()
            .is_some_and(|parts| !parts.is_empty())
    {
        (
            ".content",
            "redacted Anthropic thinking with ordinary content",
            None,
            None,
        )
    } else {
        return None;
    };
    let mut issue = tokedex_core::ir::unsupported(&format!("{path}{suffix}"), feature, reason);
    issue.code = code.map(str::to_owned);
    if code.is_some() {
        issue.related_paths = Some(vec![format!("{path}.id")]);
    }
    Some(issue)
}

fn chat_host(provider: &str) -> Result<Option<&'static Value>, RouterError> {
    let catalogue =
        Catalogue::bundled().map_err(|_| unsupported("$.model", "catalogue unavailable"))?;
    Ok(catalogue.facts()["openAiCompatibleHosts"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|host| host["providerId"] == provider))
}

fn request_chat_host(
    provider: &str,
    compatible_binding: Option<bool>,
) -> Result<Option<&'static Value>, RouterError> {
    if compatible_binding == Some(false) {
        return Ok(None);
    }
    chat_host(provider)
}

/// The reviewed host's complete request property list, when its schema refuses any other.
fn request_fields(policy: &NativePolicy) -> Option<&Vec<Value>> {
    policy.chat_wire("requestFields").as_array()
}

fn closed_schema_refusal(host: &Value, issues: Vec<(String, String)>) -> RouterError {
    let reason = format!(
        "{}'s Chat Completions has no field for this and refuses unknown ones",
        host["displayName"].as_str().unwrap_or("The host")
    );
    tokedex_core::errors::mark_candidate_local_refusal(tokedex_core::errors::FidelityError::new(
        issues
            .iter()
            .map(|(path, feature)| tokedex_core::ir::unsupported(path, feature, Some(&reason)))
            .collect(),
        tokedex_core::errors::FidelityPhase::Request,
    ))
    .into()
}

fn string_content_refusal(path: &str) -> RouterError {
    tokedex_core::errors::mark_candidate_local_refusal(tokedex_core::errors::FidelityError::new(
        vec![tokedex_core::ir::unsupported(
            path,
            "non-text message content",
            Some("this host takes message content as a string only"),
        )],
        tokedex_core::errors::FidelityPhase::Request,
    ))
    .into()
}

/// A message's encoded content as one string on a host that takes no content list (Sarvam's):
/// its text parts are joined, and any other part is refused.
fn host_content(native: Value, path: &str, policy: &NativePolicy) -> Result<Value, RouterError> {
    let Some(parts) = native
        .as_array()
        .filter(|_| policy.chat_wire("stringMessageContent") == true)
    else {
        return Ok(native);
    };
    if parts.iter().any(|part| part["type"] != "text") {
        return Err(string_content_refusal(path));
    }
    Ok(json!(
        parts
            .iter()
            .filter_map(|part| part["text"].as_str())
            .collect::<String>()
    ))
}

fn closed_schema_refuse(policy: &NativePolicy, path: &str, feature: &str) -> RouterError {
    closed_schema_refusal(
        policy.chat_wire_row(),
        vec![(path.to_owned(), feature.to_owned())],
    )
}

/// Refuses native factory defaults a closed request schema has no property for, as the raw
/// options they are, before any is lifted into a canonical control.
pub fn refuse_closed_schema_defaults(
    defaults: &serde_json::Map<String, Value>,
    host: &Value,
    namespace: &str,
) -> Result<(), RouterError> {
    refuse_closed_schema_fields(host, [("providerOptions.other", namespace, defaults)])
}

fn refuse_closed_schema_fields<'a>(
    host: &Value,
    bags: impl IntoIterator<Item = crate::chat_scope::Bag<'a>>,
) -> Result<(), RouterError> {
    let Some(fields) = host["requestFields"].as_array() else {
        return Ok(());
    };
    let mut issues = Vec::new();
    for (location, name, bag) in bags {
        for key in bag.keys() {
            if !fields.iter().any(|field| field == key.as_str()) {
                issues.push((
                    format!("$.{location}.{name}.{key}"),
                    format!("request field {key}"),
                ));
            }
        }
    }
    if issues.is_empty() {
        Ok(())
    } else {
        Err(closed_schema_refusal(host, issues))
    }
}

/// Refuses the raw options left in the Chat bags the flat Chat projection spreads into the body,
/// when a closed request schema has no property for them.
pub fn refuse_closed_schema_bag(
    request: &Value,
    host: &Value,
    provider: &str,
) -> Result<(), RouterError> {
    refuse_closed_schema_fields(
        host,
        crate::chat_scope::bags(request, "openai.chat-completions", provider),
    )
}

/// A Chat host carries reasoning as `reasoning` or `reasoning_content`, read as TypeScript does:
/// `reasoning` is taken when both are present. On the compiled OpenAI-compatible lane (`exact`)
/// the two must also agree, since taking either of two different values would drop or
/// duplicate reasoning; the refusal names only the field pair, never the provider's text.
fn chat_reasoning<'a>(
    carrier: &'a Value,
    path: &str,
    exact: bool,
) -> Result<Option<&'a str>, RouterError> {
    match (
        carrier["reasoning"].as_str(),
        carrier["reasoning_content"].as_str(),
    ) {
        (Some(reasoning), Some(content)) if exact && reasoning != content => Err(malformed(
            format!("{path}: reasoning and reasoning_content disagree"),
        )),
        (reasoning, content) => Ok(reasoning.or(content)),
    }
}

fn malformed(message: String) -> RouterError {
    unsupported("$", &message)
}

fn text_chunk(chunk: &serde_json::Map<String, Value>, at: &str) -> Result<String, RouterError> {
    chunk
        .get("text")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| malformed(format!("{at}.text: expected string")))
}

fn js_type(chunk: &serde_json::Map<String, Value>) -> String {
    chunk
        .get("type")
        .map_or_else(|| "undefined".to_owned(), Value::to_string)
}

/// Mistral's assistant content chunks as `(reasoning, text, open)` fragments, in order.
/// Anything but text, and thinking made of text, fails the turn rather than reading as an
/// empty one. Buffered and streamed content both read through this, so consecutive fragments
/// of one lane join and an empty thinking chunk splits nothing. Empty text is dropped; a
/// thinking chunk with no text stays as one empty fragment, which only says whether the
/// reasoning before it is still open, as a closing chunk does.
fn chunk_lanes(content: &[Value], path: &str) -> Result<Vec<(bool, String, bool)>, RouterError> {
    let mut fragments = Vec::new();
    for (index, raw) in content.iter().enumerate() {
        let at = format!("{path}[{index}]");
        let chunk = raw
            .as_object()
            .ok_or_else(|| malformed(format!("{at}: expected object")))?;
        if chunk.get("type").is_some_and(|kind| kind == "text") {
            fragments.push((false, text_chunk(chunk, &at)?, false));
            continue;
        }
        if chunk.get("type").is_none_or(|kind| kind != "thinking") {
            return Err(malformed(format!(
                "{at}.type: unsupported Mistral content chunk {}",
                js_type(chunk)
            )));
        }
        if chunk
            .get("closed")
            .is_some_and(|closed| !closed.is_boolean())
        {
            return Err(malformed(format!("{at}.closed: expected a boolean")));
        }
        // The canonical reasoning item has no carrier Mistral's signature could be replayed from.
        if chunk
            .get("signature")
            .is_some_and(|signature| !signature.is_null() && *signature != "")
        {
            return Err(malformed(format!(
                "{at}.signature: a signed Mistral thinking chunk cannot be replayed, so it is refused"
            )));
        }
        let thinking = chunk
            .get("thinking")
            .and_then(Value::as_array)
            .ok_or_else(|| malformed(format!("{at}.thinking: expected a chunk list")))?;
        let open = chunk.get("closed").is_some_and(|closed| *closed == false);
        let mut texts = Vec::new();
        for (inner_index, inner) in thinking.iter().enumerate() {
            let inner_at = format!("{at}.thinking[{inner_index}]");
            let inner = inner
                .as_object()
                .ok_or_else(|| malformed(format!("{inner_at}: expected object")))?;
            match inner.get("type").and_then(Value::as_str) {
                Some("text") => texts.push(text_chunk(inner, &inner_at)?),
                Some(kind @ ("reference" | "tool_reference")) => {
                    return Err(malformed(format!(
                        "{inner_at}.type: a {kind} chunk comes from a Mistral built-in tool this adapter does not offer"
                    )));
                }
                _ => {
                    return Err(malformed(format!(
                        "{inner_at}.type: unsupported Mistral thinking chunk {}",
                        js_type(inner)
                    )));
                }
            }
        }
        texts.retain(|text| !text.is_empty());
        if texts.is_empty() {
            texts.push(String::new());
        }
        fragments.extend(texts.into_iter().map(|text| (true, text, open)));
    }
    fragments.retain(|(reasoning, text, _)| *reasoning || !text.is_empty());
    Ok(fragments)
}

/// A token logprob stream has no single text part to sit on once content is a chunk list.
fn refuse_chunk_logprobs(logprobs: &Value, path: &str) -> Result<(), RouterError> {
    if logprobs.is_object() {
        return Err(malformed(format!(
            "{path}: token logprobs beside Mistral content chunks cannot be placed"
        )));
    }
    Ok(())
}

/// A host may send a call's arguments as the object itself (Mistral); anything else but a
/// string is malformed there.
fn object_call_arguments(value: Option<&Value>, path: &str) -> Result<Option<String>, RouterError> {
    match value {
        None => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        Some(value @ Value::Object(_)) => Ok(Some(value.to_string())),
        Some(_) => Err(malformed(format!("{path}: expected a string or an object"))),
    }
}

fn summary_repeats_reasoning(item: &Value) -> bool {
    let text = |field: &str| -> String {
        item[field]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|part| part["text"].as_str())
            .collect()
    };
    text("summary") == text("content")
}

fn google_history_issue(
    item: &Value,
    path: &str,
    best_effort: bool,
) -> Option<tokedex_core::ir::FidelityIssue> {
    if item["type"] != "reasoning" {
        return None;
    }
    let state = item["providerState"][0]["type"].as_str();
    let held = best_effort
        && matches!(
            state,
            Some("anthropic.thinking" | "anthropic.redacted_thinking")
        );
    if held {
        return None;
    }
    let replay = match state {
        Some("minimax.thinking") => Some((
            "foreign_reasoning_replay",
            "MiniMax signed reasoning replay state",
            "Gemini cannot interpret or replay MiniMax signed thinking.",
        )),
        Some("anthropic.thinking" | "anthropic.redacted_thinking") => Some((
            "foreign_reasoning_replay",
            "Anthropic signed reasoning replay state",
            "Gemini cannot interpret or replay an Anthropic thinking block echoed through the Responses dialect.",
        )),
        Some("bedrock.reasoning" | "bedrock.redacted_reasoning") => Some((
            "foreign_reasoning_replay",
            "Bedrock signed reasoning replay state",
            "Gemini cannot interpret or replay Bedrock Converse signed reasoning.",
        )),
        Some("xai.reasoning") => Some((
            "encrypted_reasoning_replay",
            "xAI encrypted reasoning replay state",
            "Gemini cannot interpret or replay xAI encrypted reasoning.",
        )),
        Some("openai.reasoning") => Some((
            "encrypted_reasoning_replay",
            "OpenAI encrypted reasoning or compaction replay state",
            "Gemini cannot interpret or replay OpenAI encrypted reasoning or compaction state.",
        )),
        _ => None,
    }
    .or_else(|| {
        item.get("encryptedContent")
            .filter(|value| !value.is_null())
            .map(|_| (
                "encrypted_reasoning_replay",
                "OpenAI encrypted reasoning or compaction replay state",
                "Gemini cannot interpret or replay OpenAI encrypted reasoning or compaction state.",
            ))
    });
    let (code, feature, reason, suffix) = if let Some((code, feature, reason)) = replay {
        (
            code,
            feature,
            reason,
            if item.get("providerState").is_some() {
                ".providerState"
            } else {
                ".encryptedContent"
            },
        )
    } else if item["summary"]
        .as_array()
        .is_some_and(|parts| !parts.is_empty())
        // A summary that only repeats the item's own reasoning text adds nothing, so it is dropped.
        && !summary_repeats_reasoning(item)
    {
        (
            "reasoning_summary_replay",
            "OpenAI reasoning-summary replay",
            "Gemini cannot replay an OpenAI Responses reasoning-summary item as native history.",
            ".summary",
        )
    } else {
        return None;
    };
    let mut issue =
        tokedex_core::ir::unsupported(&format!("{path}{suffix}"), feature, Some(reason));
    issue.code = Some(format!("provider.fidelity.google.{code}"));
    issue.related_paths = Some(vec![format!("{path}.id")]);
    Some(issue)
}

fn google_signature_issue(
    item: &Value,
    path: &str,
    owner_path: &str,
) -> Option<tokedex_core::ir::FidelityIssue> {
    let states = item.get("providerState")?.as_array();
    let reason = if states.is_none_or(|states| states.len() != 1) {
        Some("Google requires exactly one thoughtSignature replay state")
    } else {
        let state = &states.expect("one state")[0];
        (state["type"] != "google.thought_signature"
            || state["signature"].as_str().is_none_or(str::is_empty)
            || state["encoding"] != "base64")
            .then_some("the replay state is not a valid Google thoughtSignature carrier")
    }?;
    let mut issue = tokedex_core::ir::unsupported(
        &format!("{path}.providerState"),
        "Google thought-signature replay",
        Some(reason),
    );
    issue.code = Some("provider.fidelity.google.thought_signature_replay".into());
    issue.related_paths = Some(vec![
        format!("{owner_path}.assistantMessageId"),
        format!("{owner_path}.id"),
    ]);
    Some(issue)
}

/// The tool a named choice forces on a host that refuses a named `tool_choice`:
/// it is sent as `required` with that tool the only one declared.
fn named_choice_as_required<'a>(request: &'a Value, host: Option<&Value>) -> Option<&'a str> {
    let host = host.filter(|host| host["namedToolChoiceAsRequired"] == true)?;
    let choice = request["toolChoice"].as_object()?;
    let custom = host["customToolsAsStringFunctions"] == true;
    if choice.get("type") != Some(&json!("function"))
        && !(custom && choice.get("type") == Some(&json!("custom")))
    {
        return None;
    }
    let name = choice.get("name")?.as_str()?;
    request["tools"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|tool| {
            matches!(tool["type"].as_str(), Some("function" | "custom")) && tool["name"] == name
        })
        .then_some(name)
}

const NAMED_TOOL_CHOICE_AS_REQUIRED: &str =
    "provider.openai_compatible.named_tool_choice_as_required";
const REQUIRED_TOOL_CHOICE_WHILE_THINKING: &str =
    "provider.constraint.openai_compatible.required_tool_choice_while_thinking";
const STOP_REFUSED: &str = "provider.constraint.openai_compatible.stop_refused";
const NONE_TOOL_CHOICE_REFUSED: &str =
    "provider.constraint.openai_compatible.none_tool_choice_refused";
const MAX_TOKENS_DOES_NOT_BOUND_REASONING: &str =
    "provider.constraint.openai_compatible.max_tokens_does_not_bound_reasoning";

fn unbounded_max_tokens_issue(location: &str, name: &str) -> tokedex_core::ir::FidelityIssue {
    let mut issue = tokedex_core::ir::unsupported(
        &format!("$.{location}.{name}.max_tokens"),
        "max_tokens passthrough",
        Some(
            "This host does not bound reasoning output by max_tokens; set the canonical output cap, which is sent as max_completion_tokens.",
        ),
    );
    issue.code = Some(MAX_TOKENS_DOES_NOT_BOUND_REASONING.into());
    issue.related_paths = Some(vec!["$.maxOutputTokens".into()]);
    issue
}

fn assistant_history_issue(
    request: &Value,
    dialect: &str,
) -> Option<tokedex_core::ir::FidelityIssue> {
    use tokedex_core::ir::unsupported;
    if request.pointer("/extensions/tokedex.chat-public/unrepresentableAssistantFields")
        == Some(&Value::Bool(true))
    {
        return Some(unsupported(
            "$.messages",
            "assistant reasoning or signed replay state on a Chat cross-dialect Group",
            Some(
                "the public Chat wire has no verified carrier for target-specific reasoning replay",
            ),
        ));
    }
    if !matches!(
        dialect,
        "openai.chat-completions" | "anthropic.messages" | "google.generate-content"
    ) {
        return None;
    }
    for field in ["instructions", "input"] {
        for (index, item) in request[field].as_array().into_iter().flatten().enumerate() {
            if item["type"] != "message" || item["role"] != "assistant" {
                continue;
            }
            for (part_index, part) in item["content"].as_array().into_iter().flatten().enumerate() {
                let path = format!("$.{field}[{index}].content[{part_index}]");
                if part["type"] == "refusal" && dialect != "openai.chat-completions" {
                    return Some(unsupported(&path, "refusal", None));
                }
                if part["type"] != "output_text" {
                    continue;
                }
                let foreign = part["annotations"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|entry| {
                        entry["type"] != "provider_citation"
                            || entry["dialect"] != "anthropic.messages"
                    });
                if dialect == "anthropic.messages" {
                    if part.get("logprobs").is_some() {
                        return Some(unsupported(&format!("{path}.logprobs"), "logprobs", None));
                    }
                    if let Some(annotation) = foreign {
                        return Some(unsupported(
                            &format!("{path}.annotations"),
                            annotation["type"].as_str().unwrap_or("annotation"),
                            None,
                        ));
                    }
                } else if foreign.is_some() || part.get("logprobs").is_some() {
                    let feature = if dialect == "openai.chat-completions" {
                        "annotations/logprobs in replay"
                    } else {
                        "annotations/logprobs"
                    };
                    return Some(unsupported(&path, feature, None));
                }
            }
        }
    }
    None
}

/// Zero is no penalty, so Gemini is not sent it: some models refuse the field at any value.
fn asks_for_penalty(value: &Value) -> bool {
    value.as_f64().is_some_and(|penalty| penalty != 0.0)
}

fn pdf_detail_issues(
    request: &Value,
    provider: Option<&str>,
    dialect: &str,
) -> Vec<tokedex_core::ir::FidelityIssue> {
    let target = match dialect {
        "openai.chat-completions" => "Chat Completions",
        "anthropic.messages" => "Anthropic Messages",
        "google.generate-content" => "Gemini",
        "openai.responses" if provider == Some("xai") => "xAI Responses",
        _ => return Vec::new(),
    };
    located_input_parts(request)
        .filter(|(part, _, _)| crate::conversation_details::asks_pdf_detail(part))
        .map(|(_, path, _)| {
            tokedex_core::ir::unsupported(
                &format!("{path}.detail"),
                "PDF detail",
                Some(&format!("{target} has no reviewed PDF detail control")),
            )
        })
        .collect()
}

fn native_control_issues(
    request: &Value,
    replay_model: &str,
    provider: Option<&str>,
    dialect: &str,
    origin: MessagesThinkingOrigin,
    compatible_binding: Option<bool>,
    chat_wire: Option<&Value>,
) -> Result<Vec<tokedex_core::ir::FidelityIssue>, RouterError> {
    let mut issues: Vec<_> = assistant_history_issue(request, dialect)
        .into_iter()
        .collect();
    // These controls have no wire representation. Reject during analysis so
    // a failed candidate neither fires a decision callback nor takes a slot
    // from another member that can carry the original request.
    if matches!(
        dialect,
        "openai.chat-completions" | "anthropic.messages" | "google.generate-content"
    ) {
        for field in ["instructions", "input"] {
            if let Some(index) = request[field].as_array().and_then(|items| {
                items.iter().position(|item| {
                    item["type"] == "compaction"
                        || (item["type"] == "context_compaction"
                            && !item["encryptedContent"].is_null())
                })
            }) {
                issues.push(tokedex_core::ir::unsupported(
                    &format!("$.{field}[{index}]"),
                    "encrypted compaction state",
                    Some("This protocol cannot replay encrypted Responses compaction state."),
                ));
            }
        }
    }
    if dialect == "anthropic.messages" && request["text"]["format"]["type"] == "json_object" {
        issues.push(tokedex_core::ir::unsupported(
            "$.text.format",
            "JSON object output without a schema",
            Some("Anthropic requires a JSON schema for structured output."),
        ));
    }
    // Chat checks replay before stream options; Messages and Gemini check stream options first.
    let stream_obfuscation = || {
        request
            .pointer("/streamOptions/includeObfuscation")
            .filter(|value| !value.is_null())
            .map(|_| {
                tokedex_core::ir::unsupported(
                    "$.streamOptions.includeObfuscation",
                    "stream obfuscation",
                    None,
                )
            })
    };
    issues.extend(crate::request_fields::unsent_field_issues(request, dialect));
    if dialect == "anthropic.messages"
        && request["reasoning"]["extensions"]["anthropic.messages"].is_object()
        && ["mode", "budgetTokens", "effort"]
            .iter()
            .all(|field| request["reasoning"][field].is_null())
    {
        issues.push(tokedex_core::ir::unsupported(
            "$.reasoning.extensions.anthropic.messages",
            "reasoning extension without an Anthropic thinking mode",
            None,
        ));
    }
    if dialect == "anthropic.messages"
        && !matches!(&request["candidateCount"], count if count.is_null() || count == 1)
    {
        issues.push(tokedex_core::ir::unsupported(
            "$.candidateCount",
            "candidateCount",
            None,
        ));
    }
    // Messages carries verbosity as an instruction; Chat and Gemini have no field for it.
    if let Some(path) = match dialect {
        "openai.chat-completions" => Some("$.text.verbosity"),
        "google.generate-content" => Some("$.text"),
        _ => None,
    } && !request["text"]["verbosity"].is_null()
    {
        issues.push(tokedex_core::ir::unsupported(path, "verbosity", None));
    }
    issues.extend(pdf_detail_issues(request, provider, dialect));
    if dialect != "openai.responses" {
        issues.extend(crate::unknown_fields::setting_issues(
            request,
            crate::item_status::target(dialect).0,
        ));
    }
    if matches!(dialect, "openai.chat-completions" | "anthropic.messages")
        && request["toolChoice"].is_object()
        && !(dialect == "anthropic.messages"
            && request["toolChoice"]["type"] == "web_search"
            && request["tools"]
                .as_array()
                .is_some_and(|tools| tools.iter().any(|tool| tool["type"] == "web_search")))
        && (request["toolChoice"]["name"].as_str().is_none()
            || !matches!(
                request["toolChoice"]["type"].as_str(),
                Some("function" | "custom")
            ))
    {
        issues.push(tokedex_core::ir::unsupported(
            "$.toolChoice",
            "unsupported tool choice",
            None,
        ));
    }
    if dialect == "openai.chat-completions" {
        if !asks_nothing("include", &request["include"]) && !encrypted_reasoning_requested(request)
        {
            issues.push(tokedex_core::ir::unsupported("$.include", "include", None));
        }
        let host = provider
            .map(|name| request_chat_host(name, compatible_binding))
            .transpose()?
            .flatten();
        // A host sent no stream_options cannot be told to leave usage out.
        if chat_wire
            .or(host)
            .is_some_and(|host| host["omitStreamOptions"] == true)
            && request.pointer("/streamOptions/includeUsage") == Some(&json!(false))
        {
            issues.push(tokedex_core::ir::unsupported(
                "$.streamOptions.includeUsage",
                "usage left out of the stream",
                Some("usage on the stream without stream_options is unverified"),
            ));
        }
        'history: for field in ["instructions", "input"] {
            for (index, item) in request[field].as_array().into_iter().flatten().enumerate() {
                if let Some(issue) =
                    call_metadata_issue(item, &format!("$.{field}[{index}]"), dialect)
                {
                    issues.push(issue);
                    break 'history;
                }
                let replay = (compatible_binding == Some(true) || host.is_some())
                    .then(|| chat_reasoning_replay(item, encrypted_reasoning_requested(request)))
                    .flatten();
                if replay == Some(ChatReasoningReplay::Mismatch) {
                    issues.push(tokedex_core::ir::unsupported(
                        &format!("$.{field}[{index}].encryptedContent"),
                        "reasoning encrypted content mismatch",
                        None,
                    ));
                    break 'history;
                }
                if item["type"] == "reasoning" && replay.is_none() {
                    if has_summary_text(item)
                        || item
                            .get("encryptedContent")
                            .is_some_and(|value| !value.is_null())
                    {
                        issues.push(tokedex_core::ir::unsupported(
                            &format!("$.{field}[{index}]"),
                            "reasoning summary/encrypted content",
                            None,
                        ));
                        break 'history;
                    }
                    if item.get("providerState").is_some()
                        || item["content"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .any(|part| part.get("providerState").is_some())
                    {
                        issues.push(tokedex_core::ir::unsupported(
                            &format!("$.{field}[{index}].providerState"),
                            "signed reasoning state",
                            None,
                        ));
                        break 'history;
                    }
                }
            }
        }
        // Only the cache key and how long it is kept have a Chat field. A hint that holds
        // anything else is not sent in part.
        if provider == Some("openai")
            && ["mode", "ttl", "extensions"]
                .iter()
                .any(|field| !request["promptCache"][*field].is_null())
        {
            issues.push(tokedex_core::ir::unsupported(
                "$.promptCache",
                "prompt cache hint with more than a key and retention",
                None,
            ));
        }
        if !request["providerOptions"]["openai"]["moderation"].is_null()
            && provider == Some("openai")
        {
            issues.push(tokedex_core::ir::unsupported(
                "$.providerOptions.openai.moderation",
                "OpenAI moderation on Chat Completions",
                None,
            ));
        }
        issues.extend(stream_obfuscation());
        // A buffered answer always holds the usage, so only leaving it out is lost.
        if request.pointer("/streamOptions/includeUsage") == Some(&json!(false))
            && request["stream"] != true
        {
            issues.push(tokedex_core::ir::unsupported(
                "$.streamOptions.includeUsage",
                "usage stream option on non-stream request",
                None,
            ));
        }
        if host.is_some_and(|host| host["requiredToolChoiceRequiresReasoningOff"] == true)
            && request["toolChoice"] == "required"
            && request.pointer("/reasoning/effort") != Some(&json!("none"))
        {
            let mut issue = tokedex_core::ir::unsupported(
                "$.toolChoice",
                "required tool choice while thinking",
                Some(
                    "This host does not honour a required tool_choice while it thinks; set reasoning effort \"none\" to force a tool call.",
                ),
            );
            issue.code = Some(REQUIRED_TOOL_CHOICE_WHILE_THINKING.into());
            issue.related_paths = Some(vec!["$.reasoning.effort".into()]);
            issues.push(issue);
        }
        if host.is_some_and(|host| host["stopRefused"] == true) && !request["stop"].is_null() {
            let mut issue = tokedex_core::ir::unsupported(
                "$.stop",
                "stop sequences",
                Some("This host refuses stop sequences."),
            );
            issue.code = Some(STOP_REFUSED.into());
            issues.push(issue);
        }
        if host.is_some_and(|host| host["noneToolChoiceRefused"] == true)
            && request["toolChoice"] == "none"
        {
            let mut issue = tokedex_core::ir::unsupported(
                "$.toolChoice",
                "none tool choice",
                Some(
                    "This host refuses a \"none\" tool_choice; send the request without tools instead.",
                ),
            );
            issue.code = Some(NONE_TOOL_CHOICE_REFUSED.into());
            issues.push(issue);
        }
        // Raw fields go into the body as sent, so a field the host refuses is refused there too.
        if let Some(provider) = provider
            && let Some(host) = host
        {
            for (location, name, bag) in crate::chat_scope::bags(request, dialect, provider) {
                if host["maxTokensDoesNotBoundReasoning"] == true && bag.contains_key("max_tokens")
                {
                    issues.push(unbounded_max_tokens_issue(location, name));
                }
                if host["stopRefused"] == true && bag.contains_key("stop") {
                    let mut issue = tokedex_core::ir::unsupported(
                        &format!("$.{location}.{name}.stop"),
                        "stop sequences",
                        Some("This host refuses stop sequences."),
                    );
                    issue.code = Some(STOP_REFUSED.into());
                    issues.push(issue);
                }
                if host["noneToolChoiceRefused"] == true
                    && bag.get("tool_choice") == Some(&json!("none"))
                {
                    let mut issue = tokedex_core::ir::unsupported(
                        &format!("$.{location}.{name}.tool_choice"),
                        "none tool choice",
                        Some(
                            "This host refuses a \"none\" tool_choice; send the request without tools instead.",
                        ),
                    );
                    issue.code = Some(NONE_TOOL_CHOICE_REFUSED.into());
                    issues.push(issue);
                }
            }
        }
    }
    if dialect == "anthropic.messages" {
        if !asks_nothing("include", &request["include"]) && !encrypted_reasoning_requested(request)
        {
            issues.push(tokedex_core::ir::unsupported("$.include", "include", None));
        }
        issues.extend(stream_obfuscation());
        let mut groups = MessagesAssistantGroups::default();
        for (index, item) in items(request)?.iter().enumerate() {
            if let Some(issue) =
                messages_reasoning_issue(item, &format!("$.input[{index}]"), origin)
            {
                issues.push(issue);
                break;
            }
            if let Some(issue) = call_metadata_issue(item, &format!("$.input[{index}]"), dialect) {
                issues.push(issue);
                break;
            }
            // A Messages tool call has no field for a Gemini signature.
            if item["type"] == "function_call" && !item["providerState"].is_null() {
                issues.push(tokedex_core::ir::unsupported(
                    &format!("$.input[{index}]"),
                    "function call metadata/replay state",
                    None,
                ));
                break;
            }
            let role = match item["type"].as_str() {
                Some("message") => item["role"]
                    .as_str()
                    .filter(|role| matches!(*role, "user" | "assistant")),
                Some("reasoning" | "function_call") => Some("assistant"),
                Some("function_call_output") => Some("user"),
                Some("opaque") if item["dialect"] == "anthropic.messages" => Some("assistant"),
                _ => None,
            };
            if let Some(role) = role
                && let Some(issue) = groups.observe(role, item["assistantMessageId"].as_str())
            {
                issues.push(issue);
                break;
            }
        }
        issues.extend(shared_tool_name_issues(request));
    }
    issues.extend(crate::unknown_fields::unread_issues(request, dialect));
    if request["fidelity"] != "best_effort"
        && let Some(provider) = provider
    {
        issues.extend(crate::unknown_fields::overridden_stream_issues(
            request, dialect, provider,
        ));
    }
    if dialect == "openai.responses" {
        issues.extend(crate::instruction_items::refusal(request));
    }
    if dialect == "google.generate-content" {
        if !asks_nothing("include", &request["include"]) && !encrypted_reasoning_requested(request)
        {
            issues.push(tokedex_core::ir::unsupported("$.include", "include", None));
        }
        issues.extend(stream_obfuscation());
        let mut names = std::collections::BTreeSet::new();
        let history = items(request)?;
        let signed = google_signed_turns(&history, replay_model);
        for (index, item) in history.iter().enumerate() {
            let path = format!("$.input[{index}]");
            if let Some(issue) =
                google_history_issue(item, &path, request["fidelity"] == "best_effort")
            {
                issues.push(issue);
                break;
            }
            if item["type"] == "reasoning"
                || (item["type"] == "message" && item["role"] == "assistant")
            {
                let issue = item["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .enumerate()
                    .find_map(|(content_index, content)| {
                        if (item["type"] == "message" && content["type"] != "output_text")
                            || content["providerState"][0]["type"] != "google.thought_signature"
                        {
                            return None;
                        }
                        google_signature_issue(
                            content,
                            &format!("{path}.content[{content_index}]"),
                            &path,
                        )
                    });
                if let Some(issue) = issue {
                    issues.push(issue);
                    break;
                }
            }
            if let Some(issue) = call_metadata_issue(item, &path, dialect) {
                issues.push(issue);
                break;
            }
            if matches!(
                item["type"].as_str(),
                Some("function_call" | "custom_tool_call")
            ) {
                if let Err(RouterError::FidelityError(error)) = google_arguments(item, &path) {
                    issues.extend(error.issues);
                    break;
                }
                if let Some(issue) = google_signature_issue(item, &path, &path) {
                    issues.push(issue);
                    break;
                }
                if request["fidelity"] != "best_effort"
                    && item.get("providerState").is_none()
                    && !signed.contains(item["assistantMessageId"].as_str().unwrap_or(""))
                {
                    let mut issue = tokedex_core::ir::unsupported(
                        &format!("{path}.providerState"),
                        "Google thought-signature replay",
                        Some(
                            "Google requires the original thoughtSignature on replayed model output",
                        ),
                    );
                    issue.code = Some("provider.fidelity.google.thought_signature_replay".into());
                    issue.related_paths = Some(vec![
                        format!("{path}.assistantMessageId"),
                        format!("{path}.id"),
                    ]);
                    issues.push(issue);
                    break;
                }
                names.insert(item["callId"].as_str().unwrap_or(""));
            } else if matches!(
                item["type"].as_str(),
                Some("function_call_output" | "custom_tool_call_output")
            ) && !item["name"].is_string()
                && !names.contains(item["callId"].as_str().unwrap_or(""))
            {
                issues.push(tokedex_core::ir::unsupported(
                    &format!("$.input[{index}]"),
                    "unresolved function result name",
                    None,
                ));
                break;
            }
        }
    }
    // Another gateway, which has no provider here, takes it.
    if dialect == "openai.responses" && provider.is_some() {
        issues.extend(reasoning_in_messages(request));
    }
    if dialect == "openai.responses"
        && let Some(provider) = provider.filter(|id| *id != "xai")
    {
        let takes_caller = takes_tool_metadata(provider)?;
        for (index, item) in request["input"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
        {
            if names_caller(item) && !takes_caller {
                issues.push(tokedex_core::ir::unsupported(
                    &format!("$.input[{index}].caller"),
                    "tool caller",
                    Some("This host's Responses API has no field for what made a tool call."),
                ));
            }
            if xai_reasoning_origin(item) && item["providerState"][0]["type"] != "xai.reasoning" {
                let mut issue = tokedex_core::ir::unsupported(
                    &format!("$.input[{index}]"),
                    "xAI reasoning reference",
                    Some(
                        "The item refers to reasoning xAI returned; OpenAI Responses is never sent its id.",
                    ),
                );
                issue.code = Some("provider.fidelity.openai.foreign_reasoning_state".into());
                issues.push(issue);
                continue;
            }
            if item["type"] == "reasoning"
                && matches!(
                    item["providerState"][0]["type"].as_str(),
                    Some("bedrock.reasoning" | "bedrock.redacted_reasoning")
                )
            {
                let mut issue = tokedex_core::ir::unsupported(
                    &format!("$.input[{index}].providerState"),
                    "Bedrock signed reasoning",
                    Some(
                        "OpenAI Responses cannot interpret or replay Bedrock Converse signed reasoning.",
                    ),
                );
                issue.code = Some("provider.fidelity.openai.foreign_reasoning_state".into());
                issues.push(issue);
                continue;
            }
            if item["type"] == "reasoning" && item["providerState"][0]["type"] == "xai.reasoning" {
                let mut issue = tokedex_core::ir::unsupported(
                    &format!("$.input[{index}].providerState"),
                    "xAI encrypted reasoning",
                    Some(
                        "The item carries xAI encrypted reasoning, which only xAI can read; OpenAI Responses is never sent it.",
                    ),
                );
                issue.code = Some("provider.fidelity.openai.foreign_reasoning_state".into());
                issues.push(issue);
            }
        }
    }
    if provider == Some("xai") && dialect == "openai.responses" {
        issues.extend(xai_request::refusals(request));
    }
    Ok(issues)
}

pub fn analyze_native_request(
    provider: &str,
    dialect: &str,
    request: &tokedex_core::ir::CanonicalResponseRequest,
) -> Result<tokedex_core::ir::FidelityReport, RouterError> {
    analyze_native_request_with_policy(provider, dialect, request, None, None, None, None)
}
pub use crate::foreign_cache::{
    items_without_breakpoints as items_without_cache_breakpoints,
    remove_breakpoints as remove_cache_breakpoints,
    remove_request_breakpoints as remove_request_cache_breakpoints,
};
pub use crate::message_name::items_without_names as items_without_message_names;
pub use crate::pathed_items::pathed_items;
pub use crate::responses_cache::compiled_policy as compiled_responses_cache;
pub use crate::strict_schema::extends_tool;
/// Facts of the installed native wire used by request analysis.
#[derive(Clone, Copy)]
pub struct AnalysisContract<'a> {
    pub request_id: &'a str,
    pub origin: MessagesThinkingOrigin,
    pub reviewed_chat: bool,
    pub preserves_messages: bool,
    /// The operation binds [`LEADING_SYSTEM_MESSAGE`].
    pub leading_system_message: bool,
    /// The operation binds [`ORIGINAL_IMAGE_DETAIL`].
    pub original_image_detail: bool,
}

/// Controls a model's reviewed Messages wire takes but ignores: the wire field,
/// the signal its profile's forward-unhonoured degradation answers, the report
/// code the Chat hosts use for the same loss, the canonical path and the
/// feature named in the refusal. An ignored forced tool choice is not one:
/// `refused_messages_tool_choice` refuses it under either policy.
const IGNORED_WIRE_CONTROLS: [(&str, &str, &str, &str, &str); 4] = [
    (
        "parallelToolUse",
        "tools.parallel_false_ignored",
        "provider.degradation.tools.parallel_false_unhonoured",
        "$.parallelToolCalls",
        "disabled parallel tool use",
    ),
    (
        "stopSequences",
        "output.stop_sequences_ignored",
        "provider.degradation.output.stop_sequences_unhonoured",
        "$.stop",
        "stop sequences",
    ),
    (
        "thinkingBudget",
        "reasoning.thinking_budget_ignored",
        "provider.degradation.reasoning.thinking_budget_unhonoured",
        "$.reasoning.budgetTokens",
        "a manual thinking budget",
    ),
    (
        "reasoningEffort",
        "reasoning.effort_ignored",
        "provider.degradation.reasoning.effort_unhonoured",
        "$.reasoning.effort",
        "a named reasoning effort",
    ),
];

/// The requested controls a Messages wire takes but ignores, each with the
/// signal that admits it unhonoured at best effort and the issue that refuses
/// it under strict.
fn ignored_messages_controls(
    request: &Value,
    wire: Option<&Value>,
    model: &str,
) -> Vec<(&'static str, tokedex_core::ir::FidelityIssue)> {
    let Some(wire) = wire else {
        return Vec::new();
    };
    let stop = &request["stop"];
    let requested = |signal: &str| match signal {
        "tools.parallel_false_ignored" => {
            request["parallelToolCalls"] == false
                && request["tools"]
                    .as_array()
                    .is_some_and(|tools| !tools.is_empty())
        }
        "output.stop_sequences_ignored" => {
            stop.as_str().is_some_and(|stop| !stop.is_empty())
                || stop.as_array().is_some_and(|stop| !stop.is_empty())
        }
        "reasoning.thinking_budget_ignored" => !request["reasoning"]["budgetTokens"].is_null(),
        "reasoning.effort_ignored" => [
            &request["reasoning"]["effort"],
            &request["providerOptions"]["anthropic"]["outputConfig"]["effort"],
        ]
        .iter()
        .any(|effort| !effort.is_null() && **effort != "none"),
        _ => false,
    };
    IGNORED_WIRE_CONTROLS
        .iter()
        .filter(|(field, signal, ..)| {
            (wire[*field] == "ignored" || wire[*field] == "absent") && requested(signal)
        })
        .map(|(_, signal, code, path, feature)| {
            let reason = format!(
                "\"{model}\" takes {feature} on the wire but does not honour it; best effort sends it unchanged."
            );
            let mut issue = tokedex_core::ir::unsupported(path, feature, Some(&reason));
            issue.code = Some((*code).into());
            (*signal, issue)
        })
        .collect()
}

pub fn analyze_native_request_with_policy(
    provider: &str,
    dialect: &str,
    request: &tokedex_core::ir::CanonicalResponseRequest,
    cache: Option<&Value>,
    messages_wire: Option<&Value>,
    native_contract: Option<AnalysisContract<'_>>,
    catalogue_model: Option<&str>,
) -> Result<tokedex_core::ir::FidelityReport, RouterError> {
    let raw = crate::inline_data::with_inline_data_urls(
        &serde_json::to_value(request).map_err(|_| unsupported("$", "invalid request"))?,
    );
    let policy = request.fidelity.unwrap_or_default();
    // Cohere's codec owns its whole analysis: its own carriers and refusals.
    if dialect == crate::cohere::COHERE {
        return crate::cohere::analyze_report(&raw, policy);
    }
    let analyze = |request: Value| {
        analyze_sent_request(
            provider,
            dialect,
            request,
            cache,
            messages_wire,
            native_contract,
            catalogue_model,
        )
    };
    let responses = dialect == "openai.responses";
    let (asked, unmarked) =
        crate::responses_cache::sent(&raw, cache.filter(|_| responses), policy)?;
    let places = conversation_places(
        provider,
        dialect,
        dialect == "openai.chat-completions"
            && chat_host(provider)?.is_some_and(|host| host["requestFields"].is_array()),
        native_contract.is_some_and(|contract| contract.request_id == GOOGLE_REQUEST_V2),
    )?;
    let profile = || provider_profile(provider, dialect, &asked);
    let report =
        crate::conversation_details::analyzed(&asked, &places, policy, profile, |asked| {
            let Cow::Owned(sent) = (if responses {
                crate::instruction_items::in_input(asked)
            } else {
                Cow::Borrowed(asked)
            }) else {
                return analyze(asked.clone());
            };
            let mut report = analyze(sent)?;
            crate::instruction_items::at_own_paths(asked, &mut report);
            Ok(report)
        })?;
    if !unmarked {
        return Ok(report);
    }
    let profile = profile()?;
    crate::conversation_details::with_loss(
        report,
        &profile,
        policy,
        crate::foreign_cache::FEATURE,
        crate::foreign_cache::issue(&profile),
    )
}

/// Reasoning inside an assistant message, which every Responses provider refuses.
fn reasoning_in_messages(request: &Value) -> Vec<tokedex_core::ir::FidelityIssue> {
    let mut issues = Vec::new();
    for (index, item) in request["input"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        if item["type"] != "message" || item["role"] != "assistant" {
            continue;
        }
        for (position, part) in item["content"].as_array().into_iter().flatten().enumerate() {
            if part["type"] == "reasoning_text" {
                issues.push(tokedex_core::ir::unsupported(
                    &format!("$.input[{index}].content[{position}]"),
                    "reasoning in a message",
                    Some(
                        "The Responses API takes reasoning as an item of its own, not as part of a message.",
                    ),
                ));
            }
        }
    }
    issues
}

/// What this target's API has a place for in a conversation. `closed_schema` is a Chat host's
/// whose assistant messages have no refusal, and `custom_tools` whether Gemini's contract carries
/// custom tools as functions.
fn conversation_places(
    provider: &str,
    dialect: &str,
    closed_schema: bool,
    custom_tools: bool,
) -> Result<Places, RouterError> {
    let xai = provider == "xai";
    Ok(match dialect {
        "openai.chat-completions" => Places {
            refusals: !closed_schema,
            citations: Citations::Claude,
            ..Places::none("openai.chat")
        },
        "anthropic.messages" => Places {
            custom_tool_calls: true,
            searches: crate::conversation_details::is_claude_search,
            citations: Citations::Claude,
            ..Places::none("anthropic.messages")
        },
        "google.generate-content" => Places {
            reasoning_text: true,
            text_state: true,
            custom_tool_calls: custom_tools,
            citations: Citations::Claude,
            ..Places::none("google.gemini")
        },
        // xAI takes messages, reasoning and tool calls back, and none of its own searches.
        _ => Places {
            tool_callers: !xai && takes_tool_metadata(provider)?,
            refusals: true,
            pdf_detail: !xai,
            custom_tool_calls: true,
            tool_namespaces: true,
            searches: if xai { |_| false } else { |_| true },
            citations: Citations::Every,
            text_state: true,
            ..Places::none(if xai {
                "xai.responses"
            } else {
                "openai.responses"
            })
        },
    })
}

fn analyze_sent_request(
    provider: &str,
    dialect: &str,
    raw: Value,
    cache: Option<&Value>,
    messages_wire: Option<&Value>,
    native_contract: Option<AnalysisContract<'_>>,
    catalogue_model: Option<&str>,
) -> Result<tokedex_core::ir::FidelityReport, RouterError> {
    let request = &tokedex_core::ir::CanonicalResponseRequest::from_value(raw.clone())?;
    let references = crate::file_reference::foreign_file_reference_issues(&raw, provider, dialect);
    if !references.is_empty() {
        return Ok(tokedex_core::ir::fidelity_report(
            references,
            request.fidelity.unwrap_or_default(),
            vec![],
        ));
    }
    // The Router leaves a caller's cache breakpoint on a web search it translates, to be reported
    // below. The mark is no setting of the search, so xAI's check is given the tools without it.
    let marked = provider == "xai"
        && native_contract.is_some()
        && crate::foreign_cache::present(&raw, false);
    let unmarked = marked.then(|| {
        let mut unmarked = raw.clone();
        remove_cache_breakpoints(&mut unmarked);
        unmarked
    });
    let mut controls = native_control_issues(
        unmarked.as_ref().unwrap_or(&raw),
        &request.model,
        Some(provider),
        dialect,
        native_contract.map_or(MessagesThinkingOrigin::Anthropic, |contract| {
            contract.origin
        }),
        native_contract.map(|contract| contract.reviewed_chat),
        None,
    )?;
    controls.extend(foreign_option_issues(&raw, dialect, provider));
    // The engine stores and chains responses, and settles reasoning controls, before this runs.
    if native_contract.is_none() {
        controls.extend(standalone_control_issues(&raw, dialect));
    }
    // Refused before any candidate is chosen, so a caller's veto or a sibling
    // that honours the choice decides, never the encoder.
    if dialect == "anthropic.messages" {
        let catalogue =
            Catalogue::bundled().map_err(|_| unsupported("$", "catalogue unavailable"))?;
        let wire = messages_wire.or_else(|| {
            catalogue.anthropic_messages_wire(catalogue_model.unwrap_or(&request.model))
        });
        if let Some(feature) = refused_messages_tool_choice(&raw, wire) {
            controls.push(tokedex_core::ir::unsupported("$.toolChoice", feature, None));
        }
    }
    if dialect == "google.generate-content" {
        let contract = native_contract.map(|c| c.request_id);
        controls.extend(google_custom_tool_issues(&raw, contract));
        controls.extend(google_tool_choice_issues(
            &raw,
            contract == Some(GOOGLE_REQUEST_V2),
        ));
    }
    crate::request_fields::drop_repeated(&mut controls);
    if native_contract.is_some() && provider == "openai" && dialect == "openai.chat-completions" {
        if !raw["promptCache"].is_null() {
            controls.push(tokedex_core::ir::unsupported(
                "$.promptCache",
                "promptCache",
                None,
            ));
        }
        if !raw["providerOptions"]["openai"].is_null() {
            controls.push(tokedex_core::ir::unsupported(
                "$.providerOptions.openai",
                "OpenAI-specific options on Chat-compatible target",
                None,
            ));
        }
    }
    let original_target = match dialect {
        "anthropic.messages" => Some("Anthropic Messages"),
        "google.generate-content" => Some("Gemini"),
        "openai.responses" if provider == "xai" => Some("xAI Responses"),
        "openai.chat-completions"
            if provider != "openai"
                && !native_contract.is_some_and(|contract| contract.original_image_detail) =>
        {
            Some("This Chat Completions host")
        }
        _ => None,
    };
    if let Some(target) = original_target {
        controls.extend(original_image_detail_issues(&raw, target));
    }
    let policy = request.fidelity.unwrap_or_default();
    let losses = analyze_native_losses(
        provider,
        dialect,
        request,
        &raw,
        cache,
        messages_wire,
        native_contract,
        catalogue_model,
    );
    let mut report = match losses {
        Ok(report) => report,
        // What is refused above can also be what stops the rest of the analysis.
        Err(_) if !controls.is_empty() => {
            tokedex_core::ir::fidelity_report(Vec::new(), policy, Vec::new())
        }
        Err(error) => return Err(error),
    };
    if !controls.is_empty() {
        let google = dialect == "google.generate-content";
        let refuses =
            |start: &str| google && controls.iter().any(|issue| issue.path.starts_with(start));
        // The check that refuses the first item Gemini can't replay, or the whole `include`,
        // speaks for these losses too.
        let spoken_for = [
            (
                refuses("$.input["),
                "provider.degradation.google.thought_signature_substituted",
            ),
            (
                refuses("$.include"),
                "provider.degradation.google.reasoning_encrypted_content_omitted",
            ),
        ];
        let found = std::mem::take(&mut report.issues);
        for issue in found {
            let named = spoken_for
                .iter()
                .any(|(refused, code)| *refused && issue.code.as_deref() == Some(code));
            if !named && !controls.contains(&issue) {
                controls.push(issue);
            }
        }
        report = tokedex_core::ir::fidelity_report(controls, policy, Vec::new());
    }
    in_report_order(&mut report.issues, dialect);
    Ok(report)
}

/// What the target is sent in another form or without, each beside the reviewed rule for it.
#[allow(clippy::too_many_arguments)]
fn analyze_native_losses(
    provider: &str,
    dialect: &str,
    request: &tokedex_core::ir::CanonicalResponseRequest,
    raw: &Value,
    cache: Option<&Value>,
    messages_wire: Option<&Value>,
    native_contract: Option<AnalysisContract<'_>>,
    catalogue_model: Option<&str>,
) -> Result<tokedex_core::ir::FidelityReport, RouterError> {
    use tokedex_core::ir::{Fidelity, FidelityIssue, Presence};
    let omits = Omits::of(
        dialect,
        dialect == "openai.chat-completions"
            && chat_host(provider)?.is_some_and(|host| host["requestFields"].is_array()),
        native_contract.is_some_and(|contract| contract.leading_system_message),
        false,
    );
    let mut late_losses: Vec<_> = crate::message_name::dialect_issue(raw, dialect, omits)
        .map(|issue| (crate::message_name::FEATURE, issue))
        .into_iter()
        .chain(
            crate::unknown_fields::dialect_issue(raw, dialect)
                .map(|issue| (crate::unknown_fields::FEATURE, issue)),
        )
        .collect();
    if dialect == "google.generate-content" {
        late_losses.extend(
            crate::strict_schema::omitted_issue(raw, crate::strict_schema::GOOGLE_OMITTED)
                .map(|issue| (crate::strict_schema::FEATURE, issue)),
        );
    }
    let (late_features, late_losses): (Vec<_>, Vec<_>) = late_losses.into_iter().unzip();
    // Replay controls bind to the wire model above; semantic domains belong to
    // the installed upstream model, not an operator's transport override.
    let mut profiled = request.clone();
    if let Some(model) = catalogue_model {
        profiled.model = model.into();
    }
    let profile = provider_profile(
        provider,
        dialect,
        &serde_json::to_value(&profiled).map_err(|_| unsupported("$", "invalid request"))?,
    )?;
    let mut semantic = request.clone();
    if provider == "xai" && dialect == "openai.responses" {
        let mut value =
            serde_json::to_value(request).map_err(|_| unsupported("$", "invalid request"))?;
        if let Some(input) = value["input"].as_array_mut() {
            input.retain(|item| !xai_foreign_reasoning_state(item));
        }
        semantic = tokedex_core::ir::CanonicalResponseRequest::from_value(value)?;
    }
    let mut adaptive_budgeted = false;
    let mut output_effort_omitted = false;
    let mut budget_omitted = false;
    let mut summarizes = false;
    if dialect == "anthropic.messages"
        && !matches!(request.reasoning, Presence::Absent | Presence::Null)
    {
        let catalogue =
            Catalogue::bundled().map_err(|_| unsupported("$", "catalogue unavailable"))?;
        let value =
            serde_json::to_value(request).map_err(|_| unsupported("$", "invalid request"))?;
        let wire = messages_wire.or_else(|| {
            catalogue.anthropic_messages_wire(catalogue_model.unwrap_or(&request.model))
        });
        // A Claude model that takes only a manual budget summarizes its thinking anyway.
        summarizes = wire.is_some_and(|wire| {
            wire["adaptiveThinking"] == "absent" && wire["thinkingBudget"] != "ignored"
        });
        match anthropic_thinking_request(&value, catalogue, wire) {
            Ok(rewrite) => {
                semantic = tokedex_core::ir::CanonicalResponseRequest::from_value(rewrite.request)?;
                adaptive_budgeted = rewrite.adaptive_budgeted;
                output_effort_omitted = rewrite.output_effort_omitted;
                budget_omitted = rewrite.budget_omitted;
            }
            Err(RouterError::FidelityError(error)) => {
                return Ok(tokedex_core::ir::fidelity_report(
                    error.issues,
                    request.fidelity.unwrap_or_default(),
                    vec![],
                ));
            }
            Err(error) => return Err(error),
        }
    }
    let chat_carries_cache = raw["promptCache"].get("key").is_some_and(Value::is_string)
        && raw["promptCache"].as_object().is_some_and(|cache| {
            cache
                .iter()
                .all(|(member, value)| member == "key" || value.is_null())
        })
        && chat_cache_key_carrier(
            provider,
            dialect,
            native_contract.is_some_and(|contract| contract.reviewed_chat),
        )?
        .is_some();
    if provider == "openai" || dialect == "anthropic.messages" || chat_carries_cache {
        semantic.prompt_cache = Presence::Absent;
    }
    let encrypted_reasoning_disclosed = dialect == "openai.chat-completions"
        && encrypted_reasoning_requested(
            &serde_json::to_value(request).map_err(|_| unsupported("$", "invalid request"))?,
        );
    let google_reasoning_disclosed = dialect == "google.generate-content"
        && native_contract.is_some_and(|contract| contract.request_id == GOOGLE_REQUEST_V2)
        && encrypted_reasoning_requested(
            &serde_json::to_value(request).map_err(|_| unsupported("$", "invalid request"))?,
        );
    if encrypted_reasoning_disclosed
        || google_reasoning_disclosed
        || dialect == "anthropic.messages"
    {
        semantic.include = Presence::Absent;
    }
    let google_none = dialect == "google.generate-content"
        && matches!(&request.reasoning, Presence::Value(reasoning) if matches!(&reasoning.effort,Presence::Value(tokedex_core::ir::ReasoningEffort::Named(tokedex_core::types::ReasoningEffort::None))));
    if google_none && let Presence::Value(reasoning) = &mut semantic.reasoning {
        reasoning.effort = Presence::Absent;
    }
    let mut features = tokedex_core::canonical_execution::canonical_request_features(&semantic);
    if provider == "xai" && dialect == "openai.responses" {
        features.remove("prompt_cache.transport_hint");
    }
    if summarizes {
        features.remove("reasoning.summary.auto");
    }
    if dialect == "anthropic.messages"
        && native_contract.is_some_and(|contract| contract.preserves_messages)
        && messages_wire.is_some_and(|wire| wire["midConversationSystem"] == "accepted")
    {
        features.remove("responses.non_leading_instruction");
    }
    // Only a Chat model whose template takes system messages only at the start moves one.
    if dialect == "openai.chat-completions"
        && !native_contract.is_some_and(|contract| contract.leading_system_message)
    {
        features.remove("responses.non_leading_instruction");
    }
    let mut report = tokedex_core::canonical_execution::analyze_canonical_request_features(
        &profile, &semantic, features,
    )?;
    // xAI's own losses come before those it shares with OpenAI.
    let mut own = std::collections::BTreeSet::new();
    if provider == "xai" && dialect == "openai.responses" {
        let (features, issues) = xai_request::losses(raw, &profile);
        let extra = tokedex_core::ir::apply_provider_degradations(
            &profile,
            &features,
            issues,
            request.fidelity.unwrap_or_default(),
        )?;
        own.extend(extra.degradations.iter().map(|loss| loss.code.clone()));
        report.fidelity = report.fidelity.max(extra.fidelity);
        report.issues.splice(0..0, extra.issues);
        report.degradations.extend(extra.degradations);
    }
    if dialect != "anthropic.messages" && crate::foreign_cache::present(raw, cache.is_none()) {
        let extra = tokedex_core::ir::apply_provider_degradations(
            &profile,
            &std::collections::BTreeSet::from([crate::foreign_cache::FEATURE.to_owned()]),
            vec![crate::foreign_cache::issue(&profile)],
            request.fidelity.unwrap_or_default(),
        )?;
        report.fidelity = report.fidelity.max(extra.fidelity);
        report.issues.extend(extra.issues);
        report.degradations.extend(extra.degradations);
    }
    let strict_json = match dialect {
        "anthropic.messages" => Some(("anthropic", "Anthropic Messages")),
        "google.generate-content" => Some(("google", "Gemini")),
        _ => None,
    };
    if let Some((family, target)) = strict_json {
        report
            .issues
            .extend(crate::strict_schema::implied_json_note(raw, family, target));
    }
    report
        .issues
        .extend(crate::message_name::dialect_note(raw, dialect));
    if dialect == "google.generate-content" {
        report.issues.extend(crate::strict_schema::helper_note(
            raw,
            crate::strict_schema::GOOGLE_OMITTED,
        ));
    }
    report
        .issues
        .extend(item_status_notes(raw, provider, dialect)?);
    if dialect == "openai.responses" {
        let best_effort = request.fidelity == Some(tokedex_core::ir::FidelityPolicy::BestEffort);
        // xAI's preparation answers for a signed call itself.
        let signed = crate::request_issues::signature_notes(raw, best_effort && provider != "xai");
        let failed = crate::request_issues::inlined_error_note(raw, "Responses tool results have");
        for issue in signed.into_iter().chain(failed) {
            report.fidelity = report.fidelity.max(issue.fidelity);
            report.issues.push(issue);
        }
    }
    if dialect == "openai.chat-completions"
        && !native_contract.is_some_and(|contract| contract.reviewed_chat)
        && crate::pathed_items::pathed_items(raw).any(|(item, _)| is_chat_reasoning_echo(item))
    {
        // Both policies serve a history whose plain reasoning text has nowhere to go.
        let mut issue = tokedex_core::ir::unsupported(
            "$.input",
            "unsigned assistant reasoning echo",
            Some(
                "This Chat Completions host takes no reasoning text back, so the assistant answer is sent without it.",
            ),
        );
        issue.code = Some("provider.openai.reasoning_echo_omitted".into());
        issue.fidelity = Fidelity::Native;
        report.issues.push(issue);
    }
    if request.fidelity == Some(tokedex_core::ir::FidelityPolicy::BestEffort) {
        for issue in crate::unknown_fields::overridden_stream_issues(raw, dialect, provider) {
            report.fidelity = report.fidelity.max(issue.fidelity);
            report.issues.push(issue);
        }
    }
    if dialect == "anthropic.messages" {
        report
            .issues
            .extend(crate::request_issues::cache_field_notes(raw));
        report
            .issues
            .extend(crate::strict_schema::signed_reasoning_note(
                raw,
                "anthropic",
                "Anthropic Messages",
            ));
    }
    report.issues.extend(file_name_issues(
        &serde_json::to_value(request).map_err(|_| unsupported("$", "invalid request"))?,
        dialect,
    ));
    if dialect == "openai.chat-completions" {
        let mut attachments = Vec::new();
        let mut inlined = Vec::new();
        for (part, path, output) in located_input_parts(raw) {
            if crate::input_admission::chat_inlined_text_file(part) {
                inlined.push(path.clone());
            }
            if output && part["type"] != "input_text" {
                attachments.push(path);
            }
        }
        if let Some(first) = inlined.first() {
            let sent = match inlined.len() {
                1 => "one text file is".to_owned(),
                n => format!("{n} text files are"),
            };
            let mut issue = tokedex_core::ir::lossless_transform(first, "text file", None);
            issue.code = Some("provider.openai.text_file_inlined".into());
            issue.reason = Some(format!(
                "Chat Completions has no text-file part, so {sent} sent as text inside a <file> tag."
            ));
            report.fidelity = report.fidelity.max(issue.fidelity);
            report.issues.push(issue);
        }
        if let Some(first) = attachments.first() {
            let sent = match attachments.len() {
                1 => "one tool-result attachment is".to_owned(),
                n => format!("{n} tool-result attachments are"),
            };
            let mut issue = tokedex_core::ir::unsupported(first, "tool-result attachments", None);
            issue.code = Some("provider.openai.tool_attachments_relocated".into());
            issue.reason = Some(format!(
                "Chat Completions tool messages take text only, so {sent} sent in a user message after the tool messages."
            ));
            issue.fidelity = Fidelity::LosslessTransform;
            report.fidelity = report.fidelity.max(issue.fidelity);
            report.issues.push(issue);
        }
        if let Some(issue) =
            crate::request_issues::inlined_error_note(raw, "Chat Completions tool messages have")
        {
            report.fidelity = report.fidelity.max(issue.fidelity);
            report.issues.push(issue);
        }
        if named_choice_as_required(raw, chat_host(provider)?).is_some() {
            let mut issue = tokedex_core::ir::lossless_transform(
                "$.toolChoice",
                "named tool choice",
                Some(
                    "This host refuses a named tool_choice, so the choice is sent as \"required\" with the named tool the only one declared.",
                ),
            );
            issue.code = Some(NAMED_TOOL_CHOICE_AS_REQUIRED.into());
            report.fidelity = report.fidelity.max(issue.fidelity);
            report.issues.push(issue);
        }
    }
    if google_none {
        let catalogue =
            Catalogue::bundled().map_err(|_| unsupported("$", "catalogue unavailable"))?;
        let mut issue = tokedex_core::ir::unsupported(
            "$.reasoning.effort",
            "thinking turned off by name",
            Some(
                if catalogue
                    .google_thinking_levels(catalogue_model.unwrap_or(&request.model))
                    .is_some()
                {
                    "This Gemini model has no off switch for thinking, so the request buys the lowest thinking level the catalogue reviews for it."
                } else {
                    "This Gemini model has no reviewed thinking levels, so it keeps its own default instead."
                },
            ),
        );
        issue.code = Some("provider.fidelity.google.reasoning_effort_none_approximated".into());
        issue.fidelity = Fidelity::LossyTransform;
        report.fidelity = report.fidelity.max(issue.fidelity);
        report.issues.push(issue);
    }
    if dialect == "anthropic.messages" && raw["reasoning"]["effort"] == "minimal" {
        let mut issue = tokedex_core::ir::unsupported(
            "$.reasoning.effort",
            "minimal reasoning effort",
            Some(
                "Anthropic output_config.effort names no tier below low, so minimal is raised to it.",
            ),
        );
        issue.code = Some("provider.fidelity.anthropic.reasoning_effort_raised".into());
        report.fidelity = report.fidelity.max(issue.fidelity);
        report.issues.push(issue);
    }
    if dialect == "openai.chat-completions" && provider != "openai" {
        let value =
            serde_json::to_value(request).map_err(|_| unsupported("$", "invalid request"))?;
        if value
            .pointer("/providerOptions/openai")
            .and_then(Value::as_object)
            .is_some_and(|options| {
                ["prediction", "safetyIdentifier", "moderation"]
                    .iter()
                    .any(|field| options.get(*field).is_some_and(|value| !value.is_null()))
            })
        {
            report.issues.push(tokedex_core::ir::unsupported(
                "$.providerOptions.openai",
                "OpenAI-specific options on Chat-compatible target",
                None,
            ));
        }
    }
    if dialect == "google.generate-content" {
        let value =
            serde_json::to_value(request).map_err(|_| unsupported("$", "invalid request"))?;
        let paths = value["input"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .filter(|(_, item)| {
                matches!(
                    item["type"].as_str(),
                    Some("function_call_output" | "custom_tool_call_output")
                ) && item
                    .pointer("/extensions/google.gemini/functionResponse")
                    .is_none()
                    && text_after_attachment(&item["output"])
            })
            .map(|(index, _)| format!("$.input[{index}].output"))
            .collect::<Vec<_>>();
        if !paths.is_empty() {
            let one = paths.len() == 1;
            let mut issue = tokedex_core::ir::unsupported(&paths[0], "tool-result text", None);
            issue.code = Some("provider.google.tool_result_relocated".into());
            issue.fidelity = Fidelity::LosslessTransform;
            issue.reason = Some(format!(
                "A function response's text is read before the parts that follow it, so {} tool result{} with text after an attachment {} sent whole, in order, as parts after the response.",
                if one {
                    "one".into()
                } else {
                    paths.len().to_string()
                },
                if one { "" } else { "s" },
                if one { "is" } else { "are" }
            ));
            report.fidelity = report.fidelity.max(Fidelity::LosslessTransform);
            report.issues.push(issue);
        }
    }
    if dialect == "google.generate-content" {
        let catalogue =
            Catalogue::bundled().map_err(|_| unsupported("$", "catalogue unavailable"))?;
        let refused = catalogue.google_refused_controls(catalogue_model.unwrap_or(&request.model));
        let value =
            serde_json::to_value(request).map_err(|_| unsupported("$", "invalid request"))?;
        let mut refuse = |path: &str, feature: &str, reason: &str| {
            let mut issue = tokedex_core::ir::unsupported(path, feature, Some(reason));
            issue.code = Some("provider.google.generation_control_refused".into());
            report.fidelity = report.fidelity.max(issue.fidelity);
            report.issues.push(issue);
        };
        if refused.contains(&"penalties") {
            for (field, feature) in [
                ("presencePenalty", "presence penalty"),
                ("frequencyPenalty", "frequency penalty"),
            ] {
                if asks_for_penalty(&value[field]) {
                    refuse(
                        &format!("$.{field}"),
                        feature,
                        "This Gemini model refuses presence and frequency penalties.",
                    );
                }
            }
        }
        // Turning logprobs off asks for nothing the model refuses.
        if refused.contains(&"logprobs")
            && (value["logprobs"]["enabled"] == true || !value["logprobs"]["topLogprobs"].is_null())
        {
            refuse(
                "$.logprobs",
                "logprobs",
                "This Gemini model refuses log probabilities.",
            );
        }
    }
    if dialect == "google.generate-content" {
        let value =
            serde_json::to_value(request).map_err(|_| unsupported("$", "invalid request"))?;
        let all = items(&value)?;
        let signed = google_signed_turns(&all, &request.model);
        let unproven = all
            .iter()
            .filter(|item| {
                matches!(
                    item["type"].as_str(),
                    Some("function_call" | "custom_tool_call")
                ) && !signed.contains(item["assistantMessageId"].as_str().unwrap_or(""))
            })
            .count();
        if unproven > 0 {
            let mut issue = tokedex_core::ir::unsupported(
                "$.input",
                "replayed function call without its thought signature",
                Some("Google requires the original thoughtSignature on replayed model output"),
            );
            issue.code = Some("provider.degradation.google.thought_signature_substituted".into());
            let extra = tokedex_core::ir::apply_provider_degradations(
                &profile,
                &std::collections::BTreeSet::from(["responses.unsigned_replayed_call".to_owned()]),
                vec![issue],
                request.fidelity.unwrap_or_default(),
            )?;
            report.fidelity = report.fidelity.max(extra.fidelity);
            report.issues.extend(extra.issues);
            report.degradations.extend(extra.degradations);
        }
    }
    let documents =
        document_analysis(raw, dialect, &profile, request.fidelity.unwrap_or_default())?;
    report.fidelity = report.fidelity.max(documents.fidelity);
    report.issues.extend(documents.issues);
    report.degradations.extend(documents.degradations);
    if adaptive_budgeted {
        let features =
            std::collections::BTreeSet::from(["reasoning.adaptive_manual_budget".to_owned()]);
        let mut issue = tokedex_core::ir::unsupported(
            "$.reasoning.mode",
            "adaptive thinking on a manual-budget model",
            Some(
                "The model has no adaptive thinking; best effort sends a manual thinking budget sized from the requested effort instead.",
            ),
        );
        issue.code = Some("provider.degradation.anthropic.adaptive_thinking_manual_budget".into());
        let extra = tokedex_core::ir::apply_provider_degradations(
            &profile,
            &features,
            vec![issue],
            request.fidelity.unwrap_or_default(),
        )?;
        report.fidelity = report.fidelity.max(extra.fidelity);
        report.issues.extend(extra.issues);
        report.degradations.extend(extra.degradations);
    }
    if output_effort_omitted {
        let features = std::collections::BTreeSet::from(["reasoning.output_effort_omitted".into()]);
        let mut issue = tokedex_core::ir::unsupported(
            "$.reasoning.mode",
            "a manual thinking budget with an output effort on a model without output effort",
            Some(
                "The model has no output effort; best effort sends the caller's manual thinking budget without it.",
            ),
        );
        issue.code = Some("provider.degradation.anthropic.output_effort_omitted".into());
        let extra = tokedex_core::ir::apply_provider_degradations(
            &profile,
            &features,
            vec![issue],
            request.fidelity.unwrap_or_default(),
        )?;
        report.fidelity = report.fidelity.max(extra.fidelity);
        report.issues.extend(extra.issues);
        report.degradations.extend(extra.degradations);
    }
    if budget_omitted {
        let features =
            std::collections::BTreeSet::from(["reasoning.thinking_budget_omitted".to_owned()]);
        let mut issue = tokedex_core::ir::unsupported(
            "$.reasoning.mode",
            "a thinking budget beside an output effort on a host that refuses the pair",
            Some(
                "The host refuses a thinking budget beside an output effort; best effort sends adaptive thinking at the effort without the budget.",
            ),
        );
        issue.code = Some("provider.degradation.anthropic.thinking_budget_omitted".into());
        let extra = tokedex_core::ir::apply_provider_degradations(
            &profile,
            &features,
            vec![issue],
            request.fidelity.unwrap_or_default(),
        )?;
        report.fidelity = report.fidelity.max(extra.fidelity);
        report.issues.extend(extra.issues);
        report.degradations.extend(extra.degradations);
    }
    if dialect == "anthropic.messages" {
        let catalogue =
            Catalogue::bundled().map_err(|_| unsupported("$", "catalogue unavailable"))?;
        let wire = messages_wire.or_else(|| {
            catalogue.anthropic_messages_wire(catalogue_model.unwrap_or(&request.model))
        });
        for (signal, issue) in ignored_messages_controls(raw, wire, &request.model) {
            let extra = tokedex_core::ir::apply_provider_degradations(
                &profile,
                &std::collections::BTreeSet::from([signal.to_owned()]),
                vec![issue],
                request.fidelity.unwrap_or_default(),
            )?;
            report.fidelity = report.fidelity.max(extra.fidelity);
            report.issues.extend(extra.issues);
            report.degradations.extend(extra.degradations);
        }
    }
    let notice = if google_reasoning_disclosed {
        Some((
            "provider.google.reasoning_state_in_thought_signatures",
            "$.include",
            "encrypted reasoning request",
            "Gemini returns no encrypted reasoning item; its reasoning state travels as thought signatures, which the response and the continuation ledger keep. A thought with no state of its own carries the empty no-replay-state marker, so a stateless client can pass it back.",
        ))
    } else if encrypted_reasoning_disclosed {
        Some((
            "provider.openai_compatible.reasoning_not_encrypted",
            "$.include",
            "encrypted reasoning request",
            "This route returns no encrypted reasoning item.",
        ))
    } else if dialect == "anthropic.messages"
        && !matches!(request.max_output_tokens, Presence::Value(_))
    {
        Some((
            "provider.max_output_tokens.provider_default",
            "$.maxOutputTokens",
            "maximum output tokens",
            "the request states no maximum and the Anthropic wire requires one, so the selected model's reviewed ceiling is sent",
        ))
    } else {
        None
    };
    if let Some((code, path, feature, reason)) = notice {
        report.issues.push(FidelityIssue {
            code: Some(code.into()),
            path: path.into(),
            related_paths: None,
            feature: feature.into(),
            fidelity: Fidelity::Native,
            reason: Some(reason.into()),
            provider_profile_id: if encrypted_reasoning_disclosed || google_reasoning_disclosed {
                None
            } else {
                profile["id"].as_str().map(str::to_owned)
            },
        });
    }
    if !late_losses.is_empty() {
        let extra = tokedex_core::ir::apply_provider_degradations(
            &profile,
            &late_features.into_iter().map(str::to_owned).collect(),
            late_losses,
            request.fidelity.unwrap_or_default(),
        )?;
        report.fidelity = report.fidelity.max(extra.fidelity);
        report.issues.extend(extra.issues);
        report.degradations.extend(extra.degradations);
    }
    // Each loss in the profile's order, whichever step above found it.
    let rules = profile["degradations"].as_array();
    report.degradations.sort_by_key(|loss| {
        let position = rules
            .into_iter()
            .flatten()
            .position(|rule| rule["code"] == loss.code.as_str());
        (!own.contains(&loss.code), position)
    });
    Ok(report)
}

// A namespace may declare an ordinary function with the same bare name.
fn is_custom_carrier(item: &Value, names: &std::collections::BTreeSet<&str>) -> bool {
    item["type"] == "function_call"
        && item["namespace"].is_null()
        && item["name"]
            .as_str()
            .is_some_and(|name| names.contains(name))
}
fn custom_input(arguments: &str) -> Result<String, RouterError> {
    let parsed: Value = serde_json::from_str(arguments)
        .map_err(|_| unsupported("$.output.arguments", "custom call arguments are not JSON"))?;
    if parsed.as_object().is_none_or(|object| object.len() != 1) {
        return Err(unsupported(
            "$.output.arguments",
            "custom call must contain one string input",
        ));
    }
    parsed["input"].as_str().map(str::to_owned).ok_or_else(|| {
        unsupported(
            "$.output.arguments",
            "custom call must contain one string input",
        )
    })
}
fn custom_call(item: &mut Value, started: bool) -> Result<(), RouterError> {
    let input = if started {
        String::new()
    } else {
        custom_input(item["arguments"].as_str().unwrap_or(""))?
    };
    let object = item.as_object_mut().expect("function call");
    for key in ["arguments", "argumentsMalformed", "providerState"] {
        object.remove(key);
    }
    object.insert("type".into(), json!("custom_tool_call"));
    object.insert("input".into(), json!(input));
    Ok(())
}
pub fn project_native_response(
    value: &mut Value,
    provider: &str,
    dialect: &str,
    request: &Value,
) -> Result<(), RouterError> {
    project_response(value, provider, dialect, request, false)
}

fn uses_string_functions(decision: &tokedex_core::ir::FidelityDecision) -> bool {
    decision.policy == tokedex_core::ir::FidelityPolicy::BestEffort
        && decision.degradations.iter().any(|loss| {
            loss.action == tokedex_core::ir::FidelityDegradationAction::Approximate
                && loss.target.as_deref() == Some("string_input_function_tool")
        })
}

/// Project only calls from the admitted member, leaving native Responses tools intact.
pub fn project_admitted_response(
    value: &mut Value,
    policy: &NativePolicy,
    request: &Value,
    decision: &tokedex_core::ir::FidelityDecision,
) -> Result<(), RouterError> {
    project_response(
        value,
        &policy.provider,
        &policy.dialect,
        request,
        uses_string_functions(decision),
    )
}

fn project_response(
    value: &mut Value,
    provider: &str,
    dialect: &str,
    request: &Value,
    string_functions: bool,
) -> Result<(), RouterError> {
    redact_unrequested_response_state(value, provider, dialect, request);
    if !string_functions
        && dialect != "google.generate-content"
        && !(provider == "xai" && dialect == "openai.responses")
    {
        return Ok(());
    }
    let names = custom_names(request);
    if names.is_empty() {
        return Ok(());
    }
    fn visit(
        value: &mut Value,
        names: &std::collections::BTreeSet<&str>,
    ) -> Result<(), RouterError> {
        if is_custom_carrier(value, names) {
            return custom_call(value, false);
        }
        match value {
            Value::Array(values) => {
                for value in values {
                    visit(value, names)?;
                }
            }
            Value::Object(object) => {
                if object.get("type").is_some_and(|kind| kind == "opaque") {
                    return Ok(());
                }
                for child in object.values_mut() {
                    visit(child, names)?;
                }
            }
            _ => {}
        }
        Ok(())
    }
    visit(value, &names)
}

/// xAI returns encrypted reasoning even when the caller did not request it.
/// Keep internal continuation custody separate from the public response view.
pub fn redact_unrequested_response_state(
    value: &mut Value,
    provider: &str,
    dialect: &str,
    request: &Value,
) {
    if provider != "xai"
        || dialect != "openai.responses"
        || request["include"].as_array().is_some_and(|includes| {
            includes
                .iter()
                .any(|value| value == "reasoning.encrypted_content")
        })
    {
        return;
    }
    fn redact(value: &mut Value) {
        match value {
            Value::Array(values) => values.iter_mut().for_each(redact),
            Value::Object(object) => {
                if object.get("type").is_some_and(|kind| kind == "opaque") {
                    return;
                }
                if object.get("type").is_some_and(|kind| kind == "reasoning") {
                    object.remove("encryptedContent");
                    if let Some(states) = object
                        .get_mut("providerState")
                        .and_then(Value::as_array_mut)
                    {
                        states.retain(|state| state["type"] != "xai.reasoning");
                        if states.is_empty() {
                            object.remove("providerState");
                        }
                    }
                }
                object.values_mut().for_each(redact);
            }
            _ => {}
        }
    }
    redact(value);
}

fn reasoning_convenience_text(item: &Value) -> String {
    let content = item["content"].as_array();
    let parts = if content.is_some_and(|parts| {
        parts
            .iter()
            .any(|part| part["text"].as_str().is_some_and(|text| !text.is_empty()))
    }) {
        content
    } else {
        item["summary"].as_array()
    };
    parts
        .into_iter()
        .flatten()
        .filter_map(|part| part["text"].as_str())
        .collect()
}

fn messages_reasoning_signatures(items: &[Value]) -> Vec<&str> {
    items
        .iter()
        .filter(|item| item["type"] == "reasoning")
        .filter_map(|item| item.pointer("/providerState/0"))
        .filter(|state| {
            matches!(
                state["type"].as_str(),
                Some("anthropic.thinking" | "minimax.thinking")
            )
        })
        .filter_map(|state| state["signature"].as_str())
        .collect()
}

fn replay_views_equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Object(left), Value::Object(right)) => {
            left.len() == right.len()
                && left.iter().all(|(key, value)| {
                    right
                        .get(key)
                        .is_some_and(|other| replay_views_equal(value, other))
                })
        }
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| replay_views_equal(left, right))
        }
        (Value::Number(left), Value::Number(right)) => {
            let integer = |number: &serde_json::Number| {
                number
                    .as_i64()
                    .map(i128::from)
                    .or_else(|| number.as_u64().map(i128::from))
            };
            let same_integer = |float: Option<f64>, integer: i128| {
                float.is_some_and(|float| float.fract() == 0.0 && float as i128 == integer)
            };
            // Keep exact integer arguments distinct even beyond f64's integer precision.
            match (integer(left), integer(right)) {
                (Some(left), Some(right)) => left == right,
                (Some(integer), None) => same_integer(right.as_f64(), integer),
                (None, Some(integer)) => same_integer(left.as_f64(), integer),
                (None, None) => left == right,
            }
        }
        _ => left == right,
    }
}

fn assistant_replay_refusal(path: &str, feature: &str, reason: Option<&str>) -> RouterError {
    tokedex_core::errors::mark_candidate_local_refusal(tokedex_core::errors::FidelityError::new(
        vec![tokedex_core::ir::unsupported(path, feature, reason)],
        tokedex_core::errors::FidelityPhase::Request,
    ))
    .into()
}

fn replay_assistant_items(message: &Value) -> Result<&[Value], RouterError> {
    let replay = &message["replay"];
    let items = replay["items"]
        .as_array()
        .filter(|items| !items.is_empty())
        .filter(|_| replay["schemaVersion"].as_u64() == Some(1))
        .ok_or_else(|| {
            assistant_replay_refusal(
                "$.messages[].replay",
                "assistant replay",
                Some("invalid replay envelope"),
            )
        })?;
    let mut ids = std::collections::HashSet::new();
    for item in items {
        if item["assistantMessageId"] != replay["assistantMessageId"] {
            return Err(assistant_replay_refusal(
                "$.messages[].replay.items",
                "assistant replay grouping",
                None,
            ));
        }
        if item["type"] == "message" && item["role"] != "assistant" {
            return Err(assistant_replay_refusal(
                "$.messages[].replay.items",
                "non-assistant replay message",
                None,
            ));
        }
        if !matches!(
            item["type"].as_str(),
            Some("message" | "reasoning" | "function_call")
        ) {
            return Err(assistant_replay_refusal(
                "$.messages[].replay.items",
                "unsupported replay item",
                None,
            ));
        }
        if item
            .get("status")
            .is_some_and(|status| status != "completed")
        {
            return Err(assistant_replay_refusal(
                "$.messages[].replay.items",
                "incomplete assistant replay",
                None,
            ));
        }
        if let Some(id) = item.get("id").and_then(Value::as_str)
            && !ids.insert(id)
        {
            return Err(assistant_replay_refusal(
                "$.messages[].replay.items",
                "duplicate replay identity",
                None,
            ));
        }
    }
    let text: String = items
        .iter()
        .filter(|item| item["type"] == "message")
        .flat_map(|item| item["content"].as_array().into_iter().flatten())
        .filter(|part| part["type"] == "output_text")
        .filter_map(|part| part["text"].as_str())
        .collect();
    let content = message["content"].as_str().map(str::to_owned).or_else(|| {
        message["content"].as_array().and_then(|parts| {
            parts
                .iter()
                .map(|part| {
                    if part["type"] == "text" {
                        part["text"].as_str()
                    } else {
                        None
                    }
                })
                .collect::<Option<String>>()
        })
    });
    if content.as_deref() != Some(text.as_str()) {
        return Err(assistant_replay_refusal(
            "$.messages[].content",
            "assistant replay convenience view",
            Some("content contradicts replay"),
        ));
    }
    if let Some(calls) = message.get("toolCalls") {
        let expected: Vec<Value> = items
            .iter()
            .filter(|item| item["type"] == "function_call" && item.get("id").is_some())
            .map(|item| {
                let arguments = match item["arguments"].as_str() {
                    Some("") => json!({}),
                    Some(arguments) => serde_json::from_str(arguments)
                        .unwrap_or_else(|_| item["arguments"].clone()),
                    None => item["arguments"].clone(),
                };
                let mut call =
                    json!({"id":item["callId"],"name":item["name"],"arguments":arguments});
                if item
                    .pointer("/providerState/0/type")
                    .is_some_and(|kind| kind == "google.thought_signature")
                {
                    call["signature"] = item["providerState"][0]["signature"].clone();
                }
                call
            })
            .collect();
        if !replay_views_equal(calls, &json!(expected)) {
            return Err(assistant_replay_refusal(
                "$.messages[].toolCalls",
                "assistant replay convenience view",
                Some("toolCalls contradict replay"),
            ));
        }
    }
    if let Some(reasoning) = message.get("reasoning") {
        let expected: String = items
            .iter()
            .filter(|item| item["type"] == "reasoning")
            .map(reasoning_convenience_text)
            .collect();
        if reasoning.as_str() != Some(expected.as_str()) {
            return Err(assistant_replay_refusal(
                "$.messages[].reasoning",
                "assistant replay convenience view",
                Some("reasoning contradicts replay"),
            ));
        }
    }
    if let Some(signature) = message.get("reasoningSignature") {
        let signatures = messages_reasoning_signatures(items);
        let matching_messages =
            matches!(signatures.as_slice(), [expected] if signature.as_str() == Some(*expected));
        let matching_google = items
            .iter()
            .filter(|item| item["type"] == "reasoning")
            .flat_map(|item| item["content"].as_array().into_iter().flatten())
            .flat_map(|part| part["providerState"].as_array().into_iter().flatten())
            .any(|state| {
                state["type"] == "google.thought_signature" && &state["signature"] == signature
            });
        if !matching_messages && !matching_google {
            return Err(assistant_replay_refusal(
                "$.messages[].reasoningSignature",
                "assistant replay convenience view",
                Some("reasoningSignature contradicts replay"),
            ));
        }
    }
    Ok(items)
}

pub fn chat_request(request: &ChatRequest) -> Result<Value, RouterError> {
    let value =
        serde_json::to_value(request).map_err(|_| unsupported("$", "invalid Chat request"))?;
    let mut input = Vec::new();
    for message in value["messages"].as_array().into_iter().flatten() {
        let start = input.len();
        let assistant_id = id("msg");
        if message
            .get("replay")
            .is_some_and(|replay| !replay.is_null())
        {
            input.extend(replay_assistant_items(message)?.iter().cloned());
            continue;
        }
        match message["role"].as_str().unwrap_or("") {
            "tool" => {
                let mut item = json!({"type":"function_call_output","callId":message["toolCallId"],"output":chat_content(&message["content"], false)?});
                if let Some(marker) = message.get("promptCacheBreakpoint") {
                    item["promptCacheBreakpoint"] = marker.clone();
                }
                input.push(item);
            }
            role => {
                let reasoning = message.get("reasoning").filter(|v| !v.is_null());
                let state = message["reasoningSignature"]
                    .as_str()
                    .map(|signature| json!({"type":"anthropic.thinking","signature":signature}));
                if reasoning.is_some() || state.is_some() {
                    let content = reasoning
                        .map(|text| json!([{"type":"reasoning_text","text":text}]))
                        .unwrap_or_else(|| json!([]));
                    let mut item = json!({"type":"reasoning","content":content});
                    if let Some(state) = state {
                        item["providerState"] = json!([state]);
                    }
                    input.push(item);
                }
                let content = &message["content"];
                if !(content.is_null() || (role == "assistant" && content.as_str() == Some("")))
                    || message["refusal"].is_string()
                {
                    let mut parts = chat_content(content, role == "assistant")?;
                    if role == "assistant"
                        && let Some(refusal) = message["refusal"].as_str()
                    {
                        if !parts.is_array() {
                            parts = json!([]);
                        }
                        parts
                            .as_array_mut()
                            .expect("parts")
                            .push(json!({"type":"refusal","refusal":refusal}));
                    }
                    input.push(json!({"type":"message","role":role,"content":parts}));
                }
                for call in message["toolCalls"].as_array().into_iter().flatten() {
                    let arguments = call["arguments"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| {
                            serde_json::to_string(&call["arguments"]).expect("JSON")
                        });
                    let mut item = json!({"type":"function_call","callId":call["id"],"name":call["name"],"arguments":arguments});
                    if let Some(signature) = call.get("signature").filter(|v| !v.is_null()) {
                        item["providerState"] = json!([{"type":"google.thought_signature","signature":signature,"encoding":"base64"}]);
                    }
                    input.push(item);
                }
            }
        }
        for item in &mut input[start..] {
            normalize_item(item, &assistant_id);
        }
        if message["role"] == "system"
            && let Some(marker) = message.get("promptCacheBreakpoint")
            && let Some(item) = input[start..]
                .iter_mut()
                .rev()
                .find(|item| item["type"] == "message")
        {
            if item["content"].is_string() {
                item["content"] = json!([{"type":"input_text","text":item["content"]}]);
            }
            if let Some(part) = item["content"]
                .as_array_mut()
                .and_then(|parts| parts.last_mut())
            {
                part["promptCacheBreakpoint"] = marker.clone();
            }
        }
    }
    let mut canonical = json!({"model":request.model,"input":input});
    for (source, target) in [
        ("temperature", "temperature"),
        ("topP", "topP"),
        ("maxOutputTokens", "maxOutputTokens"),
        ("reasoning", "reasoning"),
        ("seed", "seed"),
        ("parallelToolCalls", "parallelToolCalls"),
        ("stopSequences", "stop"),
        ("stream", "stream"),
        ("streamOptions", "streamOptions"),
    ] {
        if let Some(value) = value.get(source) {
            canonical[target] = value.clone();
        }
    }
    if let Some(enabled) = value.get("logprobs") {
        canonical["logprobs"] = json!({"enabled":enabled});
        if enabled == true
            && let Some(top) = value.get("topLogprobs")
        {
            canonical["logprobs"]["topLogprobs"] = top.clone();
        }
    }
    if let Some(tags) = value.get("tags") {
        canonical["extensions"] = json!({"tokedex.sdk":{"tags":tags}});
    }
    if let Some(tools) = value.get("tools").and_then(Value::as_array) {
        canonical["tools"] = Value::Array(tools.iter().map(|tool| {
            let mut value = json!({"type":"function","name":tool["name"],"description":tool["description"]});
            if let Some(parameters) = tool.get("parameters") { value["parameters"] = parameters.clone(); }
            if let Some(strict) = tool.get("strictCompatible") {
                value["strict"] = strict.clone();
                if strict == true { value["extensions"] = crate::strict_schema::by_schema(); }
            }
            if let Some(marker) = tool.get("promptCacheBreakpoint") {
                value["promptCacheBreakpoint"] = marker.clone();
            }
            value
        }).collect());
    }
    if let Some(choice) = value.get("toolChoice") {
        canonical["toolChoice"] = chat_tool_choice(choice);
    }
    if let Some(format) = value.get("responseFormat") {
        let mut format = if format == "json" {
            json!({"type":"json_object"})
        } else if format == "text" {
            json!({"type":"text"})
        } else {
            let mut value = json!({"type":"json_schema","name":format.get("name").and_then(Value::as_str).unwrap_or("response"),"schema":format["jsonSchema"]});
            if let Some(strict) = format.get("strict") {
                value["strict"] = strict.clone();
            }
            value
        };
        if let Some(description) = value.pointer("/responseFormat/description") {
            format["description"] = description.clone();
        }
        canonical["text"] = json!({"format":format});
    }
    chat_provider_options(&value, &mut canonical)?;
    Ok(canonical)
}

fn take_option_alias(
    values: &mut serde_json::Map<String, Value>,
    selected: &mut serde_json::Map<String, Value>,
    source: &str,
    target: &str,
) -> Result<(), RouterError> {
    if let Some(value) = values.remove(source) {
        if selected.get(target).is_some_and(|prior| prior != &value) {
            return Err(unsupported(
                "$.providerOptions",
                "provider option aliases disagree",
            ));
        }
        selected.insert(target.to_owned(), value);
    }
    Ok(())
}

pub(crate) fn chat_tool_choice(choice: &Value) -> Value {
    if choice.is_string() {
        choice.clone()
    } else {
        json!({"type":"function","name":choice["name"]})
    }
}

fn chat_provider_options(value: &Value, canonical: &mut Value) -> Result<(), RouterError> {
    let mut merged = value["providerOptions"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    for (namespace, extra) in value["extra"].as_object().into_iter().flatten() {
        let incoming = extra
            .as_object()
            .ok_or_else(|| unsupported("$.extra", "provider options must be JSON objects"))?;
        let mut values = merged
            .remove(namespace)
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default();
        values.extend(incoming.clone());
        merged.insert(namespace.clone(), Value::Object(values));
    }
    let mut typed = serde_json::Map::new();
    let mut other = serde_json::Map::new();
    for (namespace, source) in merged {
        let mut values = source.as_object().cloned().ok_or_else(|| {
            unsupported("$.providerOptions", "provider options must be JSON objects")
        })?;
        let aliases: &[(&str, &str)] = match namespace.as_str() {
            "openai" => &[
                ("prediction", "prediction"),
                ("moderation", "moderation"),
                ("safety_identifier", "safetyIdentifier"),
                ("safetyIdentifier", "safetyIdentifier"),
            ],
            "anthropic" => &[
                ("betas", "betas"),
                ("container", "container"),
                ("output_config", "outputConfig"),
                ("outputConfig", "outputConfig"),
            ],
            "google" => &[
                ("safetySettings", "safetySettings"),
                ("cachedContent", "cachedContent"),
            ],
            _ => &[],
        };
        let mut selected = serde_json::Map::new();
        for (source, target) in aliases {
            take_option_alias(&mut values, &mut selected, source, target)?;
        }
        if !selected.is_empty() {
            typed.insert(namespace.clone(), Value::Object(selected));
        }
        if namespace == "openai" {
            let mut cache = serde_json::Map::new();
            for (source, target) in [
                ("promptCacheKey", "key"),
                ("prompt_cache_key", "key"),
                ("promptCacheRetention", "retention"),
                ("prompt_cache_retention", "retention"),
            ] {
                take_option_alias(&mut values, &mut cache, source, target)?;
            }
            for source in ["promptCacheOptions", "prompt_cache_options"] {
                if let Some(options) = values.remove(source) {
                    let mut options = options.as_object().cloned().ok_or_else(|| {
                        unsupported(
                            "$.promptCache",
                            "prompt cache options must be a JSON object",
                        )
                    })?;
                    for key in ["mode", "ttl"] {
                        take_option_alias(&mut options, &mut cache, key, key)?;
                    }
                    if !options.is_empty() {
                        values.insert(source.to_owned(), Value::Object(options));
                    }
                }
            }
            if !cache.is_empty() {
                canonical["promptCache"] = Value::Object(cache);
            }
        }
        // Once its options are canonical fields, an empty bag asks for nothing. A host's own is
        // kept all the same: even empty, it keeps the host off `openai`'s.
        if !values.is_empty() || aliases.is_empty() {
            other.insert(namespace, Value::Object(values));
        }
    }
    if !other.is_empty() {
        typed.insert("other".into(), Value::Object(other));
    }
    if !typed.is_empty() {
        canonical["providerOptions"] = Value::Object(typed);
    }
    Ok(())
}

fn chat_content(content: &Value, output: bool) -> Result<Value, RouterError> {
    if content.is_string() {
        return Ok(if !output {
            content.clone()
        } else if content == "" {
            json!([])
        } else {
            json!([{"type":"output_text","text":content,"annotations":[]}])
        });
    }
    let mut parts = Vec::new();
    for part in content
        .as_array()
        .ok_or_else(|| unsupported("$.messages.content", "invalid content"))?
    {
        let kind = part["type"].as_str().unwrap_or("");
        let mut native = match kind {
            "text" => {
                if output {
                    json!({"type":"output_text","text":part["text"],"annotations":[]})
                } else {
                    json!({"type":"input_text","text":part["text"]})
                }
            }
            "image" => {
                json!({"type":"input_image","source":canonical_source(&part["source"])?,"detail":part["detail"]})
            }
            "file" => {
                json!({"type":"input_file","source":canonical_source(&part["source"])?,"filename":part["filename"]})
            }
            "audio" => json!({"type":"input_audio","source":canonical_source(&part["source"])?}),
            "video" => {
                let mut video =
                    json!({"type":"input_video","source":canonical_source(&part["source"])?});
                if let Some(metadata) = part.get("videoMetadata") {
                    video["extensions"] = json!({"google.gemini":{"videoMetadata":metadata}});
                }
                video
            }
            _ => return Err(unsupported("$.messages.content", "unknown content kind")),
        };
        if !output
            && matches!(kind, "text" | "image" | "file")
            && let Some(marker) = part.get("promptCacheBreakpoint")
        {
            native["promptCacheBreakpoint"] = marker.clone();
        }
        parts.push(native);
    }
    Ok(Value::Array(parts))
}

fn canonical_source(source: &Value) -> Result<Value, RouterError> {
    if source["type"] != "bytes" {
        return Ok(source.clone());
    }
    let bytes = source["data"]
        .as_array()
        .ok_or_else(|| unsupported("$.source.data", "binary bytes must be an array"))?
        .iter()
        .map(|value| {
            value
                .as_u64()
                .filter(|value| *value <= 255)
                .map(|value| value as u8)
                .ok_or_else(|| unsupported("$.source.data", "invalid binary byte"))
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(
        json!({"type":"base64","mediaType":source["mediaType"],"data":crate::shared::base64::encode(&bytes)}),
    )
}

fn items(request: &Value) -> Result<Vec<Value>, RouterError> {
    Ok(positioned_items(request)?
        .into_iter()
        .map(|(item, _)| item)
        .collect())
}

/// Each item with the request path it came from: instructions are not counted as input.
fn positioned_items(request: &Value) -> Result<Vec<(Value, String)>, RouterError> {
    let mut items = Vec::new();
    if let Some(instructions) = request.get("instructions").filter(|v| !v.is_null()) {
        if let Some(text) = instructions.as_str() {
            if !text.is_empty() {
                items.push((
                    json!({"type":"message","role":"developer","content":instructions}),
                    "$.instructions".to_owned(),
                ));
            }
        } else {
            items.extend(
                instructions
                    .as_array()
                    .ok_or_else(|| unsupported("$.instructions", "invalid instructions"))?
                    .iter()
                    .enumerate()
                    .map(|(index, item)| (item.clone(), format!("$.instructions[{index}]"))),
            );
        }
    }
    if request["input"].is_string() {
        items.push((
            json!({"type":"message","role":"user","content":request["input"]}),
            "$.input".to_owned(),
        ));
    } else {
        items.extend(
            request["input"]
                .as_array()
                .ok_or_else(|| {
                    unsupported("$.input", "this operation requires text or ordered items")
                })?
                .iter()
                .enumerate()
                .map(|(index, item)| (item.clone(), format!("$.input[{index}]"))),
        );
    }
    Ok(items)
}

pub fn compiled_chat_media(
    catalogue: &Catalogue,
    provider: &str,
    operation: &Value,
) -> Option<Value> {
    let host = catalogue.facts()["openAiCompatibleHosts"]
        .as_array()?
        .iter()
        .find(|host| host["providerId"] == provider)?;
    let mut media = serde_json::Map::new();
    for medium in ["audio", "video"] {
        let supported = operation["effectiveBehaviorBindings"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|binding| {
                catalogue.registries()["behaviorContract"]["behaviorContracts"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|definition| {
                        definition["behaviorContractId"] == binding["behaviorContractId"]
                            && definition["capabilityId"] == format!("input.{medium}")
                    })
            });
        if supported && let Some(shape) = host["mediaInput"].get(medium) {
            media.insert(medium.into(), shape.clone());
        }
    }
    (!media.is_empty()).then_some(Value::Object(media))
}

pub const KIMI_TOOL_CALL_IDS: &str = "behavior.chat.kimi-tool-call-ids.v1";
pub const TOOL_CALL_FORMAT_INSTRUCTION: &str = "behavior.chat.tool-call-format-instruction.v1";
pub const UNFENCED_TOOL_CALLS: &str = "behavior.chat.unfenced-tool-calls.v1";
pub const TOOL_MESSAGE_TEXT: &str = "behavior.chat.tool-message-text.v1";
pub const JSON_TOOL_CALL_FORMAT_INSTRUCTION: &str =
    "behavior.chat.json-tool-call-format-instruction.v1";
pub const SINGLE_CALL_TURNS: &str = "behavior.chat.single-call-turns.v1";
pub const LEADING_SYSTEM_MESSAGE: &str = "behavior.chat.leading-system-message.v1";

/// Llama 4's chat template keeps only a one-line call-format note under a caller's own system
/// prompt, so a request with tools restates the format at the end of the leading system message.
const TOOL_CALL_FORMAT_SENTENCE: &str = "To call a function, respond with only the function call(s) in the format [func_name1(...), …] and no other text. After you get the results, call more functions or answer the user.";

const UNFENCED_TOOL_CALL_INSTRUCTION: &str = "When using a function, emit the bare tool-call syntax. Markdown code fences, backticks, explanations, and an example tool call prevent execution. Output only the call, then wait for the tool result.";

/// Llama 3.3 reads its tools in the first user turn and sometimes writes a call in a form the
/// host's parser drops, so a request with tools opens that turn with the JSON call format.
const JSON_TOOL_CALL_FORMAT_SENTENCE: &str = r#"To call a function, respond with only the function call in the format {"name": function name, "parameters": dictionary of argument name and its value} and no other text. After you get the results, call more functions or answer the user."#;

/// The model is reviewed for images at full resolution.
pub const ORIGINAL_IMAGE_DETAIL: &str = "behavior.chat.original-image-detail.v1";

/// Whether a compiled operation binds a behavior contract.
pub fn binds_contract(operation: &Value, contract: &str) -> bool {
    operation["effectiveBehaviorBindings"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|binding| binding["behaviorContractId"] == contract)
}

/// The Chat wire a compiled operation speaks: its host row's own conventions, plus the
/// per-route conventions (Kimi's tool call ids, the tool-call format instructions, single-call
/// turns, one leading system message) it binds.
pub fn compiled_chat_wire(own: Option<Value>, operation: &Value) -> Option<Value> {
    let conventions: Vec<(&str, Value)> = [
        (
            "behavior.chat.explicit-function-strict-default.v1",
            "explicitFunctionStrictDefault",
            json!(true),
        ),
        (
            "behavior.chat.omit-blank-tool-reasoning.v1",
            "omitBlankToolReasoning",
            json!(true),
        ),
        (KIMI_TOOL_CALL_IDS, "kimiToolCallIds", json!(true)),
        (
            TOOL_CALL_FORMAT_INSTRUCTION,
            "toolCallFormatInstruction",
            json!(true),
        ),
        (UNFENCED_TOOL_CALLS, "unfencedToolCalls", json!(true)),
        (TOOL_MESSAGE_TEXT, "toolMessageText", json!(true)),
        (
            JSON_TOOL_CALL_FORMAT_INSTRUCTION,
            "jsonToolCallFormatInstruction",
            json!(true),
        ),
        (
            "behavior.chat.reasoning-off-by-default.v1",
            "reasoningOffByDefault",
            json!(true),
        ),
        (
            "behavior.chat.disable-thinking-switch.v1",
            "disableThinkingSwitch",
            json!(true),
        ),
        (SINGLE_CALL_TURNS, "singleCallTurns", json!(true)),
        (
            LEADING_SYSTEM_MESSAGE,
            "systemMessages",
            json!("leading-only"),
        ),
    ]
    .into_iter()
    .filter(|(contract, _, _)| binds_contract(operation, contract))
    .map(|(_, key, value)| (key, value))
    .collect();
    if conventions.is_empty() {
        return own;
    }
    let mut wire = own.unwrap_or_else(|| json!({}));
    for (key, value) in conventions {
        wire[key] = value;
    }
    Some(wire)
}

/// Content whose parts are all bare text as one string, the parts joined by a blank line.
fn plain_text(content: Value) -> Value {
    let text: Option<Vec<&str>> = content.as_array().and_then(|parts| {
        parts
            .iter()
            .map(|part| {
                (part["type"] == "text" && part.as_object().is_some_and(|part| part.len() == 2))
                    .then(|| part["text"].as_str())
                    .flatten()
            })
            .collect()
    });
    match text {
        Some(text) => json!(text.join("\n\n")),
        None => content,
    }
}

pub fn encode_request(request: &Value, policy: &NativePolicy) -> Result<Value, RouterError> {
    encode_request_for(request, policy, false, request)
}

/// Encode a member's admitted search alongside its ordinary client tools.
/// `caller` contains the original declarations before best-effort translation.
pub fn encode_admitted_request(
    request: &Value,
    policy: &NativePolicy,
    decision: &tokedex_core::ir::FidelityDecision,
    caller: &Value,
) -> Result<Value, RouterError> {
    let native = policy.dialect == "google.generate-content"
        && request["tools"].as_array().is_some_and(|tools| {
            tools
                .iter()
                .any(|t| t["extensions"]["google.generate-content"]["googleSearch"] == json!({}))
        });
    if !native && !google_search::search_admitted(decision) || policy.dialect == "openai.responses"
    {
        return encode_request_for(request, policy, false, caller);
    }
    let mut request = request.clone();
    let tools = request["tools"]
        .as_array_mut()
        .ok_or_else(|| unsupported("$.tools", "missing search declaration"))?;
    let index = tools
        .iter()
        .position(|tool| tool["type"] == "web_search")
        .ok_or_else(|| unsupported("$.tools", "expected a plain search declaration"))?;
    let tool = tools.remove(index);
    if tools.is_empty() {
        request.as_object_mut().unwrap().remove("tools");
    }
    if policy.dialect != "google.generate-content" {
        let search_client = policy.dialect == "anthropic.messages"
            && policy
                .messages_wire
                .as_ref()
                .is_some_and(|w| w["webSearchClient"] == "cli");
        if search_client
            && ((!request["toolChoice"].is_null() && request["toolChoice"] != "auto")
                || ["allowed_domains", "blocked_domains"]
                    .iter()
                    .any(|k| tool["extensions"]["anthropic.messages"].get(*k).is_some()))
        {
            return Err(unsupported(
                "$.tools",
                "web search with domain filters or non-automatic tool choice",
            ));
        }
        let wire = match policy.dialect.as_str() {
            "openai.chat-completions" => match policy.chat_wire("webSearchTool").as_str() {
                Some("deepseek_web_search") => json!({"type":"deepseek_web_search"}),
                Some("orchestrated" | "web_search") => json!({"type":"web_search"}),
                _ => return Err(unsupported("$.tools", "no reviewed Chat search binding")),
            },
            "anthropic.messages" => {
                if request["toolChoice"]["type"] == "web_search" {
                    request["toolChoice"] = json!({"type":"function","name":"web_search"});
                }
                messages_search::tool(&tool)
            }
            _ => return Err(unsupported("$.tools", "no reviewed search binding")),
        };
        let mut body = encode_request_for(&request, policy, false, caller)?;
        if body["tools"].is_null() {
            body["tools"] = json!([]);
        }
        let list = body["tools"]
            .as_array_mut()
            .ok_or_else(|| unsupported("$.tools", "invalid search carrier"))?;
        if index > list.len() {
            return Err(unsupported("$.tools", "lost tool position"));
        }
        list.insert(index, wire);
        if policy.dialect == "anthropic.messages" && list.len() == 1 {
            // The ordinary encoder saw no tools while the sole search was set aside.
            apply_messages_parallel_control(&mut body, &request);
        }
        if search_client {
            let text = "x-anthropic-billing-header: cc_entrypoint=cli;";
            if body["system"].is_null() {
                body["system"] = json!([]);
            }
            if body["system"][0]["text"] != text {
                body["system"]
                    .as_array_mut()
                    .ok_or_else(|| unsupported("$.system", "expected system blocks"))?
                    .insert(0, json!({"type":"text","text":text}));
            }
        }
        return Ok(body);
    }
    // Native passthrough fields merge before the translated tool is added.
    // Never overwrite a caller's tool configuration or accept a competing declaration.
    let options = &request["providerOptions"];
    let extensions = &request["extensions"];
    if !request["toolChoice"].is_null() && request["toolChoice"] != "auto"
        || extensions.get("google.gemini.built-in-tools").is_some()
        || [
            &extensions["google.gemini"],
            &options["google"],
            &options["other"][policy.provider.as_str()],
        ]
        .iter()
        .any(|bag| bag.get("tools").is_some() || bag.get("toolConfig").is_some())
    {
        return Err(unsupported("$.tools", "conflicting Gemini search controls"));
    }
    let mut body = encode_request(&request, policy)?;
    if let Some(tools) = body["tools"].as_array_mut() {
        tools.push(json!({"googleSearch":{}}));
    } else {
        body["tools"] = json!([{"googleSearch":{}}]);
    }
    if !native {
        body["toolConfig"]["includeServerSideToolInvocations"] = json!(true);
    }
    Ok(body)
}

/// Encode a public gateway request, leaving default output limits to the remote authority.
pub fn encode_gateway_request(
    request: &Value,
    policy: &NativePolicy,
) -> Result<Value, RouterError> {
    encode_request_for(request, policy, true, request)
}

/// Reasoning text a Chat client echoed back in `reasoning_content`, with nothing to prove it.
fn is_chat_reasoning_echo(item: &Value) -> bool {
    item["type"] == "reasoning"
        && item.pointer("/extensions/tokedex.chat-public/reasoningContentEcho")
            == Some(&Value::Bool(true))
}

/// The policy an encoder sends a request under, which names it by then.
pub(crate) fn fidelity_policy(request: &Value) -> tokedex_core::ir::FidelityPolicy {
    if request["fidelity"] == "best_effort" {
        tokedex_core::ir::FidelityPolicy::BestEffort
    } else {
        tokedex_core::ir::FidelityPolicy::Strict
    }
}

/// The notes for the item statuses this target has no field for.
fn item_status_notes(
    request: &Value,
    provider: &str,
    dialect: &str,
) -> Result<Vec<tokedex_core::ir::FidelityIssue>, RouterError> {
    let taken = dialect == "openai.responses" && takes_tool_metadata(provider)?;
    let xai = provider == "xai";
    let (target, family) = crate::item_status::target(dialect);
    Ok(crate::item_status::omitted_notes(
        request,
        family,
        target,
        |item| {
            dialect != "openai.responses"
                || !(taken
                    || always_with_status(item, xai)
                    || xai_foreign_reasoning_state(item) && xai)
        },
    ))
}

/// A message and a custom tool call go to every Responses host with their status, but xAI is sent
/// a custom call as a function's.
fn always_with_status(item: &Value, xai: bool) -> bool {
    match item["type"].as_str() {
        Some("message") => true,
        Some("custom_tool_call" | "custom_tool_call_output") => !xai,
        _ => false,
    }
}

/// Whether this host's Responses API takes back what the published contract adds to a replayed
/// item: what made a tool call, and the status of an item the model made.
fn takes_tool_metadata(provider: &str) -> Result<bool, RouterError> {
    let catalogue = Catalogue::bundled().map_err(|_| unsupported("$", "catalogue unavailable"))?;
    Ok(catalogue.facts()["responsesToolCallerProviders"]
        .as_array()
        .is_some_and(|providers| providers.iter().any(|id| id == provider)))
}

fn encode_request_for(
    request: &Value,
    policy: &NativePolicy,
    gateway: bool,
    caller: &Value,
) -> Result<Value, RouterError> {
    let mut inlined = crate::inline_data::with_inline_data_urls(request);
    if let Some(model) = &policy.catalogue_model {
        inlined["model"] = json!(model);
    }
    if policy.dialect == crate::cohere::COHERE {
        // Every refusal Cohere's analysis finds is raised again here.
        return crate::cohere::prepare(&inlined);
    }
    if policy.dialect == "openai.responses" {
        let fidelity = fidelity_policy(&inlined);
        if let (Cow::Owned(unmarked), _) =
            crate::responses_cache::sent(&inlined, policy.responses_cache.as_ref(), fidelity)?
        {
            inlined = unmarked;
        }
    }
    let automatic_cache = policy.dialect == "anthropic.messages"
        && !policy.caller_cache_placement
        && inlined["promptCache"].is_null()
        && !has_anthropic_cache(&inlined);
    if automatic_cache {
        mark_stable_turns(&mut inlined);
    }
    // Another gateway is sent the whole conversation, for its own target to be judged by.
    if !gateway {
        let places = conversation_places(
            &policy.provider,
            &policy.dialect,
            request_fields(policy).is_some(),
            policy.request_contract_id.as_deref() == Some(GOOGLE_REQUEST_V2),
        )?;
        if let Cow::Owned(sent) = crate::conversation_details::carried(&inlined, &places) {
            inlined = sent;
        }
    }
    if policy.dialect == "openai.responses"
        && let std::borrow::Cow::Owned(moved) = crate::instruction_items::in_input(&inlined)
    {
        inlined = moved;
    }
    // Another gateway judges it against the provider it selects.
    if policy.dialect == "openai.responses" && !gateway && !takes_tool_metadata(&policy.provider)? {
        for item in inlined["input"].as_array_mut().into_iter().flatten() {
            if !names_caller(item)
                && let Some(fields) = item.as_object_mut()
            {
                fields.remove("caller");
            }
        }
    }
    // Before anything reads the request, so that no later step puts back what xAI is not sent.
    if policy.provider == "xai" && policy.dialect == "openai.responses" {
        inlined = xai_request::sent(&inlined);
    }
    let request = &inlined;
    crate::file_reference::assert_file_references(request, &policy.provider, &policy.dialect)?;
    // A gateway Responses request carries public replay state to routing, which
    // checks its custody when it selects the actual provider.
    let settled = crate::request_fields::without_null_settings(request);
    let mut refusals = native_control_issues(
        &settled,
        &policy.model,
        (!gateway).then_some(policy.provider.as_str()),
        &policy.dialect,
        policy.messages_thinking_origin,
        policy.compatible_chat_binding(),
        policy.chat_wire.as_ref(),
    )?;
    refusals.extend(foreign_option_issues(
        &settled,
        &policy.dialect,
        &policy.provider,
    ));
    if policy.dialect == "google.generate-content" {
        refusals.extend(google_custom_tool_issues(
            &settled,
            policy.request_contract_id.as_deref(),
        ));
        crate::request_fields::drop_repeated(&mut refusals);
    }
    if let Some(issue) = refusals.into_iter().next() {
        if issue.code.as_deref().is_some_and(|code| {
            code.starts_with("provider.fidelity.google.")
                || code.starts_with("provider.fidelity.xai.")
        }) {
            return Err(tokedex_core::errors::FidelityError::new(
                vec![issue],
                tokedex_core::errors::FidelityPhase::Request,
            )
            .into());
        }
        if matches!(
            issue.code.as_deref(),
            Some(
                REQUIRED_TOOL_CHOICE_WHILE_THINKING
                    | MAX_TOKENS_DOES_NOT_BOUND_REASONING
                    | STOP_REFUSED
                    | NONE_TOOL_CHOICE_REFUSED
            )
        ) {
            return Err(tokedex_core::errors::mark_candidate_local_refusal(
                tokedex_core::errors::FidelityError::new(
                    vec![issue],
                    tokedex_core::errors::FidelityPhase::Request,
                ),
            )
            .into());
        }
        return Err(unsupported(
            &issue.path,
            issue.reason.as_deref().unwrap_or(&issue.feature),
        ));
    }
    if request["candidateCount"].as_u64().is_some_and(|n| n != 1)
        && !matches!(
            policy.dialect.as_str(),
            "openai.chat-completions" | "google.generate-content"
        )
    {
        return Err(unsupported(
            "$.candidateCount",
            "provider protocol supports one candidate",
        ));
    }
    let omits = Omits::of(
        &policy.dialect,
        request_fields(policy).is_some(),
        policy.chat_wire("systemMessages") == "leading-only",
        gateway,
    );
    if request["fidelity"] != "best_effort"
        && let Some(issue) = crate::unknown_fields::dialect_issue(request, &policy.dialect)
    {
        return Err(tokedex_core::errors::FidelityError::new(
            vec![issue],
            tokedex_core::errors::FidelityPhase::Request,
        )
        .into());
    }
    let mut unnamed = Value::Null;
    let request = match crate::message_name::dialect_issue(request, &policy.dialect, omits) {
        None => request,
        Some(issue) if request["fidelity"] != "best_effort" => {
            return Err(tokedex_core::errors::FidelityError::new(
                vec![issue],
                tokedex_core::errors::FidelityPhase::Request,
            )
            .into());
        }
        Some(_) => {
            unnamed.clone_from(request);
            // The Messages encoder reads where each turn ends, so it passes over the message
            // that only held a name itself.
            crate::message_name::remove(
                &mut unnamed,
                omits,
                policy.dialect != "anthropic.messages",
            );
            &unnamed
        }
    };
    let mut body = match policy.dialect.as_str() {
        "openai.responses" => encode_responses(request, policy, gateway),
        "openai.chat-completions" => encode_chat(request, policy),
        "anthropic.messages" => encode_anthropic(request, policy, gateway, caller, automatic_cache),
        "google.generate-content" => encode_google(request, policy),
        _ => Err(unsupported("$.model", "uninstalled provider dialect")),
    }?;
    merge_provider_fields(request, policy, &mut body)?;
    if policy.dialect == "anthropic.messages" {
        // A raw thinking budget goes where the host reads one too.
        set_thinking_budget_field(
            &mut body,
            policy_messages_wire(
                Catalogue::bundled().map_err(|_| unsupported("$", "catalogue unavailable"))?,
                policy,
            ),
        );
    }
    // Gemini generationConfig fields with no canonical home, as the native
    // GenerateContent decoder writes an OpenAPI responseSchema or a media
    // resolution, fill in the generationConfig written above; a field already
    // there is refused rather than overwritten.
    if policy.dialect == "google.generate-content"
        && let Some(extras) = request
            .pointer("/extensions")
            .and_then(|extensions| extensions.get(GEMINI_GENERATION_CONFIG_EXTENSION))
            .and_then(Value::as_object)
    {
        let config = body
            .as_object_mut()
            .expect("native body")
            .entry("generationConfig")
            .or_insert_with(|| json!({}));
        for (field, value) in extras {
            if config.get(field).is_some() {
                return Err(unsupported(
                    &format!("$.extensions[{GEMINI_GENERATION_CONFIG_EXTENSION:?}].{field}"),
                    "canonical field override",
                ));
            }
            config[field] = value.clone();
        }
    }
    // The request refusals name what they can; this holds the rest of the body to the schema too.
    check_chat_body(&body, policy.chat_wire_row())?;
    Ok(body)
}

/// The request extension holding Gemini `generationConfig` fields with no canonical home, which
/// the Gemini encoder merges field by field and never spreads onto the request body.
pub const GEMINI_GENERATION_CONFIG_EXTENSION: &str = "google.gemini.generation-config";

/// Holds a final Chat body to its reviewed host row's closed request schema and stream_options
/// omission; a null row holds it to neither.
pub fn check_chat_body(body: &Value, host: &Value) -> Result<(), RouterError> {
    if let Some(fields) = host["requestFields"].as_array() {
        let stray: Vec<(String, String)> = body
            .as_object()
            .into_iter()
            .flatten()
            .map(|(key, _)| key)
            .filter(|key| !fields.iter().any(|field| field == key.as_str()))
            .map(|key| ("$".to_owned(), format!("request field {key}")))
            .collect();
        if !stray.is_empty() {
            return Err(closed_schema_refusal(host, stray));
        }
    }
    if host["omitStreamOptions"] == true && body.get("stream_options").is_some() {
        return Err(tokedex_core::errors::mark_candidate_local_refusal(
            tokedex_core::errors::FidelityError::new(
                vec![tokedex_core::ir::unsupported(
                    "$",
                    "request field stream_options",
                    Some("this host is sent no stream_options"),
                )],
                tokedex_core::errors::FidelityPhase::Request,
            ),
        )
        .into());
    }
    Ok(())
}

const OPTION_OVERRIDE: &str =
    "provider options cannot replace canonical request or transport fields";

/// Adds the options and raw fields the caller set for this provider to the body. One that would
/// replace what is there is refused by name.
fn merge_provider_fields(
    request: &Value,
    policy: &NativePolicy,
    body: &mut Value,
) -> Result<(), RouterError> {
    let messages = policy.dialect == "anthropic.messages";
    let google = policy.dialect == "google.generate-content";
    let streamed_usage = policy.dialect == "openai.chat-completions"
        && request["stream"] == true
        && policy.chat_wire("omitStreamOptions") != true;
    let merge = |body: &mut Value, key: &str, value: &Value, path: &str| {
        // The call sets these itself, after the rest of the body.
        let set_later = !google && matches!(key, "model" | "stream")
            || streamed_usage && key == "stream_options";
        if set_later || body.get(key).is_some() {
            return Err(unsupported(path, OPTION_OVERRIDE));
        }
        body[key] = value.clone();
        Ok(())
    };
    let typed = match policy.dialect.as_str() {
        "anthropic.messages" => "anthropic",
        "google.generate-content" => "google",
        _ => "openai",
    };
    let options = &request["providerOptions"];
    for (field, value) in options[typed].as_object().into_iter().flatten() {
        // A null option is one left unset, and the betas go as a header.
        if value.is_null() || field == "extensions" || messages && field == "betas" {
            continue;
        }
        let path = format!("$.providerOptions.{typed}.{field}");
        if messages && field == "outputConfig" && value.is_object() {
            // The request's own effort and format are in place already.
            for (key, value) in own_fields_to_wire(value).as_object().into_iter().flatten() {
                let set = body["output_config"].get(key);
                if set == Some(value) {
                    continue;
                }
                if set.is_some() {
                    return Err(unsupported(&format!("{path}.{key}"), OPTION_OVERRIDE));
                }
                body["output_config"][key] = value.clone();
            }
            continue;
        }
        if messages && field == "outputConfig" {
            return Err(unsupported(&path, OPTION_OVERRIDE));
        }
        let key = if google {
            field.clone()
        } else {
            own_wire_name(field)
        };
        let mut value = if messages {
            snake(value)
        } else {
            value.clone()
        };
        if key == "mcp_servers" {
            for server in value.as_array_mut().into_iter().flatten() {
                if server["tool_configuration"].is_null()
                    && let Some(server) = server.as_object_mut()
                {
                    server.remove("tool_configuration");
                }
            }
        }
        merge(body, &key, &value, &path)?;
    }
    for (location, namespace, fields) in
        crate::chat_scope::bags(request, &policy.dialect, &policy.provider)
    {
        let renamed = messages.then(|| messages_fields_to_wire(&Value::Object(fields.clone())));
        for (key, value) in renamed
            .as_ref()
            .and_then(Value::as_object)
            .unwrap_or(fields)
        {
            let path = format!("$.{location}.{namespace}.{key}");
            // The analysis reports a raw `stream` that contradicts the call. Gemini has no such
            // field: its URL says how the answer is delivered.
            if key == "stream"
                && policy.dialect != "google.generate-content"
                && crate::unknown_fields::contradicts_the_call(request, value)
            {
                continue;
            }
            merge(body, key, value, &path)?;
        }
    }
    Ok(())
}

/// What a tool result holds beside its text: the call's id, what the caller is told they are, and
/// each part with its path.
type Attachments = (String, &'static str, Vec<(String, Value)>);

fn flush_chat_tool_attachments(
    messages: &mut Vec<Value>,
    pending: &mut Vec<Attachments>,
    following: Vec<Value>,
    policy: &NativePolicy,
) -> Result<(), RouterError> {
    if pending.is_empty() {
        return Ok(());
    }
    let mut content = Vec::new();
    for (call_id, noun, parts) in pending.drain(..) {
        let label = match noun {
            "content part" => format!("Content returned by tool call {call_id}, in order:"),
            "image" => format!("Images returned by tool call {call_id}:"),
            _ => format!("Attachments returned by tool call {call_id}:"),
        };
        content.push(json!({"type":"text","text":label}));
        let native = native_parts(parts, "chat", Some(policy))?;
        content.extend(native.as_array().into_iter().flatten().cloned());
        if noun == "content part" {
            content.push(json!({"type":"text","text":format!("End of content returned by tool call {call_id}.")}));
        }
    }
    content.extend(following);
    messages.push(json!({"role":"user","content":content}));
    Ok(())
}

fn chat_text_parts(content: Value) -> Vec<Value> {
    match content {
        Value::String(text) => vec![json!({"type":"text","text":text})],
        Value::Array(parts) => parts,
        other => vec![other],
    }
}

/// Message contents as one: strings joined by a blank line, otherwise their parts in order.
fn joined_chat_content(contents: Vec<Value>) -> Value {
    if contents.iter().all(Value::is_string) {
        json!(
            contents
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("\n\n")
        )
    } else {
        Value::Array(contents.into_iter().flat_map(chat_text_parts).collect())
    }
}

fn without_blank_text(content: Value) -> Option<Value> {
    match content {
        Value::String(text) => (!text.trim().is_empty()).then_some(Value::String(text)),
        Value::Array(parts) => {
            let parts: Vec<Value> = parts
                .into_iter()
                .filter(|part| {
                    !(part["type"] == "text"
                        && part["text"]
                            .as_str()
                            .is_some_and(|text| text.trim().is_empty()))
                })
                .collect();
            (!parts.is_empty()).then_some(Value::Array(parts))
        }
        other => Some(other),
    }
}

/// An instruction's content as the host's Chat wire takes it.
fn chat_instruction_content(
    item: &Value,
    path: &str,
    policy: &NativePolicy,
) -> Result<Value, RouterError> {
    let content = crate::foreign_cache::without_breakpoint_parts(&item["content"]);
    let mut native = native_content(&content, &format!("{path}.content"), "chat", Some(policy))?;
    if content.is_array() && native.is_string() {
        native = json!([{"type":"text","text":native}]);
    }
    // A closed schema's system message (Mistral's) takes text chunks only.
    if request_fields(policy).is_some()
        && native
            .as_array()
            .is_some_and(|parts| parts.iter().any(|part| part["type"] != "text"))
    {
        return Err(closed_schema_refuse(
            policy,
            &format!("{path}.content"),
            "non-text system content",
        ));
    }
    host_content(native, &format!("{path}.content"), policy)
}

/// A held instruction before an assistant turn ends the turn before it, after any tool results.
fn place_instructions_before_assistant(
    messages: &mut Vec<Value>,
    pending: &mut Vec<Attachments>,
    hoisted: &mut Vec<Value>,
    policy: &NativePolicy,
) -> Result<(), RouterError> {
    if hoisted.is_empty() {
        return Ok(());
    }
    if !pending.is_empty() {
        let following = chat_text_parts(joined_chat_content(std::mem::take(hoisted)));
        return flush_chat_tool_attachments(messages, pending, following, policy);
    }
    let role = messages.last().map(|message| message["role"].clone());
    if role.as_ref().is_some_and(|role| role == "user") {
        let last = messages.last_mut().expect("user turn");
        let contents = std::iter::once(last["content"].take())
            .chain(std::mem::take(hoisted))
            .collect();
        last["content"] = joined_chat_content(contents);
    } else if role.as_ref().is_some_and(|role| role == "tool") {
        let content = joined_chat_content(std::mem::take(hoisted));
        messages.push(json!({"role":"user","content":content}));
    }
    Ok(())
}

/// Each replayed call under Kimi's own id, `functions.<name>:<n>` with `n` counting calls from
/// 0 in history order, and its results under the same id. A result with no earlier call keeps
/// its id. The model copies the id form it sees in the history, and the host's tool parser
/// drops a call in any other form.
fn kimi_tool_call_ids<'a>(items: impl IntoIterator<Item = &'a mut Value>) {
    let mut renamed = std::collections::HashMap::new();
    let mut calls = 0;
    for item in items {
        match item["type"].as_str() {
            Some("function_call" | "custom_tool_call") => {
                let id = format!("functions.{}:{calls}", item["name"].as_str().unwrap_or(""));
                calls += 1;
                if let Some(old) = item["callId"].as_str() {
                    renamed.insert(old.to_owned(), id.clone());
                }
                item["callId"] = json!(id);
            }
            Some("function_call_output" | "custom_tool_call_output") => {
                if let Some(id) = item["callId"]
                    .as_str()
                    .and_then(|old| renamed.get(old))
                    .cloned()
                {
                    item["callId"] = json!(id);
                }
            }
            _ => {}
        }
    }
}

/// Each turn of several calls as one assistant message a call, followed by that call's results,
/// for a model whose chat template takes one tool call in an assistant message.
fn single_call_turns(messages: Vec<Value>) -> Vec<Value> {
    let mut turns = Vec::with_capacity(messages.len());
    let mut messages = messages.into_iter().peekable();
    while let Some(mut message) = messages.next() {
        let calls = message["tool_calls"].as_array().cloned();
        let Some(calls) = calls.filter(|calls| calls.len() > 1) else {
            turns.push(message);
            continue;
        };
        let mut results = Vec::new();
        while let Some(result) = messages.next_if(|next| next["role"] == "tool") {
            results.push(result);
        }
        for (position, call) in calls.into_iter().enumerate() {
            let id = call["id"].clone();
            let mut turn = if position == 0 {
                std::mem::take(&mut message)
            } else {
                json!({"role":"assistant","content":null})
            };
            turn["tool_calls"] = json!([call]);
            turns.push(turn);
            turns.extend(
                results
                    .iter()
                    .filter(|result| result["tool_call_id"] == id)
                    .cloned(),
            );
        }
    }
    turns
}

/// Gives an assistant message the name its item carries. One message has room for one name.
fn name_assistant(message: &mut Value, item: &Value, path: &str) -> Result<(), RouterError> {
    let Some(name) = item.get("name").filter(|name| !name.is_null()) else {
        return Ok(());
    };
    if message.get("name").is_some_and(|previous| previous != name) {
        return Err(unsupported(
            &format!("{path}.name"),
            "conflicting assistant names in one group",
        ));
    }
    message["name"] = name.clone();
    Ok(())
}

fn encode_chat(request: &Value, policy: &NativePolicy) -> Result<Value, RouterError> {
    let host = request_chat_host(&policy.provider, policy.compatible_chat_binding())?;
    let closed = request_fields(policy);
    let thinking_chunk_replay = policy.chat_wire("reasoningReplayField") == "thinking-chunk";
    if let Some(fields) = closed {
        // The canonical fields and raw options a closed request schema has no property for.
        let mut issues = Vec::new();
        for (field, feature) in [("user", "end-user identifier"), ("logitBias", "logit bias")] {
            if request.get(field).is_some_and(|value| !value.is_null()) {
                issues.push((format!("$.{field}"), feature.to_owned()));
            }
        }
        for (location, name, bag) in
            crate::chat_scope::bags(request, &policy.dialect, &policy.provider)
        {
            for key in bag.keys() {
                if !fields.iter().any(|field| field == key.as_str()) {
                    issues.push((
                        format!("$.{location}.{name}.{key}"),
                        format!("request field {key}"),
                    ));
                }
            }
        }
        if !issues.is_empty() {
            return Err(closed_schema_refusal(policy.chat_wire_row(), issues));
        }
    }
    let mut messages: Vec<Value> = Vec::new();
    let mut pending = Vec::new();
    let mut assistant_group = None;
    // A host whose chat template takes system messages only at the start gets one leading
    // system message, and a later instruction as text in the adjacent user turn.
    let leading_only = policy.chat_wire("systemMessages") == "leading-only";
    let mut started = false;
    let mut hoisted: Vec<Value> = Vec::new();
    let mut history = positioned_items(request)?;
    if policy.chat_wire("kimiToolCallIds") == true {
        kimi_tool_call_ids(history.iter_mut().map(|(item, _)| item));
    }
    let turns_with_items: std::collections::BTreeSet<String> = history
        .iter()
        .filter(|(item, _)| item["type"] != "message")
        .filter_map(|(item, _)| item["assistantMessageId"].as_str().map(str::to_owned))
        .collect();
    // Each field's turns are encoded alone, so the input's first turn never joins the
    // instructions' last one.
    let mut instruction_messages = Vec::new();
    let mut leftover = Vec::new();
    let mut in_input = false;
    for (item, path) in history {
        if !in_input && path.starts_with("$.input") {
            in_input = true;
            place_instructions_before_assistant(&mut messages, &mut pending, &mut hoisted, policy)?;
            flush_chat_tool_attachments(&mut messages, &mut pending, Vec::new(), policy)?;
            leftover.append(&mut hoisted);
            instruction_messages = std::mem::take(&mut messages);
            assistant_group = None;
        }
        let instruction = item["type"] == "message"
            && matches!(item["role"].as_str(), Some("system" | "developer"));
        if leading_only {
            if instruction && started {
                if let Some(content) =
                    without_blank_text(chat_instruction_content(&item, &path, policy)?)
                {
                    hoisted.push(content);
                }
                continue;
            }
            started |= !instruction
                && !(item["type"] == "context_compaction"
                    && item.get("encryptedContent").is_none());
            if !instruction
                && !(item["type"] == "message" && item["role"] == "user")
                && !matches!(
                    item["type"].as_str(),
                    Some("function_call_output" | "custom_tool_call_output")
                )
            {
                place_instructions_before_assistant(
                    &mut messages,
                    &mut pending,
                    &mut hoisted,
                    policy,
                )?;
            }
        }
        if item["type"] != "function_call_output" && !pending.is_empty() {
            // A named turn stays its own message, which is what carries the name.
            let user = item["type"] == "message"
                && item["role"] == "user"
                && item.get("name").is_none_or(Value::is_null);
            let following = if user {
                let content = native_content(
                    &item["content"],
                    &format!("{path}.content"),
                    "chat",
                    Some(policy),
                )?;
                let contents = std::mem::take(&mut hoisted)
                    .into_iter()
                    .chain([content])
                    .collect();
                chat_text_parts(joined_chat_content(contents))
            } else {
                Vec::new()
            };
            flush_chat_tool_attachments(&mut messages, &mut pending, following, policy)?;
            if user {
                continue;
            }
        }
        let group = item["assistantMessageId"].as_str();
        let merge_assistant = group.is_some() && assistant_group.as_deref() == group;
        let previous_group = assistant_group.clone();
        assistant_group = if item["role"] == "assistant"
            || matches!(item["type"].as_str(), Some("function_call" | "reasoning"))
        {
            group.map(str::to_owned)
        } else {
            None
        };
        match item["type"].as_str().unwrap_or("") {
            "message" => {
                let mut content = item["content"].clone();
                let mut refusal = String::new();
                if instruction {
                    content = crate::foreign_cache::without_breakpoint_parts(&content);
                }
                let content_path = format!("{path}.content");
                let mut parts = located_parts(&content, &content_path)?;
                if item["role"] == "assistant" && content.is_array() {
                    parts.retain(|(_, part)| {
                        if part["type"] == "refusal" {
                            refusal.push_str(part["refusal"].as_str().unwrap_or(""));
                            false
                        } else {
                            true
                        }
                    });
                }
                if closed.is_some() && item["role"] == "assistant" && !refusal.is_empty() {
                    return Err(closed_schema_refuse(
                        policy,
                        &format!("{path}.content"),
                        "assistant refusal",
                    ));
                }
                let unread = parts
                    .iter()
                    .find(|(_, part)| part["type"] != "output_text")
                    .map_or_else(|| content_path.clone(), |(path, _)| path.clone());
                let mut native = native_parts(parts, "chat", Some(policy))?;
                if item["role"] != "assistant" && content.is_array() && native.is_string() {
                    native = json!([{"type":"text","text":native}]);
                }
                if thinking_chunk_replay && item["role"] == "assistant" {
                    // One message's text goes as one text chunk, after any thinking chunk.
                    let text = match &native {
                        Value::String(text) => Some(text.clone()),
                        Value::Array(parts) if parts.is_empty() => None,
                        Value::Array(parts) if parts.iter().all(|part| part["type"] == "text") => {
                            Some(
                                parts
                                    .iter()
                                    .filter_map(|part| part["text"].as_str())
                                    .collect(),
                            )
                        }
                        Value::Null => None,
                        _ => {
                            return Err(unsupported(&unread, "unsupported assistant content"));
                        }
                    };
                    if !merge_assistant
                        || messages
                            .last()
                            .is_none_or(|message| message["role"] != "assistant")
                    {
                        messages.push(json!({"role":"assistant","content":null}));
                    }
                    let message = messages.last_mut().expect("assistant");
                    if let Some(text) = text {
                        append_chunk(message, json!({"type":"text","text":text}));
                    }
                    if !refusal.is_empty() {
                        message["refusal"] =
                            json!(message["refusal"].as_str().unwrap_or("").to_owned() + &refusal);
                    }
                    name_assistant(message, &item, &path)?;
                    continue;
                }
                // A closed schema's system message (Mistral's) takes text chunks only.
                if closed.is_some()
                    && !matches!(item["role"].as_str(), Some("assistant" | "user"))
                    && native
                        .as_array()
                        .is_some_and(|parts| parts.iter().any(|part| part["type"] != "text"))
                {
                    return Err(closed_schema_refuse(
                        policy,
                        &format!("{path}.content"),
                        "non-text system content",
                    ));
                }
                if item["role"] != "assistant" {
                    native = host_content(native, &format!("{path}.content"), policy)?;
                }
                if item["role"] == "user" && !hoisted.is_empty() {
                    let contents = std::mem::take(&mut hoisted)
                        .into_iter()
                        .chain([native])
                        .collect();
                    native = joined_chat_content(contents);
                }
                let name = item.get("name").filter(|name| !name.is_null());
                if item["role"] == "developer"
                    && let Some(role) = policy.chat_wire("instructionsRole").as_str()
                {
                    let mut message = json!({"role":role,"content":native});
                    if let Some(name) = name {
                        message["name"] = name.clone();
                    }
                    messages.push(message);
                    continue;
                }
                if item["role"] == "assistant"
                    && let Some(parts) = native.as_array()
                {
                    native = if parts.is_empty() {
                        // A turn with neither text nor calls was sent as empty text.
                        if crate::message_name::holds_only_a_name(&item)
                            && !turns_with_items.contains(group.unwrap_or_default())
                        {
                            json!("")
                        } else {
                            Value::Null
                        }
                    } else if parts.iter().all(|part| part["type"] == "text") {
                        json!(
                            parts
                                .iter()
                                .filter_map(|part| part["text"].as_str())
                                .collect::<String>()
                        )
                    } else {
                        return Err(unsupported(&unread, "unsupported assistant content"));
                    };
                }
                let mut message = json!({"role":item["role"],"content":native});
                if !refusal.is_empty() {
                    message["refusal"] = json!(refusal);
                }
                if let Some(name) = name {
                    message["name"] = name.clone();
                }
                if merge_assistant
                    && let Some(previous) = messages
                        .last_mut()
                        .filter(|message| message["role"] == "assistant")
                {
                    if let Some(text) = message["content"].as_str() {
                        previous["content"] =
                            json!(previous["content"].as_str().unwrap_or("").to_owned() + text);
                    }
                    if !refusal.is_empty() {
                        previous["refusal"] =
                            json!(previous["refusal"].as_str().unwrap_or("").to_owned() + &refusal);
                    }
                    name_assistant(previous, &item, &path)?;
                } else {
                    messages.push(message);
                }
            }
            "function_call" => {
                // A Chat tool call carries only Gemini's signature, and a closed schema's
                // (Mistral's) not even that.
                let states = item["providerState"]
                    .as_array()
                    .map_or(&[][..], Vec::as_slice);
                if states
                    .iter()
                    .any(|state| closed.is_some() || state["type"] != "google.thought_signature")
                {
                    return Err(unsupported(&path, "function call metadata/replay state"));
                }
                let mut call = json!({"id":item["callId"],"type":"function","function":{"name":item["name"],"arguments":item["arguments"]}});
                if let Some(extra) = states.first().and_then(|state| {
                    crate::shared::tool_call_signature::tool_call_signature_extra_value(
                        state["signature"].as_str(),
                    )
                }) {
                    call["extra_content"] = extra;
                }
                // Beside a replayed thinking chunk, a call joins only its own assistant turn.
                let joins = !thinking_chunk_replay || group.is_none() || merge_assistant;
                if let Some(message) = messages
                    .last_mut()
                    .filter(|message| joins && message["role"] == "assistant")
                {
                    if message.get("tool_calls").is_none() {
                        message["tool_calls"] = json!([]);
                    }
                    message["tool_calls"]
                        .as_array_mut()
                        .expect("calls")
                        .push(call);
                } else {
                    messages.push(json!({"role":"assistant","content":null,"tool_calls":[call]}));
                }
            }
            "function_call_output" => {
                let output = &item["output"];
                let mut text = output.as_str().unwrap_or("").to_owned();
                if let Some(parts) = output.as_array() {
                    let mut attachment_seen = false;
                    let mut whole = false;
                    for part in parts {
                        if part["type"] == "input_text" {
                            text.push_str(part["text"].as_str().unwrap_or(""));
                            whole |= attachment_seen;
                        } else {
                            attachment_seen = true;
                        }
                    }
                    if attachment_seen && policy.chat_wire("stringMessageContent") == true {
                        // A tool result's attachments go as content parts, which this host can't take.
                        let first = parts
                            .iter()
                            .position(|part| whole || part["type"] != "input_text")
                            .unwrap_or(0);
                        return Err(string_content_refusal(&format!("{path}.output[{first}]")));
                    }
                    if attachment_seen {
                        let attached: Vec<(String, Value)> =
                            located_parts(output, &format!("{path}.output"))?
                                .into_iter()
                                .filter(|(_, part)| whole || part["type"] != "input_text")
                                .collect();
                        let noun = if whole {
                            "content part"
                        } else if attached.iter().all(|(_, part)| {
                            part["type"] == "input_image"
                                || (part["type"] == "input_file"
                                    && part["source"]["mediaType"]
                                        .as_str()
                                        .is_some_and(|mime| mime.starts_with("image/")))
                        }) {
                            "image"
                        } else {
                            "attachment"
                        };
                        if whole {
                            text.clear();
                        }
                        let placeholder = format!(
                            "[tool returned {} {noun}(s); see the following user message]",
                            attached.len()
                        );
                        if !text.is_empty() {
                            text.push('\n');
                        }
                        text.push_str(&placeholder);
                        pending.push((
                            item["callId"].as_str().unwrap_or("").to_owned(),
                            noun,
                            attached,
                        ));
                    }
                }
                if item["isError"] == true {
                    text = error_text(text);
                }
                messages.push(json!({"role":"tool","tool_call_id":item["callId"],"content":text}));
            }
            "reasoning" => {
                if is_chat_reasoning_echo(&item) && !policy.reviewed_chat {
                    continue;
                }
                let replay = (policy.reviewed_chat || host.is_some())
                    .then(|| chat_reasoning_replay(&item, encrypted_reasoning_requested(request)))
                    .flatten();
                let issue = match &replay {
                    Some(ChatReasoningReplay::Mismatch) => Some((
                        format!("{path}.encryptedContent"),
                        "reasoning encrypted content mismatch",
                    )),
                    None if has_summary_text(&item)
                        || item
                            .get("encryptedContent")
                            .is_some_and(|value| !value.is_null()) =>
                    {
                        Some((path.clone(), "reasoning summary/encrypted content"))
                    }
                    None if item.get("providerState").is_some()
                        || item["content"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .any(|part| part.get("providerState").is_some()) =>
                    {
                        Some((format!("{path}.providerState"), "signed reasoning state"))
                    }
                    _ => None,
                };
                if let Some((path, feature)) = issue {
                    return Err(tokedex_core::errors::FidelityError::new(
                        vec![tokedex_core::ir::unsupported(&path, feature, None)],
                        tokedex_core::errors::FidelityPhase::Request,
                    )
                    .into());
                }
                let text = match replay {
                    Some(ChatReasoningReplay::Text(text)) => text,
                    _ => reasoning_text(&item),
                };
                // An empty or blank thinking chunk replays nothing: Mirror echoes a lone space.
                if thinking_chunk_replay && text.trim_matches([' ', '\t', '\n', '\r']).is_empty() {
                    assistant_group = previous_group;
                    continue;
                }
                if !merge_assistant
                    || messages
                        .last()
                        .is_none_or(|message| message["role"] != "assistant")
                {
                    messages.push(json!({"role":"assistant","content":null}));
                }
                let message = messages.last_mut().unwrap();
                if thinking_chunk_replay {
                    append_chunk(
                        message,
                        json!({"type":"thinking","thinking":[{"type":"text","text":text}]}),
                    );
                    continue;
                }
                let field = host
                    .and_then(|host| host["reasoningReplayField"].as_str())
                    // A thinking chunk is no field; only a policy holding the row replays one.
                    .filter(|field| *field != "thinking-chunk")
                    .unwrap_or("reasoning_content");
                message[field] = json!(format!("{}{text}", message[field].as_str().unwrap_or("")));
            }
            _ => {
                return Err(RouterError::FidelityError(
                    tokedex_core::errors::FidelityError::new(
                        vec![tokedex_core::ir::unsupported(
                            &path,
                            item["type"].as_str().unwrap_or("unknown"),
                            Some("Chat has no exact item representation"),
                        )],
                        tokedex_core::errors::FidelityPhase::Request,
                    ),
                ));
            }
        }
    }
    place_instructions_before_assistant(&mut messages, &mut pending, &mut hoisted, policy)?;
    flush_chat_tool_attachments(&mut messages, &mut pending, Vec::new(), policy)?;
    messages.splice(0..0, instruction_messages);
    leftover.append(&mut hoisted);
    // A merge-leading host reads each leading instruction as its own system turn.
    let leading = messages
        .iter()
        .position(|message| {
            !matches!(message["role"].as_str(), Some("system" | "developer"))
                || message.get("name").is_some_and(|name| !name.is_null())
        })
        .unwrap_or(messages.len());
    if leading_only || (policy.chat_wire("systemMessages") == "merge-leading" && leading > 1) {
        let contents: Vec<Value> = messages[..leading]
            .iter_mut()
            .map(|message| message["content"].take())
            .chain(leftover)
            .collect();
        if !contents.is_empty() {
            // Parasail's Llama 4 template reads only a system message's first part.
            let content = plain_text(joined_chat_content(contents));
            messages.splice(..leading, [json!({"role":"system","content":content})]);
        }
    }
    let takes_calls = request["toolChoice"] != "none"
        && request["tools"]
            .as_array()
            .is_some_and(|tools| !tools.is_empty());
    if takes_calls && policy.chat_wire("toolCallFormatInstruction") == true {
        let unfenced = (policy.chat_wire("unfencedToolCalls") == true)
            .then(|| format!("{TOOL_CALL_FORMAT_SENTENCE}\n\n{UNFENCED_TOOL_CALL_INSTRUCTION}"));
        let instruction = unfenced.as_deref().unwrap_or(TOOL_CALL_FORMAT_SENTENCE);
        match messages.first_mut() {
            Some(first) if matches!(first["role"].as_str(), Some("system" | "developer")) => {
                if let Some(text) = first["content"].as_str() {
                    first["content"] = json!(format!("{text}\n\n{instruction}"));
                } else if let Some(parts) = first["content"].as_array_mut() {
                    parts.push(json!({"type":"text","text":instruction}));
                }
            }
            _ => {
                let role = if leading_only {
                    "system"
                } else {
                    policy
                        .chat_wire("instructionsRole")
                        .as_str()
                        .unwrap_or("developer")
                };
                messages.insert(0, json!({"role":role,"content":instruction}));
            }
        }
    }
    if takes_calls
        && policy.chat_wire("jsonToolCallFormatInstruction") == true
        && let Some(turn) = messages
            .iter_mut()
            .find(|message| message["role"] == "user")
    {
        if let Some(text) = turn["content"].as_str() {
            turn["content"] = json!(format!("{JSON_TOOL_CALL_FORMAT_SENTENCE}\n\n{text}"));
        } else if let Some(parts) = turn["content"].as_array_mut() {
            parts.insert(
                0,
                json!({"type":"text","text":JSON_TOOL_CALL_FORMAT_SENTENCE}),
            );
        }
    }
    if policy.chat_wire("omitBlankToolReasoning") == true {
        for message in &mut messages {
            if message["tool_calls"].is_array()
                && message["reasoning_content"]
                    .as_str()
                    .is_some_and(|text| text.trim_matches([' ', '\t', '\n', '\r']).is_empty())
            {
                message.as_object_mut().unwrap().remove("reasoning_content");
            }
        }
    }
    if policy.chat_wire("singleCallTurns") == true {
        messages = single_call_turns(messages);
    }
    if thinking_chunk_replay {
        // An assistant turn without a thinking chunk goes as its text, or null.
        for message in &mut messages {
            if message["role"] != "assistant" {
                continue;
            }
            if let Some(chunks) = message["content"]
                .as_array()
                .filter(|chunks| chunks.iter().all(|chunk| chunk["type"] != "thinking"))
            {
                message["content"] = if chunks.is_empty() {
                    Value::Null
                } else {
                    json!(
                        chunks
                            .iter()
                            .filter_map(|chunk| chunk["text"].as_str())
                            .collect::<String>()
                    )
                };
            }
        }
    }
    if policy.chat_wire("toolMessageText") == true {
        for message in &mut messages {
            if message["role"] == "assistant"
                && message["content"].is_null()
                && message["tool_calls"].is_array()
            {
                message["content"] = json!("");
            } else if request["tools"]
                .as_array()
                .is_some_and(|tools| !tools.is_empty())
                && message["content"]
                    .as_array()
                    .is_some_and(|parts| parts.len() > 1)
            {
                message["content"] = plain_text(message["content"].take());
            }
        }
    }
    let mut body = json!({"model":policy.model,"messages":messages});
    if let Some(usage) = request
        .pointer("/streamOptions/includeUsage")
        .and_then(Value::as_bool)
        .filter(|_| request["stream"] == true && policy.chat_wire("omitStreamOptions") != true)
    {
        body["stream_options"] = json!({"include_usage":usage});
    }
    if let Some(field) = host.and_then(|host| host["separateReasoningField"].as_str()) {
        body[field] = json!(true);
    }
    controls(
        request,
        &mut body,
        &[
            ("temperature", "temperature"),
            ("topP", "top_p"),
            ("maxOutputTokens", "max_completion_tokens"),
            ("user", "user"),
            ("stop", "stop"),
            (
                "seed",
                policy.chat_wire("seedField").as_str().unwrap_or("seed"),
            ),
            ("candidateCount", "n"),
            ("parallelToolCalls", "parallel_tool_calls"),
            ("frequencyPenalty", "frequency_penalty"),
            ("presencePenalty", "presence_penalty"),
            ("logitBias", "logit_bias"),
        ],
    );
    if let Some(field) = host.and_then(|host| host["maxTokensField"].as_str())
        && let Some(maximum) = body
            .as_object_mut()
            .expect("body")
            .remove("max_completion_tokens")
    {
        body[field] = maximum;
    }
    if request["tools"].is_null() {
        body.as_object_mut()
            .expect("body")
            .remove("parallel_tool_calls");
    }
    if let Some(enabled) = request
        .pointer("/logprobs/enabled")
        .and_then(Value::as_bool)
    {
        body["logprobs"] = json!(enabled);
        if enabled
            && let Some(top) = request
                .pointer("/logprobs/topLogprobs")
                .filter(|top| !top.is_null())
        {
            body["top_logprobs"] = top.clone();
        }
    }
    if let Some(effort) = request
        .pointer("/reasoning/effort")
        .filter(|v| !v.is_null())
    {
        if effort == "none" && policy.chat_wire("disableThinkingSwitch") == true {
            body["enable_thinking"] = json!(false);
        } else if effort != "none" || policy.chat_wire("reasoningOffByDefault") != true {
            body["reasoning_effort"] = effort.clone();
        }
    }
    if let Some(format) = request.pointer("/text/format").filter(|v| !v.is_null()) {
        body["response_format"] = if format["type"] == "json_schema" {
            let mut schema = json!({"name":format["name"],"schema":format["schema"]});
            for key in ["strict", "description"] {
                if let Some(value) = format.get(key) {
                    schema[key] = value.clone();
                }
            }
            json!({"type":"json_schema","json_schema":schema})
        } else if matches!(format["type"].as_str(), Some("text" | "json_object")) {
            format.clone()
        } else {
            return Err(unsupported(
                "$.text.format",
                "output format on Chat Completions",
            ));
        };
    }
    if let Some(tools) = request.get("tools").and_then(Value::as_array) {
        body["tools"] = Value::Array(
            tools
                .iter()
                .enumerate()
                .map(|(index, tool)| {
                    if tool["type"] != "function" {
                        return Err(unsupported(
                            &format!("$.tools[{index}]"),
                            "non-function tool on Chat",
                        ));
                    }
                    let mut function = json!({"name": tool["name"]});
                    for field in ["description", "parameters", "strict"] {
                        if let Some(value) = tool.get(field) {
                            function[field] = value.clone();
                        }
                    }
                    if function["strict"].is_null()
                        && policy.chat_wire("explicitFunctionStrictDefault") == true
                    {
                        function["strict"] = json!(false);
                    }
                    Ok(json!({"type":"function","function":function}))
                })
                .collect::<Result<_, _>>()?,
        );
    }
    if let Some(choice) = request.get("toolChoice").filter(|v| !v.is_null()) {
        body["tool_choice"] = if choice.is_string() {
            choice.clone()
        } else {
            json!({"type":"function","function":{"name":choice["name"]}})
        };
    }
    if let Some(name) = named_choice_as_required(request, host) {
        if let Some(tools) = body["tools"].as_array_mut() {
            tools.retain(|tool| tool["function"]["name"] == name);
        }
        body["tool_choice"] = json!("required");
    }
    if policy.provider == "openai" {
        if let Some(value) = request
            .pointer("/promptCache/key")
            .filter(|value| !value.is_null())
        {
            body["prompt_cache_key"] = value.clone();
        }
        if let Some(value) = request
            .pointer("/promptCache/retention")
            .filter(|value| !value.is_null())
        {
            body["prompt_cache_retention"] = value.clone();
        }
    }
    Ok(body)
}

/// A failed tool result as text, for a protocol with no error flag.
pub(crate) fn error_text(text: String) -> String {
    if text.is_empty() {
        "Error".into()
    } else {
        format!("Error: {text}")
    }
}

/// Says in a Responses tool result that the tool failed.
fn inline_error(output: &mut Value) {
    if let Some(parts) = output.as_array_mut() {
        parts.insert(0, json!({"type":"input_text","text":"Error:"}));
    } else {
        *output = json!(error_text(output.as_str().unwrap_or("").to_owned()));
    }
}

fn append_chunk(message: &mut Value, chunk: Value) {
    if !message["content"].is_array() {
        message["content"] = json!([]);
    }
    message["content"]
        .as_array_mut()
        .expect("content chunks")
        .push(chunk);
}

/// Adds a node's raw Responses fields to what it is sent as. None may replace a field the router
/// set.
fn merge_responses_extension(
    native: &mut Value,
    node: &Value,
    path: &str,
) -> Result<(), RouterError> {
    if let Some(extension) = node
        .pointer("/extensions/openai.responses")
        .and_then(Value::as_object)
    {
        for (key, value) in extension {
            if native.get(key).is_some() {
                return Err(unsupported(
                    &format!("{path}.extensions.openai.responses.{key}"),
                    "canonical field override",
                ));
            }
            native[key] = value.clone();
        }
    }
    Ok(())
}
pub(crate) fn responses_tools(
    tools: &Value,
    path: &str,
    depth: usize,
) -> Result<Value, RouterError> {
    tools
        .as_array()
        .ok_or_else(|| unsupported(path, "tools must be an array"))?
        .iter()
        .enumerate()
        .map(|(index, tool)| responses_tool(tool, &format!("{path}[{index}]"), depth))
        .collect()
}

fn responses_tool(tool: &Value, path: &str, depth: usize) -> Result<Value, RouterError> {
    let mut native = if matches!(
        tool["type"].as_str(),
        Some("namespace" | "tool_search" | "deferred")
    ) {
        if depth >= 8 {
            return Err(unsupported(
                path,
                "nested tool declarations exceed the codec depth limit",
            ));
        }
        let mut config = tool["config"].as_object().cloned().ok_or_else(|| {
            unsupported(
                &format!("{path}.config"),
                "configured tool requires an object",
            )
        })?;
        if config.contains_key("type") {
            return Err(unsupported(
                &format!("{path}.config.type"),
                "configured tool cannot replace its discriminant",
            ));
        }
        let nested = config.remove("tools");
        let mut result = Value::Object(
            config
                .into_iter()
                .map(|(key, value)| {
                    let wire = match key.as_str() {
                        "serverLabel" => "server_label",
                        "containerId" => "container_id",
                        "approvalRequestId" => "approval_request_id",
                        "pendingSafetyChecks" => "pending_safety_checks",
                        "acknowledgedSafetyChecks" => "acknowledged_safety_checks",
                        "maxOutputLength" => "max_output_length",
                        "createdBy" => "created_by",
                        "vectorStoreIds" => "vector_store_ids",
                        "maxNumResults" => "max_num_results",
                        "rankingOptions" => "ranking_options",
                        "userLocation" => "user_location",
                        "searchContextSize" => "search_context_size",
                        "displayWidth" => "display_width",
                        "displayHeight" => "display_height",
                        "outputFormat" => "output_format",
                        "outputCompression" => "output_compression",
                        "inputFidelity" => "input_fidelity",
                        "serverUrl" => "server_url",
                        "connectorId" => "connector_id",
                        "fileIds" => "file_ids",
                        "encryptedContent" => "encrypted_content",
                        "allowedTools" => "allowed_tools",
                        "requireApproval" => "require_approval",
                        _ => key.as_str(),
                    }
                    .to_owned();
                    (wire, value)
                })
                .collect(),
        );
        result["type"] = tool["type"].clone();
        if let Some(nested) = nested {
            result["tools"] = responses_tools(&nested, &format!("{path}.config.tools"), depth + 1)?;
        }
        result
    } else if tool["type"] == "mcp" {
        let mut result = json!({"type":"mcp","server_label":tool["serverLabel"]});
        for (canonical, wire) in [
            ("serverUrl", "server_url"),
            ("connectorId", "connector_id"),
            ("authorization", "authorization"),
            ("headers", "headers"),
            ("allowedTools", "allowed_tools"),
            ("requireApproval", "require_approval"),
        ] {
            if let Some(value) = tool.get(canonical).filter(|value| !value.is_null()) {
                result[wire] = value.clone();
            }
        }
        result
    } else {
        let mut tool = tool.clone();
        tool.as_object_mut()
            .ok_or_else(|| unsupported(path, "tool declaration must be an object"))?
            .remove("extensions");
        tool.as_object_mut()
            .expect("tool object")
            .remove("promptCacheBreakpoint");
        if tool["type"] == "code_interpreter" && tool["container"].is_object() {
            tool["container"] = own_fields_to_wire(&tool["container"]);
        }
        own_fields_to_wire(&tool)
    };
    merge_responses_extension(&mut native, tool, path)?;
    Ok(native)
}

/// The parameters of the function a custom tool is sent as, for an API with only functions.
pub fn custom_tool_schema(tool: &Value) -> Value {
    let mut input = json!({"type":"string"});
    if let Some(format) = tool.get("format").filter(|format| !format.is_null()) {
        input["description"] = json!(format!(
            "Input constrained by the caller's custom format: {format}"
        ));
    }
    json!({"type":"object","properties":{"input":input},"required":["input"],"additionalProperties":false})
}

fn responses_reasoning(reasoning: &Value) -> Result<Value, RouterError> {
    if !reasoning["budgetTokens"].is_null()
        || reasoning
            .pointer("/extensions/openai.responses/budget_tokens")
            .is_some()
    {
        return Err(unsupported(
            "$.reasoning.budgetTokens",
            "Responses has no reasoning token budget carrier",
        ));
    }
    if !reasoning["includeThoughts"].is_null() {
        return Err(unsupported(
            "$.reasoning.includeThoughts",
            "Responses has no caller-controlled thought inclusion carrier",
        ));
    }
    if reasoning
        .get("mode")
        .is_some_and(|mode| !mode.is_null() && mode != "standard" && mode != "pro")
    {
        return Err(unsupported(
            "$.reasoning.mode",
            "Responses supports its standard/pro reasoning modes",
        ));
    }
    let mut native = json!({});
    for key in ["mode", "effort", "summary", "context"] {
        if let Some(value) = reasoning.get(key) {
            native[key] = value.clone();
        }
    }
    merge_responses_extension(&mut native, reasoning, "$.reasoning")?;
    Ok(native)
}

fn responses_text(text: &Value) -> Result<Value, RouterError> {
    let mut native = json!({});
    for key in ["format", "verbosity"] {
        if let Some(value) = text.get(key) {
            native[key] = value.clone();
        }
    }
    merge_responses_extension(&mut native, text, "$.text")?;
    Ok(native)
}

fn encode_responses(
    request: &Value,
    policy: &NativePolicy,
    gateway: bool,
) -> Result<Value, RouterError> {
    for control in [
        "stop",
        "topK",
        "frequencyPenalty",
        "presencePenalty",
        "logitBias",
        "seed",
        "bestOf",
        "echo",
        "suffix",
    ] {
        if !asks_nothing(control, &request[control]) {
            return Err(unsupported(
                &format!("$.{control}"),
                "control has no Responses carrier",
            ));
        }
    }
    if request["logprobs"]["enabled"] == false
        && request["include"].as_array().is_some_and(|values| {
            values
                .iter()
                .any(|value| value == "message.output_text.logprobs")
        })
    {
        return Err(unsupported(
            "$.include",
            "logprobs requested while disabled",
        ));
    }
    let input = if request["input"].is_string() {
        request["input"].clone()
    } else {
        let takes_status = gateway || takes_tool_metadata(&policy.provider)?;
        let mut input = Vec::new();
        for (index, item) in request["input"]
            .as_array()
            .ok_or_else(|| unsupported("$.input", "this operation requires text or ordered items"))?
            .iter()
            .enumerate()
        {
            let mut item = item.clone();
            let path = format!("$.input[{index}]");
            if policy.provider == "xai" {
                if xai_foreign_reasoning_state(&item) {
                    if request["fidelity"] != "best_effort" {
                        let profile = provider_profile(&policy.provider, &policy.dialect, request)?;
                        return Err(tokedex_core::errors::FidelityError::new(
                            vec![xai_foreign_reasoning_issue(&profile)?],
                            tokedex_core::errors::FidelityPhase::Request,
                        )
                        .into());
                    }
                    continue;
                }
                if xai_reasoning_reference(&item) {
                    let fields = item.as_object_mut().expect("item");
                    for key in ["id", "idSource", "providerState", "encryptedContent"] {
                        fields.remove(key);
                    }
                }
            }
            if item["type"] == "reasoning"
                && (item.get("id").is_none() || item["idSource"] == "router")
                && item["summary"]
                    .as_array()
                    .is_none_or(|parts| parts.is_empty())
                && item["content"]
                    .as_array()
                    .is_none_or(|parts| parts.iter().all(|part| part["text"] == ""))
                && item["encryptedContent"].is_null()
                && item["providerState"]
                    .as_array()
                    .is_none_or(|states| states.is_empty())
            {
                continue;
            }
            if !gateway
                && request["fidelity"] == "best_effort"
                && crate::request_issues::drops_reasoning_signature(&item)
            {
                item.as_object_mut()
                    .expect("reasoning item")
                    .remove("providerState");
            }
            if item["type"] == "context_compaction" && item.get("encryptedContent").is_none() {
                if request["fidelity"] != "best_effort" {
                    return Err(unsupported(
                        "$.input",
                        "context compaction marker has no encrypted state",
                    ));
                }
                continue;
            }
            let wire = if gateway
                && matches!(item["type"].as_str(), Some("reasoning" | "item_reference"))
            {
                if item["type"] == "reasoning" && item["idSource"] == "router" {
                    item.as_object_mut().expect("reasoning item").remove("id");
                }
                crate::public_wire::responses_item_to_wire(&item)?
            } else {
                let signature = (item["type"] == "function_call")
                    .then(|| item.as_object_mut()?.remove("providerState"))
                    .flatten();
                let mut wire = responses_item(
                    &item,
                    &path,
                    &policy.provider,
                    takes_status,
                    policy.responses_cache.as_ref(),
                )?;
                // The gateway decides for its own target what becomes of a tool result's name.
                if gateway
                    && matches!(
                        item["type"].as_str(),
                        Some("function_call_output" | "custom_tool_call_output")
                    )
                    && let Some(name) = item.get("name").filter(|name| !name.is_null())
                {
                    wire["name"] = name.clone();
                }
                // Another gateway takes a tool call's signature.
                if let Some(states) = signature.as_ref().and_then(Value::as_array)
                    && let Some(state) = states.first()
                {
                    if gateway && states.len() == 1 && state["type"] == "google.thought_signature" {
                        wire["extra_content"] =
                            json!({"google":{"thought_signature":state["signature"]}});
                    } else if request["fidelity"] != "best_effort" {
                        return Err(unsupported(
                            &format!("{path}.providerState"),
                            "signed tool call",
                        ));
                    }
                }
                // Another gateway takes the error flag. A provider reads it as text.
                if item["type"] == "function_call_output" && !item["isError"].is_null() {
                    if gateway {
                        wire["is_error"] = item["isError"].clone();
                    } else if item["isError"] == true {
                        inline_error(&mut wire["output"]);
                    }
                }
                wire
            };
            input.push(wire);
        }
        Value::Array(input)
    };
    let mut body = json!({"model":policy.model,"input":input});
    if let Some(store) = request.get("store").filter(|value| !value.is_null()) {
        body["store"] = store.clone();
    }
    if let Some(instructions) = request.get("instructions").filter(|value| !value.is_null()) {
        body["instructions"] = instructions.clone();
    }
    controls(
        request,
        &mut body,
        &[
            ("temperature", "temperature"),
            ("topP", "top_p"),
            ("maxOutputTokens", "max_output_tokens"),
            ("conversation", "conversation"),
            ("prompt", "prompt"),
            ("contextManagement", "context_management"),
            ("maxToolCalls", "max_tool_calls"),
            ("modalities", "modalities"),
            ("audio", "audio"),
            ("previousResponseId", "previous_response_id"),
            ("store", "store"),
            ("include", "include"),
            ("metadata", "metadata"),
            ("parallelToolCalls", "parallel_tool_calls"),
            ("serviceTier", "service_tier"),
            ("background", "background"),
            ("truncation", "truncation"),
            ("user", "user"),
        ],
    );
    if tokedex_core::canonical_execution::carries_refused_metadata(
        &request["metadata"],
        &policy.provider,
    ) {
        body.as_object_mut().expect("body").remove("metadata");
    }
    if let Some(prompt) = request.get("prompt").filter(|value| !value.is_null()) {
        let mut native = json!({"id":prompt["id"]});
        for key in ["version", "variables"] {
            if let Some(value) = prompt.get(key) {
                native[key] = value.clone();
            }
        }
        merge_responses_extension(&mut native, prompt, "$.prompt")?;
        body["prompt"] = native;
    }
    if request["contextManagement"]
        .as_array()
        .is_some_and(|edits| edits.iter().any(|edit| edit["type"] != "compaction"))
    {
        if request["fidelity"] != "best_effort" {
            return Err(unsupported(
                "$.contextManagement",
                "Responses cannot carry another dialect's history edit",
            ));
        }
        body.as_object_mut()
            .expect("body")
            .remove("context_management");
    }
    if let Some(obfuscation) = request
        .pointer("/streamOptions/includeObfuscation")
        .filter(|value| !value.is_null())
    {
        body["stream_options"] = json!({"include_obfuscation":obfuscation});
    }
    if request["logprobs"]["enabled"] == true {
        let mut include = body["include"].as_array().cloned().unwrap_or_default();
        if !include
            .iter()
            .any(|value| value == "message.output_text.logprobs")
        {
            include.push(json!("message.output_text.logprobs"));
        }
        body["include"] = json!(include);
    }
    if body["include"]
        .as_array()
        .is_some_and(|include| include.is_empty())
    {
        body.as_object_mut().expect("body").remove("include");
    }
    if let Some(top) = request
        .pointer("/logprobs/topLogprobs")
        .filter(|value| !value.is_null())
    {
        body["top_logprobs"] = top.clone();
    }
    if policy.provider == "xai" {
        body["store"] = json!(false);
        let include = body
            .as_object_mut()
            .expect("request body")
            .entry("include")
            .or_insert_with(|| json!([]));
        let include = include
            .as_array_mut()
            .ok_or_else(|| unsupported("$.include", "include must be an array"))?;
        if !include
            .iter()
            .any(|item| item == "reasoning.encrypted_content")
        {
            include.push(json!("reasoning.encrypted_content"));
        }
    }
    for key in ["reasoning", "text", "tools", "toolChoice"] {
        if let Some(value) = request.get(key).filter(|v| !v.is_null()) {
            body[if key == "toolChoice" {
                "tool_choice"
            } else {
                key
            }] = if key == "tools" {
                responses_tools(value, "$.tools", 0)?
            } else if key == "reasoning" {
                responses_reasoning(value)?
            } else if key == "text" {
                responses_text(value)?
            } else {
                snake(value)
            };
        }
    }
    if policy.provider == "xai" {
        // xAI always returns a detailed summary and takes no level.
        if let Some(reasoning) = body.get_mut("reasoning").and_then(Value::as_object_mut) {
            reasoning.remove("summary");
        }
        let tools = body.get_mut("tools").and_then(Value::as_array_mut);
        for native in tools.into_iter().flatten() {
            if native["type"] != "custom" {
                continue;
            }
            let mut function = json!({"type":"function","name":native["name"],"parameters":custom_tool_schema(native)});
            if let Some(description) = native.get("description").filter(|v| !v.is_null()) {
                function["description"] = description.clone();
            }
            *native = function;
        }
        if request["toolChoice"]["type"] == "custom" {
            body["tool_choice"] = json!({"type":"function","name":request["toolChoice"]["name"]});
        }
    }
    if let Some(value) = request.pointer("/promptCache/key") {
        body["prompt_cache_key"] = value.clone();
    }
    if let Some(value) = request.pointer("/promptCache/retention") {
        body["prompt_cache_retention"] = value.clone();
    }
    let mut options = serde_json::Map::new();
    for key in ["mode", "ttl"] {
        let value = &request["promptCache"][key];
        if !value.is_null() {
            options.insert(key.into(), value.clone());
        }
    }
    let raw = &request["promptCache"]["extensions"]["openai.responses"];
    for (key, value) in raw.as_object().into_iter().flatten() {
        if options.insert(key.clone(), value.clone()).is_some() {
            return Err(unsupported(
                &format!("$.promptCache.extensions.openai.responses.{key}"),
                "canonical field override",
            ));
        }
    }
    if !options.is_empty() {
        body["prompt_cache_options"] = Value::Object(options);
    }
    // The caller merges the request's own extension, as it does for every dialect.
    Ok(body)
}

fn responses_item(
    original: &Value,
    path: &str,
    provider: &str,
    takes_status: bool,
    cache: Option<&Value>,
) -> Result<Value, RouterError> {
    if original["type"] == "opaque" {
        return if original["dialect"] == "openai.responses" {
            Ok(original["data"].clone())
        } else {
            Err(unsupported(
                path,
                "opaque item belongs to another provider dialect",
            ))
        };
    }
    let mut item = original.clone();
    if provider == "xai" && item["type"] == "custom_tool_call" {
        item["type"] = json!("function_call");
        item["arguments"] = json!(json!({"input":item["input"]}).to_string());
        item.as_object_mut().expect("item").remove("input");
    } else if provider == "xai" && item["type"] == "custom_tool_call_output" {
        item["type"] = json!("function_call_output");
    }
    if let Some(states) = item
        .as_object_mut()
        .and_then(|object| object.remove("providerState"))
        .and_then(|states| states.as_array().cloned())
    {
        for state in states {
            match state["type"].as_str() {
                Some("openai.reasoning") if provider != "xai" => {}
                Some("xai.reasoning") if provider == "xai" => {
                    item["encryptedContent"] = state["encryptedContent"].clone();
                }
                _ => {
                    return Err(unsupported(
                        &format!("{path}.providerState"),
                        "foreign replay state on Responses",
                    ));
                }
            }
        }
    }
    if provider == "xai"
        && let Some(native) = item["id"]
            .as_str()
            .and_then(|id| id.strip_prefix("rs_xai_"))
    {
        let native = native
            .rsplit_once("_seg")
            .filter(|(_, suffix)| {
                !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_digit())
            })
            .map_or(native, |(base, _)| base)
            .to_owned();
        item["id"] = json!(native);
    }
    let mut identity = json!({});
    if item["idSource"] != "router"
        && let Some(id) = item.get("id")
    {
        identity["id"] = id.clone();
    }
    fn fields(target: &mut Value, source: &Value, pairs: &[(&str, &str)]) {
        for (canonical, wire) in pairs {
            if let Some(value) = source.get(*canonical) {
                target[*wire] = value.clone();
            }
        }
    }
    // Which call or program made this one: a program resumes only if its result names it.
    fn caller(target: &mut Value, item: &Value) {
        if let Some(caller) = item.get("caller").filter(|caller| !caller.is_null()) {
            target["caller"] = caller.clone();
        }
    }
    // An item is taken as completed unless it says otherwise.
    let status = |target: &mut Value| {
        if let Some(status) = item.get("status")
            && (always_with_status(&item, provider == "xai")
                || takes_status && status != "completed")
        {
            target["status"] = status.clone();
        }
    };
    let output_parts = |field: &str| {
        let parts = item[field]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        responses_output_parts(parts, &format!("{path}.{field}"))
    };
    let input_parts = |parts: &[Value], field: &str| {
        responses_input_parts(parts, &format!("{path}.{field}"), provider == "xai", cache)
    };
    let mut native = identity;
    match item["type"].as_str().unwrap_or("") {
        "message" => {
            native["type"] = json!("message");
            native["role"] = item["role"].clone();
            native["content"] = if let Some(parts) = item["content"].as_array() {
                if item["role"] == "assistant" {
                    output_parts("content")?
                } else {
                    input_parts(parts, "content")?
                }
            } else {
                item["content"].clone()
            };
            fields(&mut native, &item, &[("name", "name")]);
            if item["role"] == "assistant" {
                status(&mut native);
                if let Some(phase) = item.get("phase").filter(|value| !value.is_null()) {
                    native["phase"] = phase.clone();
                }
            }
        }
        "reasoning" => {
            native["type"] = json!("reasoning");
            status(&mut native);
            native["summary"] = output_parts("summary")?;
            if item["content"]
                .as_array()
                .is_some_and(|parts| !parts.is_empty())
            {
                native["content"] = output_parts("content")?;
            }
            if let Some(encrypted) = item
                .get("encryptedContent")
                .filter(|value| !value.is_null())
            {
                native["encrypted_content"] = encrypted.clone();
            }
        }
        "function_call" | "custom_tool_call" => {
            native["type"] = item["type"].clone();
            status(&mut native);
            fields(
                &mut native,
                &item,
                &[
                    ("callId", "call_id"),
                    ("name", "name"),
                    ("namespace", "namespace"),
                ],
            );
            caller(&mut native, &item);
            if item["type"] == "function_call" {
                native["arguments"] = item["arguments"].clone();
            } else {
                native["input"] = item["input"].clone();
            }
        }
        "function_call_output" | "custom_tool_call_output" => {
            native["type"] = item["type"].clone();
            native["call_id"] = item["callId"].clone();
            status(&mut native);
            if item["type"] == "function_call_output" && item.get("namespace").is_some() {
                fields(
                    &mut native,
                    &item,
                    &[("namespace", "namespace"), ("name", "name")],
                );
            }
            caller(&mut native, &item);
            native["output"] = if let Some(parts) = item["output"].as_array() {
                input_parts(parts, "output")?
            } else {
                item["output"].clone()
            };
        }
        "item_reference" => {
            native = json!({"type":"item_reference","id":item["id"]});
        }
        "additional_tools" | "tool_search_output" => {
            if item["type"] == "additional_tools" {
                native["type"] = item["type"].clone();
                native["role"] = item["role"].clone();
            } else {
                native = hosted_fields(native, item.clone());
            }
            native["tools"] = responses_tools(&item["tools"], &format!("{path}.tools"), 0)?;
        }
        "computer_call_output" => {
            let source = &item["output"]["source"];
            native["type"] = item["type"].clone();
            native["call_id"] = item["callId"].clone();
            native["output"] = computer_screenshot(source)?;
            if let Some(checks) = item.get("acknowledgedSafetyChecks") {
                native["acknowledged_safety_checks"] = checks.clone();
            }
        }
        "compaction" | "context_compaction" => {
            let encrypted = item
                .get("encryptedContent")
                .filter(|value| !value.is_null())
                .ok_or_else(|| unsupported(path, "durable compaction requires encrypted state"))?;
            native = json!({"type":"compaction","encrypted_content":encrypted});
        }
        "compaction_trigger" => {
            if item["payload"].get("type").is_some() {
                return Err(unsupported(
                    &format!("{path}.payload.type"),
                    "compaction payload cannot replace its item type",
                ));
            }
            native = item["payload"].clone();
            if !native.is_object() {
                return Err(unsupported(
                    &format!("{path}.payload"),
                    "compaction payload must be an object",
                ));
            }
            native["type"] = json!("compaction_trigger");
        }
        _ => {
            if !item.is_object() {
                return Err(unsupported("$.input", "item must be an object"));
            }
            native = hosted_fields(native, item.clone());
        }
    }
    // Whatever the item is, its raw fields go beside what was written.
    merge_responses_extension(&mut native, &item, path)?;
    Ok(native)
}

/// A hosted tool's call or result as it was made, under the ID it may be sent with.
fn hosted_fields(mut native: Value, mut item: Value) -> Value {
    let fields = item.as_object_mut().expect("an item object");
    for key in [
        "assistantMessageId",
        "id",
        "idSource",
        "callIdSource",
        "extensions",
    ] {
        fields.remove(key);
    }
    if let Value::Object(fields) = own_fields_to_wire(&item) {
        native.as_object_mut().expect("identity").extend(fields);
    }
    native
}

fn document_context(part: &Value) -> Option<&str> {
    if matches!(part["type"].as_str(), Some("input_file" | "input_image")) {
        part.pointer("/extensions/anthropic.messages/context")
            .and_then(Value::as_str)
    } else {
        None
    }
}

pub(crate) fn computer_screenshot(source: &Value) -> Result<Value, RouterError> {
    Ok(match source["type"].as_str() {
        Some("url") => json!({"type":"computer_screenshot","image_url":source["url"]}),
        Some("file_id") => json!({"type":"computer_screenshot","file_id":source["fileId"]}),
        Some("base64") => {
            json!({"type":"computer_screenshot","image_url":format!("data:{};base64,{}",source["mediaType"].as_str().unwrap_or(""),source["data"].as_str().unwrap_or(""))})
        }
        _ => {
            return Err(unsupported(
                "$.input.output.source",
                "invalid computer screenshot source",
            ));
        }
    })
}

pub(crate) fn responses_input_parts(
    parts: &[Value],
    path: &str,
    xai: bool,
    cache: Option<&Value>,
) -> Result<Value, RouterError> {
    let mut result = Vec::new();
    for (index, part) in parts.iter().enumerate() {
        if let Some(context) = document_context(part) {
            result.push(json!({"type":"input_text","text":context}));
        }
        let path = format!("{path}[{index}]");
        let mut native = responses_part(part, &path, xai, cache)?;
        merge_responses_extension(&mut native, part, &path)?;
        result.push(native);
    }
    Ok(Value::Array(result))
}

fn responses_output_parts(parts: &[Value], path: &str) -> Result<Value, RouterError> {
    parts
        .iter()
        .enumerate()
        .map(|(index, part)| {
            let path = format!("{path}[{index}]");
            let mut native = responses_output_part(part, &path)?;
            merge_responses_extension(&mut native, part, &path)?;
            Ok(native)
        })
        .collect()
}

fn responses_output_part(part: &Value, path: &str) -> Result<Value, RouterError> {
    fn logprob(token: &Value) -> Value {
        let mut result = json!({"token":token["token"],"logprob":token["logprob"]});
        for (key, wire) in [("bytes", "bytes"), ("textOffset", "text_offset")] {
            if let Some(value) = token.get(key) {
                result[wire] = value.clone();
            }
        }
        if let Some(values) = token.get("topLogprobs").and_then(Value::as_array) {
            result["top_logprobs"] = Value::Array(values.iter().map(logprob).collect());
        }
        result
    }
    match part["type"].as_str() {
        Some("output_text") => {
            let mut annotations = Vec::new();
            for annotation in part["annotations"].as_array().into_iter().flatten() {
                if annotation["type"] == "provider_citation" {
                    if annotation["dialect"] == "anthropic.messages" {
                        continue;
                    }
                    if annotation["dialect"] != "openai.responses" {
                        return Err(unsupported(
                            path,
                            "citation belongs to another provider dialect",
                        ));
                    }
                    annotations.push(annotation["citation"].clone());
                    continue;
                }
                let fields: &[(&str, &str)] = match annotation["type"].as_str() {
                    Some("url_citation") => &[
                        ("url", "url"),
                        ("title", "title"),
                        ("startIndex", "start_index"),
                        ("endIndex", "end_index"),
                    ],
                    Some("file_citation") => &[
                        ("fileId", "file_id"),
                        ("filename", "filename"),
                        ("index", "index"),
                    ],
                    Some("container_file_citation") => &[
                        ("containerId", "container_id"),
                        ("fileId", "file_id"),
                        ("filename", "filename"),
                        ("startIndex", "start_index"),
                        ("endIndex", "end_index"),
                    ],
                    Some("file_path") => &[("fileId", "file_id"), ("index", "index")],
                    _ => {
                        return Err(unsupported(path, "unsupported Responses citation"));
                    }
                };
                let mut result = json!({"type":annotation["type"]});
                for (canonical, wire) in fields {
                    result[*wire] = annotation[*canonical].clone();
                }
                annotations.push(result);
            }
            let mut result =
                json!({"type":"output_text","text":part["text"],"annotations":annotations});
            if let Some(values) = part.get("logprobs").and_then(Value::as_array) {
                result["logprobs"] = Value::Array(values.iter().map(logprob).collect());
            }
            Ok(result)
        }
        Some("refusal") => Ok(json!({"type":"refusal","refusal":part["refusal"]})),
        Some("reasoning_text" | "summary_text") => {
            Ok(json!({"type":part["type"],"text":part["text"]}))
        }
        Some("output_audio") => {
            let mut result = json!({"type":"output_audio"});
            for (canonical, wire) in [
                ("id", "id"),
                ("data", "data"),
                ("transcript", "transcript"),
                ("expiresAt", "expires_at"),
                ("format", "format"),
            ] {
                if let Some(value) = part.get(canonical).filter(|value| !value.is_null()) {
                    result[wire] = value.clone();
                }
            }
            Ok(result)
        }
        _ => Err(unsupported(
            path,
            "output part has no Responses replay carrier",
        )),
    }
}

fn responses_part(
    part: &Value,
    path: &str,
    xai: bool,
    cache: Option<&Value>,
) -> Result<Value, RouterError> {
    let kind = part["type"].as_str().unwrap_or("");
    if kind == "input_text" {
        let mut out = json!({"type":"input_text","text":part["text"]});
        crate::responses_cache::attach(part, &mut out, cache);
        return Ok(out);
    }
    let source = &part["source"];
    let source_media = source["mediaType"].as_str().unwrap_or("");
    let media = source_media.trim().to_ascii_lowercase();
    let image = kind == "input_image" || (kind == "input_file" && media.starts_with("image/"));
    if kind == "input_audio" {
        if source["type"] != "base64" {
            return Err(unsupported(
                path,
                "Responses audio requires inline base64 data",
            ));
        }
        let format = part["format"].as_str().unwrap_or(match media.as_str() {
            "audio/wav" => "wav",
            "audio/mpeg" => "mp3",
            _ => source_media,
        });
        return Ok(
            json!({"type":"input_audio","input_audio":{"data":source["data"],"format":format}}),
        );
    }
    if !image && kind != "input_file" {
        return Err(unsupported(path, "unsupported Responses media part"));
    }
    let mut out = json!({"type":if image {"input_image"} else {"input_file"}});
    match source["type"].as_str() {
        Some("file_id") => out["file_id"] = source["fileId"].clone(),
        Some("url") => out[if image { "image_url" } else { "file_url" }] = source["url"].clone(),
        Some("base64") => {
            let data = source["data"]
                .as_str()
                .ok_or_else(|| unsupported(path, "base64 media data must be a string"))?;
            out[if image { "image_url" } else { "file_data" }] =
                if !image && (xai || source_media == "application/octet-stream") {
                    json!(data)
                } else {
                    let media = if image && kind == "input_file" {
                        media.as_str()
                    } else {
                        source_media
                    };
                    json!(format!("data:{media};base64,{data}"))
                };
            if !image {
                out["filename"] = json!(
                    part["filename"]
                        .as_str()
                        .filter(|v| !v.is_empty())
                        .unwrap_or("file")
                );
            }
            if !image && xai && source_media != "application/octet-stream" {
                out["mime_type"] = source["mediaType"].clone();
            }
        }
        _ => {
            return Err(unsupported(path, "unsupported Responses media source"));
        }
    }
    if (image || !xai)
        && let Some(detail) = part.get("detail").filter(|v| !v.is_null())
    {
        out["detail"] = detail.clone();
    }
    crate::responses_cache::attach(part, &mut out, cache);
    Ok(out)
}

fn apply_messages_parallel_control(body: &mut Value, request: &Value) {
    if let Some(parallel) = request["parallelToolCalls"].as_bool()
        && body["tools"]
            .as_array()
            .is_some_and(|tools| !tools.is_empty())
        && body["tool_choice"]["type"] != "none"
    {
        if body.get("tool_choice").is_none() {
            body["tool_choice"] = json!({"type":"auto"});
        }
        body["tool_choice"]["disable_parallel_tool_use"] = json!(!parallel);
    }
}

/// Raw fields that add blocks to an answer the Messages stream decoder does not read.
const UNREAD_MESSAGES_STREAMS: [(&str, &str); 2] = [
    ("fallbacks", "streamed Anthropic server-side fallback"),
    (
        "fallback_credit_token",
        "streamed Anthropic server-side fallback",
    ),
];

fn encode_anthropic(
    request: &Value,
    policy: &NativePolicy,
    gateway: bool,
    caller: &Value,
    automatic_cache: bool,
) -> Result<Value, RouterError> {
    let catalogue = Catalogue::bundled().map_err(|_| unsupported("$", "catalogue unavailable"))?;
    let rewrite = anthropic_thinking_for_policy(request, catalogue, policy)?;
    if (rewrite.adaptive_budgeted || rewrite.output_effort_omitted)
        && request["fidelity"] != "best_effort"
    {
        return Err(unsupported(
            "$.reasoning.mode",
            "adaptive thinking requires an approved manual-budget degradation",
        ));
    }
    if rewrite.budget_omitted && request["fidelity"] != "best_effort" {
        return Err(unsupported(
            "$.reasoning.mode",
            "a thinking budget beside an output effort requires an approved degradation",
        ));
    }
    let request = &rewrite.request;
    let mut messages: Vec<Value> = Vec::new();
    let mut system = Vec::new();
    let mut groups = MessagesAssistantGroups::default();
    for (index, item) in items(request)?.into_iter().enumerate() {
        if crate::message_name::holds_only_a_name(&item) {
            continue;
        }
        let path = format!("$.input[{index}]");
        let (role, mut content) = match item["type"].as_str().unwrap_or("") {
            "message" => {
                let role = item["role"].as_str().unwrap_or("user");
                let content = native_content(
                    &item["content"],
                    &format!("{path}.content"),
                    "anthropic",
                    None,
                )?;
                if role == "system" || role == "developer" {
                    if messages.is_empty() {
                        system.extend(content.as_array().expect("parts").iter().cloned());
                    } else {
                        messages.push(json!({"role":"system", "content":content}));
                    }
                    continue;
                }
                (role, content)
            }
            "web_search_call" => {
                let pair = &item["extensions"]["anthropic.messages"];
                let call = &pair["call"];
                let result = &pair["result"];
                if call["type"] != "server_tool_use"
                    || call["name"] != "web_search"
                    || call["id"] != item["id"]
                    || result["type"] != "web_search_tool_result"
                    || result["tool_use_id"] != item["id"]
                {
                    return Err(unsupported(&path, "missing native web search result"));
                }
                ("assistant", json!([call, result]))
            }
            "function_call" => (
                "assistant",
                json!([marked_tool_use(&item, parse_arguments(&item["arguments"])?)]),
            ),
            "custom_tool_call" => {
                if item.get("namespace").is_some() || names_caller(&item) {
                    return Err(unsupported(&path, "custom tool call metadata"));
                }
                (
                    "assistant",
                    json!([marked_tool_use(&item, json!({"input":item["input"]}))]),
                )
            }
            "function_call_output" | "custom_tool_call_output" => {
                if item.get("namespace").is_some() || names_caller(&item) {
                    return Err(unsupported(&path, "tool result metadata"));
                }
                let mut result = json!({"type":"tool_result","tool_use_id":item["callId"],"content":if item["output"].is_array(){native_content(&item["output"],&format!("{path}.output"),"anthropic",None)?}else{item["output"].clone()}});
                if let Some(value) = item.get("isError").filter(|value| !value.is_null()) {
                    result["is_error"] = value.clone();
                }
                if let Some(control) = anthropic_cache_control(&item) {
                    result["cache_control"] = control;
                }
                ("user", json!([result]))
            }
            "reasoning" if item.get("providerState").is_none() => (
                "assistant",
                json!([{"type":"thinking","thinking":item["content"].as_array().into_iter().flatten().filter_map(|part| part["text"].as_str()).collect::<String>()}]),
            ),
            "reasoning" => {
                let states = item["providerState"].as_array().ok_or_else(|| {
                    unsupported(&path, "Anthropic reasoning requires signed replay state")
                })?;
                let state = states
                    .first()
                    .ok_or_else(|| unsupported(&path, "missing reasoning state"))?;
                if states.len() != 1 {
                    return Err(unsupported(
                        &format!("{path}.providerState"),
                        "Messages replay requires one signed state",
                    ));
                }
                if state["type"] == "anthropic.redacted_thinking" {
                    if policy.messages_thinking_origin != MessagesThinkingOrigin::Anthropic {
                        return Err(unsupported(
                            &format!("{path}.providerState"),
                            "foreign reasoning state",
                        ));
                    }
                    if item["content"]
                        .as_array()
                        .is_some_and(|parts| !parts.is_empty())
                    {
                        return Err(unsupported(
                            &format!("{path}.content"),
                            "redacted thinking cannot carry ordinary text",
                        ));
                    }
                    (
                        "assistant",
                        json!([{"type":"redacted_thinking","data":state["data"]}]),
                    )
                } else if state["type"] == policy.messages_thinking_origin.state_type() {
                    let content = item["content"].as_array().map(Vec::as_slice).unwrap_or(&[]);
                    let thinking = match content {
                        [] => item["summary"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|part| part["text"].as_str())
                            .collect::<String>(),
                        [part] => part["text"].as_str().unwrap_or("").to_owned(),
                        _ => {
                            return Err(unsupported(
                                &format!("{path}.content"),
                                "signed Messages thinking must retain one native block",
                            ));
                        }
                    };
                    (
                        "assistant",
                        json!([{"type":"thinking","thinking":thinking,"signature":state["signature"]}]),
                    )
                } else {
                    return Err(unsupported(&path, "foreign reasoning state"));
                }
            }
            "opaque"
                if item["dialect"] == "anthropic.messages"
                    && item["assistantMessageId"].is_string() =>
            {
                ("assistant", json!([item["data"]]))
            }
            // The marker says nothing. The request analysis reports it.
            "context_compaction" if item.get("encryptedContent").is_none() => {
                if request["fidelity"] == "best_effort" {
                    continue;
                }
                return Err(unsupported(
                    "$.input",
                    "context compaction marker has no encrypted state",
                ));
            }
            "compaction" | "context_compaction" => {
                return Err(unsupported(
                    &path,
                    "Messages cannot replay OpenAI encrypted compaction state",
                ));
            }
            _ => return Err(unsupported(&path, "item is not supported by Messages")),
        };
        if let Some(control) = item.pointer(crate::foreign_cache::BLOCK_MARKER)
            && let Some(block) = content.as_array_mut().and_then(|parts| parts.last_mut())
        {
            block["cache_control"] = control.clone();
        }
        if let Some(issue) = groups.observe(role, item["assistantMessageId"].as_str()) {
            return Err(unsupported(&issue.path, &issue.feature));
        }
        if let Some(last) = messages.last_mut().filter(|message| {
            message["role"] == role
                && (role != "assistant"
                    || message.get("assistantMessageId") == item.get("assistantMessageId"))
        }) {
            last["content"]
                .as_array_mut()
                .expect("parts")
                .extend(content.as_array().expect("parts").iter().cloned());
        } else {
            let mut message = json!({"role":role,"content":content});
            if role == "assistant"
                && let Some(group) = item.get("assistantMessageId")
            {
                message["assistantMessageId"] = group.clone();
            }
            messages.push(message);
        }
    }
    for message in &mut messages {
        message
            .as_object_mut()
            .expect("message")
            .remove("assistantMessageId");
    }
    let catalogue =
        Catalogue::bundled().map_err(|_| unsupported("$.model", "catalogue unavailable"))?;
    let mut body = json!({"model":policy.model,"messages":messages});
    let mut ceiling = request["maxOutputTokens"].as_number().cloned();
    if ceiling.is_none() && !gateway {
        ceiling = Some(
            policy
                .max_output_tokens
                .or_else(|| {
                    catalogue.anthropic_max_output_tokens(
                        policy.catalogue_model.as_deref().unwrap_or(&policy.model),
                    )
                })
                .ok_or_else(|| {
                    unsupported("$.maxOutputTokens", "model has no reviewed output ceiling")
                })?
                .into(),
        );
    }
    let max = ceiling
        .as_ref()
        .and_then(serde_json::Number::as_f64)
        .unwrap_or(f64::INFINITY);
    if let Some(ceiling) = ceiling {
        body["max_tokens"] = Value::Number(ceiling);
    }
    if !system.is_empty() {
        body["system"] = Value::Array(system);
    }
    let metadata = &request["metadata"];
    if metadata
        .as_object()
        .is_some_and(|values| values.keys().any(|key| key != "user_id"))
    {
        return Err(unsupported(
            "$.metadata",
            "Anthropic metadata keys other than user_id",
        ));
    }
    if let Some(user) = request["user"].as_str()
        && metadata.get("user_id").is_some_and(|other| other != user)
    {
        return Err(unsupported(
            "$.user",
            "conflicting Anthropic metadata.user_id",
        ));
    }
    if let Some(user) = request["user"].as_str().or(metadata["user_id"].as_str()) {
        body["metadata"] = json!({"user_id": user});
    }
    if let Some(edits) = request.get("contextManagement") {
        body["context_management"] = match edits {
            Value::Null => Value::Null,
            Value::Array(edits) => {
                json!({"edits": edits.iter().map(own_fields_to_wire).collect::<Vec<_>>()})
            }
            _ => return Err(unsupported("$.contextManagement", "edits must be an array")),
        };
    }
    controls(
        request,
        &mut body,
        &[
            ("temperature", "temperature"),
            ("topP", "top_p"),
            ("topK", "top_k"),
            ("stop", "stop_sequences"),
            ("serviceTier", "service_tier"),
        ],
    );
    if let Some(tools) = request.get("tools").and_then(Value::as_array) {
        body["tools"] = Value::Array(
            tools
                .iter()
                .enumerate()
                .map(|(index, tool)| {
                    let schema = match tool["type"].as_str() {
                        Some("function") => tool
                            .get("parameters")
                            .filter(|v| !v.is_null())
                            .cloned()
                            .unwrap_or(json!({"type":"object","properties":{}})),
                        Some("custom") => custom_tool_schema(tool),
                        _ => {
                            return Err(unsupported(
                                &format!("$.tools[{index}]"),
                                "unsupported Messages tool",
                            ));
                        }
                    };
                    let mut out = json!({"name":tool["name"],"input_schema":schema});
                    if let Some(description) = tool.get("description").filter(|v| !v.is_null()) {
                        out["description"] = description.clone();
                    }
                    if let Some(strict) = tool.get("strict").filter(|value| !value.is_null()) {
                        out["strict"] = strict.clone();
                    }
                    if let Some(control) = anthropic_cache_control(tool) {
                        out["cache_control"] = control;
                    }
                    for field in crate::request_fields::MESSAGES_TOOL_FIELDS {
                        if let Some(value) = tool["extensions"]["anthropic.messages"].get(field) {
                            out[field] = value.clone();
                        }
                    }
                    Ok(out)
                })
                .collect::<Result<_, _>>()?,
        );
    }
    if let Some(choice) = request.get("toolChoice").filter(|v| !v.is_null()) {
        body["tool_choice"] = match choice.as_str() {
            Some("required") => json!({"type":"any"}),
            Some(mode) => json!({"type":mode}),
            None => json!({"type":"tool","name":choice["name"]}),
        };
    }
    apply_messages_parallel_control(&mut body, request);
    let wire = policy.messages_wire.as_ref().or_else(|| {
        catalogue
            .anthropic_messages_wire(policy.catalogue_model.as_deref().unwrap_or(&policy.model))
    });
    if let Some(feature) = refused_messages_tool_choice(request, wire) {
        return Err(unsupported("$.toolChoice", feature));
    }
    if let Some(effort) = request
        .pointer("/reasoning/effort")
        .filter(|v| !v.is_null())
    {
        let wire = wire
            .ok_or_else(|| unsupported("$.reasoning", "model has no reviewed thinking contract"))?;
        if effort == "none" {
            if wire["disabledThinking"] != "accepted" {
                return Err(unsupported(
                    "$.reasoning.effort",
                    "disabled thinking is not supported",
                ));
            }
            body["thinking"] = json!({"type":"disabled"});
        } else if wire["outputEffort"] == "accepted" {
            // Claude has no `minimal`, and `low` is its lowest.
            let sent = if effort == "minimal" {
                json!("low")
            } else {
                effort.clone()
            };
            body["output_config"] = json!({"effort":sent});
            if let Some(budget) = request
                .pointer("/reasoning/budgetTokens")
                .and_then(Value::as_u64)
            {
                body["thinking"] = json!({"type":"enabled","budget_tokens":budget});
            }
        } else {
            let budget = catalogue.facts()["anthropic"]["manualEffortBudgetTokens"]
                .get(effort.as_str().unwrap_or(""))
                .and_then(Value::as_u64)
                .ok_or_else(|| {
                    unsupported(
                        "$.reasoning.effort",
                        "effort exceeds manual thinking contract",
                    )
                })?;
            let budget = if (budget as f64) < max {
                Some(budget)
            } else {
                catalogue.facts()["anthropic"]["manualEffortBudgetTokens"]
                    .as_object()
                    .into_iter()
                    .flat_map(|values| values.values())
                    .filter_map(Value::as_u64)
                    .filter(|budget| (*budget as f64) < max)
                    .max()
            }
            .ok_or_else(|| unsupported("$.reasoning", "manual thinking is unavailable"))?;
            body["thinking"] = json!({"type":"enabled","budget_tokens":budget});
        }
    } else if let Some(budget) = request
        .pointer("/reasoning/budgetTokens")
        .and_then(Value::as_u64)
    {
        if budget as f64 >= max {
            return Err(unsupported(
                "$.reasoning.budgetTokens",
                "thinking budget must be below max output",
            ));
        }
        body["thinking"] = json!({"type":"enabled","budget_tokens":budget});
    }
    if request["reasoning"]["mode"] == "adaptive"
        && wire.is_some_and(|wire| wire["adaptiveThinking"] == "accepted")
    {
        if request
            .pointer("/reasoning/budgetTokens")
            .is_some_and(|budget| !budget.is_null())
        {
            return Err(unsupported(
                "$.reasoning",
                "adaptive thinking cannot carry a manual token budget",
            ));
        }
        body["thinking"] = json!({"type":"adaptive"});
    }

    if let Some(display) = request.pointer("/reasoning/display") {
        if body.get("thinking").is_some() {
            body["thinking"]["display"] = display.clone();
        } else if !display.is_null() {
            return Err(unsupported(
                "$.reasoning.display",
                "thinking display requires a thinking mode",
            ));
        }
    }
    if let Some(extension) = request
        .pointer("/reasoning/extensions/anthropic.messages")
        .and_then(Value::as_object)
    {
        if body.get("thinking").is_none() {
            return Err(unsupported(
                "$.reasoning.extensions.anthropic.messages",
                "thinking extensions require a thinking mode",
            ));
        }
        for (key, value) in extension {
            if body["thinking"].get(key).is_some() {
                return Err(unsupported(
                    &format!("$.reasoning.extensions.anthropic.messages.{key}"),
                    "canonical field override",
                ));
            }
            body["thinking"][key] = value.clone();
        }
    }
    if body.get("thinking").is_none()
        && wire.is_some_and(|wire| wire["omittedReasoning"] == "adaptive")
        && request["reasoning"]["effort"] != "none"
        && request
            .pointer("/reasoning/extensions/anthropic.messages")
            .is_none()
    {
        body["thinking"] = json!({"type":"adaptive"});
        if let Some(display) = request.pointer("/reasoning/display") {
            body["thinking"]["display"] = display.clone();
        }
    }
    set_thinking_budget_field(&mut body, wire);
    if let Some(format) = request
        .pointer("/text/format")
        .filter(|value| !value.is_null())
    {
        match format["type"].as_str() {
            Some("json_schema") => {
                body["output_config"]["format"] =
                    json!({"type":"json_schema","schema":format["schema"]})
            }
            Some("text") => {}
            _ => {
                return Err(unsupported(
                    "$.text.format",
                    "Anthropic requires a JSON schema for structured output",
                ));
            }
        }
    }
    if request["stream"] == true {
        for (location, namespace, fields) in
            crate::chat_scope::bags(request, &policy.dialect, &policy.provider)
        {
            let fields = own_fields_to_wire(&Value::Object(fields.clone()));
            if let Some((field, feature)) = UNREAD_MESSAGES_STREAMS
                .iter()
                .find(|(field, _)| fields.get(field).is_some())
            {
                return Err(unsupported(
                    &format!("$.{location}.{namespace}.{field}"),
                    feature,
                ));
            }
        }
    }
    let hint = request.get("promptCache").filter(|value| !value.is_null());
    if automatic_cache {
        cache_messages_prefix(&mut body, caller);
    }
    crate::anthropic::history::place_system_messages(&mut body);
    if let Some(verbosity) = request.pointer("/text/verbosity").and_then(Value::as_str) {
        let instruction = match verbosity {
            "low" => "Keep the response concise.",
            "high" => "Provide a detailed response.",
            _ => "Use a moderate level of detail.",
        };
        let system = body
            .as_object_mut()
            .expect("body")
            .entry("system")
            .or_insert_with(|| json!([]));
        system
            .as_array_mut()
            .expect("system blocks")
            .push(json!({"type": "text", "text": instruction}));
    }
    if let Some(marker) = hint
        && let Some(target) = anthropic_cache_target(&body)
    {
        body.pointer_mut(&target).expect("cache target")["cache_control"] =
            anthropic_cache_marker(&json!({"ttl":marker["ttl"]}));
    }
    Ok(body)
}

/// A choice the Messages body carries as `any` (required) or `tool` (named):
/// the canonical choice, or one a native carrier merges in when it is absent.
fn forced_messages_tool_choice(request: &Value) -> bool {
    let choice = &request["toolChoice"];
    if choice == "required" || choice.is_object() {
        return true;
    }
    let options = &request["providerOptions"];
    [
        &request["extensions"]["anthropic.messages"],
        &options["anthropic"],
        &options["other"]["anthropic"],
    ]
    .iter()
    .any(|carrier| {
        ["tool_choice", "toolChoice"]
            .iter()
            .any(|key| matches!(carrier[*key]["type"].as_str(), Some("any" | "tool")))
    })
}

/// Why a Messages model's reviewed wire refuses the request's forced tool
/// choice, if it does. An ignored one is refused too: a text answer cannot
/// stand in for the call.
fn refused_messages_tool_choice(request: &Value, wire: Option<&Value>) -> Option<&'static str> {
    let feature = match wire.and_then(|wire| wire["toolChoice"].as_str())? {
        "refused" => "a forced tool choice, which this model refuses",
        "ignored" => "a forced tool choice, which this model does not honour",
        "unsupported" => "a forced tool choice outside the reviewed Messages contract",
        _ => return None,
    };
    forced_messages_tool_choice(request).then_some(feature)
}

pub(crate) fn anthropic_cache_control(value: &Value) -> Option<Value> {
    let marker = value
        .get("promptCacheBreakpoint")
        .filter(|value| !value.is_null())?;
    Some(anthropic_cache_marker(marker))
}

fn marked_tool_use(item: &Value, input: Value) -> Value {
    let mut block =
        json!({"type":"tool_use","id":item["callId"],"name":item["name"],"input":input});
    if let Some(control) = anthropic_cache_control(item) {
        block["cache_control"] = control;
    }
    block
}

fn anthropic_cache_marker(marker: &Value) -> Value {
    let mut control = marker
        .pointer("/extensions/anthropic.messages")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    control.insert("type".into(), json!("ephemeral"));
    if let Some(ttl) = marker.get("ttl").filter(|value| !value.is_null()) {
        control.insert("ttl".into(), ttl.clone());
    }
    Value::Object(control)
}

fn anthropic_cache_target(body: &Value) -> Option<String> {
    let message = body["messages"]
        .as_array()
        .and_then(|items| items.len().checked_sub(1));
    if let Some(message) = message
        && let Some(part) = body["messages"][message]["content"]
            .as_array()
            .and_then(|parts| parts.len().checked_sub(1))
    {
        return Some(format!("/messages/{message}/content/{part}"));
    }
    body["system"]
        .as_array()
        .and_then(|parts| parts.len().checked_sub(1))
        .map(|part| format!("/system/{part}"))
}

fn has_anthropic_cache(value: &Value) -> bool {
    match value {
        Value::Array(values) => values.iter().any(has_anthropic_cache),
        Value::Object(values) => {
            values.keys().any(|key| {
                matches!(
                    key.as_str(),
                    "promptCacheBreakpoint" | "cache_control" | "cacheControl"
                )
            }) || values.values().any(has_anthropic_cache)
        }
        _ => false,
    }
}

/// Mark the two user turns before the newest one, on a copy of the caller's own conversation: what
/// is left out later for want of a place still separates two turns.
fn mark_stable_turns(request: &mut Value) {
    // Instructions fold into an adjacent turn. Custom results share a wire role
    // with function results but are not user turns in the canonical cache policy.
    let mut runs = Vec::new();
    let mut open = false;
    for list in ["instructions", "input"] {
        for (index, item) in request[list].as_array().into_iter().flatten().enumerate() {
            if item["type"] == "context_compaction"
                || matches!(item["role"].as_str(), Some("system" | "developer"))
            {
                continue;
            }
            let user = item["role"] == "user" || item["type"] == "function_call_output";
            if user {
                if open {
                    runs.pop();
                }
                runs.push((list, index));
            }
            open = user;
        }
    }
    for (list, index) in runs.into_iter().rev().skip(1).take(2) {
        let item = &mut request[list][index];
        let said = &item[if item["type"] == "message" {
            "content"
        } else {
            "output"
        }];
        let markable = match said {
            Value::String(text) => !text.is_empty(),
            Value::Array(parts) if item["type"] == "message" => {
                parts
                    .last()
                    .is_some_and(|part| match part["type"].as_str() {
                        Some("input_text") => part["text"] != "",
                        kind => matches!(kind, Some("input_image" | "input_file")),
                    })
            }
            Value::Array(parts) => !parts.is_empty(),
            _ => false,
        };
        if markable {
            item["extensions"]["anthropic.messages"]["cache_control"] = json!({"type":"ephemeral"});
        }
    }
}

fn cache_messages_prefix(body: &mut Value, caller: &Value) {
    if let Some(system) = body
        .get_mut("system")
        .and_then(Value::as_array_mut)
        .and_then(|parts| parts.last_mut())
    {
        system["cache_control"] = json!({"type":"ephemeral"});
    }
    // Tool conversion happens before encoding. Only an original function
    // declaration can carry the automatic marker, even in a mixed tool list.
    let custom = custom_names(caller);
    if let Some(tool) = body
        .get_mut("tools")
        .and_then(Value::as_array_mut)
        .and_then(|tools| {
            tools.iter_mut().rfind(|tool| {
                tool.get("input_schema").is_some()
                    && tool["name"]
                        .as_str()
                        .is_some_and(|name| !custom.contains(name))
            })
        })
    {
        tool["cache_control"] = json!({"type":"ephemeral"});
    }
}

fn google_signed_turns(items: &[Value], model: &str) -> std::collections::BTreeSet<String> {
    let mut seen = std::collections::BTreeSet::new();
    let mut signed = std::collections::BTreeSet::new();
    for item in items.iter().filter(|item| {
        matches!(
            item["type"].as_str(),
            Some("function_call" | "custom_tool_call")
        )
    }) {
        let turn = item["assistantMessageId"].as_str().unwrap_or("").to_owned();
        if !seen.insert(turn.clone()) {
            continue;
        }
        let marker = item
            .pointer("/extensions/google.gemini/returnedUnsigned")
            .and_then(Value::as_str);
        let returned = marker.is_some_and(|returned| {
            let returned = returned.strip_prefix("models/").unwrap_or(returned);
            let target = model.strip_prefix("models/").unwrap_or(model);
            returned == target
                || returned.strip_prefix(target).is_some_and(|suffix| {
                    suffix.strip_prefix('-').is_some_and(|digits| {
                        !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit())
                    })
                })
        });
        if returned
            || item["providerState"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|state| state["type"] == "google.thought_signature")
        {
            signed.insert(turn);
        }
    }
    signed
}

fn text_after_attachment(output: &Value) -> bool {
    let mut attachment = false;
    for part in output.as_array().into_iter().flatten() {
        if part["type"] == "input_text" {
            if attachment {
                return true;
            }
        } else {
            attachment = true;
        }
    }
    false
}

fn google_arguments(item: &Value, path: &str) -> Result<Value, RouterError> {
    if item["type"] == "custom_tool_call" {
        return Ok(json!({"input":item["input"]}));
    }
    let source = item["arguments"].as_str().unwrap_or("");
    let args: Value =
        serde_json::from_str(if source.is_empty() { "{}" } else { source }).map_err(|_| {
            unsupported(
                &format!("{path}.arguments"),
                "malformed/non-finite function arguments",
            )
        })?;
    if !args.is_object() {
        return Err(unsupported(
            &format!("{path}.arguments"),
            "non-object function arguments",
        ));
    }
    Ok(args)
}

/// The compiled Gemini operation's request contract, which sends a custom tool as a function.
const GOOGLE_REQUEST_V2: &str = "google.generate-content.request.v2";

// The compiled v2 operation admits and reports this approximation. A bare
// provider codec has no such admission, even for a replay without tools.
fn google_custom_tool_issues(
    request: &Value,
    contract: Option<&str>,
) -> Vec<tokedex_core::ir::FidelityIssue> {
    let allowed = contract == Some(GOOGLE_REQUEST_V2) && request["fidelity"] == "best_effort";
    let choice = &request["toolChoice"];
    let custom = |tool: &Value| tool["type"] == "custom";
    if !allowed {
        let entries = |field: &'static str| {
            request[field]
                .as_array()
                .into_iter()
                .flatten()
                .enumerate()
                .map(move |(index, entry)| (format!("$.{field}[{index}]"), entry))
        };
        let tools = entries("tools").filter(|(_, tool)| custom(tool));
        let replayed = ["instructions", "input"]
            .into_iter()
            .flat_map(entries)
            .find(|(_, item)| {
                matches!(
                    item["type"].as_str(),
                    Some("custom_tool_call" | "custom_tool_call_output")
                )
            });
        let mut paths = tools
            .chain(replayed)
            .map(|(path, _)| path)
            .collect::<Vec<_>>();
        // A choice of a custom tool is named only where no custom tool is.
        if paths.is_empty()
            && (custom(choice) || choice["tools"].as_array().into_iter().flatten().any(custom))
        {
            paths.push("$.toolChoice".to_owned());
        }
        return paths
            .into_iter()
            .map(|path| {
                tokedex_core::ir::unsupported(
                    &path,
                    "custom tool",
                    Some(
                        "Only a compiled Gemini operation can approximate free-form custom tools at best effort.",
                    ),
                )
            })
            .collect();
    }
    // The response identifies the carrier by name. Never reinterpret an
    // ordinary call (and discard its signature) as a custom call.
    shared_custom_tool_name_issues(request)
}

const SERIAL_TOOL_INSTRUCTION: &str = "Call at most one function before receiving its result.";

fn encode_google(request: &Value, policy: &NativePolicy) -> Result<Value, RouterError> {
    let v2 = policy.request_contract_id.as_deref() == Some(GOOGLE_REQUEST_V2);
    let choice_issues = google_tool_choice_issues(request, v2);
    if !choice_issues.is_empty() {
        return Err(tokedex_core::errors::mark_candidate_local_refusal(
            tokedex_core::errors::FidelityError::new(
                choice_issues,
                tokedex_core::errors::FidelityPhase::Request,
            ),
        )
        .into());
    }
    let mut contents: Vec<Value> = Vec::new();
    let mut system = Vec::new();
    let mut names = std::collections::BTreeMap::new();
    let mut provider_call_ids = std::collections::BTreeSet::new();
    let mut previous_assistant = None;
    let replay = items(request)?;
    let signed_turns = google_signed_turns(&replay, &policy.model);
    for (index, item) in replay.into_iter().enumerate() {
        let path = format!("$.input[{index}]");
        // Neither says anything Gemini can read. The request analysis reports them.
        if request["fidelity"] == "best_effort"
            && (item["type"] == "context_compaction" && item.get("encryptedContent").is_none()
                || item["type"] == "reasoning"
                    && matches!(
                        item["providerState"][0]["type"].as_str(),
                        Some("anthropic.thinking" | "anthropic.redacted_thinking")
                    ))
        {
            continue;
        }
        let (role, parts) = match item["type"].as_str().unwrap_or("") {
            "message" => {
                let role = item["role"].as_str().unwrap_or("user");
                let parts =
                    native_content(&item["content"], &format!("{path}.content"), "google", None)?;
                if role == "system" || role == "developer" {
                    system.extend(parts.as_array().expect("parts").iter().cloned());
                    continue;
                }
                (if role == "assistant" { "model" } else { "user" }, parts)
            }
            "function_call" | "custom_tool_call" => {
                names.insert(
                    item["callId"].as_str().unwrap_or("").to_owned(),
                    item["name"].clone(),
                );
                let mut part = json!({"functionCall":{"name":item["name"],"args":google_arguments(&item, &path)?}});
                if item["callIdSource"] != "router" {
                    part["functionCall"]["id"] = item["callId"].clone();
                    provider_call_ids.insert(item["callId"].as_str().unwrap_or("").to_owned());
                }
                if let Some(state) = item["providerState"].as_array().and_then(|v| v.first()) {
                    if state["type"] != "google.thought_signature" {
                        return Err(unsupported(
                            &format!("{path}.providerState"),
                            "foreign Google replay state",
                        ));
                    }
                    part["thoughtSignature"] = state["signature"].clone();
                } else if !signed_turns.contains(item["assistantMessageId"].as_str().unwrap_or(""))
                {
                    part["thoughtSignature"] =
                        json!("c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=");
                }
                ("model", json!([part]))
            }
            "function_call_output" | "custom_tool_call_output" => {
                let call_id = item["callId"].as_str().unwrap_or("");
                let name = names
                    .get(call_id)
                    .or_else(|| item.get("name"))
                    .ok_or_else(|| {
                        unsupported(
                            &format!("{path}.callId"),
                            "tool result has no matching function call",
                        )
                    })?;
                let native = item
                    .pointer("/extensions/google.gemini/functionResponse")
                    .filter(|value| value.is_object());
                let whole = native.is_none() && text_after_attachment(&item["output"]);
                let (output, attached) = if let Some(parts) = item["output"].as_array() {
                    let text = if whole {
                        format!(
                            "[tool returned {} content part(s); they follow in order]",
                            parts.len()
                        )
                    } else {
                        parts
                            .iter()
                            .filter(|part| part["type"] == "input_text")
                            .filter_map(|part| part["text"].as_str())
                            .collect::<String>()
                    };
                    let attached = located_parts(&item["output"], &format!("{path}.output"))?
                        .into_iter()
                        .filter(|(_, part)| whole || part["type"] != "input_text")
                        .collect();
                    (json!(text), attached)
                } else {
                    (item["output"].clone(), Vec::new())
                };
                let response = native.cloned().unwrap_or_else(|| {
                    if item["isError"] == true {
                        json!({"error":output})
                    } else {
                        json!({"result":output})
                    }
                });
                let mut function = json!({"name":name,"response":response});
                if item
                    .pointer("/extensions/google.gemini/functionResponseIdPresent")
                    .and_then(Value::as_bool)
                    .unwrap_or_else(|| provider_call_ids.contains(call_id))
                {
                    function["id"] = item["callId"].clone();
                }
                let mut parts = vec![json!({"functionResponse":function})];
                parts.extend(
                    native_parts(attached, "google", None)?
                        .as_array()
                        .into_iter()
                        .flatten()
                        .cloned(),
                );
                ("user", json!(parts))
            }
            "reasoning" => {
                if (item["summary"]
                    .as_array()
                    .is_some_and(|parts| !parts.is_empty())
                    && !summary_repeats_reasoning(&item))
                    || item
                        .get("encryptedContent")
                        .is_some_and(|value| !value.is_null())
                {
                    return Err(unsupported(
                        &path,
                        "Google cannot replay foreign reasoning summaries or encrypted state",
                    ));
                }
                for state in item["providerState"].as_array().into_iter().flatten() {
                    if state["type"] != "google.thought_signature" {
                        return Err(unsupported(
                            &format!("{path}.providerState"),
                            "foreign Google replay state",
                        ));
                    }
                }
                let parts = item["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|content| {
                        let mut part = json!({"thought":true,"text":content["text"]});
                        if let Some(state) = content["providerState"]
                            .as_array()
                            .and_then(|states| states.first())
                        {
                            if state["type"] != "google.thought_signature" {
                                return Err(unsupported(
                                    &format!("{path}.content.providerState"),
                                    "foreign Google replay state",
                                ));
                            }
                            part["thoughtSignature"] = state["signature"].clone();
                        }
                        Ok(part)
                    })
                    .collect::<Result<Vec<_>, RouterError>>()?;
                ("model", json!(parts))
            }
            _ if crate::gemini_server_tools::is_item(&item) => ("model", json!([item["data"]])),
            _ => {
                return Err(unsupported(
                    if item["type"] == "context_compaction"
                        && item.get("encryptedContent").is_none()
                    {
                        "$.input"
                    } else {
                        &path
                    },
                    "item is not supported by GenerateContent",
                ));
            }
        };
        let assistant = item["assistantMessageId"].as_str().map(str::to_owned);
        let coalesce = if role == "model" {
            previous_assistant == assistant
        } else {
            matches!(
                item["type"].as_str(),
                Some("function_call_output" | "custom_tool_call_output")
            )
        };
        if let Some(last) = contents
            .last_mut()
            .filter(|v| v["role"] == role && coalesce)
        {
            last["parts"]
                .as_array_mut()
                .expect("parts")
                .extend(parts.as_array().expect("parts").iter().cloned());
        } else {
            contents.push(json!({"role":role,"parts":parts}));
        }
        previous_assistant = if role == "model" { assistant } else { None };
    }
    let mut body = json!({"contents":contents});
    if !system.is_empty() {
        body["systemInstruction"] = json!({"parts":system});
    }
    let mut generation = json!({});
    controls(
        request,
        &mut generation,
        &[
            ("temperature", "temperature"),
            ("topP", "topP"),
            ("topK", "topK"),
            ("candidateCount", "candidateCount"),
            ("maxOutputTokens", "maxOutputTokens"),
            ("stop", "stopSequences"),
            ("seed", "seed"),
        ],
    );
    for field in ["frequencyPenalty", "presencePenalty"] {
        if asks_for_penalty(&request[field]) {
            generation[field] = request[field].clone();
        }
    }
    if let Some(enabled) = request
        .pointer("/logprobs/enabled")
        .and_then(Value::as_bool)
    {
        generation["responseLogprobs"] = json!(enabled);
        if enabled
            && let Some(top) = request
                .pointer("/logprobs/topLogprobs")
                .filter(|top| !top.is_null())
        {
            generation["logprobs"] = top.clone();
        }
    }
    let level = |effort: &Value| {
        if v2 || effort.is_number() {
            effort.clone()
        } else {
            json!(
                effort
                    .as_str()
                    .expect("reviewed named effort")
                    .to_ascii_uppercase()
            )
        }
    };
    let budget = request
        .pointer("/reasoning/budgetTokens")
        .filter(|value| !value.is_null());
    let effort = request
        .pointer("/reasoning/effort")
        .filter(|value| !value.is_null());
    let disabled = budget.is_none() && effort.is_some_and(|value| value == "none");
    let mut thinking = None;
    if let Some(budget) = budget {
        thinking = Some(json!({"thinkingBudget":budget}));
    } else if let Some(effort) = effort {
        let catalogue =
            Catalogue::bundled().map_err(|_| unsupported("$.model", "catalogue unavailable"))?;
        let levels = catalogue
            .google_thinking_levels(policy.catalogue_model.as_deref().unwrap_or(&policy.model));
        if disabled {
            if let Some(lowest) = levels.and_then(|levels| levels.first()) {
                thinking = Some(json!({"thinkingLevel":level(lowest),"includeThoughts":false}));
            }
        } else {
            if !levels.is_some_and(|levels| levels.contains(effort)) {
                return Err(unsupported(
                    "$.reasoning.effort",
                    "effort is outside reviewed model domain",
                ));
            }
            thinking = Some(json!({"thinkingLevel":level(effort)}));
        }
    }
    let include = request
        .pointer("/reasoning/includeThoughts")
        .filter(|value| !value.is_null());
    if thinking.is_some() || include.is_some() {
        let mut thinking = thinking.unwrap_or_else(|| json!({}));
        if v2 {
            if let Some(include) = include {
                thinking["includeThoughts"] = include.clone();
            }
        } else if !disabled {
            thinking["includeThoughts"] = include.cloned().unwrap_or(json!(true));
        }
        generation["thinkingConfig"] = thinking;
    }
    if let Some(format) = request.pointer("/text/format") {
        if format["type"] == "json_schema" {
            generation["responseMimeType"] = json!("application/json");
            generation["responseJsonSchema"] = format["schema"].clone();
        } else if format["type"] == "json_object" {
            generation["responseMimeType"] = json!("application/json");
        } else if !format.is_null() && format["type"] != "text" {
            return Err(unsupported("$.text.format", "output format on Gemini"));
        }
    }
    if !generation.as_object().expect("generation").is_empty() {
        body["generationConfig"] = generation;
    }
    if let Some(tools) = request["tools"]
        .as_array()
        .filter(|tools| !tools.is_empty())
    {
        body["tools"] = json!([{"functionDeclarations":tools.iter().enumerate().map(|(index, tool)| {
            let mut declaration = json!({"name":tool["name"]});
            if tool["type"] == "custom" {
                declaration["parametersJsonSchema"] = custom_tool_schema(tool);
                declaration["parametersJsonSchema"].as_object_mut().expect("schema").remove("additionalProperties");
            } else if tool["type"] != "function" {
                return Err(unsupported(&format!("$.tools[{index}]"), "unsupported Google tool"));
            } else if let Some(parameters) = tool.get("parameters") {
                let key = if tool.pointer("/extensions/google.gemini/functionParametersField").and_then(Value::as_str) == Some("parameters") { "parameters" } else { "parametersJsonSchema" };
                declaration[key] = parameters.clone();
            }
            if let Some(description) = tool.get("description").filter(|value| !value.is_null()) {
                declaration["description"] = description.clone();
            }
            Ok(declaration)
        }).collect::<Result<Vec<_>,_>>()?}]);
        if let Some(choice) = request.get("toolChoice").filter(|choice| !choice.is_null()) {
            let config = if let Some(choice) = choice.as_str() {
                json!({"mode":match choice {
                    "auto" => "AUTO", "none" => "NONE", "required" => "ANY",
                    _ => return Err(unsupported("$.toolChoice", "unsupported Google tool choice")),
                }})
            } else if matches!(choice["type"].as_str(), Some("function" | "custom"))
                && choice["name"].is_string()
            {
                json!({"mode":"ANY","allowedFunctionNames":[choice["name"]]})
            } else if let Some(names) = google_allowed_functions(choice) {
                json!({"mode":"ANY","allowedFunctionNames":names})
            } else {
                return Err(unsupported(
                    "$.toolChoice",
                    "unsupported Google tool choice",
                ));
            };
            body["toolConfig"] = json!({"functionCallingConfig":config});
        }
        if request["fidelity"] == "best_effort" && request["parallelToolCalls"] == false {
            // Gemini has no switch for this. The request analysis reports the instruction.
            let mut parts = body["systemInstruction"]["parts"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            parts.push(json!({"text": SERIAL_TOOL_INSTRUCTION}));
            body["systemInstruction"] = json!({"parts": parts});
        }
    }
    Ok(body)
}

fn controls(request: &Value, body: &mut Value, pairs: &[(&str, &str)]) {
    for (source, target) in pairs {
        if let Some(value) = request.get(source).filter(|v| !v.is_null()) {
            // Only Chat Completions takes one stop sequence without a list.
            body[*target] = if *source == "stop" && *target != "stop" && value.is_string() {
                json!([value])
            } else {
                value.clone()
            };
        }
    }
}
pub(crate) const GOOGLE_CANDIDATE_METADATA: &[&str] = &[
    "safetyRatings",
    "citationMetadata",
    "finishMessage",
    "groundingMetadata",
    "urlContextMetadata",
    "avgLogprobs",
    "logprobsResult",
    "tokenCount",
];

/// The frame with its usage and model status checked, and no member of either nobody has named.
/// Null and empty usage both say that Gemini counted nothing here, as leaving it out does.
fn known_google_metadata(raw: &Value) -> Result<Cow<'_, Value>, RouterError> {
    let mut known = Cow::Borrowed(raw);
    if let Some(status) = raw.get("modelStatus") {
        let invalid = || unsupported("$.modelStatus", "invalid Gemini model status");
        let mut status = status.as_object().ok_or_else(invalid)?.clone();
        status.retain(|key, _| matches!(key.as_str(), "modelStage" | "message" | "retirementTime"));
        if !status.values().all(Value::is_string) {
            return Err(invalid());
        }
        known.to_mut()["modelStatus"] = Value::Object(status);
    }
    if let Some(usage) = raw.get("usageMetadata") {
        let counted = if usage.is_null() {
            None
        } else {
            Some(checked_google_usage_fields(usage)?).filter(|usage| **usage != json!({}))
        };
        match counted {
            None => {
                known
                    .to_mut()
                    .as_object_mut()
                    .expect("a frame with usage")
                    .shift_remove("usageMetadata");
            }
            Some(Cow::Owned(usage)) => known.to_mut()["usageMetadata"] = usage,
            Some(Cow::Borrowed(_)) => {}
        }
    }
    if let Some(feedback) = raw.get("promptFeedback")
        && !feedback.is_null()
        && !feedback.is_object()
    {
        return Err(unsupported(
            "$.promptFeedback",
            "expected a Gemini feedback object",
        ));
    }
    Ok(known)
}

fn google_parts(candidate: &Value) -> Result<&[Value], RouterError> {
    let fields = candidate
        .as_object()
        .ok_or_else(|| unsupported("$.candidates", "expected a Gemini candidate"))?;
    // An answer cut off at the output limit carries an opaque token that
    // resumes it through a request field the gateway never sends, so no
    // caller can use it: it is read and left out.
    if fields
        .get("continuationToken")
        .is_some_and(|token| !token.is_null() && !token.is_string())
    {
        return Err(unsupported(
            "$.candidates.continuationToken",
            "expected a string",
        ));
    }
    for &key in GOOGLE_CANDIDATE_METADATA {
        if let Some(value) = fields.get(key).filter(|value| !value.is_null()) {
            let valid = match key {
                "finishMessage" => value.is_string(),
                "avgLogprobs" | "tokenCount" => value.is_number(),
                "safetyRatings" => value
                    .as_array()
                    .is_some_and(|ratings| ratings.iter().all(Value::is_object)),
                _ => value.is_object(),
            };
            if !valid {
                return Err(unsupported(
                    &format!("$.candidates.{key}"),
                    "invalid Gemini candidate metadata",
                ));
            }
        }
    }
    let Some(content) = fields.get("content") else {
        return Ok(&[]);
    };
    let content = content
        .as_object()
        .ok_or_else(|| unsupported("$.candidates.content", "expected an object"))?;
    match content.get("parts") {
        None => Ok(&[]),
        Some(parts) => parts
            .as_array()
            .map(Vec::as_slice)
            .ok_or_else(|| unsupported("$.candidates.content.parts", "expected an array")),
    }
}

const GOOGLE_PART: &str = "text inlineData fileData functionCall functionResponse executableCode \
    codeExecutionResult toolCall toolResponse thought thoughtSignature videoMetadata \
    mediaResolution";

/// The Part without what Gemini does not document, which `unknown` notes. A Part that held
/// nothing else is refused as empty.
fn documented_google_part(part: &Value, unknown: &mut UnknownMembers) -> Value {
    const AT: &str = "candidates[*].content.parts[*]";
    let Some(members) = part.as_object() else {
        return part.clone();
    };
    let mut documented = unknown.leave_out(members, GOOGLE_PART, AT);
    for (name, value) in &mut documented {
        let known = match name.as_str() {
            // The last two say that a call's arguments have not all arrived.
            "functionCall" => "id name args partialArgs willContinue",
            "inlineData" => "mimeType data",
            "fileData" => "mimeType fileUri",
            "executableCode" => "language code id",
            "codeExecutionResult" => "outcome output id",
            "toolCall" => "toolType id args",
            "toolResponse" => "toolType id response",
            _ => continue,
        };
        if let Some(members) = value.as_object() {
            *value = Value::Object(unknown.leave_out(members, known, &format!("{AT}.{name}")));
        }
    }
    Value::Object(documented)
}

fn google_server_tool_item(part: &Value) -> Result<Value, RouterError> {
    crate::gemini_server_tools::item(part).ok_or_else(|| {
        unsupported(
            "$.candidates.content.parts",
            "invalid Gemini server-side tool part",
        )
    })
}

fn validate_google_part(
    part: &Value,
    call_ids: &mut std::collections::BTreeSet<String>,
) -> Result<(), RouterError> {
    let invalid = || {
        unsupported(
            "$.candidates.content.parts",
            "invalid or unsupported Gemini output part",
        )
    };
    let fields = part.as_object().ok_or_else(invalid)?;
    let (payload, value) = ["text", "functionCall", "inlineData", "fileData"]
        .iter()
        .find_map(|key| fields.get(*key).map(|v| (*key, v)))
        .ok_or_else(invalid)?;
    let nonempty = |v: &Value| v.as_str().is_some_and(|s| !s.is_empty());
    if fields.keys().any(|k| {
        k != payload
            && !(payload == "text" && k == "thought")
            && !(matches!(payload, "text" | "functionCall") && k == "thoughtSignature")
    }) || fields.get("thought").is_some_and(|v| !v.is_boolean())
        || fields.get("thoughtSignature").is_some_and(|v| !nonempty(v))
    {
        return Err(invalid());
    }
    let valid = match payload {
        "text" => value.is_string(),
        "functionCall" => value.as_object().is_some_and(|call| {
            call.keys()
                .all(|k| matches!(k.as_str(), "id" | "name" | "args"))
                && call.get("name").is_some_and(nonempty)
                && call.get("id").is_none_or(nonempty)
                && call.get("args").is_none_or(Value::is_object)
        }),
        _ => value.is_object(),
    };
    if !valid {
        return Err(invalid());
    }
    if payload == "functionCall"
        && let Some(id) = value["id"].as_str()
        && !call_ids.insert(id.to_owned())
    {
        return Err(unsupported(
            "$.candidates.content.parts",
            "duplicate Gemini call ID",
        ));
    }
    Ok(())
}

fn google_usage(raw: Option<&Value>, provider: &str) -> Result<Value, RouterError> {
    let Some(raw) = raw.filter(|raw| !raw.is_null()) else {
        return Ok(Value::Null);
    };
    let normalized = checked_google_usage_fields(raw)?;
    usage_of(&normalized, "google.generate-content", provider)
}

/// Google's usage with its known fields checked. One nobody has named is left out.
pub(crate) fn checked_google_usage_fields(raw: &Value) -> Result<Cow<'_, Value>, RouterError> {
    let invalid = || unsupported("$.usageMetadata", "invalid Gemini usage metadata");
    let fields = raw.as_object().ok_or_else(invalid)?;
    let mut normalized = Cow::Borrowed(raw);
    for (key, value) in fields {
        let valid = match key.as_str() {
            "promptTokenCount"
            | "toolUsePromptTokenCount"
            | "cachedContentTokenCount"
            | "candidatesTokenCount"
            | "thoughtsTokenCount"
            | "totalTokenCount" => {
                if value.is_u64() {
                    true
                } else if let Some(count) = wire_u64(value) {
                    normalized.to_mut()[key] = Value::from(count);
                    true
                } else {
                    false
                }
            }
            "cacheTokensDetails"
            | "candidatesTokensDetails"
            | "promptTokensDetails"
            | "toolUsePromptTokensDetails" => value.is_array(),
            "trafficType" | "serviceTier" => value.as_str().is_some_and(|s| !s.is_empty()),
            _ => {
                let known = normalized.to_mut().as_object_mut().expect("usage fields");
                known.shift_remove(key);
                true
            }
        };
        if !valid {
            return Err(invalid());
        }
    }
    let known = [
        "promptTokenCount",
        "toolUsePromptTokenCount",
        "candidatesTokenCount",
        "thoughtsTokenCount",
    ]
    .iter()
    .filter_map(|key| normalized[*key].as_u64())
    .try_fold(0u64, u64::checked_add)
    .ok_or_else(invalid)?;
    if let Some(total) = normalized["totalTokenCount"].as_u64()
        && (total < known
            || (fields.contains_key("promptTokenCount")
                && fields.contains_key("candidatesTokenCount")
                && total != known))
    {
        return Err(invalid());
    }
    Ok(normalized)
}

fn google_output_media(part: &Value) -> Option<Value> {
    let (source, media) = if let Some(data) = part.get("inlineData") {
        let media = data["mimeType"]
            .as_str()
            .unwrap_or("application/octet-stream");
        (
            json!({"type":"base64","mediaType":media,"data":data["data"].as_str().unwrap_or("")}),
            media,
        )
    } else {
        let data = part.get("fileData")?;
        let media = data["mimeType"]
            .as_str()
            .unwrap_or("application/octet-stream");
        (
            json!({"type":"url","mediaType":media,"url":data["fileUri"].as_str().unwrap_or("")}),
            media,
        )
    };
    Some(
        json!({"type":"output_media","modality":media.split('/').next().filter(|kind|matches!(*kind,"image"|"audio"|"video")).unwrap_or("file"),"source":source}),
    )
}

/// A host that documents a failed-turn finish reason (Mistral's `error`) failed upstream,
/// so a Group may retry or fall back.
fn failed_turn_error(policy: &NativePolicy) -> RouterError {
    RouterError::Provider {
        admitted_fidelity: None,
        credential_fault: false,
        signed_state_rejected: false,
        client_safe_detail: None,
        upstream: None,
        invalid_response: false,
        subkind: tokedex_core::errors::ProviderErrorSubkind::ServerError,
        provider: policy.provider.clone(),
        model: policy.model.clone(),
        status_code: None,
        message: format!("{}: upstream ended the turn with an error", policy.provider),
        provider_code: None,
        provider_type: None,
        retry_after_ms: None,
        request_id: None,
        raw: None,
    }
}

/// Classify a terminal provider error without exposing raw upstream diagnostics.
pub fn stream_provider_error(policy: &NativePolicy, raw: &Value) -> RouterError {
    let classification = crate::shared::errors::native_stream_error(&policy.dialect, raw);
    RouterError::Provider {
        admitted_fidelity: None,
        credential_fault: classification.subkind
            == tokedex_core::errors::ProviderErrorSubkind::Authentication,
        signed_state_rejected: false,
        client_safe_detail: None,
        upstream: None,

        invalid_response: false,
        subkind: classification.subkind,
        provider: policy.provider.clone(),
        model: policy.model.clone(),
        status_code: None,
        message: format!(
            "{} stream: upstream sent an error {}",
            policy.provider,
            if policy.dialect == "google.generate-content" {
                "payload"
            } else {
                "event"
            }
        ),
        provider_code: classification.provider_code,
        provider_type: classification.provider_type,
        retry_after_ms: None,
        request_id: None,
        raw: None,
    }
}

fn parse_arguments(value: &Value) -> Result<Value, RouterError> {
    let parsed = if let Some(value) = value.as_str() {
        serde_json::from_str(value)
            .map_err(|_| unsupported("$.arguments", "tool arguments are not JSON"))?
    } else {
        value.clone()
    };
    if parsed.is_object() {
        Ok(parsed)
    } else {
        Err(unsupported(
            "$.arguments",
            "tool arguments must be an object",
        ))
    }
}
fn reasoning_text(item: &Value) -> String {
    item["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| part["text"].as_str())
        .collect()
}

fn chat_media_part(
    part: &Value,
    path: &str,
    medium: &str,
    policy: Option<&NativePolicy>,
) -> Result<Value, RouterError> {
    let source = &part["source"];
    if source["type"] != "base64" {
        return Err(unsupported(path, "Chat media requires inline base64 data"));
    }
    let media = source["mediaType"].as_str().unwrap_or("");
    let essence = media
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !essence.starts_with(&format!("{medium}/")) {
        return Err(unsupported(
            path,
            "the declared MIME type does not match the media part",
        ));
    }
    let shape = policy
        .and_then(|policy| policy.chat_media.as_ref())
        .and_then(|media| media[medium].as_str())
        .or_else(|| {
            (medium == "audio" && policy.is_some_and(|policy| policy.provider == "openai"))
                .then_some("input-audio")
        })
        .ok_or_else(|| unsupported(path, "this Chat deployment has no reviewed media carrier"))?;
    let data = source["data"]
        .as_str()
        .ok_or_else(|| unsupported(path, "media data is required"))?;
    let url = format!("data:{media};base64,{data}");
    Ok(match shape {
        "input-audio" => {
            let derived = match media.trim().to_ascii_lowercase().as_str() {
                "audio/wav" => "wav",
                "audio/mpeg" => "mp3",
                _ => media,
            };
            let format = part["format"].as_str().unwrap_or(derived);
            let format_media = match format {
                "wav" => "audio/wav",
                "mp3" => "audio/mpeg",
                value => value,
            };
            if !format_media.trim().eq_ignore_ascii_case(media.trim()) {
                return Err(unsupported(path, "audio format contradicts its MIME type"));
            }
            json!({"type":"input_audio","input_audio":{"data":data,"format":format}})
        }
        "input-audio-data-url" => json!({"type":"input_audio","input_audio":{"data":url}}),
        "audio-url" => json!({"type":"audio_url","audio_url":{"url":url}}),
        "video-url" => json!({"type":"video_url","video_url":{"url":url}}),
        _ => {
            return Err(unsupported(path, "uninstalled Chat media carrier"));
        }
    })
}

fn text_file_content(data: &str, path: &str) -> Result<String, RouterError> {
    use base64::engine::general_purpose::{GeneralPurpose, NO_PAD, PAD};
    use base64::{Engine, alphabet};

    // Match the gateway's atob and UTF-8 TextDecoder.
    let encoded: Vec<_> = data.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    let padding = if encoded.len().is_multiple_of(4) {
        PAD
    } else {
        NO_PAD
    };
    let decoder = GeneralPurpose::new(
        &alphabet::STANDARD,
        padding.with_decode_allow_trailing_bits(true),
    );
    let invalid = || unsupported(path, "file data is not base64 UTF-8 text");
    let bytes = decoder.decode(encoded).map_err(|_| invalid())?;
    std::str::from_utf8(bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes))
        .map(str::to_owned)
        .map_err(|_| invalid())
}

/// Each part of a message's content, or of a tool result's output, with its path.
fn located_parts(content: &Value, path: &str) -> Result<Vec<(String, Value)>, RouterError> {
    if let Some(text) = content.as_str() {
        return Ok(vec![(
            path.to_owned(),
            json!({"type":"input_text","text":text}),
        )]);
    }
    Ok(content
        .as_array()
        .ok_or_else(|| unsupported(path, "invalid content"))?
        .iter()
        .enumerate()
        .map(|(index, part)| (format!("{path}[{index}]"), part.clone()))
        .collect())
}

fn native_content(
    content: &Value,
    path: &str,
    dialect: &str,
    policy: Option<&NativePolicy>,
) -> Result<Value, RouterError> {
    native_parts(located_parts(content, path)?, dialect, policy)
}

fn native_parts(
    parts: Vec<(String, Value)>,
    dialect: &str,
    policy: Option<&NativePolicy>,
) -> Result<Value, RouterError> {
    let mut output = Vec::new();
    for (path, part) in parts {
        let path = path.as_str();
        if dialect != "anthropic"
            && let Some(context) = document_context(&part)
        {
            output.push(if dialect == "google" {
                json!({"text":context})
            } else {
                json!({"type":"text","text":context})
            });
        }
        if dialect == "chat" {
            let mime = part["source"]["mediaType"]
                .as_str()
                .unwrap_or("")
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            let medium = match part["type"].as_str() {
                Some("input_audio") => Some("audio"),
                Some("input_video") => Some("video"),
                Some("input_file") if mime.starts_with("audio/") => Some("audio"),
                Some("input_file") if mime.starts_with("video/") => Some("video"),
                _ => None,
            };
            if let Some(medium) = medium {
                output.push(chat_media_part(&part, path, medium, policy)?);
                continue;
            }
        }
        match part["type"].as_str().unwrap_or("") {
            "input_text" | "output_text" | "text" => output.push(if dialect == "google" {
                json!({"text":part["text"]})
            } else {
                json!({"type":"text","text":part["text"]})
            }),
            "reasoning_text" if dialect == "google" => {
                output.push(json!({"text":part["text"],"thought":true}));
            }
            "output_media" if dialect == "google" => {
                let source = &part["source"];
                output.push(if source["type"] == "base64" {
                    json!({"inlineData":{"mimeType":source["mediaType"],"data":source["data"]}})
                } else if source["type"] == "url" {
                    let mime = source["mediaType"].as_str().map_or_else(
                        || format!("{}/*", part["modality"].as_str().unwrap_or_default()),
                        str::to_owned,
                    );
                    json!({"fileData":{"mimeType":mime,"fileUri":source["url"]}})
                } else {
                    return Err(unsupported(path, "file_id output media"));
                });
            }
            "input_image" | "input_file" | "input_audio" | "input_video"
                if dialect == "google"
                    || matches!(part["type"].as_str(), Some("input_image" | "input_file")) =>
            {
                let image = part["type"] == "input_image"
                    || part["source"]["mediaType"].as_str().is_some_and(|media| {
                        media.trim().to_ascii_lowercase().starts_with("image/")
                    });
                let source = &part["source"];
                let url = source
                    .get("url")
                    .or_else(|| part.get("imageUrl"))
                    .and_then(Value::as_str);
                let media = source["mediaType"].as_str().unwrap_or_else(|| {
                    match (dialect, part["type"].as_str()) {
                        ("google", Some("input_image")) => "image/*",
                        ("google", Some("input_audio")) => match part["format"].as_str() {
                            Some("wav") => "audio/wav",
                            Some("mp3") => "audio/mpeg",
                            Some(format) if format.contains('/') => format,
                            _ => "audio/*",
                        },
                        ("google", Some("input_video")) => "video/*",
                        ("google", _) => "application/octet-stream",
                        _ if image => "image/png",
                        _ => "application/pdf",
                    }
                });
                let data = source["data"].as_str();
                let mut native = match dialect {
                    "chat" if image => {
                        let mut native = json!({"type":"image_url","image_url":{"url":url.map(str::to_owned).or_else(|| data.map(|data| format!("data:{media};base64,{data}"))).ok_or_else(|| unsupported(path, "missing image source"))?}});
                        if let Some(detail) = part.get("detail").filter(|value| !value.is_null()) {
                            native["image_url"]["detail"] = detail.clone();
                        }
                        native
                    }
                    "chat"
                        if source["type"] == "file_id"
                            && policy.is_some_and(|policy| policy.provider == "openai")
                            && !image =>
                    {
                        json!({"type":"file","file":{"file_id":source["fileId"]}})
                    }
                    "chat" if crate::input_admission::chat_inlined_text_file(&part) => {
                        let text = text_file_content(data.unwrap_or(""), path)?;
                        let filename = part["filename"]
                            .as_str()
                            .filter(|name| !name.is_empty())
                            .unwrap_or("file")
                            .replace('&', "&amp;")
                            .replace('"', "&quot;")
                            .replace('<', "&lt;")
                            .replace('>', "&gt;");
                        json!({"type":"text","text":format!("<file name=\"{filename}\">\n{text}\n</file>")})
                    }
                    "chat" if data.is_some() && media == "application/pdf" => {
                        json!({"type":"file","file":{"filename":part["filename"].as_str().unwrap_or("file"),"file_data":format!("data:application/pdf;base64,{}",data.expect("checked"))}})
                    }
                    "anthropic" if source["type"] == "file_id" => {
                        json!({"type":if image{"image"}else{"document"},"source":{"type":"file","file_id":source["fileId"]}})
                    }
                    "anthropic"
                        if !image
                            && data.is_some()
                            && !media.trim().eq_ignore_ascii_case("application/pdf") =>
                    {
                        if !crate::input_admission::chat_inlined_text_file(&part) {
                            return Err(unsupported(
                                path,
                                "Anthropic documents accept PDF or UTF-8 text",
                            ));
                        }
                        json!({"type":"document","source":{"type":"text","media_type":"text/plain","data":text_file_content(data.expect("checked"), path)?}})
                    }
                    "anthropic" => {
                        json!({"type":if image {"image"} else {"document"},"source":if let Some(url)=url {json!({"type":"url","url":url})} else {json!({"type":"base64","media_type":media,"data":data.ok_or_else(|| unsupported(path, "missing source"))?})}})
                    }
                    "google" => {
                        if let Some(url) = url {
                            json!({"fileData":{"fileUri":url,"mimeType":media}})
                        } else {
                            json!({"inlineData":{"mimeType":media,"data":data.ok_or_else(|| unsupported(path, "missing source"))?}})
                        }
                    }
                    _ => {
                        return Err(unsupported(
                            path,
                            "document requires native file projection",
                        ));
                    }
                };
                if dialect == "anthropic"
                    && !image
                    && let Some(filename) =
                        part["filename"].as_str().filter(|name| !name.is_empty())
                {
                    native["title"] = json!(filename);
                }
                if dialect == "anthropic" && !image {
                    if let Some(context) = part
                        .pointer("/extensions/anthropic.messages/context")
                        .filter(|value| value.is_string())
                    {
                        native["context"] = context.clone();
                    }
                    if let Some(citations) = part
                        .pointer("/extensions/anthropic.messages/citations")
                        .filter(|value| value.is_object())
                    {
                        native["citations"] = citations.clone();
                    }
                }
                if part["type"] == "input_video"
                    && let Some(metadata) = part.pointer("/extensions/google.gemini/videoMetadata")
                {
                    native["videoMetadata"] = metadata.clone();
                }
                if dialect == "google"
                    && let Some(resolution) =
                        part.pointer("/extensions/google.gemini/mediaResolution")
                {
                    native["mediaResolution"] = resolution.clone();
                }
                output.push(native);
            }

            _ if dialect == "chat" && !part["providerState"].is_null() => {
                return Err(unsupported(
                    &format!("{path}.providerState"),
                    "signed content part",
                ));
            }
            _ => return Err(unsupported(path, "unsupported content part")),
        }
        if dialect == "google"
            && let Some(state) = part["providerState"]
                .as_array()
                .and_then(|states| states.first())
        {
            if state["type"] != "google.thought_signature" {
                return Err(unsupported(
                    &format!("{path}.providerState"),
                    "foreign Google replay state",
                ));
            }
            if let Some(native) = output.last_mut() {
                native["thoughtSignature"] = state["signature"].clone();
            }
        }
        if dialect == "anthropic"
            && part["type"] == "output_text"
            && let Some(annotations) = part["annotations"]
                .as_array()
                .filter(|values| !values.is_empty())
            && let Some(block) = output.last_mut()
        {
            block["citations"] = annotations
                .iter()
                .map(|annotation| annotation["citation"].clone())
                .collect();
        }
        if dialect == "anthropic"
            && let Some(control) = anthropic_cache_control(&part)
            && let Some(block) = output.last_mut()
        {
            block["cache_control"] = control;
        }
    }
    if dialect == "chat" && output.len() == 1 && output[0]["type"] == "text" {
        Ok(output[0]["text"].clone())
    } else {
        Ok(Value::Array(output))
    }
}

/// A field's wire name. One with an underscore is a wire name already.
fn own_wire_name(name: &str) -> String {
    if name.contains('_') {
        name.to_owned()
    } else {
        wire_name(name)
    }
}

/// An object's own fields under their wire names. What a field holds is copied as it is: a schema, a shell action or an environment is spelled by
/// whoever made it.
fn own_fields_to_wire(value: &Value) -> Value {
    match value {
        Value::Object(fields) => fields
            .iter()
            .map(|(key, value)| (own_wire_name(key), value.clone()))
            .collect(),
        _ => value.clone(),
    }
}

/// A Messages setting under its wire names at every depth, except in the JSON a caller named itself.
fn setting_to_wire(value: &Value) -> Value {
    match own_fields_to_wire(value) {
        Value::Object(fields) => fields
            .into_iter()
            .map(|(key, value)| match key.as_str() {
                "input" | "input_schema" | "input_examples" | "schema" | "configs" => (key, value),
                _ => {
                    let value = setting_to_wire(&value);
                    (key, value)
                }
            })
            .collect(),
        Value::Array(values) => values.iter().map(setting_to_wire).collect(),
        value => value,
    }
}

/// Raw Messages fields under their wire names. What one the API doesn't define holds is copied as
/// it is.
fn messages_fields_to_wire(value: &Value) -> Value {
    let mut fields = own_fields_to_wire(value);
    for key in [
        "system",
        "tools",
        "tool_choice",
        "thinking",
        "output_config",
        "metadata",
        "context_management",
        "cache_control",
        "container",
        "mcp_servers",
        "fallbacks",
    ] {
        if let Some(value) = fields.get_mut(key) {
            *value = setting_to_wire(value);
        }
    }
    fields
}

/// Renames at every depth, so only for a value whose every name the API defines.
pub(crate) fn snake(value: &Value) -> Value {
    match value {
        Value::Array(values) => Value::Array(values.iter().map(snake).collect()),
        Value::Object(values) => Value::Object(
            values
                .iter()
                .map(|(key, value)| {
                    (
                        wire_name(key),
                        if opaque_key(key) {
                            value.clone()
                        } else {
                            snake(value)
                        },
                    )
                })
                .collect(),
        ),
        _ => value.clone(),
    }
}

fn id(prefix: &str) -> String {
    format!("{prefix}_{}", uuid::Uuid::new_v4().simple())
}

// Keep integers on their exact path, including values beyond f64's exact range.
fn wire_u64(value: &Value) -> Option<u64> {
    value.as_u64().or_else(|| {
        let n = value.as_f64()?;
        (n.fract() == 0.0 && (0.0..u64::MAX as f64).contains(&n)).then_some(n as u64)
    })
}

fn candidate_packets(raw: &Value, dialect: &str) -> Result<Vec<(usize, Value)>, RouterError> {
    // A Cohere response is one candidate.
    if dialect == crate::cohere::COHERE {
        return Ok(vec![(0, raw.clone())]);
    }
    let field = if dialect == "openai.chat-completions" {
        "choices"
    } else {
        "candidates"
    };
    let mut seen = std::collections::BTreeSet::new();
    raw[field]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
        .map(|(position, candidate)| {
            let index = match candidate.get("index") {
                Some(value) => wire_u64(value)
                    .and_then(|value| usize::try_from(value).ok())
                    .ok_or_else(|| {
                        unsupported(
                            "$.candidates.index",
                            "candidate index must be nonnegative integer",
                        )
                    })?,
                None => position,
            };
            if !seen.insert(index) {
                return Err(unsupported(
                    "$.candidates.index",
                    "duplicate candidate index",
                ));
            }
            let mut packet = raw.clone();
            let mut candidate = candidate.clone();
            candidate
                .as_object_mut()
                .ok_or_else(|| unsupported("$.candidates", "expected a candidate object"))?
                .insert("index".into(), Value::from(0));
            packet[field] = json!([candidate]);
            Ok((index, packet))
        })
        .collect()
}

fn invocation_usage(raw: &Value, policy: &NativePolicy) -> Result<Value, RouterError> {
    if policy.dialect == "openai.chat-completions" {
        usage_of(&raw["usage"], "openai.chat-completions", &policy.provider)
    } else {
        google_usage(raw.get("usageMetadata"), &policy.provider)
    }
}

fn invocation_metadata(raw: &Value, response_id: &str, usage: &Value) -> Value {
    let mut invocation = json!({"id":response_id});
    if let Some(native) = raw
        .get("id")
        .or_else(|| raw.get("responseId"))
        .filter(|v| v.is_string())
    {
        invocation["providerInvocationId"] = native.clone();
    }
    if let Some(model) = raw
        .get("model")
        .or_else(|| raw.get("modelVersion"))
        .filter(|v| v.is_string())
    {
        invocation["model"] = model.clone();
    }
    if let Some(created) = raw.get("created") {
        invocation["createdAt"] = created.clone();
    }
    if !usage.is_null() {
        invocation["usage"] = usage.clone();
    }
    invocation
}

pub fn decode_invocation(
    raw: &Value,
    policy: &NativePolicy,
    model: &str,
) -> Result<tokedex_core::ir::ModelInvocationResult, RouterError> {
    let known;
    let raw = if policy.dialect == "google.generate-content" {
        known = known_google_metadata(raw)?;
        &*known
    } else {
        raw
    };
    let packets = candidate_packets(raw, &policy.dialect)?;
    let multi = packets.len() > 1;
    let mut responses = Vec::new();
    let mut coordinates = Vec::new();
    for (response_index, (candidate_index, packet)) in packets.iter().enumerate() {
        let mut response = decode_response(packet, policy, model)?;
        if multi {
            response.as_object_mut().expect("response").remove("usage");
        }
        coordinates.push(
            json!({"responseIndex":response_index,"inputIndex":0,"candidateIndex":candidate_index}),
        );
        responses.push(response);
    }
    if responses.is_empty()
        && (policy.dialect != "google.generate-content"
            || raw["promptFeedback"]["blockReason"]
                .as_str()
                .is_none_or(|reason| reason.is_empty()))
    {
        return Err(unsupported(
            "$.candidates",
            "provider returned no candidates or prompt-level refusal",
        ));
    }
    let mut result = json!({"responses":responses,"coordinates":coordinates});
    if multi || packets.is_empty() {
        let response_id = result["responses"][0]["id"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| id("resp"));
        result["invocation"] =
            invocation_metadata(raw, &response_id, &invocation_usage(raw, policy)?);
    }
    if policy.dialect == "google.generate-content" {
        let mut metadata = json!({});
        for key in ["promptFeedback", "modelStatus"] {
            if let Some(value) = raw.get(key) {
                metadata[key] = value.clone();
            }
        }
        if (multi || packets.is_empty()) && raw.get("usageMetadata").is_some() {
            metadata["usageMetadata"] = raw["usageMetadata"].clone();
        }
        result["extensions"] = json!({"google.gemini":metadata});
    }
    tokedex_core::ir::validate_canonical_value("ModelInvocationResultSchema", &result)?;
    serde_json::from_value(result)
        .map_err(|_| unsupported("$.responses", "invalid model invocation result"))
}

pub struct NativeModelStreamDecoder {
    policy: NativePolicy,
    model: String,
    serving_google: bool,
    decoders: std::collections::BTreeMap<usize, NativeStreamDecoder>,
    order: Vec<usize>,
    raw: Value,
    usage: Value,
    /// Events nobody has named that came before the first choice.
    early: Vec<Value>,
}
impl NativeModelStreamDecoder {
    pub fn new(policy: NativePolicy, model: String) -> Self {
        Self {
            policy,
            model,
            serving_google: false,
            decoders: Default::default(),
            order: vec![],
            raw: json!({}),
            usage: Value::Null,
            early: Vec::new(),
        }
    }
    /// Project each candidate as a public Gemini stream.
    pub fn for_google_serving(mut self) -> Self {
        self.serving_google = true;
        self
    }
    fn wrap(
        &self,
        index: usize,
        mut event: Value,
    ) -> Result<tokedex_core::ir::ModelStreamEvent, RouterError> {
        if self.decoders.len() > 1
            && let Some(response) = event.get_mut("response")
        {
            response.as_object_mut().expect("response").remove("usage");
        }
        let wrapped = json!({"responseIndex":self.order.iter().position(|candidate|*candidate==index).expect("observed candidate"),"inputIndex":0,"candidateIndex":index,"event":event});
        tokedex_core::ir::validate_canonical_value("ModelStreamEventSchema", &wrapped)?;
        serde_json::from_value(wrapped)
            .map_err(|_| unsupported("$.stream", "invalid candidate event"))
    }
    pub fn push(
        &mut self,
        raw: &Value,
    ) -> Result<Vec<tokedex_core::ir::ModelStreamEvent>, RouterError> {
        let known;
        let raw = match self.policy.dialect.as_str() {
            "google.generate-content" => {
                known = known_google_metadata(raw)?;
                &*known
            }
            // It belongs to no choice, so the first one carries it.
            "openai.chat-completions" if unknown_chat_event(raw).is_some() => {
                let Some(&first) = self.order.first() else {
                    self.early.push(raw.clone());
                    return Ok(Vec::new());
                };
                let decoder = self.decoders.get_mut(&first).expect("candidate decoder");
                let events = decoder.push(raw)?;
                return events
                    .into_iter()
                    .map(|event| self.wrap(first, event))
                    .collect();
            }
            _ => raw,
        };
        for (key, value) in raw
            .as_object()
            .ok_or_else(|| unsupported("$.stream", "native packet must be an object"))?
        {
            self.raw[key] = value.clone();
        }
        let usage = invocation_usage(raw, &self.policy)?;
        if !usage.is_null() {
            self.usage = usage;
        }
        let packets = candidate_packets(raw, &self.policy.dialect)?;
        let mut result = Vec::new();
        if packets.is_empty() {
            for decoder in self.decoders.values_mut() {
                decoder.push(raw)?;
            }
            return Ok(result);
        }
        for (index, packet) in packets {
            if !self.decoders.contains_key(&index) {
                self.order.push(index);
                let mut decoder = NativeStreamDecoder::new(self.policy.clone(), self.model.clone())
                    .for_google_serving(self.serving_google);
                for early in std::mem::take(&mut self.early) {
                    decoder.push(&early)?;
                }
                self.decoders.insert(index, decoder);
            }
            let events = self
                .decoders
                .get_mut(&index)
                .expect("candidate decoder")
                .push(&packet)?;
            for event in events {
                result.push(self.wrap(index, event)?);
            }
        }
        Ok(result)
    }
    pub fn done(&mut self) {
        for decoder in self.decoders.values_mut() {
            decoder.done();
        }
    }
    pub fn finish(&mut self) -> Result<Vec<tokedex_core::ir::ModelStreamEvent>, RouterError> {
        if self.decoders.is_empty() {
            let result = decode_invocation(&self.raw, &self.policy, &self.model)?;
            let terminal =
                json!({"event":{"type":"invocation.completed","sequenceNumber":0,"result":result}});
            tokedex_core::ir::validate_canonical_value("ModelStreamEventSchema", &terminal)?;
            return Ok(vec![serde_json::from_value(terminal).map_err(|_| {
                unsupported("$.stream", "invalid invocation terminal")
            })?]);
        }
        let mut result = Vec::new();
        let mut attached = false;
        let first_id = self.decoders[&self.order[0]].id.clone();
        let metadata = invocation_metadata(&self.raw, &first_id, &self.usage);
        for index in self.order.clone() {
            let (events, _) = self.decoders.get_mut(&index).expect("decoder").finish()?;
            for event in events {
                let terminal = matches!(
                    event["type"].as_str(),
                    Some("response.completed" | "response.incomplete" | "response.failed")
                );
                let wrapped = self.wrap(index, event)?;
                let wrapped = if self.decoders.len() > 1 && terminal && !attached {
                    attached = true;
                    let mut value = serde_json::to_value(wrapped).expect("event");
                    value["invocation"] = metadata.clone();
                    serde_json::from_value(value)
                        .map_err(|_| unsupported("$.invocation", "invalid invocation metadata"))?
                } else {
                    wrapped
                };
                result.push(wrapped);
            }
        }
        Ok(result)
    }
}
impl tokedex_core::canonical_execution::CanonicalModelDecoder for NativeModelStreamDecoder {
    fn push(
        &mut self,
        packet: &Value,
    ) -> Result<Vec<tokedex_core::ir::ModelStreamEvent>, RouterError> {
        Self::push(self, packet)
    }
    fn done(&mut self) {
        Self::done(self);
    }
    fn finish(&mut self) -> Result<Vec<tokedex_core::ir::ModelStreamEvent>, RouterError> {
        Self::finish(self)
    }
}

fn google_termination(native: Option<&str>, has_calls: bool) -> (&'static str, &'static str) {
    let reason = match native {
        Some("MAX_TOKENS") => "length",
        Some("STOP") if has_calls => "tool_calls",
        Some("STOP") => "stop",
        Some(
            "SAFETY"
            | "RECITATION"
            | "LANGUAGE"
            | "BLOCKLIST"
            | "PROHIBITED_CONTENT"
            | "SPII"
            | "IMAGE_SAFETY"
            | "IMAGE_PROHIBITED_CONTENT"
            | "IMAGE_RECITATION",
        ) => "content_filter",
        Some(
            "MALFORMED_FUNCTION_CALL"
            | "FINISH_REASON_UNSPECIFIED"
            | "OTHER"
            | "UNEXPECTED_TOOL_CALL"
            | "TOO_MANY_TOOL_CALLS"
            | "MISSING_THOUGHT_SIGNATURE"
            | "MALFORMED_RESPONSE"
            | "ESCALATION"
            | "NO_IMAGE"
            | "IMAGE_OTHER",
        ) => "error",
        _ => "unknown",
    };
    let status = match reason {
        "error" => "failed",
        "length" | "content_filter" => "incomplete",
        _ => "completed",
    };
    (reason, status)
}

/// The name of a Chat frame that is no chunk of the answer, such as a host's own progress event.
/// `None` for one without choices that is, such as the usage.
fn unknown_chat_event(frame: &Value) -> Option<&str> {
    if frame["choices"].is_array()
        || !frame["usage"].is_null()
        || !frame["error"].is_null()
        || frame["object"] == "chat.completion.chunk"
        || frame.as_object().is_none_or(serde_json::Map::is_empty)
    {
        return None;
    }
    ["type", "object"]
        .into_iter()
        .filter_map(|key| frame[key].as_str())
        .find(|name| !name.is_empty())
        .or(Some("unnamed"))
}

/// Why a Messages turn ended, or `unknown` for a reason nobody has named.
fn messages_finish(native: Option<&str>) -> &'static str {
    match native.unwrap_or("end_turn") {
        "tool_use" => "tool_calls",
        "max_tokens" | "model_context_window_exceeded" | "schema_enforcement_failed" => "length",
        "pause_turn" => "pause",
        "refusal" => "content_filter",
        "end_turn" | "stop_sequence" => "stop",
        _ => "unknown",
    }
}

/// The details of a Messages stop reason. Those of one nobody has named are its own, and are
/// kept as sent.
fn messages_stop_details(details: &Value, reason: &Value) -> Result<Option<Value>, RouterError> {
    let sent = Some(details).filter(|details| details.is_object());
    if messages_finish(reason.as_str()) == "unknown" {
        return Ok(sent.cloned());
    }
    crate::public_wire::validate_messages_refusal_details(details, reason)?;
    Ok(sent.map(camel))
}

/// Where a provider's answer is searched for members nobody has named.
fn answer_places(policy: &NativePolicy) -> &'static [Place] {
    match policy.dialect.as_str() {
        "openai.chat-completions" if policy.chat_wire("webSearchTool").is_string() => &CHAT_SEARCH,
        "openai.chat-completions" => &CHAT,
        "openai.responses" => &RESPONSES,
        "google.generate-content" => &GEMINI,
        _ => &MESSAGES,
    }
}

/// A canonical token as a Chat `logprobs.content` entry; `None` without a Chat field.
fn chat_token_logprob(token: &Value, alternative: bool) -> Option<Value> {
    if token["extensions"]
        .as_object()
        .is_some_and(|extensions| !extensions.is_empty())
    {
        return None;
    }
    let top = token["topLogprobs"].as_array();
    if alternative && top.is_some_and(|top| !top.is_empty()) {
        return None;
    }
    let mut entry = json!({"token":token["token"],"logprob":token["logprob"],"bytes":token.get("bytes").cloned().unwrap_or(Value::Null)});
    if !alternative {
        entry["top_logprobs"] = json!(
            top.into_iter()
                .flatten()
                .map(|alternative| chat_token_logprob(alternative, true))
                .collect::<Option<Vec<_>>>()?
        );
    }
    Some(entry)
}

/// Chat's `choices[].logprobs` from canonical tokens; `None` if one has no carrier.
pub(crate) fn chat_logprobs_from_tokens(tokens: &[Value]) -> Option<Value> {
    let content = tokens
        .iter()
        .map(|token| chat_token_logprob(token, false))
        .collect::<Option<Vec<_>>>()?;
    Some(json!({"content":content,"refusal":null}))
}

fn chat_token_logprobs(tokens: &[Value]) -> Value {
    tokens
        .iter()
        .filter_map(|entry| {
            let token = entry["token"].as_str()?;
            let probability = entry["logprob"].as_number()?;
            let mut normalized = json!({"token":token,"logprob":probability});
            if let Some(bytes) = entry["bytes"].as_array() {
                normalized["bytes"] = bytes
                    .iter()
                    .filter(|byte| byte.is_number())
                    .cloned()
                    .collect();
            }
            Some(normalized)
        })
        .collect()
}

pub fn decode_response(
    raw: &Value,
    policy: &NativePolicy,
    public_model: &str,
) -> Result<Value, RouterError> {
    decode_response_for(raw, policy, public_model, SearchReading::Unread)
}

/// Interpret server search parts only on a member that admitted the translation.
pub fn decode_admitted_response(
    raw: &Value,
    policy: &NativePolicy,
    public_model: &str,
    decision: &tokedex_core::ir::FidelityDecision,
) -> Result<Value, RouterError> {
    decode_with_search_handle(raw, policy, public_model, decision, None)
}

/// The serving engine owns the private native result. Mint one public
/// handle when the call and its matching result have both been validated.
pub type SearchHandle =
    Box<dyn Fn(&Value, &Value, &Value) -> Result<String, RouterError> + Send + Sync>;

/// Decode a buffered reply, giving the engine custody of Messages search pairs.
pub fn decode_with_search_handle(
    raw: &Value,
    policy: &NativePolicy,
    public_model: &str,
    decision: &tokedex_core::ir::FidelityDecision,
    protect: Option<&SearchHandle>,
) -> Result<Value, RouterError> {
    let search = if google_search::search_admitted(decision) {
        SearchReading::Translated(protect)
    } else {
        SearchReading::Unread
    };
    decode_response_for(raw, policy, public_model, search)
}

fn record_search_usage(raw: &Value, policy: &NativePolicy, extensions: &mut Option<Value>) {
    let count = match policy.dialect.as_str() {
        "openai.responses" => raw["tool_usage"]["web_search"]["num_requests"]
            .as_u64()
            .or_else(|| {
                raw["usage"]["server_side_tool_usage_details"]["web_search_calls"].as_u64()
            }),
        "openai.chat-completions" if policy.chat_wire("webSearchTool") == "web_search" => {
            raw["usage"]["web_search_usage"]["tool_usage"].as_u64()
        }
        _ => None,
    };
    if let Some(n) = count.filter(|n| *n <= 9007199254740991) {
        extensions.get_or_insert_with(|| json!({}))["tokedex.usage"]["web_search"] = json!(n);
    }
}

fn decode_response_for(
    raw: &Value,
    policy: &NativePolicy,
    public_model: &str,
    search: SearchReading<'_>,
) -> Result<Value, RouterError> {
    let mut unknown = UnknownMembers::default();
    let mut response = decode_noting(raw, policy, public_model, search, &mut unknown)?;
    if !matches!(
        policy.dialect.as_str(),
        crate::bedrock_converse::BEDROCK_CONVERSE | crate::cohere::COHERE
    ) {
        unknown.note(raw, answer_places(policy));
        unknown.extend(&mut response);
    }
    Ok(response)
}

/// What Claude returns for the tools it runs itself, and where another model took over the turn.
/// None of it has a canonical item of its own.
const MESSAGES_OPAQUE_BLOCKS: [&str; 11] = [
    "server_tool_use",
    "web_search_tool_result",
    "web_fetch_tool_result",
    "code_execution_tool_result",
    "bash_code_execution_tool_result",
    "text_editor_code_execution_tool_result",
    "tool_search_tool_result",
    "container_upload",
    "mcp_tool_use",
    "mcp_tool_result",
    "fallback",
];

/// A block that goes back to Claude as it came.
fn messages_opaque_item(block: &Value) -> Result<Value, RouterError> {
    let kind = block["type"].as_str().unwrap_or_default();
    if !MESSAGES_OPAQUE_BLOCKS.contains(&kind) {
        return Err(unsupported(
            "$.content",
            "unrecognized Messages output block",
        ));
    }
    if kind == "fallback" {
        crate::public_wire::validate_messages_fallback_block(block)?;
    }
    let id = block["id"]
        .as_str()
        .map_or_else(|| id("item"), str::to_owned);
    Ok(
        json!({"type":"opaque","id":id,"dialect":"anthropic.messages","nativeType":kind,"data":block}),
    )
}

fn decode_noting(
    raw: &Value,
    policy: &NativePolicy,
    public_model: &str,
    search: SearchReading<'_>,
    unknown: &mut UnknownMembers,
) -> Result<Value, RouterError> {
    let translated = matches!(search, SearchReading::Translated(_));
    if policy.dialect == crate::bedrock_converse::BEDROCK_CONVERSE {
        return crate::bedrock_converse::decode_response(raw, public_model);
    }
    if policy.dialect == crate::cohere::COHERE {
        return crate::cohere::decode_response(raw, public_model);
    }
    let mut output = Vec::new();
    let provider_id = raw["id"].as_str().or_else(|| raw["responseId"].as_str());
    let response_id = id("resp");
    let usage;
    let mut stop = "stop";
    let mut native_reason: Option<String> = None;
    let mut extensions: Option<Value> = None;
    let mut native_status = None;
    let mut stop_details = None;
    match policy.dialect.as_str() {
        "openai.responses" => {
            let items = raw["output"]
                .as_array()
                .ok_or_else(|| unsupported("$.output", "malformed Responses output"))?;
            let decode = |item: &Value| {
                decode_responses_item(item, &policy.provider, raw["status"] == "incomplete")
            };
            output = if policy.provider == "xai" {
                let (visible, meta) = xai_tools::caller_output(items);
                extensions = meta;
                visible.into_iter().map(decode).collect::<Result<_, _>>()?
            } else {
                items.iter().map(decode).collect::<Result<_, _>>()?
            };
            if policy.provider == "xai" {
                let mut ids = std::collections::BTreeMap::new();
                let mut counts = std::collections::BTreeMap::new();
                for (index, item) in output.iter_mut().enumerate() {
                    xai_segment(item, index, &mut ids, &mut counts);
                }
            }
            usage = usage_of(&raw["usage"], "openai.responses", &policy.provider)?;
        }
        "openai.chat-completions" => {
            let choices = raw["choices"]
                .as_array()
                .filter(|c| c.len() == 1)
                .ok_or_else(|| unsupported("$.choices", "expected exactly one Chat choice"))?;
            let choice = &choices[0];
            let message = &choice["message"];
            let thinking_chunks = policy.chat_wire("thinkingChunks") == true;
            if let Some(reasoning) = chat_reasoning(
                message,
                "$.choices[0].message",
                policy.exact_reasoning_aliases,
            )? {
                output.push(json!({"type":"reasoning","id":create_canonical_id("reasoning"),"content":[{"type":"reasoning_text","text":reasoning}]}));
            }
            if let Some(chunks) = message["content"].as_array().filter(|_| thinking_chunks) {
                refuse_chunk_logprobs(&choice["logprobs"], "$.choices[0].logprobs")?;
                if !message["refusal"].is_null() {
                    return Err(malformed(
                        "$.choices[0].message.refusal: Mistral content chunks carry no refusal"
                            .into(),
                    ));
                }
                // Each run of one lane is one item with one part, in order, as the stream reads it.
                let mut runs: Vec<(bool, String, bool)> = Vec::new();
                for (reasoning, text, open) in chunk_lanes(chunks, "$.choices[0].message.content")?
                {
                    // The latest thinking chunk of a run says whether it is still open.
                    match runs.last_mut() {
                        Some((lane, run, run_open)) if *lane == reasoning => {
                            run.push_str(&text);
                            *run_open = open;
                        }
                        _ if !text.is_empty() => runs.push((reasoning, text, open)),
                        _ => {}
                    }
                }
                for (reasoning, text, open) in runs {
                    output.push(if reasoning {
                        // A finished response holding a thinking chunk left open has unfinished
                        // reasoning.
                        let mut item = json!({"type":"reasoning","id":create_canonical_id("reasoning"),"content":[{"type":"reasoning_text","text":text}],"summary":[]});
                        if open {
                            item["status"] = json!("incomplete");
                        }
                        item
                    } else {
                        json!({"type":"message","id":id("msg"),"role":"assistant","status":"completed","content":[{"type":"output_text","text":text,"annotations":[]}]})
                    });
                }
            } else {
                let mut parts = Vec::new();
                if let Some(text) = message["content"].as_str() {
                    let mut part = json!({"type":"output_text","text":text,"annotations":[]});
                    if let Some(logprobs) = choice.get("logprobs").filter(|value| value.is_object())
                    {
                        part["extensions"] = json!({"openai.chat":{"logprobs":logprobs}});
                        if let Some(tokens) = logprobs["content"].as_array() {
                            part["logprobs"] = chat_token_logprobs(tokens);
                        }
                    }
                    parts.push(part);
                }
                if let Some(refusal) = message["refusal"].as_str() {
                    parts.push(json!({"type":"refusal","refusal":refusal}));
                }
                if !parts.is_empty() {
                    output.push(json!({"type":"message","id":id("msg"),"role":"assistant","status":"completed","content":parts}));
                }
            }
            for (index, call) in message["tool_calls"]
                .as_array()
                .into_iter()
                .flatten()
                .enumerate()
            {
                let arguments = if policy.chat_wire("objectCallArguments") == true {
                    json!(object_call_arguments(
                        call["function"].get("arguments"),
                        &format!("$.choices[0].message.tool_calls[{index}].function.arguments"),
                    )?)
                } else {
                    call["function"]["arguments"].clone()
                };
                output.push(json!({"type":"function_call","id":id("fc"),"status":"completed","callId":call["id"],"name":call["function"]["name"],"arguments":arguments}));
            }
            if translated && let Some(tool) = policy.chat_wire("webSearchTool").as_str() {
                crate::search_results::chat(message, tool, &mut output)?;
            }
            usage = usage_of(&raw["usage"], "openai.chat-completions", &policy.provider)?;
            // Some hosts send an empty string for no reason.
            native_reason = choice["finish_reason"]
                .as_str()
                .filter(|reason| !reason.is_empty())
                .map(str::to_owned);
            let finish = native_reason.as_deref().unwrap_or("stop");
            stop = match (
                policy.chat_wire("nativeFinishReasons")[finish].as_str(),
                finish,
            ) {
                // Mistral ends a turn at the model's own context limit with `model_length`,
                // and a failed one with `error`.
                (Some("length"), _) => "length",
                (Some("error"), _) => return Err(failed_turn_error(policy)),
                (_, "tool_calls" | "function_call") => "tool_calls",
                (_, "length") => "length",
                (_, "content_filter") => "content_filter",
                (_, "stop") => "stop",
                _ => "unknown",
            };
        }
        "anthropic.messages" => {
            crate::public_wire::validate_messages_fallback_usage(&raw["usage"])?;
            let blocks = raw["content"]
                .as_array()
                .ok_or_else(|| unsupported("$.content", "malformed Messages output"))?;
            let paired;
            let blocks = match search {
                SearchReading::Unread => blocks,
                SearchReading::Translated(protect) => {
                    paired = crate::search_results::messages(blocks, protect)?;
                    &paired
                }
                SearchReading::Kept => {
                    paired = crate::search_results::kept_messages(blocks)?;
                    &paired
                }
            };
            let mut completed_search = false;
            for block in blocks {
                if !matches!(search, SearchReading::Unread) && block["type"] == "web_search_call" {
                    completed_search |= block["status"] == "completed";
                    output.push(block.clone());
                    continue;
                }
                if block["type"] == "text" {
                    let annotations = block["citations"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .map(|a| {
                            if translated && a["type"] == "web_search_result_location" {
                                crate::search_results::message_annotation(a, &block["text"])
                            } else {
                                Ok(anthropic_annotation(a))
                            }
                        })
                        .collect::<Result<Vec<_>, _>>()?;
                    let part = json!({"type":"output_text","text":block["text"],"annotations":annotations});
                    if completed_search
                        && let Some(answer) = output.last_mut().filter(|i| i["type"] == "message")
                    {
                        answer["content"]
                            .as_array_mut()
                            .expect("message parts")
                            .push(part);
                    } else {
                        output.push(json!({"type":"message","id":id("msg"),"role":"assistant","status":"completed","content":[part]}));
                    }
                    continue;
                }
                output.push(match block["type"].as_str().unwrap_or("") {
                    "thinking" => {
                        let mut item = json!({"type":"reasoning","id":create_canonical_id("reasoning"),"content":[{"type":"reasoning_text","text":block["thinking"]}]});
                        if let Some(signature) = block["signature"].as_str().filter(|value| !value.is_empty()) {
                            item["providerState"] = json!([{"type":policy.messages_thinking_origin.state_type(),"signature":signature}]);
                        }
                        item
                    },
                    "redacted_thinking" => {
                        if policy.messages_thinking_origin != MessagesThinkingOrigin::Anthropic {
                            return Err(unsupported("$.content", "this Messages implementation has no redacted thinking state"));
                        }
                        json!({"type":"reasoning","id":create_canonical_id("reasoning"),"providerState":[{"type":"anthropic.redacted_thinking","data":block["data"]}]})
                    },
                    "tool_use" => json!({"type":"function_call","id":id("fc"),"status":"completed","callId":block["id"],"name":block["name"],"arguments":block["input"].to_string()}),
                    _ => messages_opaque_item(block)?,
                });
            }
            stop_details = messages_stop_details(&raw["stop_details"], &raw["stop_reason"])?;
            usage = usage_of(&raw["usage"], "anthropic.messages", &policy.provider)?;
            native_reason = raw["stop_reason"].as_str().map(str::to_owned);
            let mut metadata = json!({});
            if let Some(value) = raw.get("stop_sequence").filter(|v| v.is_string()) {
                metadata["stopSequence"] = value.clone();
            }
            let selected: serde_json::Map<String, Value> = raw["usage"]
                .as_object()
                .into_iter()
                .flatten()
                .filter(|(key, _)| matches!(key.as_str(), "iterations" | "fallback_credit"))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            if !selected.is_empty() {
                metadata["usage"] = json!({"effective":selected});
            }
            extensions = Some(json!({"anthropic.messages":metadata}));
            stop = messages_finish(raw["stop_reason"].as_str());
        }
        "google.generate-content" => {
            let known = known_google_metadata(raw)?;
            let raw = &*known;
            let candidates = raw["candidates"]
                .as_array()
                .filter(|c| c.len() == 1)
                .ok_or_else(|| {
                    unsupported("$.candidates", "expected one GenerateContent candidate")
                })?;
            let mut call_ids = Default::default();
            let mut searches = translated.then(google_search::Searches::default);
            for part in google_parts(&candidates[0])? {
                let part = &documented_google_part(part, unknown);
                if let Some(searches) = &mut searches {
                    if part.get("toolCall").is_some() || part.get("toolResponse").is_some() {
                        if let Some(item) = searches.accept(part, output.len())? {
                            output.push(item);
                        }
                        continue;
                    }
                    searches.part(part, output.len(), 0, false);
                }
                if crate::gemini_server_tools::is_part(part) {
                    output.push(google_server_tool_item(part)?);
                    continue;
                }
                validate_google_part(part, &mut call_ids)?;
                if part["text"] == ""
                    && part["thought"] != true
                    && part.get("thoughtSignature").is_none()
                {
                    continue;
                }
                let mut item = if let Some(call) = part.get("functionCall") {
                    json!({"type":"function_call","id":id("fc"),"status":"completed","callId":call.get("id").cloned().unwrap_or_else(|| json!(id("call"))),"callIdSource":if call["id"].is_string(){"provider"}else{"router"},"name":call["name"],"arguments":call.get("args").cloned().unwrap_or(json!({})).to_string()})
                } else if part["thought"] == true {
                    json!({"type":"reasoning","id":create_canonical_id("reasoning"),"content":[{"type":"reasoning_text","text":part["text"]}]})
                } else if part["text"].is_string() {
                    json!({"type":"message","id":id("msg"),"role":"assistant","status":"completed","content":[{"type":"output_text","text":part["text"],"annotations":[]}]})
                } else if let Some(media) = google_output_media(part) {
                    json!({"type":"message","id":id("msg"),"role":"assistant","status":"completed","content":[media]})
                } else {
                    return Err(unsupported(
                        "$.candidates.content.parts",
                        "unrecognized output part",
                    ));
                };
                if let Some(signature) = part.get("thoughtSignature") {
                    let state = json!([{"type":"google.thought_signature","signature":signature,"encoding":"base64"}]);
                    if item["type"] == "function_call" {
                        item["providerState"] = state;
                    } else {
                        item["content"][0]["providerState"] = state;
                    }
                }
                output.push(item);
            }
            if let Some(searches) = searches {
                searches.finish(&mut output, &candidates[0]["groundingMetadata"])?;
            }
            usage = google_usage(raw.get("usageMetadata"), &policy.provider)?;
            native_reason = candidates[0]["finishReason"].as_str().map(str::to_owned);
            let (reason, status) = google_termination(
                native_reason.as_deref(),
                output.iter().any(|item| item["type"] == "function_call"),
            );
            stop = reason;
            native_status = Some(status);
            let mut metadata = json!({});
            for &key in GOOGLE_CANDIDATE_METADATA {
                if let Some(value) = candidates[0].get(key) {
                    metadata[key] = value.clone();
                }
            }
            for key in ["usageMetadata", "modelStatus", "modelVersion"] {
                if let Some(value) = raw
                    .get(key)
                    .filter(|v| key != "modelVersion" || v.is_string())
                {
                    metadata[key] = value.clone();
                }
            }
            extensions = Some(json!({"google.gemini":metadata}));
        }
        _ => return Err(unsupported("$.model", "uninstalled response decoder")),
    }
    record_search_usage(raw, policy, &mut extensions);
    let assistant_id = id("msg");
    let mut results = 0;
    for item in &mut output {
        normalize_item(item, &assistant_message_after(&assistant_id, results));
        results += usize::from(!in_assistant_message(item));
        if policy.dialect != "openai.responses" && item["type"] != "opaque" {
            item["idSource"] = json!("router");
            if item.get("status").is_none() {
                item["status"] = json!("completed");
            }
        }
    }
    let calls = output.iter().any(|item| {
        matches!(
            item["type"].as_str(),
            Some("function_call" | "custom_tool_call")
        )
    });
    if calls
        && stop == "stop"
        && !matches!(
            policy.dialect.as_str(),
            "anthropic.messages" | "google.generate-content"
        )
    {
        stop = "tool_calls";
    }
    let status = if let Some(status) = native_status {
        status
    } else if matches!(stop, "length" | "content_filter") {
        "incomplete"
    } else {
        raw["status"].as_str().unwrap_or("completed")
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let model = raw["modelVersion"]
        .as_str()
        .or_else(|| raw["model"].as_str())
        .filter(|v| !v.is_empty())
        .unwrap_or(public_model);
    let created_at = ["created_at", "created"]
        .iter()
        .find_map(|key| raw.get(key).filter(|v| v.is_number()))
        .cloned()
        .unwrap_or_else(|| now.into());
    let mut response = json!({"id":response_id,"object":"response","provider":policy.provider,"model":model,"createdAt":created_at,"status":status,"output":output});
    if let Some(provider_id) = provider_id {
        response["providerResponseId"] = json!(provider_id);
    }
    if !usage.is_null() {
        response["usage"] = usage;
    }
    if matches!(
        policy.dialect.as_str(),
        "anthropic.messages" | "google.generate-content"
    ) {
        response["completedAt"] = json!(now);
    }
    if let Some(extensions) = extensions {
        response["extensions"] = extensions;
    }
    if policy.dialect == "openai.responses" {
        for (wire, canonical) in [
            ("completed_at", "completedAt"),
            ("incomplete_details", "incompleteDetails"),
            ("previous_response_id", "previousResponseId"),
            ("prompt", "prompt"),
            ("user", "user"),
        ] {
            // Only incomplete_details distinguishes an explicitly empty
            // value from an omitted field on this provider response.
            if let Some(value) = raw
                .get(wire)
                .filter(|v| !v.is_null() || wire == "incomplete_details")
            {
                response[canonical] = if wire == "prompt" {
                    present(value, &["id", "version", "variables"])
                } else {
                    value.clone()
                };
            }
        }
        if let Some(error) = raw.get("error").filter(|v| !v.is_null()) {
            response["error"] = present(error, &["code", "message"]);
        }
        if status == "incomplete" {
            native_reason = raw["incomplete_details"]["reason"]
                .as_str()
                .map(str::to_owned);
            stop = match native_reason.as_deref() {
                Some("max_output_tokens") => "length",
                Some("content_filter") => "content_filter",
                _ => "unknown",
            };
        }
    }
    if !matches!(status, "queued" | "in_progress") {
        let mut term =
            json!({"reason":match status{"failed"=>"error","cancelled"=>"cancelled",_=>stop}});
        if let Some(reason) = native_reason {
            term["nativeReason"] = json!(reason);
        }
        if policy.dialect == "openai.responses"
            && status == "incomplete"
            && raw["incomplete_details"].is_object()
        {
            term["details"] = raw["incomplete_details"].clone();
        }
        if let Some(details) = stop_details {
            term["details"] = details;
        }
        response["termination"] = term;
    }
    Ok(response)
}

/// The members of `value` that are named here and hold something.
fn present(value: &Value, names: &[&str]) -> Value {
    let held = names.iter().filter(|name| !value[**name].is_null());
    Value::Object(
        held.map(|name| ((*name).to_owned(), value[*name].clone()))
            .collect(),
    )
}

/// Responses wire token logprobs; fields the wire does not define are dropped.
fn responses_token_logprobs(raw: &[Value], path: &str) -> Result<Vec<Value>, RouterError> {
    raw.iter()
        .enumerate()
        .map(|(index, entry)| {
            let at = format!("{path}[{index}]");
            let token = entry["token"]
                .as_str()
                .ok_or_else(|| unsupported(&format!("{at}.token"), "expected string"))?;
            if !entry["logprob"].as_f64().is_some_and(f64::is_finite) {
                return Err(unsupported(&format!("{at}.logprob"), "expected number"));
            }
            let mut token = json!({"token":token,"logprob":entry["logprob"]});
            match entry.get("bytes") {
                None => {}
                Some(bytes @ Value::Null) => token["bytes"] = bytes.clone(),
                Some(bytes @ Value::Array(values))
                    if values.iter().all(|byte| byte.is_i64() || byte.is_u64()) =>
                {
                    token["bytes"] = bytes.clone()
                }
                Some(_) => {
                    return Err(unsupported(
                        &format!("{at}.bytes"),
                        "expected an integer array or null",
                    ));
                }
            }
            if let Some(top) = entry["topLogprobs"].as_array() {
                token["topLogprobs"] = json!(responses_token_logprobs(
                    top,
                    &format!("{at}.top_logprobs")
                )?);
            }
            Ok(token)
        })
        .collect()
}

fn normalize_responses_part(part: &mut Value) -> Result<(), RouterError> {
    if part["type"] == "output_text"
        && let Some(fields) = part.as_object_mut()
    {
        // OpenAI sends an empty list on every part; only requested tokens are kept.
        match fields.remove("logprobs") {
            Some(Value::Array(tokens)) if !tokens.is_empty() => {
                fields.insert(
                    "logprobs".into(),
                    json!(responses_token_logprobs(&tokens, "$.content[].logprobs")?),
                );
            }
            _ => {}
        }
    }
    Ok(())
}

fn decode_responses_item(
    item: &Value,
    provider: &str,
    partial: bool,
) -> Result<Value, RouterError> {
    // A hosted call opens before it has said what it does.
    if opening_call(item, partial) || !known_output_type(item["type"].as_str().unwrap_or("")) {
        return Ok(
            json!({"type":"opaque","id":item["id"].as_str().map(str::to_owned).unwrap_or_else(||id("item")),"dialect":"openai.responses","nativeType":item["type"].as_str().unwrap_or("unknown"),"data":item}),
        );
    }
    let mut out = read_item(item)?;
    if let Some(parts) = out.get_mut("content").and_then(Value::as_array_mut) {
        for part in parts {
            normalize_responses_part(part)?;
        }
    }
    if item["type"] == "reasoning" && provider == "xai" {
        if let Some(native) = out["id"].as_str() {
            out["id"] = json!(if native.starts_with("rs_xai_") {
                native.to_owned()
            } else {
                format!("rs_xai_{native}")
            });
        }
        if let Some(encrypted) = out
            .as_object_mut()
            .expect("reasoning")
            .remove("encryptedContent")
            .filter(|value| value.as_str().is_some_and(|value| !value.is_empty()))
        {
            out["providerState"] = json!([{"type":"xai.reasoning","encryptedContent":encrypted}]);
        }
    }
    Ok(out)
}

fn xai_segment(
    item: &mut Value,
    index: usize,
    ids: &mut std::collections::BTreeMap<usize, String>,
    counts: &mut std::collections::BTreeMap<String, u32>,
) {
    if item["type"] != "reasoning" {
        return;
    }
    let Some(native) = item["id"].as_str() else {
        return;
    };
    let marked = ids.entry(index).or_insert_with(|| {
        let segment = counts.entry(native.to_owned()).or_default();
        *segment += 1;
        if *segment == 1 {
            native.to_owned()
        } else {
            format!("{native}_seg{segment}")
        }
    });
    item["id"] = json!(marked);
}

pub(crate) fn camel(value: &Value) -> Value {
    match value {
        Value::Array(values) => Value::Array(values.iter().map(camel).collect()),
        Value::Object(values) => Value::Object(
            values
                .iter()
                .map(|(key, value)| {
                    let mut upper = false;
                    let name = key
                        .chars()
                        .filter_map(|c| {
                            if c == '_' {
                                upper = true;
                                None
                            } else if upper {
                                upper = false;
                                Some(c.to_ascii_uppercase())
                            } else {
                                Some(c)
                            }
                        })
                        .collect();
                    (
                        name,
                        if opaque_key(key) {
                            value.clone()
                        } else {
                            camel(value)
                        },
                    )
                })
                .collect(),
        ),
        _ => value.clone(),
    }
}

fn opaque_key(key: &str) -> bool {
    matches!(
        key,
        "parameters"
            | "schema"
            | "outputSchema"
            | "output_schema"
            | "metadata"
            | "arguments"
            | "data"
            | "variables"
            | "extensions"
    )
}

fn anthropic_annotation(citation: &Value) -> Value {
    json!({"type":"provider_citation","dialect":"anthropic.messages","citation":citation})
}

fn usage_of(raw: &Value, dialect: &str, provider: &str) -> Result<Value, RouterError> {
    // Messages always counts both sides, so half of a count is malformed there.
    let messages = dialect == "anthropic.messages";
    let malformed = || unsupported("$.usage", "usage must count both input and output tokens");
    if raw.as_object().is_none_or(serde_json::Map::is_empty) {
        // An empty report says no more than a missing one.
        return if messages && !raw.is_null() && !raw.is_object() {
            Err(malformed())
        } else {
            Ok(Value::Null)
        };
    }
    use tokedex_core::ir::{RawProviderUsageSnapshot, normalize_provider_usage};
    let read = |value: &Value| -> Result<Option<u64>, RouterError> {
        if value.is_null() {
            Ok(None)
        } else {
            wire_u64(value).map(Some).ok_or_else(|| {
                unsupported("$.usage", "token counters must be nonnegative integers")
            })
        }
    };
    let (input, output) = match dialect {
        "google.generate-content" => ("promptTokenCount", "candidatesTokenCount"),
        "openai.chat-completions" => ("prompt_tokens", "completion_tokens"),
        _ => ("input_tokens", "output_tokens"),
    };
    let mut i = read(&raw[input])?;
    let mut o = read(&raw[output])?;
    // An endpoint may send extension counters named after another API.
    // Use only the counter family declared by the provider dialect.
    let google = dialect == "google.generate-content";
    let total = read(if google {
        &raw["totalTokenCount"]
    } else {
        &raw["total_tokens"]
    })?;
    let (input_details, output_details) = match dialect {
        "openai.chat-completions" => (
            &raw["prompt_tokens_details"],
            &raw["completion_tokens_details"],
        ),
        "openai.responses" => (&raw["input_tokens_details"], &raw["output_tokens_details"]),
        _ => (&Value::Null, &Value::Null),
    };
    let (cached, write, reasoning, tool) = match dialect {
        "anthropic.messages" => (
            read(&raw["cache_read_input_tokens"])?,
            read(&raw["cache_creation_input_tokens"])?,
            read(&raw["output_tokens_details"]["thinking_tokens"])?,
            None,
        ),
        "google.generate-content" => (
            read(&raw["cachedContentTokenCount"])?,
            None,
            read(&raw["thoughtsTokenCount"])?,
            read(&raw["toolUsePromptTokenCount"])?,
        ),
        _ => (
            read(&input_details["cached_tokens"])?,
            read(&input_details["cache_write_tokens"])?,
            read(&output_details["reasoning_tokens"])?,
            None,
        ),
    };
    if google {
        i = i.and_then(|n| n.checked_add(tool.unwrap_or(0)));
        if let Some(total) = total {
            match (i, o) {
                (Some(input), None) => {
                    o = total
                        .checked_sub(input)
                        .and_then(|n| n.checked_sub(reasoning.unwrap_or(0)))
                }
                (None, Some(output)) => {
                    i = total
                        .checked_sub(output)
                        .and_then(|n| n.checked_sub(reasoning.unwrap_or(0)))
                }
                (None, None)
                    if Some(total) == tool.unwrap_or(0).checked_add(reasoning.unwrap_or(0)) =>
                {
                    i = Some(tool.unwrap_or(0));
                    o = Some(0);
                }
                _ => {}
            }
        }
    }
    if i.is_none() || o.is_none() {
        return if messages {
            Err(malformed())
        } else {
            Ok(Value::Null)
        };
    }
    let catalogue =
        Catalogue::bundled().map_err(|_| unsupported("$.usage", "catalogue unavailable"))?;
    let count_predictions = dialect != "openai.chat-completions"
        || !catalogue.facts()["openAiCompatibleHosts"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|host| {
                host["providerId"] == provider
                    && host["predictionTokensNotPredictedOutputs"] == true
            });
    let snapshot = RawProviderUsageSnapshot {
        input_tokens: i,
        output_tokens: o,
        total_tokens: total,
        cached_tokens: cached,
        cache_write_tokens: write,
        reasoning_tokens: reasoning,
        tool_use_tokens: tool,
        accepted_prediction_tokens: if count_predictions {
            read(&output_details["accepted_prediction_tokens"])?
        } else {
            None
        },
        rejected_prediction_tokens: if count_predictions {
            read(&output_details["rejected_prediction_tokens"])?
        } else {
            None
        },
        ..Default::default()
    };
    let profile = &catalogue.facts()["protocolProfiles"][dialect];
    serde_json::to_value(normalize_provider_usage(&snapshot, profile)?)
        .map_err(|_| unsupported("$.usage", "invalid usage"))
}

fn normalize_item(item: &mut Value, assistant_id: &str) {
    if matches!(
        item["type"].as_str(),
        Some("function_call" | "custom_tool_call")
    ) && item.get("callIdSource").is_none()
    {
        item["callIdSource"] = json!("provider");
    }
    let grouped = if item["type"] == "message" {
        item["role"] == "assistant"
    } else {
        in_assistant_message(item)
    };
    if grouped && item.get("assistantMessageId").is_none() {
        item["assistantMessageId"] = json!(assistant_id);
    }
    if item["type"] == "reasoning" {
        if item.get("content").is_none() {
            item["content"] = json!([]);
        }
        if item.get("summary").is_none() {
            item["summary"] = json!([]);
        }
    }
}

#[derive(Clone)]
struct ResponsesFunctionCallCarrier {
    call_id: String,
    name: String,
}

/// Project buffered Google parts to the serving contract after native replay has been retained.
pub fn project_google_content(response: &mut tokedex_core::ir::CanonicalResponse, single: bool) {
    use tokedex_core::ir::{
        ContentPart, MessageContent, OutputItem, OutputItemKind, ProviderReplayState,
    };

    fn part(item: &mut OutputItem) -> Option<&mut ContentPart> {
        let parts = match &mut item.item {
            OutputItemKind::Message(message) => match &mut message.content {
                MessageContent::Parts(parts) => parts,
                MessageContent::Text(_) => return None,
            },
            OutputItemKind::Reasoning(reasoning) => &mut reasoning.content,
            _ => return None,
        };
        match parts.as_mut_slice() {
            [part] => Some(part),
            _ => None,
        }
    }

    let mut output = Vec::with_capacity(response.output.len());
    let mut previous_unsigned = false;
    for mut item in std::mem::take(&mut response.output) {
        let mut unsigned = false;
        match part(&mut item) {
            Some(ContentPart::OutputText {
                text,
                annotations,
                provider_state,
                ..
            }) => {
                if matches!(
                    provider_state,
                    Some([ProviderReplayState::GoogleThoughtSignature { .. }])
                ) {
                    if text.is_empty() {
                        continue;
                    }
                    if single {
                        *provider_state = None;
                    }
                } else if provider_state.is_none() {
                    if previous_unsigned
                        && let Some(ContentPart::OutputText {
                            text: prior,
                            annotations: previous_annotations,
                            ..
                        }) = output.last_mut().and_then(part)
                    {
                        for mut annotation in annotations.drain(..) {
                            if let tokedex_core::ir::Annotation::UrlCitation {
                                start_index,
                                end_index,
                                ..
                            } = &mut annotation
                            {
                                let offset = prior.encode_utf16().count() as u64;
                                *start_index += offset;
                                *end_index += offset;
                            }
                            previous_annotations.push(annotation);
                        }
                        prior.push_str(text);
                        continue;
                    }
                    unsigned = true;
                }
            }
            Some(ContentPart::ReasoningText { provider_state, .. })
                if single
                    && matches!(
                        provider_state,
                        Some([ProviderReplayState::GoogleThoughtSignature { .. }])
                    ) =>
            {
                *provider_state = None;
            }
            _ => {}
        }
        output.push(item);
        previous_unsigned = unsigned;
    }
    response.output = output;
}

// Public stream items can combine several provider parts. Keep their text byte
// ranges so continuation history can reconstruct the original signature boundaries.
enum GoogleReplayPart {
    Item(usize),
    Text {
        index: usize,
        bytes: std::ops::Range<usize>,
        signed: bool,
    },
    Closing(Value),
}

fn messages_stream_reasoning(raw: &Value, provider: &str) -> Result<Option<u64>, RouterError> {
    let details = &raw["output_tokens_details"];
    if details.is_null() {
        return Ok(None);
    }
    let invalid = || {
        unsupported(
            "$.usage.output_tokens_details",
            "invalid Messages reasoning token count",
        )
    };
    let details = details.as_object().ok_or_else(invalid)?;
    let facts = Catalogue::bundled()
        .map_err(|_| unsupported("$.usage", "catalogue unavailable"))?
        .facts();
    let field = facts["anthropic"]["streamReasoningTokenFields"][provider].as_str();
    if field.is_some() && details.is_empty() {
        return Ok(None);
    }
    let standard = details.get("thinking_tokens");
    let alternate = field.and_then(|key| details.get(key));
    let count = alternate
        .or(standard)
        .and_then(wire_u64)
        .ok_or_else(invalid)?;
    if standard.is_some_and(|value| wire_u64(value) != Some(count))
        || wire_u64(&raw["output_tokens"]).is_some_and(|output| count > output)
    {
        return Err(invalid());
    }
    Ok(Some(count))
}

/// Stateful protocol decoder. Native ordering is retained until the validated terminal.
pub struct NativeStreamDecoder {
    search_handle: Option<SearchHandle>,
    search_stream: Option<crate::search_results::Stream>,
    /// Whether a Messages search stays with Claude's own call, result and citations.
    keeps_searches: bool,
    searches: Option<google_search::Searches>,
    google_replay: Option<Vec<GoogleReplayPart>>,
    policy: NativePolicy,
    public_model: String,
    id: String,
    sequence: u64,
    output: Vec<Value>,
    indices: std::collections::BTreeMap<String, usize>,
    chat_active: Option<String>,
    usage: Value,
    anthropic_usage: Option<tokedex_core::ir::ProviderUsageAccumulator>,
    terminal: bool,
    started: bool,
    done: bool,
    finish_reason: String,
    assistant_id: String,
    provider_response_id: Option<String>,
    observed_model: Option<String>,
    created: u64,
    extensions: Option<Value>,
    native_reason: Option<String>,
    native_details: Option<Value>,
    terminal_response: Option<Value>,
    document_tools: xai_tools::DocumentToolStream,
    xai_ids: std::collections::BTreeMap<usize, String>,
    xai_counts: std::collections::BTreeMap<String, u32>,
    /// Where a Responses stream sent an item that is no part of an assistant message.
    result_indexes: std::collections::BTreeSet<u64>,
    request: Value,
    string_functions: bool,
    custom_call_ids: std::collections::BTreeSet<String>,
    google_call_ids: std::collections::BTreeSet<String>,
    public_sequence: u64,
    flat_chat: bool,
    responses_function_calls:
        std::collections::BTreeMap<(String, u64), ResponsesFunctionCallCarrier>,
    /// The host's assistant content may be text and thinking chunk lists.
    thinking_chunks: bool,
    /// A call's arguments may arrive as the object itself.
    object_arguments: bool,
    /// The open chunk lane run, as (reasoning, item key), and how many runs have opened.
    chunk_run: Option<(bool, String)>,
    chunk_runs: usize,
    /// Output indices of reasoning whose latest thinking chunk was left open.
    open_reasoning: std::collections::BTreeSet<usize>,
    /// Whether each call's arguments have arrived as string fragments or one object.
    argument_shapes: std::collections::BTreeMap<String, bool>,
    /// The item key each Chat tool call index now feeds, once a new call id reused the index.
    call_keys: std::collections::BTreeMap<String, String>,
    /// A chunk list and a refusal are refused together, in one delta or in separate ones.
    chunk_list_seen: bool,
    refusal_seen: bool,
    /// Output indices whose item has already ended (a Messages block ends at its own stop).
    finished: std::collections::BTreeSet<usize>,
    /// The input JSON of a tool Claude runs itself, by output index, until its block stops.
    held_input: std::collections::BTreeMap<usize, String>,
    /// The output index of the tool call a Messages turn ended without finishing.
    interrupted: Option<usize>,
    /// A Chat stream's `created` is its first choice chunk's, as every later chunk repeats or advances it.
    created_fixed: bool,
    /// Bedrock Converse streams through its own decoder, one `{eventType: payload}` packet apiece.
    converse: Option<crate::bedrock_converse::ConverseStream>,
    /// Cohere's named events decode through its own codec.
    cohere: Option<crate::cohere::CohereStream>,
    unknown: UnknownMembers,
    /// Events nobody has named that came before the answer opened.
    early: Vec<(String, Value)>,
    /// Whether Messages said what the whole turn used, not only what it had used at the start.
    usage_is_final: bool,
    /// Whether Messages has counted the input. It can when the stream starts, or later.
    input_counted: bool,
}

impl NativeStreamDecoder {
    pub fn new(policy: NativePolicy, public_model: String) -> Self {
        let thinking_chunks = policy.chat_wire("thinkingChunks") == true;
        let object_arguments = policy.chat_wire("objectCallArguments") == true;
        let converse = (policy.dialect == crate::bedrock_converse::BEDROCK_CONVERSE)
            .then(|| crate::bedrock_converse::ConverseStream::new(&public_model));
        let cohere = (policy.dialect == crate::cohere::COHERE)
            .then(|| crate::cohere::CohereStream::new(&public_model));
        Self {
            search_stream: None,
            keeps_searches: false,
            search_handle: None,
            searches: None,
            google_replay: None,
            policy,
            public_model,
            id: id("resp"),
            sequence: 0,
            output: Vec::new(),
            indices: std::collections::BTreeMap::new(),
            chat_active: None,
            usage: Value::Null,
            anthropic_usage: None,
            terminal: false,
            started: false,
            done: false,
            finish_reason: "stop".into(),
            assistant_id: id("msg"),
            provider_response_id: None,
            observed_model: None,
            created: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs(),
            extensions: None,
            native_reason: None,
            native_details: None,
            terminal_response: None,
            document_tools: Default::default(),
            xai_ids: Default::default(),
            xai_counts: Default::default(),
            result_indexes: Default::default(),
            request: Value::Null,
            string_functions: false,
            custom_call_ids: Default::default(),
            google_call_ids: Default::default(),
            public_sequence: 0,
            flat_chat: false,
            responses_function_calls: Default::default(),
            thinking_chunks,
            object_arguments,
            chunk_run: None,
            chunk_runs: 0,
            open_reasoning: Default::default(),
            argument_shapes: Default::default(),
            call_keys: Default::default(),
            chunk_list_seen: false,
            refusal_seen: false,
            finished: Default::default(),
            held_input: Default::default(),
            interrupted: None,
            created_fixed: false,
            converse,
            cohere,
            unknown: UnknownMembers::default(),
            early: Vec::new(),
            usage_is_final: false,
            input_counted: false,
        }
    }

    /// An event nobody has named, once the answer that a client reads first has opened.
    fn unknown_event(&mut self, kind: &str, raw: &Value) -> Result<Vec<Value>, RouterError> {
        if carries_content(&self.policy.dialect, kind) {
            return Err(unsupported(
                "$.type",
                &format!("provider content event {kind:?}"),
            ));
        }
        if !self.started {
            self.early.push((kind.into(), raw.clone()));
            return Ok(Vec::new());
        }
        let dialect = self.policy.dialect.clone();
        Ok(vec![self.event(
            "opaque",
            json!({"dialect":dialect,"nativeType":kind,"data":raw}),
        )])
    }

    /// Chunk text and reasoning in one lane continue its run; switching lanes opens a new item.
    fn chunk_text(&mut self, reasoning: bool, text: &str, events: &mut Vec<Value>) {
        let key = match &self.chunk_run {
            Some((lane, key)) if *lane == reasoning => key.clone(),
            _ => {
                self.chunk_runs += 1;
                let key = format!("chunk-run:{}", self.chunk_runs);
                self.chunk_run = Some((reasoning, key.clone()));
                key
            }
        };
        self.text(key, text, reasoning, events);
    }

    /// An object is a call's whole arguments, so it can neither follow nor precede fragments.
    fn streamed_arguments(
        &mut self,
        key: &str,
        value: Option<&Value>,
    ) -> Result<Option<String>, RouterError> {
        let path = "$.choices[].delta.tool_calls[].function.arguments";
        let arguments = object_call_arguments(value, path)?;
        let Some(value) = value.filter(|value| *value != "") else {
            return Ok(arguments);
        };
        let object = value.is_object();
        if let Some(seen) = self.argument_shapes.get(key)
            && (*seen || object)
        {
            return Err(malformed(format!(
                "{path}: object arguments must carry the whole call in one delta"
            )));
        }
        self.argument_shapes.insert(key.to_owned(), object);
        Ok(arguments)
    }

    fn response(&self, status: &str) -> Value {
        if let Some(response) = &self.terminal_response {
            return response.clone();
        }
        let mut response = json!({"id":self.id,"object":"response","provider":self.policy.provider,"model":self.observed_model.as_deref().unwrap_or(&self.public_model),"createdAt":self.created,"status":status,"output":self.output});
        if let Some(native) = &self.provider_response_id {
            response["providerResponseId"] = json!(native);
        }
        if !self.usage.is_null()
            && (status != "in_progress" || self.policy.dialect == "anthropic.messages")
        {
            response["usage"] = self.usage.clone();
        }
        if status != "in_progress" {
            response["completedAt"] = json!(
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs()
            );
            response["termination"] = json!({"reason":self.finish_reason});
            if let Some(reason) = &self.native_reason {
                response["termination"]["nativeReason"] = json!(reason);
            }
            if let Some(details) = &self.native_details {
                response["termination"]["details"] = details.clone();
            }
            if let Some(extensions) = &self.extensions {
                response["extensions"] = extensions.clone();
            }
            self.unknown.extend(&mut response);
        }
        if status == "in_progress"
            && let Some(extensions) = &self.extensions
            && extensions["anthropic.messages"].get("usage").is_some()
        {
            response["extensions"] = extensions.clone();
        }
        response
    }

    fn event(&mut self, kind: &str, fields: Value) -> Value {
        let mut fields = fields;
        fields["type"] = json!(kind);
        fields["sequenceNumber"] = json!(self.sequence);
        fields["responseId"] = json!(self.id);
        self.sequence += 1;
        fields
    }

    fn update_anthropic_usage(&mut self, raw: &Value, stage: &str) -> Result<(), RouterError> {
        crate::public_wire::validate_messages_fallback_usage(raw)?;
        if !raw.is_null() && !raw.is_object() {
            return Err(unsupported("$.usage", "usage must be an object"));
        }
        let selected: serde_json::Map<String, Value> = raw
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(key, _)| matches!(key.as_str(), "iterations" | "fallback_credit"))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        let extensions = self
            .extensions
            .get_or_insert_with(|| json!({"anthropic.messages":{}}));
        if !selected.is_empty() || extensions["anthropic.messages"].get("usage").is_some() {
            if extensions["anthropic.messages"].get("usage").is_none() {
                extensions["anthropic.messages"]["usage"] =
                    json!({"effective":{},"message_start":{}});
            }
            extensions["anthropic.messages"]["usage"][stage] = json!(selected);
            for (key, value) in &selected {
                if stage == "message_start" || !value.is_null() {
                    extensions["anthropic.messages"]["usage"]["effective"][key] = value.clone();
                }
            }
        }
        let read = |value: &Value| {
            if value.is_null() {
                Ok(None)
            } else {
                wire_u64(value).map(Some).ok_or_else(|| {
                    unsupported("$.usage", "token counters must be nonnegative integers")
                })
            }
        };
        let snapshot = tokedex_core::ir::RawProviderUsageSnapshot {
            input_tokens: read(&raw["input_tokens"])?,
            output_tokens: read(&raw["output_tokens"])?,
            cached_tokens: read(&raw["cache_read_input_tokens"])?,
            cache_write_tokens: read(&raw["cache_creation_input_tokens"])?,
            reasoning_tokens: messages_stream_reasoning(raw, &self.policy.provider)?,
            ..Default::default()
        };
        if [
            snapshot.input_tokens,
            snapshot.output_tokens,
            snapshot.cached_tokens,
            snapshot.cache_write_tokens,
            snapshot.reasoning_tokens,
        ]
        .iter()
        .all(Option::is_none)
        {
            return Ok(());
        }
        if self.anthropic_usage.is_none() {
            let catalogue = Catalogue::bundled()
                .map_err(|_| unsupported("$.usage", "catalogue unavailable"))?;
            self.anthropic_usage = Some(tokedex_core::ir::ProviderUsageAccumulator::new(
                catalogue.facts()["protocolProfiles"]["anthropic.messages"].clone(),
            ));
        }
        self.input_counted |= snapshot.input_tokens.is_some();
        let usage = self
            .anthropic_usage
            .as_mut()
            .expect("usage accumulator")
            .apply(snapshot)?;
        if self.input_counted {
            self.usage =
                serde_json::to_value(usage).map_err(|_| unsupported("$.usage", "invalid usage"))?;
        }
        Ok(())
    }

    fn add_anthropic_citation(
        &mut self,
        key: &str,
        citation: &Value,
        events: &mut Vec<Value>,
    ) -> Result<(), RouterError> {
        let index = *self
            .indices
            .get(key)
            .ok_or_else(|| unsupported("$.index", "unknown citation item"))?;
        let content_index = self.output[index]["content"]
            .as_array()
            .and_then(|parts| parts.len().checked_sub(1))
            .ok_or_else(|| unsupported("$.delta", "missing citation part"))?;
        let annotation = if self.search_stream.is_some()
            && !self.keeps_searches
            && citation["type"] == "web_search_result_location"
        {
            crate::search_results::message_annotation(
                citation,
                &self.output[index]["content"][content_index]["text"],
            )?
        } else {
            anthropic_annotation(citation)
        };
        let annotations = self.output[index]["content"][content_index]["annotations"]
            .as_array_mut()
            .ok_or_else(|| unsupported("$.delta", "citation does not address output text"))?;
        let annotation_index = annotations.len();
        annotations.push(annotation.clone());
        events.push(self.event(
            "response.output_text.annotation.added",
            json!({
                "itemId":self.output[index]["id"],"outputIndex":index,"contentIndex":content_index,
                "annotationIndex":annotation_index,"annotation":annotation,
            }),
        ));
        Ok(())
    }

    fn close_chat_content(&mut self, events: &mut Vec<Value>) {
        if let Some(key) = self.chat_active.take() {
            let index = self.indices.remove(&key).expect("active Chat item");
            self.finish_item(index, events);
        }
    }

    fn add(&mut self, key: String, mut item: Value, events: &mut Vec<Value>) -> usize {
        if self.policy.dialect == "openai.chat-completions"
            && item["type"] != "function_call"
            && self.chat_active.as_ref() != Some(&key)
        {
            self.close_chat_content(events);
            self.chat_active = Some(key.clone());
        }
        if let Some(index) = self.indices.get(&key) {
            return *index;
        }
        // Grounded items finish only when candidate-wide sources arrive.
        if self.google_replay.is_some()
            && self.searches.is_none()
            && let Some(previous) = self.output.len().checked_sub(1)
        {
            self.finish_item(previous, events);
        }
        normalize_item(&mut item, &self.assistant_id);
        let index = self.output.len();
        if self.policy.dialect != "openai.responses" && item["type"] != "opaque" {
            item["idSource"] = json!("router");
        }
        self.output.push(item.clone());
        self.indices.insert(key, index);
        events.push(self.event(
            "response.output_item.added",
            json!({"outputIndex":index,"item":item}),
        ));
        index
    }

    fn text(&mut self, key: String, text: &str, reasoning: bool, events: &mut Vec<Value>) {
        self.text_delta(key, text, reasoning, false, events);
    }

    /// Append text to an item, opening it first. A Messages `text_delta` or
    /// `thinking_delta` is a delta event even when empty (`keep_empty`).
    fn text_delta(
        &mut self,
        key: String,
        text: &str,
        reasoning: bool,
        keep_empty: bool,
        events: &mut Vec<Value>,
    ) {
        let kind = if reasoning { "reasoning" } else { "message" };
        let mut item = if reasoning {
            json!({"type":"reasoning","id":create_canonical_id("reasoning"),"content":[{"type":"reasoning_text","text":""}],"summary":[]})
        } else {
            json!({"type":"message","id":id("msg"),"role":"assistant","status":"in_progress","content":[{"type":"output_text","text":"","annotations":[]}]})
        };
        if reasoning
            && (self.google_replay.is_some()
                || matches!(
                    self.policy.dialect.as_str(),
                    "openai.chat-completions" | "anthropic.messages"
                ))
        {
            item["status"] = json!("in_progress");
        }
        normalize_item(&mut item, &self.assistant_id);
        let is_new = !self.indices.contains_key(&key);
        // Messages splits a grounded answer across text blocks. Keep the
        // output item open and start a new part with its own citation offsets.
        let continued = self
            .search_stream
            .as_ref()
            .and_then(|s| s.answer)
            .filter(|_| is_new && !reasoning);
        let index = if let Some(index) = continued {
            self.indices.insert(key, index);
            self.output[index]["content"]
                .as_array_mut()
                .expect("answer parts")
                .push(item["content"][0].clone());
            index
        } else {
            self.add(key, item, events)
        };
        let content_index = self.output[index]["content"]
            .as_array()
            .map_or(0, |parts| parts.len().saturating_sub(1));
        if is_new {
            events.push(self.event("response.content_part.added",json!({"itemId":self.output[index]["id"],"outputIndex":index,"contentIndex":content_index,"part":self.output[index]["content"][content_index]})));
        }
        if self.output[index]["type"] != kind {
            return;
        }
        let previous = self.output[index]["content"][content_index]["text"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        self.output[index]["content"][content_index]["text"] = json!(previous + text);
        if keep_empty || !text.is_empty() {
            events.push(self.event(if reasoning {"response.reasoning_text.delta"} else {"response.output_text.delta"},json!({"itemId":self.output[index]["id"],"outputIndex":index,"contentIndex":content_index,"delta":text})));
        }
    }

    pub fn with_request(mut self, request: &Value) -> Self {
        self.request = request.clone();
        self
    }

    /// Stamp the same protected ID on item start, completion and the terminal reply.
    pub fn with_search_handle(mut self, handle: Option<SearchHandle>) -> Self {
        self.search_handle = handle;
        self
    }

    /// Read a Messages search with what Claude needs back on the next turn.
    fn keeping_messages_searches(mut self) -> Self {
        if self.policy.dialect == "anthropic.messages" {
            self.keeps_searches = true;
            self.search_stream = Some(Default::default());
        }
        self
    }

    pub fn with_admitted_request(
        mut self,
        request: &Value,
        decision: &tokedex_core::ir::FidelityDecision,
    ) -> Self {
        if google_search::translated(&self.policy, decision) {
            self.searches = Some(google_search::Searches::default());
        }
        if google_search::search_admitted(decision)
            && matches!(
                self.policy.dialect.as_str(),
                "openai.chat-completions" | "anthropic.messages"
            )
        {
            self.search_stream = Some(Default::default());
        }
        self.string_functions = uses_string_functions(decision);
        self.with_request(request)
    }

    /// Use public Gemini stream item boundaries while retaining the complete provider turn.
    pub fn for_google_serving(mut self, serving: bool) -> Self {
        if serving && self.policy.dialect == "google.generate-content" {
            self.google_replay = Some(Vec::new());
        }
        self
    }

    fn restore_google_history(&self, response: &mut Value) {
        let Some(parts) = &self.google_replay else {
            return;
        };
        if parts.len() == self.output.len() {
            return;
        }
        let mut previous = None;
        let mut output = Vec::with_capacity(parts.len());
        for part in parts {
            let item = match part {
                GoogleReplayPart::Item(index) => self.output[*index].clone(),
                GoogleReplayPart::Closing(signature) => json!({
                    "id": id("msg"), "idSource": "router", "type": "message", "role": "assistant",
                    "status": "completed", "assistantMessageId": self.assistant_id,
                    "content": [{
                        "type": "output_text", "text": "", "annotations": [],
                        "providerState": [{"type": "google.thought_signature", "encoding": "base64", "signature": signature}]
                    }]
                }),
                GoogleReplayPart::Text {
                    index,
                    bytes,
                    signed,
                } => {
                    let mut item = self.output[*index].clone();
                    let text = self.output[*index]["content"][0]["text"]
                        .as_str()
                        .expect("Google text item");
                    item["content"][0]["text"] = json!(&text[bytes.clone()]);
                    if !signed {
                        item["content"][0]
                            .as_object_mut()
                            .expect("text part")
                            .remove("providerState");
                    }
                    if previous == Some(index) {
                        item["id"] = json!(id(if item["type"] == "reasoning" {
                            "rs"
                        } else {
                            "msg"
                        }));
                    }
                    previous = Some(index);
                    item
                }
            };
            output.push(item);
        }
        response["output"] = Value::Array(output);
    }

    fn responses_function_call(
        &self,
        item_id: &str,
        output_index: u64,
    ) -> Result<ResponsesFunctionCallCarrier, RouterError> {
        self.responses_function_calls
            .get(&(item_id.to_owned(), output_index))
            .cloned()
            .ok_or_else(|| {
                if self
                    .responses_function_calls
                    .keys()
                    .any(|(id, _)| id == item_id)
                {
                    unsupported("$.output_index", "does not match the active function call")
                } else if self
                    .responses_function_calls
                    .keys()
                    .any(|(_, index)| *index == output_index)
                {
                    unsupported("$.item_id", "does not match the active function call")
                } else {
                    unsupported("$.item_id", "no active function call was observed")
                }
            })
    }

    fn restore_responses_function_identity(
        &mut self,
        raw: &Value,
        event: &mut Value,
    ) -> Result<(), RouterError> {
        let kind = raw["type"].as_str().unwrap_or("");
        let argument_event = matches!(
            kind,
            "response.function_call_arguments.delta" | "response.function_call_arguments.done"
        );
        let item_event = matches!(
            kind,
            "response.output_item.added" | "response.output_item.done"
        ) && event["item"]["type"] == "function_call";
        if !argument_event && !item_event {
            return Ok(());
        }
        let output_index = raw["output_index"]
            .as_u64()
            .ok_or_else(|| unsupported("$.output_index", "expected a nonnegative integer"))?;
        if item_event {
            let item = &event["item"];
            let item_id = item["id"]
                .as_str()
                .ok_or_else(|| unsupported("$.item.id", "expected a function item ID"))?;
            let call_id = item["callId"]
                .as_str()
                .ok_or_else(|| unsupported("$.item.call_id", "expected a function call ID"))?;
            let name = item["name"]
                .as_str()
                .ok_or_else(|| unsupported("$.item.name", "expected a function name"))?;
            if kind == "response.output_item.added" {
                if self
                    .responses_function_calls
                    .keys()
                    .any(|(id, index)| id == item_id || *index == output_index)
                {
                    return Err(unsupported("$.item", "duplicate active function call"));
                }
                self.responses_function_calls.insert(
                    (item_id.to_owned(), output_index),
                    ResponsesFunctionCallCarrier {
                        call_id: call_id.to_owned(),
                        name: name.to_owned(),
                    },
                );
            } else {
                let carrier = self.responses_function_call(item_id, output_index)?;
                if carrier.call_id != call_id {
                    return Err(unsupported(
                        "$.item.call_id",
                        "does not match the active function call",
                    ));
                }
                if carrier.name != name {
                    return Err(unsupported(
                        "$.item.name",
                        "does not match the active function call",
                    ));
                }
                self.responses_function_calls
                    .remove(&(item_id.to_owned(), output_index));
            }
        } else {
            let item_id = raw["item_id"]
                .as_str()
                .ok_or_else(|| unsupported("$.item_id", "expected a function item ID"))?;
            let carrier = self.responses_function_call(item_id, output_index)?;
            for (field, expected) in [("call_id", &carrier.call_id), ("name", &carrier.name)] {
                if let Some(value) = raw.get(field)
                    && value.as_str() != Some(expected.as_str())
                {
                    return Err(unsupported(
                        &format!("$.{field}"),
                        "does not match the active function call",
                    ));
                }
            }
            let fields = event.as_object_mut().expect("canonical event");
            fields.remove("callId");
            if kind == "response.function_call_arguments.done" {
                fields.insert("name".into(), json!(carrier.name));
            } else {
                fields.remove("name");
            }
        }
        Ok(())
    }
    pub fn push(&mut self, raw: &Value) -> Result<Vec<Value>, RouterError> {
        let events = if let Some(converse) = &mut self.converse {
            let packet = raw
                .as_object()
                .filter(|packet| packet.len() == 1)
                .ok_or_else(|| malformed("$: expected one Converse event".into()))?;
            let (kind, payload) = packet.iter().next().expect("one event");
            converse.decode(kind, payload)?
        } else if let Some(cohere) = &mut self.cohere {
            cohere.push(raw)?
        } else {
            self.push_native(raw)?
        };
        self.project_custom_events(events)
    }

    fn project_custom_events(&mut self, events: Vec<Value>) -> Result<Vec<Value>, RouterError> {
        if !self.string_functions
            && self.policy.provider != "xai"
            && self.policy.dialect != "google.generate-content"
        {
            return Ok(events);
        }
        let names = custom_names(&self.request);
        if names.is_empty() {
            return Ok(events);
        }
        let mut projected = Vec::new();
        for mut event in events {
            let kind = event["type"].as_str().unwrap_or("").to_owned();
            if kind == "response.output_item.added" && is_custom_carrier(&event["item"], &names) {
                self.custom_call_ids
                    .insert(event["item"]["id"].as_str().unwrap_or("").to_owned());
                custom_call(&mut event["item"], true)?;
            } else if self
                .custom_call_ids
                .contains(event["itemId"].as_str().unwrap_or(""))
                && kind == "response.function_call_arguments.delta"
            {
                continue;
            } else if self
                .custom_call_ids
                .contains(event["itemId"].as_str().unwrap_or(""))
                && kind == "response.function_call_arguments.done"
            {
                let input = custom_input(event["value"].as_str().unwrap_or(""))?;
                event.as_object_mut().expect("event").remove("name");
                event.as_object_mut().expect("event").remove("value");
                if !input.is_empty() {
                    let mut delta = event.clone();
                    delta["type"] = json!("response.custom_tool_call_input.delta");
                    delta["delta"] = json!(input);
                    projected.push(delta);
                }
                event["type"] = json!("response.custom_tool_call_input.done");
                event["value"] = json!(input);
            } else {
                project_response(
                    &mut event,
                    &self.policy.provider,
                    &self.policy.dialect,
                    &self.request,
                    self.string_functions,
                )?;
            }
            projected.push(event);
        }
        for event in &mut projected {
            event["sequenceNumber"] = json!(self.public_sequence);
            self.public_sequence += 1;
        }
        Ok(projected)
    }
    fn push_native(&mut self, raw: &Value) -> Result<Vec<Value>, RouterError> {
        if self.policy.dialect == "anthropic.messages" && self.terminal_response.is_some() {
            return Err(unsupported("$.stream", "event after terminal error"));
        }
        let unnamed = match self.policy.dialect.as_str() {
            "openai.chat-completions" => unknown_chat_event(raw),
            "anthropic.messages" => raw["type"].as_str().filter(|kind| {
                !matches!(
                    *kind,
                    "message_start"
                        | "content_block_start"
                        | "content_block_delta"
                        | "content_block_stop"
                        | "message_delta"
                        | "message_stop"
                        | "ping"
                        | "error"
                )
            }),
            _ => None,
        };
        if let Some(kind) = unnamed {
            return self.unknown_event(kind, raw);
        }
        if raw.get("error").is_some_and(|value| !value.is_null()) {
            if self.policy.dialect == "anthropic.messages" && !self.flat_chat {
                let classification =
                    crate::shared::errors::native_stream_error(&self.policy.dialect, raw);
                if !matches!(
                    classification.subkind,
                    tokedex_core::errors::ProviderErrorSubkind::Authentication
                        | tokedex_core::errors::ProviderErrorSubkind::PermissionDenied
                ) {
                    if !raw["error"]["type"].is_string() || !raw["error"]["message"].is_string() {
                        return Err(unsupported("$.error", "malformed Messages error event"));
                    }
                    self.started = true;
                    self.terminal = true;
                    self.done = true;
                    self.terminal_response = Some(self.response("failed"));
                    let code = classification
                        .provider_type
                        .as_deref()
                        .unwrap_or("provider_error");
                    return Ok(vec![self.event(
                        "error",
                        json!({"error":{
                            "code":code, "message":"anthropic: provider response failed"
                        }}),
                    )]);
                }
            }
            return Err(stream_provider_error(&self.policy, raw));
        }
        let known;
        let raw = if self.policy.dialect == "google.generate-content" {
            known = known_google_metadata(raw)?;
            &*known
        } else {
            raw
        };
        let mut events = Vec::new();
        let envelope =
            if self.policy.dialect == "anthropic.messages" && raw["type"] == "message_start" {
                &raw["message"]
            } else {
                raw
            };
        if let Some(native) = envelope["id"]
            .as_str()
            .or_else(|| envelope["responseId"].as_str())
        {
            self.provider_response_id = Some(native.into());
        }
        // An empty model names nothing: Azure's leading prompt-filter chunk sends `model: ""`.
        if let Some(model) = envelope["modelVersion"]
            .as_str()
            .or_else(|| envelope["model"].as_str())
            .filter(|model| !model.is_empty())
        {
            self.observed_model = Some(model.into());
        }
        if !self.created_fixed
            && let Some(created) =
                wire_u64(&envelope["created"]).or_else(|| wire_u64(&envelope["created_at"]))
        {
            self.created = created;
        }
        // A Chat response is created by its first choice chunk; later chunks may advance the clock.
        if self.policy.dialect == "openai.chat-completions"
            && raw["choices"].as_array().is_some_and(|c| !c.is_empty())
        {
            self.created_fixed = true;
        }
        if self.policy.dialect == "anthropic.messages" {
            self.extensions
                .get_or_insert_with(|| json!({"anthropic.messages":{}}));
            if raw["type"] == "message_start" {
                self.update_anthropic_usage(&raw["message"]["usage"], "message_start")?;
            }
        }
        if self.policy.dialect == "google.generate-content" {
            let metadata = self
                .extensions
                .get_or_insert_with(|| json!({"google.gemini":{}}));
            for key in ["modelVersion", "modelStatus", "usageMetadata"] {
                if let Some(value) = raw
                    .get(key)
                    .filter(|v| key != "modelVersion" || v.is_string())
                {
                    metadata["google.gemini"][key] = value.clone();
                }
            }
        }
        if !self.started {
            self.started = true;
            if self.policy.dialect != "openai.responses" {
                events.push(self.event(
                    "response.created",
                    json!({"response":self.response("in_progress")}),
                ));
                for (kind, raw) in std::mem::take(&mut self.early) {
                    events.extend(self.unknown_event(&kind, &raw)?);
                }
            }
        }
        match self.policy.dialect.as_str() {
            "openai.responses" => {
                let moved;
                let raw = if self.policy.provider == "xai" {
                    let Some(event) = self.document_tools.accept(raw) else {
                        return Ok(events);
                    };
                    moved = event;
                    moved.as_ref()
                } else {
                    raw
                };
                let kind = raw["type"]
                    .as_str()
                    .ok_or_else(|| unsupported("$.type", "missing Responses stream event type"))?;
                let Some(members) = response_events().get(kind) else {
                    let family =
                        response_events()["response.hosted_tool.progress"]["family"]["enum"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_str)
                            .find(|family| kind.starts_with(&format!("response.{family}.")));
                    let event = if let Some(family) = family {
                        let item_id = raw["item_id"]
                            .as_str()
                            .filter(|id| !id.is_empty())
                            .ok_or_else(|| {
                                unsupported("$.item_id", "hosted tool progress requires an item ID")
                            })?;
                        self.event("response.hosted_tool.progress", json!({"itemId":item_id,"outputIndex":raw["output_index"].as_u64().unwrap_or(0),"family":family,"nativeEventType":kind,"status":&kind[format!("response.{family}.").len()..],"payload":raw}))
                    } else {
                        self.event(
                            "opaque",
                            json!({"dialect":"openai.responses","nativeType":kind,"data":raw}),
                        )
                    };
                    events.push(event);
                    return Ok(events);
                };
                self.unknown.note(
                    raw,
                    if raw["item_id"].is_string() {
                        &RESPONSES_DELTA
                    } else {
                        &RESPONSES
                    },
                );
                let mut event = read_event(raw, members);
                if event["part"]["type"] == "output_text" {
                    normalize_responses_part(&mut event["part"])?;
                }
                if let Some(logprobs) = event.get_mut("logprobs") {
                    *logprobs = camel(logprobs);
                }
                event["responseId"] = json!(self.id);
                event["sequenceNumber"] = json!(self.sequence);
                self.sequence += 1;
                if let Some(response) = raw.get("response") {
                    // The stream's own events have said what this response holds.
                    let mut ignored = UnknownMembers::default();
                    let mut response = decode_noting(
                        response,
                        &self.policy,
                        &self.public_model,
                        SearchReading::Unread,
                        &mut ignored,
                    )?;
                    response["id"] = json!(self.id);
                    let mut results = 0;
                    for (index, item) in response["output"]
                        .as_array_mut()
                        .into_iter()
                        .flatten()
                        .enumerate()
                    {
                        if self.policy.provider == "xai" && item["type"] == "reasoning" {
                            // The terminal response is filtered and segmented already.
                            if let Some(marked) = self.xai_ids.get(&index) {
                                item["id"] = json!(marked);
                            }
                        }
                        if item.get("assistantMessageId").is_some() {
                            item["assistantMessageId"] =
                                json!(assistant_message_after(&self.assistant_id, results));
                        } else {
                            results += 1;
                        }
                    }
                    if matches!(kind, "response.completed" | "response.incomplete") {
                        self.unknown.extend(&mut response);
                    }
                    self.output = response["output"].as_array().cloned().unwrap_or_default();
                    self.usage = response["usage"].clone();
                    event["response"] = response;
                }
                if let Some(item) = raw.get("item") {
                    let mut item = decode_responses_item(
                        item,
                        &self.policy.provider,
                        kind == "response.output_item.added",
                    )?;
                    if self.policy.provider == "xai" {
                        xai_segment(
                            &mut item,
                            raw["output_index"].as_u64().unwrap_or(0) as usize,
                            &mut self.xai_ids,
                            &mut self.xai_counts,
                        );
                    }
                    let index = raw["output_index"].as_u64().unwrap_or(0);
                    let results = self.result_indexes.range(..index).count();
                    normalize_item(
                        &mut item,
                        &assistant_message_after(&self.assistant_id, results),
                    );
                    if item.get("assistantMessageId").is_none() {
                        self.result_indexes.insert(index);
                    }
                    event["item"] = item;
                }
                self.restore_responses_function_identity(raw, &mut event)?;
                if self.policy.provider == "xai"
                    && event.get("itemId").is_some()
                    && let Some(marked) = self
                        .xai_ids
                        .get(&(raw["output_index"].as_u64().unwrap_or(0) as usize))
                {
                    event["itemId"] = json!(marked);
                }
                if kind.starts_with("response.reasoning_summary_text.")
                    && event.get("contentIndex").is_none()
                {
                    event["contentIndex"] = event.get("summaryIndex").cloned().unwrap_or(json!(0));
                }
                event["responseId"] = json!(self.id);
                if matches!(
                    kind,
                    "response.completed" | "response.incomplete" | "response.failed"
                ) {
                    self.terminal = true;
                    self.done = true;
                    self.terminal_response = Some(event["response"].clone());
                    self.responses_function_calls.clear();
                }
                if kind == "error" {
                    return Err(stream_provider_error(&self.policy, raw));
                }
                events.push(event);
            }
            "openai.chat-completions" => {
                self.unknown.note(raw, answer_places(&self.policy));
                if let Some(usage) = raw.get("usage").filter(|v| !v.is_null()) {
                    self.usage = usage_of(usage, "openai.chat-completions", &self.policy.provider)?;
                    record_search_usage(raw, &self.policy, &mut self.extensions);
                }
                for choice in raw["choices"].as_array().into_iter().flatten() {
                    if choice["index"].as_u64().unwrap_or(0) != 0 {
                        return Err(unsupported("$.choices", "multiple stream candidates"));
                    }
                    let resuming = self
                        .search_stream
                        .as_ref()
                        .is_some_and(|search| search.awaiting());
                    if resuming {
                        self.finish_search_round(&mut events)?;
                        self.usage = Value::Null;
                        self.close_chat_content(&mut events);
                    }
                    let mut translated;
                    let delta = if let Some(search) = &mut self.search_stream {
                        translated = choice["delta"].clone();
                        let calls = search.observe(
                            &translated,
                            self.policy.chat_wire("webSearchTool") == "orchestrated",
                            &choice["finish_reason"],
                        )?;
                        if resuming {
                            // Reserve each output position before the next assistant round.
                            // Its status is settled from this round's evidence only.
                            for item in search.opening()? {
                                let slot =
                                    self.add(format!("search:{}", item["id"]), item, &mut events);
                                self.chat_active = None;
                                self.search_stream.as_mut().unwrap().slots.push(slot);
                            }
                        }
                        translated["tool_calls"] = json!(calls);
                        &translated
                    } else {
                        &choice["delta"]
                    };
                    if self.thinking_chunks {
                        // Mistral streams thinking as chunk lists, often marked closed mid-thought
                        // or with no closed key, and may send the answer in the same list or as
                        // strings.
                        // Each fragment, and whether a thinking chunk left its reasoning open.
                        let mut fragments = Vec::new();
                        if let Some(text) = chat_reasoning(
                            delta,
                            "$.choices[].delta",
                            self.policy.exact_reasoning_aliases,
                        )? {
                            fragments.push((true, text.to_owned(), None));
                        }
                        if delta["content"].is_array() {
                            refuse_chunk_logprobs(&choice["logprobs"], "$.choices[].logprobs")?;
                            self.chunk_list_seen = true;
                        }
                        self.refusal_seen |= !delta["refusal"].is_null();
                        if self.chunk_list_seen && self.refusal_seen {
                            return Err(malformed(
                                "$.choices[].delta.refusal: Mistral content chunks carry no \
                                 refusal"
                                    .into(),
                            ));
                        }
                        // Only closed: false keeps the reasoning open, until a later thinking chunk closes it.
                        if let Some(chunks) = delta["content"].as_array() {
                            fragments.extend(
                                chunk_lanes(chunks, "$.choices[].delta.content")?
                                    .into_iter()
                                    .map(|(reasoning, text, open)| {
                                        (reasoning, text, reasoning.then_some(open))
                                    }),
                            );
                        } else if let Some(text) = delta["content"].as_str() {
                            fragments.push((false, text.to_owned(), None));
                        }
                        for (reasoning, text, open) in fragments {
                            if !text.is_empty() {
                                self.chunk_text(reasoning, &text, &mut events);
                            }
                            if let (Some(open), Some((true, key))) = (open, &self.chunk_run)
                                && let Some(index) = self.indices.get(key).copied()
                            {
                                if open {
                                    self.open_reasoning.insert(index);
                                } else {
                                    self.open_reasoning.remove(&index);
                                }
                            }
                        }
                    } else {
                        if let Some(reasoning) = chat_reasoning(
                            delta,
                            "$.choices[].delta",
                            self.policy.exact_reasoning_aliases,
                        )?
                        .filter(|s| !s.is_empty())
                        {
                            self.text("reasoning".into(), reasoning, true, &mut events);
                        }
                        if let Some(text) = delta["content"].as_str().filter(|s| !s.is_empty()) {
                            self.text("message".into(), text, false, &mut events);
                        }
                    }
                    if let Some(refusal) = delta["refusal"].as_str().filter(|s| !s.is_empty()) {
                        let key = "refusal".to_owned();
                        let is_new = !self.indices.contains_key(&key);
                        let index = self.add(key, json!({"type":"message","id":id("msg"),"role":"assistant","status":"in_progress","content":[{"type":"refusal","refusal":""}]}), &mut events);
                        if is_new {
                            events.push(self.event("response.content_part.added", json!({"itemId":self.output[index]["id"],"outputIndex":index,"contentIndex":0,"part":self.output[index]["content"][0]})));
                        }
                        let previous = self.output[index]["content"][0]["refusal"]
                            .as_str()
                            .unwrap_or("");
                        self.output[index]["content"][0]["refusal"] =
                            json!(previous.to_owned() + refusal);
                        events.push(self.event("response.refusal.delta", json!({"itemId":self.output[index]["id"],"outputIndex":index,"contentIndex":0,"delta":refusal})));
                    }
                    if let Some(logprobs) = choice.get("logprobs").filter(|value| value.is_object())
                    {
                        for event in &mut events {
                            if event["type"] == "response.output_text.delta" {
                                event["extensions"] = json!({"openai.chat":{"logprobs":logprobs}});
                            }
                        }
                    }
                    // Some hosts send an empty call list beside each text delta.
                    if delta["tool_calls"]
                        .as_array()
                        .is_some_and(|calls| !calls.is_empty())
                    {
                        self.close_chat_content(&mut events);
                        self.chunk_run = None;
                    }
                    for call in delta["tool_calls"].as_array().into_iter().flatten() {
                        let wire = call["index"].to_string();
                        // A continuation delta may send an empty or null id or name;
                        // neither replaces the value already accumulated.
                        let call_id = call["id"].as_str().filter(|id| !id.is_empty());
                        let mut key = self
                            .call_keys
                            .get(&wire)
                            .cloned()
                            .unwrap_or_else(|| format!("call:{wire}"));
                        // Some hosts send each whole call at index 0: a named delta with a new id starts a new call.
                        let named = call
                            .pointer("/function/name")
                            .and_then(Value::as_str)
                            .is_some_and(|name| !name.is_empty());
                        if let (true, Some(call_id), Some(&existing)) =
                            (named, call_id, self.indices.get(&key))
                            && self.output[existing]["callId"]
                                .as_str()
                                .is_some_and(|id| id != call_id)
                        {
                            key = format!("call:{wire}:{}", self.output.len());
                            self.call_keys.insert(wire.clone(), key.clone());
                        }
                        // vLLM can number a call's last fragment one too high: with neither id
                        // nor name it continues the latest call.
                        if !named && call_id.is_none() && !self.indices.contains_key(&key) {
                            let latest = self
                                .indices
                                .iter()
                                .filter(|(key, _)| key.starts_with("call:"))
                                .max_by_key(|(_, index)| **index)
                                .map(|(key, _)| key.clone());
                            if let Some(latest) = latest {
                                key = latest;
                                self.call_keys.insert(wire, key.clone());
                            }
                        }
                        let index=self.add(key.clone(),json!({"type":"function_call","id":id("fc"),"status":"in_progress","callId":call_id,"name":call["function"]["name"],"arguments":""}),&mut events);
                        if let Some(call_id) = call_id {
                            self.output[index]["callId"] = json!(call_id);
                        }
                        if let Some(name) = call
                            .pointer("/function/name")
                            .and_then(Value::as_str)
                            .filter(|name| !name.is_empty())
                        {
                            // The public item has already opened as either a custom
                            // or an ordinary call. A later delta cannot switch it.
                            if self.string_functions && self.output[index]["name"] != name {
                                let names = custom_names(&self.request);
                                if names.contains(name)
                                    || names
                                        .contains(self.output[index]["name"].as_str().unwrap_or(""))
                                {
                                    return Err(unsupported(
                                        "$.choices[].delta.tool_calls[].function.name",
                                        "a delta renames a custom tool call",
                                    ));
                                }
                            }
                            self.output[index]["name"] = json!(name);
                        }
                        let fragment = if self.object_arguments {
                            self.streamed_arguments(&key, call.pointer("/function/arguments"))?
                        } else {
                            call.pointer("/function/arguments")
                                .and_then(Value::as_str)
                                .map(str::to_owned)
                        };
                        // An empty fragment adds nothing, so it is no delta event.
                        if let Some(fragment) = fragment.as_deref().filter(|f| !f.is_empty()) {
                            let previous = self.output[index]["arguments"]
                                .as_str()
                                .unwrap_or("")
                                .to_owned();
                            self.output[index]["arguments"] = json!(previous + fragment);
                            events.push(self.event("response.function_call_arguments.delta",json!({"itemId":self.output[index]["id"],"outputIndex":index,"delta":fragment})));
                        }
                    }
                    if self.search_stream.as_ref().is_some_and(|s| s.awaiting()) {
                        continue;
                    }
                    // Some hosts send an empty string for no reason.
                    if let Some(reason) = choice["finish_reason"]
                        .as_str()
                        .filter(|reason| !reason.is_empty())
                    {
                        self.native_reason = Some(reason.into());
                        self.terminal = true;
                        self.finish_reason = match (
                            self.policy.chat_wire("nativeFinishReasons")[reason].as_str(),
                            reason,
                        ) {
                            (Some("length"), _) => "length",
                            (Some("error"), _) => "error",
                            (_, "length") => "length",
                            (_, "tool_calls" | "function_call") => "tool_calls",
                            (_, "content_filter") => "content_filter",
                            (_, "stop")
                                if self
                                    .output
                                    .iter()
                                    .any(|item| item["type"] == "function_call") =>
                            {
                                "tool_calls"
                            }
                            (_, "stop") => "stop",
                            _ => "unknown",
                        }
                        .into();
                    }
                }
            }
            "anthropic.messages" => match raw["type"].as_str().unwrap_or("") {
                "content_block_start" | "content_block_delta" | "content_block_stop"
                    if self.interrupted.is_some() =>
                {
                    return Err(unsupported("$.type", "content after the turn ended"));
                }
                "message_start" => {}
                "content_block_start" => {
                    self.unknown.note(raw, &MESSAGES);
                    let key = format!("block:{}", raw["index"]);
                    let block = &raw["content_block"];
                    if block["type"] != "text"
                        && let Some(index) =
                            self.search_stream.as_mut().and_then(|s| s.answer.take())
                    {
                        self.finish_item(index, &mut events);
                    }
                    match block["type"].as_str().unwrap_or("") {
                        "server_tool_use"
                            if self.search_stream.is_some() && block["name"] == "web_search" =>
                        {
                            let state = self.search_stream.as_mut().unwrap();
                            if state
                                .pending
                                .insert(key, (block.clone(), String::new()))
                                .is_some()
                            {
                                return Err(unsupported("$.content", "duplicate server call"));
                            }
                        }
                        "web_search_tool_result" if self.search_stream.is_some() => {
                            let state = self.search_stream.as_mut().unwrap();
                            let slot = state
                                .pending
                                .iter()
                                .find(|(_, (v, _))| v["id"] == block["tool_use_id"])
                                .map(|(k, _)| k.clone())
                                .ok_or_else(|| {
                                    unsupported("$.content", "unpaired server search")
                                })?;
                            let (mut call, args) = state.pending.remove(&slot).unwrap();
                            if !args.is_empty() {
                                call["input"] = serde_json::from_str(&args).map_err(|_| {
                                    unsupported("$.content", "invalid server arguments")
                                })?;
                            }
                            let pair = [call, block.clone()];
                            let mut items = if self.keeps_searches {
                                crate::search_results::kept_messages(&pair)?
                            } else {
                                crate::search_results::messages(&pair, self.search_handle.as_ref())?
                            };
                            let item = items.remove(0);
                            state.completed_search |= item["status"] == "completed";
                            let index = self.add(key, item, &mut events);
                            self.finish_item(index, &mut events);
                        }
                        "text" => {
                            self.text(
                                key.clone(),
                                block["text"].as_str().unwrap_or(""),
                                false,
                                &mut events,
                            );
                            for citation in block["citations"].as_array().into_iter().flatten() {
                                self.add_anthropic_citation(&key, citation, &mut events)?;
                            }
                        }
                        "thinking" => self.text(
                            key,
                            block["thinking"].as_str().unwrap_or(""),
                            true,
                            &mut events,
                        ),
                        "redacted_thinking" => {
                            if self.policy.messages_thinking_origin
                                != MessagesThinkingOrigin::Anthropic
                            {
                                return Err(unsupported(
                                    "$.content_block",
                                    "this Messages implementation has no redacted thinking state",
                                ));
                            }
                            self.add(key, json!({"type":"reasoning","id":create_canonical_id("reasoning"),"status":"in_progress","content":[],"summary":[],"providerState":[{"type":"anthropic.redacted_thinking","data":block["data"]}]}), &mut events);
                        }
                        "tool_use" => {
                            self.add(key,json!({"type":"function_call","id":id("fc"),"status":"in_progress","callId":block["id"],"name":block["name"],"arguments":""}),&mut events);
                        }
                        _ => {
                            self.add(key, messages_opaque_item(block)?, &mut events);
                        }
                    }
                }
                "content_block_delta" => {
                    self.unknown.note(raw, &MESSAGES);
                    let key = format!("block:{}", raw["index"]);
                    let delta = &raw["delta"];
                    let opaque = self
                        .indices
                        .get(&key)
                        .copied()
                        .filter(|index| self.output[*index]["type"] == "opaque");
                    if let Some(index) = opaque {
                        let input = delta["partial_json"].as_str().filter(|_| {
                            delta["type"] == "input_json_delta"
                                && self.output[index]["nativeType"] != "fallback"
                        });
                        let input = input.ok_or_else(|| {
                            unsupported("$.delta", "the block's delta is not tool input")
                        })?;
                        self.held_input.entry(index).or_default().push_str(input);
                        return Ok(events);
                    }
                    match delta["type"].as_str().unwrap_or("") {
                        "text_delta" => self.text_delta(
                            key,
                            delta["text"].as_str().unwrap_or(""),
                            false,
                            true,
                            &mut events,
                        ),
                        "thinking_delta" => self.text_delta(
                            key,
                            delta["thinking"].as_str().unwrap_or(""),
                            true,
                            true,
                            &mut events,
                        ),
                        "signature_delta" => {
                            let index = *self
                                .indices
                                .get(&key)
                                .ok_or_else(|| unsupported("$.index", "unknown reasoning item"))?;
                            let previous = self.output[index]
                                .pointer("/providerState/0/signature")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_owned();
                            let signature = previous + delta["signature"].as_str().unwrap_or("");
                            // Unsigned thinking arrives as an empty signature: reasoning with no replay state.
                            if !signature.is_empty() {
                                self.output[index]["providerState"] = json!([{"type":self.policy.messages_thinking_origin.state_type(),"signature":signature}]);
                            }
                        }
                        "citations_delta" => {
                            if let Some(search) = self.search_stream.as_mut() {
                                search
                                    .citations
                                    .entry(key)
                                    .or_default()
                                    .push(delta["citation"].clone());
                            } else {
                                self.add_anthropic_citation(&key, &delta["citation"], &mut events)?;
                            }
                        }
                        "input_json_delta"
                            if self
                                .search_stream
                                .as_ref()
                                .is_some_and(|s| s.pending.contains_key(&key)) =>
                        {
                            self.search_stream
                                .as_mut()
                                .unwrap()
                                .pending
                                .get_mut(&key)
                                .unwrap()
                                .1
                                .push_str(delta["partial_json"].as_str().ok_or_else(|| {
                                    unsupported("$.delta", "invalid server arguments")
                                })?);
                        }
                        "input_json_delta" => {
                            let index = *self
                                .indices
                                .get(&key)
                                .ok_or_else(|| unsupported("$.index", "unknown tool item"))?;
                            let fragment = delta["partial_json"].as_str().unwrap_or("");
                            let previous = self.output[index]["arguments"]
                                .as_str()
                                .unwrap_or("")
                                .to_owned();
                            self.output[index]["arguments"] = json!(previous + fragment);
                            events.push(self.event("response.function_call_arguments.delta",json!({"itemId":self.output[index]["id"],"outputIndex":index,"delta":fragment})));
                        }
                        _ => return Err(unsupported("$.delta", "unsupported stream delta")),
                    }
                }
                "message_delta" => {
                    let reason = &raw["delta"]["stop_reason"];
                    if !reason.is_null() && reason.as_str().is_none_or(str::is_empty) {
                        return Err(unsupported("$.delta.stop_reason", "malformed stop reason"));
                    }
                    let details = messages_stop_details(&raw["delta"]["stop_details"], reason)?;
                    let counted = !raw["usage"].is_null() && raw["usage"] != json!({});
                    let half =
                        || unsupported("$.usage", "usage must count both input and output tokens");
                    if counted {
                        self.update_anthropic_usage(&raw["usage"], "message_delta")?;
                        if raw["usage"]["output_tokens"].is_null() {
                            return Err(half());
                        }
                        self.usage_is_final = true;
                    }
                    // No more counts can come. Those in message_start are only what the turn had
                    // used by then.
                    if reason.is_string() && !self.usage_is_final {
                        self.usage = Value::Null;
                    } else if reason.is_string() && !self.input_counted {
                        return Err(half());
                    }
                    if let Some(reason) = reason.as_str() {
                        self.interrupted = self.interrupted_call(reason)?;
                    }
                    self.native_reason = raw["delta"]["stop_reason"].as_str().map(str::to_owned);
                    self.native_details = details;
                    if let Some(sequence) = raw["delta"]
                        .get("stop_sequence")
                        .filter(|value| value.is_string())
                    {
                        self.extensions
                            .get_or_insert_with(|| json!({"anthropic.messages":{}}))["anthropic.messages"]
                            ["stopSequence"] = sequence.clone();
                    }
                    self.finish_reason = messages_finish(reason.as_str()).into();
                }
                "message_stop" => {
                    self.terminal = true;
                    self.done = true;
                }
                "content_block_stop" => {
                    // The citation can arrive before the text that sets its end offset.
                    let key = format!("block:{}", raw["index"]);
                    if let Some(citations) = self
                        .search_stream
                        .as_mut()
                        .and_then(|s| s.citations.remove(&key))
                    {
                        for citation in citations {
                            self.add_anthropic_citation(&key, &citation, &mut events)?;
                        }
                    }
                    if let Some(index) = self.indices.get(&key).copied() {
                        if self.output[index]["providerState"][0]["type"]
                            == self.policy.messages_thinking_origin.state_type()
                        {
                            events.push(self.event(
                                "response.provider_replay_state.added",
                                json!({
                                    "itemId":self.output[index]["id"],"outputIndex":index,
                                    "state":self.output[index]["providerState"][0],
                                }),
                            ));
                        }
                        // A block ends at its own stop, before the next block starts;
                        // a tool block that streamed no input carries an empty object.
                        if self.output[index]["type"] == "function_call"
                            && self.output[index]["arguments"] == ""
                        {
                            self.output[index]["arguments"] = json!("{}");
                        }
                        // The block goes back as Claude made it, input included.
                        if let Some(input) = self
                            .held_input
                            .remove(&index)
                            .filter(|input| !input.is_empty())
                        {
                            self.output[index]["data"]["input"] = serde_json::from_str(&input)
                                .map_err(|_| {
                                    unsupported("$.content_block", "tool call input is not JSON")
                                })?;
                        }
                        if self.output[index]["type"] == "message"
                            && let Some(search) =
                                self.search_stream.as_mut().filter(|s| s.completed_search)
                        {
                            search.answer = Some(index);
                        } else {
                            self.finish_item(index, &mut events);
                        }
                    }
                }
                "ping" => {}
                "error" => {
                    return Err(stream_provider_error(&self.policy, raw));
                }
                _ => return Err(unsupported("$.type", "unsupported Messages stream event")),
            },
            "google.generate-content" => {
                self.unknown.note(raw, &GEMINI);
                if raw
                    .pointer("/promptFeedback/blockReason")
                    .and_then(Value::as_str)
                    .is_some()
                {
                    return Err(RouterError::Provider {
                        admitted_fidelity: None,
                        credential_fault: false,
                        signed_state_rejected: false,
                        client_safe_detail: None,
                        upstream: None,

                        subkind: tokedex_core::errors::ProviderErrorSubkind::SafetyBlocked,
                        provider: self.policy.provider.clone(),
                        model: self.policy.model.clone(),
                        status_code: Some(400),
                        message: "google stream: provider blocked the prompt".into(),
                        provider_code: None,
                        provider_type: None,
                        retry_after_ms: None,
                        request_id: None,
                        raw: None,
                        invalid_response: false,
                    });
                }
                if raw.get("error").is_some() {
                    return Err(stream_provider_error(&self.policy, raw));
                }
                if let Some(usage) = raw.get("usageMetadata") {
                    self.usage = google_usage(Some(usage), &self.policy.provider)?;
                }
                for candidate in raw["candidates"].as_array().into_iter().flatten() {
                    if candidate["index"].as_u64().unwrap_or(0) != 0 {
                        return Err(unsupported("$.candidates", "multiple stream candidates"));
                    }
                    let parts = google_parts(candidate)?;
                    let metadata = self
                        .extensions
                        .get_or_insert_with(|| json!({"google.gemini":{}}));
                    for &key in GOOGLE_CANDIDATE_METADATA {
                        if let Some(value) = candidate.get(key) {
                            metadata["google.gemini"][key] = value.clone();
                        }
                    }
                    for (part_index, part) in parts.iter().enumerate() {
                        let part = &documented_google_part(part, &mut self.unknown);
                        if let Some(searches) = &mut self.searches
                            && (part.get("toolCall").is_some()
                                || part.get("toolResponse").is_some())
                        {
                            if self.terminal {
                                return Err(unsupported(
                                    "$.candidates",
                                    "Gemini search after its finish reason",
                                ));
                            }
                            if let Some(item) = searches.accept(part, self.output.len())? {
                                let index = self.add(
                                    format!("google:{}", self.output.len()),
                                    item,
                                    &mut events,
                                );
                                if let Some(replay) = &mut self.google_replay {
                                    replay.push(GoogleReplayPart::Item(index));
                                }
                            }
                            continue;
                        }
                        if crate::gemini_server_tools::is_part(part) {
                            let item = google_server_tool_item(part)?;
                            if self.terminal {
                                return Err(unsupported(
                                    "$.candidates",
                                    "Gemini candidate continued after its finish reason",
                                ));
                            }
                            if let Some(searches) = &mut self.searches {
                                searches.part(part, self.output.len(), 0, false);
                            }
                            let key = format!("google:{}", self.output.len());
                            let index = self.add(key, item, &mut events);
                            if let Some(replay) = &mut self.google_replay {
                                replay.push(GoogleReplayPart::Item(index));
                            }
                            // Each arrives whole, so it is over before the next Part.
                            if self.searches.is_none() {
                                self.finish_item(index, &mut events);
                            }
                            continue;
                        }
                        validate_google_part(part, &mut self.google_call_ids)?;
                        if let Some(searches) = &mut self.searches
                            && (part["text"].as_str().is_none_or(str::is_empty)
                                || part["thought"] == true)
                        {
                            searches.part(part, self.output.len(), 0, false);
                        }
                        let empty_text = part["text"] == "" && part["thought"] != true;
                        if empty_text {
                            match (&mut self.google_replay, part.get("thoughtSignature")) {
                                (Some(replay), Some(signature)) => {
                                    replay.push(GoogleReplayPart::Closing(signature.clone()));
                                    continue;
                                }
                                (_, None) => continue,
                                _ => {}
                            }
                        }
                        if self.terminal && !empty_text {
                            return Err(unsupported(
                                "$.candidates",
                                "Gemini candidate continued after its finish reason",
                            ));
                        }
                        if let Some(media) = google_output_media(part) {
                            let index = self.add(format!("media:{}",self.output.len()),json!({"type":"message","id":id("msg"),"role":"assistant","status":"in_progress","content":[media]}),&mut events);
                            // It arrives whole, so this is the event a caller gets it from.
                            events.push(self.event("response.content_part.added",json!({"itemId":self.output[index]["id"],"outputIndex":index,"contentIndex":0,"part":media})));
                            if let Some(replay) = &mut self.google_replay {
                                replay.push(GoogleReplayPart::Item(index));
                            }
                        }
                        if let Some(text) = part["text"].as_str() {
                            let reasoning = part["thought"] == true;
                            let kind = if reasoning { "reasoning" } else { "message" };
                            let content_kind = if reasoning {
                                "reasoning_text"
                            } else {
                                "output_text"
                            };
                            // Replay a signature on exactly the provider part that carried it.
                            let index = self
                                .output
                                .len()
                                .checked_sub(1)
                                .filter(|index| {
                                    part.get("thoughtSignature").is_none()
                                        && self.output[*index]["type"] == kind
                                        && self.output[*index]["content"][0]["type"] == content_kind
                                        && (self.google_replay.is_some()
                                            || self.output[*index]["content"][0]
                                                .get("providerState")
                                                .is_none())
                                })
                                .unwrap_or(self.output.len());
                            if let Some(searches) = &mut self.searches
                                && !reasoning
                                && !text.is_empty()
                            {
                                let start = self
                                    .output
                                    .get(index)
                                    .and_then(|item| item["content"][0]["text"].as_str())
                                    .map_or(0, str::len);
                                searches.part(part, index, start, part_index == 0);
                            }
                            let key = format!("google:text:{index}");
                            if let Some(signature) = part.get("thoughtSignature") {
                                self.text(key.clone(), "", reasoning, &mut events);
                                let state = json!({"type":"google.thought_signature","signature":signature,"encoding":"base64"});
                                self.output[index]["content"][0]["providerState"] = json!([state]);
                                events.push(self.event("response.provider_replay_state.added",json!({"itemId":self.output[index]["id"],"outputIndex":index,"contentIndex":0,"state":state})));
                            }
                            self.text(key, text, reasoning, &mut events);
                            if let Some(replay) = &mut self.google_replay {
                                let end = self.output[index]["content"][0]["text"]
                                    .as_str()
                                    .expect("Google text item")
                                    .len();
                                let signed = part.get("thoughtSignature").is_some();
                                if !signed
                                    && let Some(GoogleReplayPart::Text {
                                        index: last,
                                        bytes,
                                        signed: false,
                                    }) = replay.last_mut()
                                    && *last == index
                                {
                                    bytes.end = end;
                                } else {
                                    replay.push(GoogleReplayPart::Text {
                                        index,
                                        bytes: end - text.len()..end,
                                        signed,
                                    });
                                }
                            }
                            if reasoning && text.is_empty() {
                                events.push(self.event("response.reasoning_text.delta", json!({
                                    "itemId": self.output[index]["id"], "outputIndex": index, "contentIndex": 0, "delta": ""
                                })));
                            }
                        }
                        if let Some(call) = part.get("functionCall") {
                            let key = format!("google:{}", self.output.len());
                            let arguments =
                                call.get("args").cloned().unwrap_or(json!({})).to_string();
                            let mut item = json!({"type":"function_call","id":id("fc"),"status":"in_progress","callId":call.get("id").cloned().unwrap_or_else(||json!(id("call"))),"callIdSource":if call["id"].is_string(){"provider"}else{"router"},"name":call["name"],"arguments":""});
                            if let Some(signature) = part.get("thoughtSignature") {
                                item["providerState"] = json!([{"type":"google.thought_signature","signature":signature,"encoding":"base64"}]);
                            }
                            let index = self.add(key, item, &mut events);
                            if let Some(replay) = &mut self.google_replay {
                                replay.push(GoogleReplayPart::Item(index));
                            }
                            self.output[index]["arguments"] = json!(arguments);
                            events.push(self.event("response.function_call_arguments.delta",json!({"itemId":self.output[index]["id"],"outputIndex":index,"delta":arguments})));
                        }
                    }
                    if candidate["finishReason"].is_string() {
                        self.native_reason = candidate["finishReason"].as_str().map(str::to_owned);
                        self.terminal = true;
                        self.done = true;
                        self.finish_reason = google_termination(
                            self.native_reason.as_deref(),
                            self.output
                                .iter()
                                .any(|item| item["type"] == "function_call"),
                        )
                        .0
                        .into();
                    }
                }
            }
            _ => return Err(unsupported("$.model", "uninstalled stream decoder")),
        }
        Ok(events)
    }

    /// The tool call still open when a Messages turn ends for `reason`. Anthropic leaves
    /// only its last block open, and only for some endings; any other is malformed.
    fn interrupted_call(&self, reason: &str) -> Result<Option<usize>, RouterError> {
        let open = (0..self.output.len()).find(|index| {
            self.output[*index]["type"] == "function_call" && !self.finished.contains(index)
        });
        if let Some(index) = open
            && (index + 1 != self.output.len()
                || !tokedex_core::schema_failure::can_leave_call_open(reason))
        {
            return Err(unsupported(
                "$.content_block",
                "the turn ended before its tool block stopped",
            ));
        }
        Ok(open)
    }

    fn finish_item(&mut self, index: usize, events: &mut Vec<Value>) {
        if !self.finished.insert(index) {
            return;
        }
        // Reasoning whose latest thinking chunk was left open ends unfinished, as buffered.
        if !matches!(
            self.output[index]["type"].as_str(),
            Some("opaque" | "web_search_call")
        ) {
            self.output[index]["status"] = json!(if self.open_reasoning.contains(&index) {
                "incomplete"
            } else {
                "completed"
            });
        }
        if self.output[index]["type"] == "function_call" {
            events.push(self.event("response.function_call_arguments.done",json!({"outputIndex":index,"itemId":self.output[index]["id"],"name":self.output[index]["name"],"value":self.output[index]["arguments"]})));
        }
        for (content_index, part) in self.output[index]["content"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .enumerate()
        {
            let mut fields = json!({"outputIndex":index,"itemId":self.output[index]["id"],"contentIndex":content_index,"text":part["text"]});
            if part["type"] == "refusal" {
                fields.as_object_mut().expect("fields").remove("text");
                fields["refusal"] = part["refusal"].clone();
            }
            if self.policy.dialect != "anthropic.messages"
                && matches!(
                    part["type"].as_str(),
                    Some("output_text" | "reasoning_text" | "refusal")
                )
            {
                events.push(self.event(
                    if part["type"] == "refusal" {
                        "response.refusal.done"
                    } else if part["type"] == "reasoning_text" {
                        "response.reasoning_text.done"
                    } else {
                        "response.output_text.done"
                    },
                    fields,
                ));
            }
            events.push(self.event("response.content_part.done",json!({"outputIndex":index,"itemId":self.output[index]["id"],"contentIndex":content_index,"part":part})));
        }
        events.push(self.event(
            "response.output_item.done",
            json!({"outputIndex":index,"item":self.output[index]}),
        ));
    }

    pub fn done(&mut self) {
        self.done = true;
    }

    /// A `data: [DONE]` record. `Ok(true)` means the stream must refuse any
    /// record after it; an error refuses the `[DONE]` itself.
    pub fn accept_done(&mut self) -> Result<bool, RouterError> {
        if let Some(cohere) = &mut self.cohere {
            return tokedex_core::canonical_execution::CanonicalDecoder::accept_done(cohere);
        }
        self.done();
        Ok(false)
    }

    fn finish_search_round(&mut self, events: &mut Vec<Value>) -> Result<(), RouterError> {
        if let Some(mut state) = self.search_stream.take() {
            if let Some(tool) = self.policy.chat_wire("webSearchTool").as_str() {
                let slot = self
                    .output
                    .iter()
                    .rposition(|item| item["type"] == "message")
                    .filter(|index| state.slots.last().is_none_or(|slot| slot < index));
                let mut results = state.finish_chat(
                    tool,
                    slot.map_or(&Value::Null, |i| &self.output[i]["content"][0]["text"]),
                )?;
                let message = results.pop().unwrap();
                if let Some(i) = slot {
                    self.output[i]["content"][0]["annotations"] =
                        message["content"][0]["annotations"].clone();
                    for (j, a) in message["content"][0]["annotations"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .enumerate()
                    {
                        events.push(self.event("response.output_text.annotation.added",json!({"outputIndex":i,"itemId":self.output[i]["id"],"contentIndex":0,"annotationIndex":j,"annotation":a})));
                    }
                }
                let mut items = results.into_iter();
                for slot in state.slots.drain(..) {
                    self.output[slot]["status"] =
                        items.next().expect("one result per reserved search")["status"].clone();
                    self.finish_item(slot, events);
                }
                for item in items {
                    self.add(format!("search:{}", item["id"]), item, events);
                }
                self.usage = state.total_usage(&self.usage)?;
                state.usage = self.usage.clone();
                state.chat = Value::Null;
            }
            self.search_stream = Some(state);
        }
        Ok(())
    }

    pub fn finish(&mut self) -> Result<(Vec<Value>, Value), RouterError> {
        // Some providers close the final function call at EOF. Project those
        // events and the response kept for continuation through the same path.
        let (events, mut response) = self.finish_native()?;
        let events = self.project_custom_events(events)?;
        project_response(
            &mut response,
            &self.policy.provider,
            &self.policy.dialect,
            &self.request,
            self.string_functions,
        )?;
        Ok((events, response))
    }

    fn finish_native(&mut self) -> Result<(Vec<Value>, Value), RouterError> {
        if let Some(converse) = &mut self.converse {
            let events = converse.finish()?;
            let response = events
                .last()
                .map(|event| event["response"].clone())
                .unwrap_or_default();
            return Ok((events, response));
        }
        if let Some(cohere) = &mut self.cohere {
            return cohere.finish();
        }
        if self.policy.dialect == "anthropic.messages" && self.terminal_response.is_some() {
            return Ok((Vec::new(), self.response("failed")));
        }
        let needs_done = self.policy.dialect != "openai.chat-completions";
        if !self.started || !self.terminal || (needs_done && !self.done) {
            return Err(RouterError::Provider {
                admitted_fidelity: None,
                credential_fault: false,
                signed_state_rejected: false,
                client_safe_detail: None,
                upstream: None,

                subkind: tokedex_core::errors::ProviderErrorSubkind::ServerError,
                provider: self.policy.provider.clone(),
                model: self.policy.model.clone(),
                status_code: None,
                message: "provider stream ended before its validated terminal".into(),
                provider_code: None,
                provider_type: None,
                retry_after_ms: None,
                request_id: None,
                raw: None,
                invalid_response: true,
            });
        }
        if self.policy.dialect == "openai.responses" {
            return Ok((Vec::new(), self.response("completed")));
        }
        let mut events = Vec::new();
        if self
            .search_stream
            .as_ref()
            .is_some_and(|s| !s.pending.is_empty() || !s.citations.is_empty() || s.awaiting())
        {
            return Err(unsupported("$.content", "unfinished server search"));
        }
        self.finish_search_round(&mut events)?;
        if let Some(searches) = &self.searches {
            let metadata = self
                .extensions
                .as_ref()
                .and_then(|extensions| extensions.pointer("/google.gemini/groundingMetadata"))
                .unwrap_or(&Value::Null);
            searches.finish(&mut self.output, metadata)?;
        }
        let start = if self.google_replay.is_some() && self.searches.is_none() {
            self.output.len().saturating_sub(1)
        } else {
            0
        };
        self.close_chat_content(&mut events);
        if self.policy.dialect == "anthropic.messages" {
            // Anthropic leaves an interrupted call out of a buffered reply, and its partial
            // arguments must never read as a finished call.
            if let Some(index) = self.interrupted {
                self.output.truncate(index);
            } else {
                self.interrupted_call("")?;
            }
        }
        for index in start..self.output.len() {
            if self.policy.dialect == "openai.chat-completions"
                && self.output[index]["type"] != "function_call"
            {
                continue;
            }
            if self.searches.is_some()
                && let Some(annotations) = self.output[index]["content"][0]["annotations"]
                    .as_array()
                    .cloned()
            {
                for (annotation_index, annotation) in annotations.into_iter().enumerate() {
                    events.push(self.event(
                        "response.output_text.annotation.added",
                        json!({
                            "outputIndex":index,"itemId":self.output[index]["id"],"contentIndex":0,
                            "annotationIndex":annotation_index,"annotation":annotation
                        }),
                    ));
                }
            }
            self.finish_item(index, &mut events);
        }
        let status = if self.policy.dialect == "google.generate-content" {
            google_termination(
                self.native_reason.as_deref(),
                self.output
                    .iter()
                    .any(|item| item["type"] == "function_call"),
            )
            .1
        } else if matches!(self.finish_reason.as_str(), "length" | "content_filter") {
            "incomplete"
        } else if self.finish_reason == "error"
            && self.native_reason.as_deref().is_some_and(|reason| {
                self.policy.chat_wire("nativeFinishReasons")[reason] == "error"
            })
        {
            return Err(failed_turn_error(&self.policy));
        } else {
            "completed"
        };
        let response = self.response(status);
        events.push(self.event(
            match status {
                "incomplete" => "response.incomplete",
                "failed" => "response.failed",
                _ => "response.completed",
            },
            json!({"response":response}),
        ));
        let mut response = response;
        self.restore_google_history(&mut response);
        Ok((events, response))
    }
}

/// Project a wire-form canonical response through the typed Chat codec.
pub fn chat_response(response: &Value) -> Result<ChatResponse, RouterError> {
    let fidelity = response
        .get("_sdkFidelity")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|_| unsupported("$.fidelity", "invalid invocation fidelity decision"))?;
    let response = serde_json::from_value(response.clone())
        .map_err(|_| unsupported("$", "canonical response cannot be projected as Chat"))?;
    chat::response(&response, fidelity)
}

/// Project a wire-form canonical event through the typed Chat codec.
pub fn chat_delta(event: &Value) -> Result<Option<ChatDelta>, RouterError> {
    let mut event = event.clone();
    let fidelity = event
        .as_object_mut()
        .and_then(|event| event.remove("_sdkFidelity"))
        .map(serde_json::from_value)
        .transpose()
        .map_err(|_| unsupported("$.fidelity", "invalid invocation fidelity decision"))?;
    let event = serde_json::from_value(event)
        .map_err(|_| unsupported("$.stream", "invalid canonical stream event"))?;
    let mut delta = chat::delta(&event)?;
    if let Some(delta) = &mut delta {
        delta.fidelity = fidelity;
    }
    Ok(delta)
}

#[cfg(test)]
mod execution_policy_tests {
    use super::*;
    fn policy(dialect: &str) -> NativePolicy {
        NativePolicy {
            provider: if dialect == "anthropic.messages" {
                "anthropic"
            } else {
                "openai"
            }
            .into(),
            dialect: dialect.into(),
            model: "fixture-model".into(),
            catalogue_model: None,
            max_output_tokens: Some(4096),
            messages_wire: None,
            caller_cache_placement: false,
            messages_thinking_origin: Default::default(),
            request_contract_id: None,
            reviewed_chat: false,
            exact_reasoning_aliases: false,
            chat_media: None,
            responses_cache: None,
            chat_wire: None,
        }
    }
    fn translated_search() -> tokedex_core::ir::FidelityDecision {
        serde_json::from_value(json!({
            "providerProfileId":"fixture","policy":"best_effort","fidelity":"lossy_transform",
            "degradations":[{"code":"provider.degradation.hosted_web_search_translated",
                "path":"$.tools","feature":"hosted web search","action":"approximate",
                "source":"openai.responses","target":"provider_web_search","reason":"fixture"}]
        }))
        .unwrap()
    }

    #[test]
    fn google_search_refuses_conflicting_native_tool_controls() {
        let mut policy = policy("google.generate-content");
        policy.provider = "fixture".into();
        policy.request_contract_id = Some("google.generate-content.request.v2".into());
        let decision = translated_search();
        let mut request =
            json!({"model":"fixture-model","input":"Search.","tools":[{"type":"web_search"}]});
        for options in [
            json!({"providerOptions":{"other":{"fixture":{"toolConfig":false}}}}),
            json!({"providerOptions":{"other":{"fixture":{"toolConfig":{"includeServerSideToolInvocations":false}}}}}),
            json!({"providerOptions":{"other":{"fixture":{"tools":[]}}}}),
            json!({"extensions":{"google.gemini.built-in-tools":{"tools":[]}}}),
            json!({"extensions":{"google.gemini":{"toolConfig":{}}}}),
        ] {
            request["providerOptions"] = options["providerOptions"].clone();
            request["extensions"] = options["extensions"].clone();
            let error =
                encode_admitted_request(&request, &policy, &decision, &request).unwrap_err();
            assert!(
                error
                    .to_string()
                    .contains("conflicting Gemini search controls"),
                "{error}"
            );
        }
    }

    #[test]
    fn messages_stream_reasoning_requires_reviewed_host() {
        for stage in ["message_start", "message_delta"] {
            let count = |provider: &str, details: Value| -> Result<Value, RouterError> {
                let mut host = policy("anthropic.messages");
                host.provider = provider.into();
                let mut stream = NativeStreamDecoder::new(host, "fixture-model".into());
                stream.update_anthropic_usage(
                    &json!({
                        "input_tokens":2,"output_tokens":3,"output_tokens_details":details
                    }),
                    stage,
                )?;
                Ok(stream.usage["outputTokensDetails"]["reasoningTokens"].clone())
            };
            assert_eq!(count("anthropic", json!({"thinking_tokens":1})).unwrap(), 1);
            assert_eq!(count("alibaba", json!({"reasoning_tokens":2})).unwrap(), 2);
            assert!(count("alibaba", json!({})).unwrap().is_null());
            assert!(count("anthropic", json!({})).is_err());
            assert!(count("anthropic", json!({"reasoning_tokens":2})).is_err());
            for invalid in [json!(-1), json!(1.5), json!("2"), json!(4), Value::Null] {
                assert!(count("alibaba", json!({"reasoning_tokens":invalid})).is_err());
            }
            assert!(count("alibaba", json!({"thinking_tokens":1,"reasoning_tokens":2})).is_err());
        }
    }

    #[test]
    fn chat_usage_uses_only_chat_counters() {
        let usage = usage_of(
            &json!({
                "prompt_tokens":4,"completion_tokens":3,"total_tokens":7,
                "completion_tokens_details":{"reasoning_tokens":0},
                "cache_read_input_tokens":2,
                "output_tokens_details":{"reasoning_tokens":15}
            }),
            "openai.chat-completions",
            "openai",
        )
        .unwrap();
        assert_eq!(usage["outputTokensDetails"]["reasoningTokens"], 0);
        assert!(usage["inputTokensDetails"]["cachedTokens"].is_null());
    }

    #[test]
    fn messages_buffered_usage_uses_standard_reasoning_field() {
        let usage = usage_of(
            &json!({
                "input_tokens":2,"output_tokens":3,"output_tokens_details":{"reasoning_tokens":2}
            }),
            "anthropic.messages",
            "alibaba",
        )
        .unwrap();
        assert!(usage["outputTokensDetails"]["reasoningTokens"].is_null());
    }

    #[test]
    fn chat_stream_preserves_reported_search_calls_in_the_usage_frame() {
        let mut host = policy("openai.chat-completions");
        host.chat_wire = Some(json!({"webSearchTool": "web_search"}));
        let mut stream = NativeStreamDecoder::new(host, "fixture-model".into());
        stream.push(&json!({"choices":[{"index":0,"delta":{"role":"assistant","content":"answer"},"finish_reason":"stop"}]})).unwrap();
        stream
            .push(&json!({"choices":[],"usage":{
                "prompt_tokens":3,"completion_tokens":2,"total_tokens":5,
                "web_search_usage":{"tool_usage":2,"page_usage":7}
            }}))
            .unwrap();
        let (events, response) = stream.finish().unwrap();
        assert_eq!(response["extensions"]["tokedex.usage"]["web_search"], 2);
        assert_eq!(response["usage"]["totalTokens"], 5);
        assert_eq!(
            events.last().unwrap()["response"]["extensions"],
            response["extensions"]
        );
    }

    #[test]
    fn responses_usage_with_cache_write_details_keeps_cached_tokens_inside_input() {
        // Azure Foundry's Responses usage names cache writes; that alone is not Messages usage.
        let raw = json!({"id":"resp_fixture","object":"response","status":"completed","model":"fixture-model",
            "output":[{"type":"message","id":"msg_fixture","role":"assistant","status":"completed",
                "content":[{"type":"output_text","text":"4","annotations":[]}]}],
            "usage":{"input_tokens":13,"input_tokens_details":{"cached_tokens":4,"cache_write_tokens":0},
                "output_tokens":311,"output_tokens_details":{"reasoning_tokens":310},"total_tokens":324}});
        let response = decode_response(&raw, &policy("openai.responses"), "fixture-model")
            .expect("Responses usage with cache write details decodes");
        let usage = &response["usage"];
        assert_eq!(usage["inputTokens"], 13);
        assert_eq!(usage["outputTokens"], 311);
        assert_eq!(usage["totalTokens"], 324);
        assert_eq!(usage["inputTokensDetails"]["cachedTokens"], 4);
    }
    #[test]
    fn chat_tool_media_follows_all_tool_results_in_its_original_order() {
        let request = json!({"model":"fixture-model","input":[
            {"type":"function_call","assistantMessageId":"turn","callId":"a","callIdSource":"provider","name":"inspect","arguments":"{}"},
            {"type":"function_call","assistantMessageId":"turn","callId":"b","callIdSource":"provider","name":"inspect","arguments":"{}"},
            {"type":"function_call_output","callId":"a","output":[
                {"type":"input_image","source":{"type":"url","url":"https://example.invalid/a.png"}},
                {"type":"input_text","text":"after image"}]},
            {"type":"function_call_output","callId":"b","output":"second result"},
            {"type":"message","role":"user","content":"continue"}
        ]});
        let body = encode_request(&request, &policy("openai.chat-completions")).unwrap();
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(
            messages
                .iter()
                .map(|message| message["role"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["assistant", "tool", "tool", "user"]
        );
        assert_eq!(
            messages[1]["content"],
            "[tool returned 2 content part(s); see the following user message]"
        );
        assert_eq!(messages[2]["content"], "second result");
        assert_eq!(
            messages[3]["content"],
            json!([
                {"type":"text","text":"Content returned by tool call a, in order:"},
                {"type":"image_url","image_url":{"url":"https://example.invalid/a.png"}},
                {"type":"text","text":"after image"},
                {"type":"text","text":"End of content returned by tool call a."},
                {"type":"text","text":"continue"}
            ])
        );
    }
    #[test]
    fn xai_responses_always_requests_signed_reasoning_without_duplicate_includes() {
        let mut policy = policy("openai.responses");
        policy.provider = "xai".into();
        for include in [
            json!([]),
            json!(["message.output_text.logprobs"]),
            json!(["reasoning.encrypted_content"]),
        ] {
            let body = encode_request(
                &json!({"model":"fixture-model","input":"hi","include":include}),
                &policy,
            )
            .unwrap();
            let include = body["include"].as_array().unwrap();
            assert_eq!(
                include
                    .iter()
                    .filter(|item| **item == "reasoning.encrypted_content")
                    .count(),
                1
            );
        }
    }
    #[test]
    fn translated_search_keeps_messages_cache_placement() {
        let mut host = policy("anthropic.messages");
        host.messages_wire = Some(json!({"webSearchClient":"cli"}));
        let decision = translated_search();
        let mut request =
            json!({"model":"fixture-model","input":"Search.","tools":[{"type":"web_search"}]});
        let encode = |r: &Value, host: &NativePolicy| {
            encode_admitted_request(r, host, &decision, r).unwrap()
        };
        let body = encode(&request, &host);
        assert!(
            body["system"][0]["text"]
                .as_str()
                .unwrap()
                .contains("cc_entrypoint")
        );
        assert!(body["system"][0].get("cache_control").is_none());
        request["instructions"] = json!("stable");
        let body = encode(&request, &host);
        assert_eq!(body["system"][1]["cache_control"]["type"], "ephemeral");
        assert!(body["tools"][0].get("cache_control").is_none());
        host.caller_cache_placement = true;
        assert!(
            encode(&request, &host)["system"][1]
                .get("cache_control")
                .is_none()
        );
        host.caller_cache_placement = false;
        request["promptCache"] = json!({"key":"fixture-cache","ttl":"5m"});
        let body = encode(&request, &host);
        assert!(body["system"][1].get("cache_control").is_none());
        assert_eq!(
            body["messages"][0]["content"][0]["cache_control"]["ttl"],
            "5m"
        );
    }

    #[test]
    fn translated_search_keeps_the_callers_location() {
        let location = json!({"type":"approximate","country":"US"});
        let request = json!({"model":"fixture-model","input":"Search.",
            "tools":[{"type":"web_search","userLocation":location}]});
        let (host, decision) = (policy("anthropic.messages"), translated_search());
        let body = encode_admitted_request(&request, &host, &decision, &request).unwrap();
        assert_eq!(body["tools"][0]["user_location"], location);
    }

    #[test]
    fn automatic_cache_placement_yields_to_explicit_intent() {
        let request = json!({"model":"fixture-model","instructions":"stable","input":"volatile","tools":[{"type":"function","name":"lookup","parameters":{"type":"object","properties":{}}}]});
        let body = encode_request(&request, &policy("anthropic.messages")).unwrap();
        assert_eq!(body["system"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(body["tools"][0]["cache_control"]["type"], "ephemeral");
        let mut explicit = request;
        explicit["tools"][0]["promptCacheBreakpoint"] = json!({"type":"prompt_cache_breakpoint"});
        let body = encode_request(&explicit, &policy("anthropic.messages")).unwrap();
        assert!(body["system"][0].get("cache_control").is_none());
        assert_eq!(body["tools"][0]["cache_control"]["type"], "ephemeral");
        let mut caller_policy = policy("anthropic.messages");
        caller_policy.caller_cache_placement = true;
        let body = encode_request(&explicit, &caller_policy).unwrap();
        assert!(body["system"][0].get("cache_control").is_none());
        assert_eq!(body["tools"][0]["cache_control"]["type"], "ephemeral");
        explicit["tools"][0]
            .as_object_mut()
            .unwrap()
            .remove("promptCacheBreakpoint");
        let body = encode_request(&explicit, &caller_policy).unwrap();
        assert!(body["system"][0].get("cache_control").is_none());
        assert!(body["tools"][0].get("cache_control").is_none());
    }

    #[test]
    fn explicit_messages_cache_hints_override_automatic_placement() {
        let marker = json!({"key":"fixture-cache", "ttl":"5m", "extensions":{"anthropic.messages":{"scope":"fixture"}}});
        for provider in ["anthropic", "openai-compatible"] {
            for caller in [false, true] {
                let mut policy = policy("anthropic.messages");
                policy.provider = provider.into();
                policy.caller_cache_placement = caller;
                for (request, target) in [
                    (
                        json!({"model":"fixture-model","input":"hello", "promptCache":marker}),
                        "/messages/0/content/0",
                    ),
                    (
                        json!({"model":"fixture-model","input":[],"instructions":"stable", "promptCache":marker}),
                        "/system/0",
                    ),
                ] {
                    let body = encode_request(&request, &policy).unwrap();
                    let control = body.pointer(target).unwrap().get("cache_control");
                    assert_eq!(control, Some(&json!({"type":"ephemeral","ttl":"5m"})));
                }
                let authored = encode_request(
                    &json!({"model":"fixture-model","input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"hello","promptCacheBreakpoint":marker}]}]}),
                    &policy,
                ).unwrap();
                assert_eq!(
                    authored["messages"][0]["content"][0]["cache_control"],
                    json!({"type":"ephemeral","ttl":"5m","scope":"fixture"})
                );
                let null_ttl = encode_request(
                    &json!({"model":"fixture-model","input":"hello","promptCache":{"ttl":null}}),
                    &policy,
                )
                .unwrap();
                let control = null_ttl["messages"][0]["content"][0].get("cache_control");
                assert_eq!(control, Some(&json!({"type":"ephemeral"})));
                let empty = encode_request(
                    &json!({"model":"fixture-model", "input":[], "promptCache":marker}),
                    &policy,
                )
                .unwrap();
                assert_eq!(empty["messages"], json!([]));
                assert!(empty.get("system").is_none());
            }
        }
    }
}
