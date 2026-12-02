//! Contract fixture bundles — port of `_test-suite/src/fixtures.ts`.
//!
//! Capability-keyed: a declared capability ⇒ the matching fixtures group MUST
//! be present (enforced by
//! [`crate::run_provider_contract::validate_fixtures`] before any assertion
//! runs). The canonical construction path is [`ContractFixtures::from_vectors`],
//! which fills every group recorded in `conformance/vectors/<provider>/` —
//! keeping the Rust suite byte-faithful to the TS fixtures the vectors were
//! exported from.
//!
//! The TS `makeProvider(fetchImpl)` seam becomes a [`ProviderFactory`] taking
//! the mock server's **base URL** (ARCHITECTURE §3: wiremock replaces fetch
//! injection). Runners spin a fresh `wiremock::MockServer` per invariant and
//! hand its URI to the factory.

use std::collections::BTreeMap;
use std::sync::Arc;

use serde_json::Value;
use tokedex_core::provider::Provider;
use tokedex_core::types::ChatRequest;
use wiremock::matchers::method;
use wiremock::{Mock, MockServer, ResponseTemplate};

use crate::vectors::{self, RecordedResponse};

/// Build a provider instance pointed at `base_url` (a wiremock server URI).
pub type ProviderFactory = Box<dyn Fn(&str) -> Arc<dyn Provider> + Send + Sync>;

// ── Fixture groups ─────────────────────────────────────────────────────────

/// Base fixtures — every provider runs these.
#[derive(Debug, Clone)]
pub struct BaseFixtures {
    /// Canonical request for the happy-path round-trip.
    pub basic_request: ChatRequest,
    /// Native wire body the translator must produce — matched **exactly per
    /// top-level key** (every key present must deep-equal; keys the client adds
    /// beyond these aren't pinned).
    pub basic_native_request: Value,
    /// Recorded happy-path native response (served by the mock server).
    pub basic_native_response: Value,
    /// Partial canonical response (camelCase JSON) — subset-matched.
    pub basic_expected_response: Value,
    /// `false` ⇒ the model rides the URL path, not the body (Google).
    pub model_in_wire_body: bool,
    /// The history array key on the wire (`messages`, or `contents`).
    pub wire_messages_key: String,
    /// Recorded 401 response.
    pub auth401: RecordedResponse,
    /// Recorded 429 response (typically with `Retry-After`).
    pub rate_limit_429: RecordedResponse,
    /// Recorded context-overflow response.
    pub context_overflow: RecordedResponse,
    /// An untyped 400 with context prose that must stay `BadRequest`; only
    /// wires that refine 400 from prose under a typed error carry it.
    pub untyped_bad_request: Option<RecordedResponse>,
}

/// Vision fixtures — gated on `Vision`.
#[derive(Debug, Clone)]
pub struct VisionFixtures {
    /// Request carrying a `{ type: "bytes" }` image part.
    pub image_bytes_request: ChatRequest,
    /// Recorded response served back.
    pub image_bytes_native_response: Value,
    /// Regex **source** the wire body must match (proves base64 encoding).
    pub base64_wire_marker: String,
}

/// Streaming fixtures — gated on `Streaming`. SSE bodies are raw strings.
#[derive(Debug, Clone)]
pub struct StreamingFixtures {
    /// Canonical request for the stream.
    pub basic_request: ChatRequest,
    /// Recorded happy-path SSE body.
    pub basic_streaming_sse_body: String,
    /// One valid delta then a mid-stream failure.
    pub mid_stream_error_sse_body: String,
    /// When present, the exact classified error the failure must surface
    /// (the cross-language byte-exact message pin).
    pub mid_stream_error_expected: Option<vectors::MidStreamErrorExpected>,
}

/// Tool-streaming fixtures — gated on `ToolCalling` + `Streaming`.
#[derive(Debug, Clone)]
pub struct ToolStreamingFixtures {
    /// Canonical request for the stream.
    pub basic_request: ChatRequest,
    /// SSE body with fragmented tool-call deltas to accumulate.
    pub tool_call_streaming_sse_body: String,
}

/// Structured-output fixtures — gated on `StructuredOutput`.
#[derive(Debug, Clone)]
pub struct StructuredOutputFixtures {
    /// Request carrying `responseFormat.jsonSchema`.
    pub structured_request: ChatRequest,
    /// Native wire body — matched exactly per top-level key.
    pub structured_native_request: Value,
    /// Recorded response carrying the structured payload.
    pub structured_native_response: Value,
    /// Expected object after `JSON.parse(response.text)`.
    pub expected_parsed: Value,
}

/// Multiple-system-messages fixtures — gated on `MultipleSystemMessages`.
#[derive(Debug, Clone)]
pub struct MultipleSystemMessagesFixtures {
    /// Request with 2+ system messages.
    pub multi_system_request: ChatRequest,
    /// Native wire body — matched exactly per top-level key.
    pub multi_system_native_request: Value,
    /// Recorded happy-path response.
    pub multi_system_native_response: Value,
}

/// One expected canonical tool call (order-preserving).
///
/// Same shape as the vector DTO — re-exported so harness runners and fixture
/// builders share one type (no map-at-load boilerplate).
pub use crate::vectors::ExpectedToolCall;

/// Parallel-tool-calls fixtures — gated on `ParallelToolCalls`.
#[derive(Debug, Clone)]
pub struct ParallelToolCallsFixtures {
    /// Canonical request.
    pub tool_call_request: ChatRequest,
    /// Recorded response carrying 2+ tool calls in one turn.
    pub parallel_tool_calls_native_response: Value,
    /// The full, order-preserving expected set.
    pub expected_tool_calls: Vec<ExpectedToolCall>,
}

/// The canonical reasoning fields a response must surface (only the pinned
/// fields are asserted).
#[derive(Debug, Clone, Default)]
pub struct ExpectedReasoning {
    /// Reasoning text.
    pub reasoning: Option<String>,
    /// Opaque reasoning signature.
    pub reasoning_signature: Option<String>,
    /// `usage.reasoningOutputTokens`.
    pub reasoning_output_tokens: Option<u64>,
    /// `usage.outputTokens` (reasoning ⊆ output).
    pub output_tokens: Option<u64>,
}

/// Reasoning fixtures — gated on `Reasoning`.
#[derive(Debug, Clone)]
pub struct ReasoningFixtures {
    /// Request carrying `reasoning` config.
    pub reasoning_request: ChatRequest,
    /// Native wire body — matched exactly per top-level key.
    pub reasoning_native_request: Value,
    /// Recorded response carrying reasoning.
    pub reasoning_native_response: Value,
    /// The canonical fields to assert.
    pub expected_reasoning: ExpectedReasoning,
}

/// Cache-control fixtures — gated on the method-bearing `CacheControlHints`.
#[derive(Debug, Clone)]
pub struct CacheControlFixtures {
    /// Request with enough structure to trigger breakpoint placement.
    pub cacheable_request: ChatRequest,
    /// Recorded happy-path response.
    pub cacheable_native_response: Value,
    /// Substrings present on the wire only after `apply_cache_breakpoints`.
    pub expected_wire_markers: Vec<String>,
}

/// One tool-result case: a request carrying an array-form `tool` message and
/// the native body subset its encoder must send.
#[derive(Debug, Clone)]
pub struct ToolResultImagesCase {
    /// Stable case label shared with the exported vector.
    pub name: String,
    /// The canonical request.
    pub request: ChatRequest,
    /// Subset-matched native request body.
    pub native_request_subset: Value,
}

/// Tool-result fixtures — run whenever present (no capability flag). The
/// happy-path response is the base suite's.
#[derive(Debug, Clone)]
pub struct ToolResultImagesFixtures {
    /// Every exported case.
    pub cases: Vec<ToolResultImagesCase>,
    /// Regex source the native providers' bodies must match, proving the bytes
    /// were base64-encoded; the OpenAI wire pins its data URL in the subsets.
    pub base64_wire_marker: Option<String>,
}

/// Tool-call thought-signature fixtures (Gemini) — run whenever present.
#[derive(Debug, Clone)]
pub struct ToolCallSignatureFixtures {
    /// A request whose assistant turn carries a signed call.
    pub request: ChatRequest,
    /// Subset-matched native request body (the call regains its signature).
    pub native_request_subset: Value,
    /// A recorded response whose call carries a signature.
    pub native_response: Value,
    /// The decoded calls, signature included, in order.
    pub expected_tool_calls: Vec<ExpectedToolCall>,
}

/// One video case: a user video part and the native body subset.
#[derive(Debug, Clone)]
pub struct VideoCase {
    /// Stable case label shared with the exported vector.
    pub name: String,
    /// The canonical request.
    pub request: ChatRequest,
    /// Subset-matched native request body.
    pub native_request_subset: Value,
}

/// Video fixtures (Gemini) — run whenever present. The happy-path response is
/// the base suite's.
#[derive(Debug, Clone)]
pub struct VideoFixtures {
    /// Every exported case.
    pub cases: Vec<VideoCase>,
    /// Regex source an inline-bytes body must match.
    pub base64_wire_marker: Option<String>,
}

// ── Top-level bundle ────────────────────────────────────────────────────────

/// The full contract bundle driving
/// [`crate::run_provider_contract::run_provider_contract`].
pub struct ContractFixtures {
    /// Suite label used in panic messages.
    pub name: String,
    /// Build a provider against a mock-server base URL.
    pub make_provider: ProviderFactory,
    /// Base fixtures (always required).
    pub base: BaseFixtures,
    /// Vision fixtures (required iff `Vision` declared).
    pub vision: Option<VisionFixtures>,
    /// Streaming fixtures (required iff `Streaming` declared).
    pub streaming: Option<StreamingFixtures>,
    /// Tool-streaming fixtures (required iff `ToolCalling` + `Streaming`).
    pub tool_streaming: Option<ToolStreamingFixtures>,
    /// Structured-output fixtures (required iff `StructuredOutput`).
    pub structured_output: Option<StructuredOutputFixtures>,
    /// Multi-system fixtures (required iff `MultipleSystemMessages`).
    pub multiple_system_messages: Option<MultipleSystemMessagesFixtures>,
    /// Parallel-tools fixtures (required iff `ParallelToolCalls`).
    pub parallel_tool_calls: Option<ParallelToolCallsFixtures>,
    /// Reasoning fixtures (required iff `Reasoning`).
    pub reasoning: Option<ReasoningFixtures>,
    /// Cache-control fixtures (required iff `CacheControlHints`).
    pub cache_control_hints: Option<CacheControlFixtures>,
    /// Tool-result fixtures (run whenever present).
    pub tool_result_images: Option<ToolResultImagesFixtures>,
    /// Tool-call signature fixtures (run whenever present).
    pub tool_call_signature: Option<ToolCallSignatureFixtures>,
    /// Video fixtures (run whenever present).
    pub video: Option<VideoFixtures>,
}

impl std::fmt::Debug for ContractFixtures {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ContractFixtures")
            .field("name", &self.name)
            .finish_non_exhaustive()
    }
}

fn request_from(value: &Value, context: &str) -> ChatRequest {
    serde_json::from_value(value.clone())
        .unwrap_or_else(|e| panic!("{context}: vector request is not a canonical ChatRequest: {e}"))
}

fn find_negative<'a>(
    negatives: &'a [vectors::NegativeCase],
    case: &str,
    provider: &str,
) -> &'a RecordedResponse {
    negatives
        .iter()
        .find(|n| n.case == case)
        .map(|n| &n.response)
        .unwrap_or_else(|| panic!("{provider}/base.json: missing negative case {case}"))
}

impl ContractFixtures {
    /// Build the full bundle from `conformance/vectors/<provider_key>/`,
    /// loading every suite the provider's manifest declares.
    #[must_use]
    pub fn from_vectors(provider_key: &str, make_provider: ProviderFactory) -> Self {
        let manifest = vectors::load_provider_manifest(provider_key);
        let has = |suite: &str| manifest.suites.iter().any(|s| s == suite);

        let b = vectors::load_base(provider_key);
        let base = BaseFixtures {
            basic_request: request_from(&b.request, provider_key),
            basic_native_request: b.native_request_subset.clone(),
            basic_native_response: b.native_response.clone(),
            basic_expected_response: b.expected_response_subset.clone(),
            model_in_wire_body: b.wire.model_in_wire_body,
            wire_messages_key: b.wire.wire_messages_key.clone(),
            auth401: find_negative(&b.negative, "auth401", provider_key).clone(),
            rate_limit_429: find_negative(&b.negative, "rateLimit429", provider_key).clone(),
            context_overflow: find_negative(&b.negative, "contextOverflow", provider_key).clone(),
            untyped_bad_request: b
                .negative
                .iter()
                .find(|n| n.case == "untypedBadRequest")
                .map(|n| n.response.clone()),
        };

        let vision = has("vision").then(|| {
            let v = vectors::load_vision(provider_key);
            VisionFixtures {
                image_bytes_request: request_from(&v.request, provider_key),
                image_bytes_native_response: v.native_response,
                base64_wire_marker: v.base64_wire_marker,
            }
        });
        let streaming = has("streaming").then(|| {
            let s = vectors::load_streaming(provider_key);
            StreamingFixtures {
                basic_request: request_from(&s.request, provider_key),
                basic_streaming_sse_body: s.basic_streaming_sse_body,
                mid_stream_error_sse_body: s.mid_stream_error_sse_body,
                mid_stream_error_expected: s.mid_stream_error_expected,
            }
        });
        let tool_streaming = has("tool-streaming").then(|| {
            let t = vectors::load_tool_streaming(provider_key);
            ToolStreamingFixtures {
                basic_request: request_from(&t.request, provider_key),
                tool_call_streaming_sse_body: t.tool_call_streaming_sse_body,
            }
        });
        let structured_output = has("structured").then(|| {
            let s = vectors::load_structured(provider_key);
            StructuredOutputFixtures {
                structured_request: request_from(&s.request, provider_key),
                structured_native_request: s.native_request_subset,
                structured_native_response: s.native_response,
                expected_parsed: s.expected_parsed,
            }
        });
        let multiple_system_messages = has("multiple-system").then(|| {
            let m = vectors::load_multiple_system(provider_key);
            MultipleSystemMessagesFixtures {
                multi_system_request: request_from(&m.request, provider_key),
                multi_system_native_request: m.native_request_subset,
                multi_system_native_response: m.native_response,
            }
        });
        let parallel_tool_calls = has("parallel-tools").then(|| {
            let p = vectors::load_parallel_tool_calls(provider_key);
            ParallelToolCallsFixtures {
                tool_call_request: request_from(&p.request, provider_key),
                parallel_tool_calls_native_response: p.native_response,
                expected_tool_calls: p.expected_tool_calls,
            }
        });
        let reasoning = has("reasoning").then(|| {
            let r = vectors::load_reasoning(provider_key);
            let to_u64 = |n: Option<i64>| n.and_then(|n| u64::try_from(n).ok());
            ReasoningFixtures {
                reasoning_request: request_from(&r.request, provider_key),
                reasoning_native_request: r.native_request_subset,
                reasoning_native_response: r.native_response,
                expected_reasoning: ExpectedReasoning {
                    reasoning: r.expected_reasoning.reasoning,
                    reasoning_signature: r.expected_reasoning.reasoning_signature,
                    reasoning_output_tokens: to_u64(r.expected_reasoning.reasoning_output_tokens),
                    output_tokens: to_u64(r.expected_reasoning.output_tokens),
                },
            }
        });
        let cache_control_hints = has("cache-control").then(|| {
            let c = vectors::load_cache_control(provider_key);
            CacheControlFixtures {
                cacheable_request: request_from(&c.request, provider_key),
                cacheable_native_response: c.native_response,
                expected_wire_markers: c.expected_wire_markers,
            }
        });
        let tool_result_images = has("tool-result-images").then(|| {
            let t = vectors::load_tool_result_images(provider_key);
            ToolResultImagesFixtures {
                cases: t
                    .cases
                    .into_iter()
                    .map(|case| ToolResultImagesCase {
                        request: request_from(&case.request, provider_key),
                        name: case.name,
                        native_request_subset: case.native_request_subset,
                    })
                    .collect(),
                base64_wire_marker: t.base64_wire_marker,
            }
        });
        let tool_call_signature = has("tool-call-signature").then(|| {
            let t = vectors::load_tool_call_signature(provider_key);
            ToolCallSignatureFixtures {
                request: request_from(&t.request, provider_key),
                native_request_subset: t.native_request_subset,
                native_response: t.native_response,
                expected_tool_calls: t.expected_tool_calls,
            }
        });
        let video = has("video").then(|| {
            let v = vectors::load_video(provider_key);
            VideoFixtures {
                cases: v
                    .cases
                    .into_iter()
                    .map(|case| VideoCase {
                        request: request_from(&case.request, provider_key),
                        name: case.name,
                        native_request_subset: case.native_request_subset,
                    })
                    .collect(),
                base64_wire_marker: v.base64_wire_marker,
            }
        });

        ContractFixtures {
            name: provider_key.to_owned(),
            make_provider,
            base,
            vision,
            streaming,
            tool_streaming,
            structured_output,
            multiple_system_messages,
            parallel_tool_calls,
            reasoning,
            cache_control_hints,
            tool_result_images,
            tool_call_signature,
            video,
        }
    }
}

// ── Mock-server helpers shared by the runners ──────────────────────────────

/// Start a mock server serving `recorded` (status + headers + JSON body) for
/// every POST. The TS `serveRecorded` analog.
pub async fn serve_recorded(recorded: &RecordedResponse) -> MockServer {
    let server = MockServer::start().await;
    let mut template = ResponseTemplate::new(recorded.status);
    for (name, value) in &recorded.headers {
        template = template.insert_header(name.as_str(), value.as_str());
    }
    template = template.set_body_json(recorded.body.clone());
    Mock::given(method("POST"))
        .respond_with(template)
        .mount(&server)
        .await;
    server
}

/// Start a mock server answering every POST with `200` + the JSON body.
pub async fn serve_json(body: &Value) -> MockServer {
    serve_recorded(&RecordedResponse {
        status: 200,
        headers: BTreeMap::new(),
        body: body.clone(),
    })
    .await
}

/// Start a mock server answering every POST with the raw SSE body
/// (`Content-Type: text/event-stream`). The TS `sseResponse` analog.
pub async fn serve_sse(sse_body: &str) -> MockServer {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_raw(sse_body.as_bytes().to_vec(), "text/event-stream"),
        )
        .mount(&server)
        .await;
    server
}

/// The JSON body of the first request the server received. Panics (with the
/// suite name) if no request arrived or the body isn't JSON.
pub async fn first_request_json(server: &MockServer, context: &str) -> Value {
    let requests = server
        .received_requests()
        .await
        .unwrap_or_else(|| panic!("{context}: request recording disabled"));
    let first = requests
        .first()
        .unwrap_or_else(|| panic!("{context}: expected ≥1 request to the mock server"));
    serde_json::from_slice(&first.body)
        .unwrap_or_else(|e| panic!("{context}: request body is not JSON: {e}"))
}

/// The raw text body of the first request the server received.
pub async fn first_request_text(server: &MockServer, context: &str) -> String {
    let requests = server
        .received_requests()
        .await
        .unwrap_or_else(|| panic!("{context}: request recording disabled"));
    let first = requests
        .first()
        .unwrap_or_else(|| panic!("{context}: expected ≥1 request to the mock server"));
    String::from_utf8_lossy(&first.body).into_owned()
}

/// Assert `actual` (the sent wire body) deep-equals `expected` **per top-level
/// key** — the TS contract convention: every key the fixture pins must match
/// exactly (catching extra *nested* keys, unlike a recursive subset), while
/// top-level keys the client adds beyond the fixture (e.g. `stream`) are not
/// pinned.
pub fn assert_wire_matches_per_key(actual: &Value, expected: &Value, context: &str) {
    let actual_obj = actual
        .as_object()
        .unwrap_or_else(|| panic!("{context}: wire body should be a JSON object"));
    let expected_obj = expected
        .as_object()
        .unwrap_or_else(|| panic!("{context}: expected native request should be a JSON object"));
    for (key, expected_value) in expected_obj {
        let actual_value = actual_obj
            .get(key)
            .unwrap_or_else(|| panic!("{context}: wire body is missing pinned key \"{key}\""));
        assert_eq!(
            actual_value, expected_value,
            "{context}: wire body field \"{key}\" diverged from fixture"
        );
    }
}

/// [`assert_wire_matches_per_key`] for wire bodies that **embed a JSON Schema**
/// (`tools[].function.parameters`, `response_format.json_schema.schema`): both
/// sides are run through [`crate::helpers::canonicalize_schema`] per key before
/// the exact comparison, so a schemars-generated schema's SORTED `required`
/// array doesn't spuriously diverge from the vectors' declaration-order
/// `required`. Only `required` ordering is normalized — everything else stays
/// exact.
pub fn assert_wire_matches_per_key_schema_aware(actual: &Value, expected: &Value, context: &str) {
    let actual_obj = actual
        .as_object()
        .unwrap_or_else(|| panic!("{context}: wire body should be a JSON object"));
    let expected_obj = expected
        .as_object()
        .unwrap_or_else(|| panic!("{context}: expected native request should be a JSON object"));
    for (key, expected_value) in expected_obj {
        let actual_value = actual_obj
            .get(key)
            .unwrap_or_else(|| panic!("{context}: wire body is missing pinned key \"{key}\""));
        assert_eq!(
            crate::helpers::canonicalize_schema(actual_value),
            crate::helpers::canonicalize_schema(expected_value),
            "{context}: wire body field \"{key}\" diverged from fixture (modulo `required` order)"
        );
    }
}
