//! Conformance-vector serde loader.
//!
//! Loads the shared, language-neutral JSON under `conformance/vectors/`,
//! generated from the TypeScript provider contract fixtures by
//! `typescript/packages/_test-suite/src/export-conformance.ts`. The same
//! vectors drive the Rust codec/unit tests and the provider contract suite,
//! keeping the port byte-faithful to the TS reference.
//!
//! The canonical JSON shape (and the subset-match convention applied to the
//! `*_subset` fields) is documented in `conformance/VECTORS.md`. The open /
//! flexible lanes (canonical requests, native wire bodies, recorded
//! responses) are kept as [`serde_json::Value`] — the implementation under
//! test re-serializes its own typed values to `Value` and asserts against
//! these with [`crate::helpers::assert_json_subset`].

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use tokedex_core::types::{ChatResponse, Message};

/// Absolute path to `conformance/vectors`, resolved relative to this crate's
/// manifest directory so any provider crate's tests find the vectors
/// regardless of the working directory the test binary runs in.
pub fn vectors_root() -> PathBuf {
    // <repo>/rust/crates/tokedex-test-suite → up 3 → <repo>.
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../conformance/vectors");
    // Canonicalize for clean diagnostics; fall back to the raw (`..`-laden)
    // path if the directory is somehow absent so the read error points at it.
    path.canonicalize().unwrap_or(path)
}

/// Load and deserialize a vector file by its path relative to
/// [`vectors_root`] (e.g. `"openai/base.json"`). Panics with file context on
/// a read or parse failure — these are test fixtures, a missing/garbled file
/// is a hard error.
pub fn load_json<T: DeserializeOwned>(relative: &str) -> T {
    let path = vectors_root().join(relative);
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("conformance: cannot read {}: {e}", path.display()));
    serde_json::from_str(&text)
        .unwrap_or_else(|e| panic!("conformance: cannot parse {}: {e}", path.display()))
}

/// Load a suite's vectors for a provider as a raw [`Value`] — handy for the
/// few call-sites that want untyped access.
pub fn load_suite_raw(provider: &str, suite: &str) -> Value {
    load_json(&format!("{provider}/{suite}.json"))
}

// ── Manifests ─────────────────────────────────────────────────────────────

/// Per-provider manifest (`<provider>/index.json`): which suites were
/// exported (mirrors the provider's declared capability set).
#[derive(Debug, Clone, Deserialize)]
pub struct ProviderManifest {
    pub provider: String,
    pub suites: Vec<String>,
}

/// Load `<provider>/index.json`.
pub fn load_provider_manifest(provider: &str) -> ProviderManifest {
    load_json(&format!("{provider}/index.json"))
}

// ── Base ──────────────────────────────────────────────────────────────────

/// Wire-shape knobs for providers whose native body diverges from the
/// OpenAI/Anthropic `{ model, messages }` convention (Google: model in the
/// URL path, history under `contents`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireShape {
    pub model_in_wire_body: bool,
    pub wire_messages_key: String,
}

/// A recorded native HTTP response served back to the implementation under
/// test. `body` is the parsed JSON value (SSE bodies live on the streaming
/// suites as raw strings instead).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedResponse {
    pub status: u16,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    pub body: Value,
}

/// The classified `RouterError` a negative case must map to. `kind` is always
/// `"Provider"` for the recorded cases; `subkind` is the exact TS subkind
/// (`Authentication` / `RateLimit` / `ContextWindowExceeded`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpectedError {
    pub kind: String,
    pub subkind: String,
    #[serde(default)]
    pub status_code: Option<u16>,
    #[serde(default)]
    pub retry_after_ms: Option<u64>,
}

/// One error-classification case: serve `response`, expect `expected`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NegativeCase {
    /// `auth401` | `rateLimit429` | `contextOverflow` | `untypedBadRequest`.
    pub case: String,
    pub response: RecordedResponse,
    pub expected: ExpectedError,
}

/// `base.json` — every provider. Non-streaming round-trip + error taxonomy.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseVectors {
    pub provider: String,
    pub suite: String,
    pub wire: WireShape,
    /// Canonical `ChatRequest`.
    pub request: Value,
    /// Native wire body the translator must produce (SUBSET match).
    pub native_request_subset: Value,
    /// Recorded happy-path native response (served to the mock transport).
    pub native_response: Value,
    /// Partial canonical `ChatResponse` to assert (SUBSET match).
    pub expected_response_subset: Value,
    pub negative: Vec<NegativeCase>,
}

/// Load `<provider>/base.json`.
pub fn load_base(provider: &str) -> BaseVectors {
    load_suite(provider, "base")
}

// ── Vision ────────────────────────────────────────────────────────────────

/// `vision.json` — gated on the `vision` capability.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisionVectors {
    pub provider: String,
    pub suite: String,
    /// Request carrying a `{ type: "bytes" }` image part (`data` is a byte
    /// array — see `conformance/VECTORS.md`).
    pub request: Value,
    pub native_response: Value,
    /// Regex SOURCE string the wire body must match (proves the image bytes
    /// were base64-encoded). Recompile with the `regex` crate.
    pub base64_wire_marker: String,
}

/// Load `<provider>/vision.json`.
pub fn load_vision(provider: &str) -> VisionVectors {
    load_suite(provider, "vision")
}

// ── Tool-result images ─────────────────────────────────────────────────────

/// One tool-result-images case: a canonical `request` carrying an array-form
/// tool message (text + image parts), and the native wire body subset the
/// translator must produce (native inline blocks for Anthropic/Google; the
/// deterministic downgrade transform for the OpenAI-wire family).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolResultImagesCase {
    pub name: String,
    pub request: Value,
    pub native_request_subset: Value,
}

/// `tool-result-images.json` — the multimodal tool-result egress pin. The suite
/// runs whenever the provider's fixture data ships it (there is deliberately no
/// `toolResultMultimodal` capability flag — see the design doc §3). Native
/// providers (Anthropic / Google) may additionally carry a `base64WireMarker`;
/// the OpenAI-wire family pins the encoded data URL directly in each subset.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolResultImagesVectors {
    pub provider: String,
    pub suite: String,
    pub cases: Vec<ToolResultImagesCase>,
    #[serde(default)]
    pub base64_wire_marker: Option<String>,
}

/// Load `<provider>/tool-result-images.json`.
pub fn load_tool_result_images(provider: &str) -> ToolResultImagesVectors {
    load_suite(provider, "tool-result-images")
}

// ── Tool-call signature (Gap C, non-stream fixed point) ─────────────────────

/// `tool-call-signature.json` — the Google per-call thought-signature round-trip
/// pin. `request` carries an assistant message whose tool call has a
/// `signature`; `native_request_subset` proves the emitted `functionCall`
/// regains its sibling `thoughtSignature`; `native_response` carries the sibling
/// so the decode read yields `expected_tool_calls[0].signature`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallSignatureVectors {
    pub provider: String,
    pub suite: String,
    pub request: Value,
    pub native_request_subset: Value,
    pub native_response: Value,
    pub expected_tool_calls: Vec<ExpectedToolCall>,
}

/// Load `<provider>/tool-call-signature.json`.
pub fn load_tool_call_signature(provider: &str) -> ToolCallSignatureVectors {
    load_suite(provider, "tool-call-signature")
}

// ── Video (Gap B, input-only, export-only shape) ────────────────────────────

/// One video case: a canonical `request` carrying a user `video` part, and the
/// native wire body subset the translator must produce (Google: `inlineData`
/// for inline bytes, `fileData` for a URL). Deliberately EXPORT-ONLY — no
/// `native_response`, no chat-driving runner (video is input-only).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoCase {
    pub name: String,
    pub request: Value,
    pub native_request_subset: Value,
}

/// `video.json` — the input-only video user-part egress pin (Gap B). Google-only;
/// the suite runs whenever the provider's fixture data ships it (gated on
/// fixture presence, NOT a capability — see the design doc §5/§7). The
/// `base64WireMarker` proves inline bytes were base64-encoded on the wire.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoVectors {
    pub provider: String,
    pub suite: String,
    pub cases: Vec<VideoCase>,
    #[serde(default)]
    pub base64_wire_marker: Option<String>,
}

/// Load `<provider>/video.json`.
pub fn load_video(provider: &str) -> VideoVectors {
    load_suite(provider, "video")
}

// ── Streaming ─────────────────────────────────────────────────────────────

/// `streaming.json` — gated on the `streaming` capability. SSE bodies are
/// recorded verbatim as raw strings.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamingVectors {
    pub provider: String,
    pub suite: String,
    pub request: Value,
    /// When present, each SSE-notation record is sent framed this way instead
    /// of as text (`aws-event-stream`: one AWS event-stream message apiece).
    #[serde(default)]
    pub stream_framing: Option<String>,
    pub basic_streaming_sse_body: String,
    /// One valid delta then a mid-stream failure (malformed line / error
    /// event / premature close).
    pub mid_stream_error_sse_body: String,
    /// When present, the exact classified error the body must surface —
    /// mid-stream sites emit a fixed client-authored string, and every port
    /// must emit the SAME string (byte-exact pin).
    #[serde(default)]
    pub mid_stream_error_expected: Option<MidStreamErrorExpected>,
}

/// The pinned classified result of `mid_stream_error_sse_body`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MidStreamErrorExpected {
    pub subkind: String,
    pub message: String,
}

/// Load `<provider>/streaming.json`.
pub fn load_streaming(provider: &str) -> StreamingVectors {
    load_suite(provider, "streaming")
}

// ── Credential redaction ────────────────────────────────────────

/// Top-level `credential-redaction.json` — shared wire data for the
/// rotating-resolver harness in every language, plus the byte-exact expected
/// safe message and its closed policy.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialRedactionFile {
    pub note: String,
    pub vectors: Vec<CredentialRedactionVector>,
}

/// One provider's rotating-resolver redaction row.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialRedactionVector {
    pub provider: String,
    pub auth_header: String,
    pub value_prefix: String,
    pub first_key: String,
    pub second_key: String,
    pub bystander: String,
    /// Upstream 401 message template; `{key}` / `{bystander}` placeholders.
    pub echo_message: String,
    /// Closed safety contract for the exact expected message.
    pub message_policy: CredentialRedactionMessagePolicy,
    /// The exact safe message the error object must carry.
    pub expected_message: String,
}

/// Closed safety contract for a credential-bearing upstream error message.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum CredentialRedactionMessagePolicy {
    /// Preserve reviewed upstream prose after removing only the exact key.
    RedactedProviderProse,
    /// Discard upstream prose and return an authored safe message.
    FixedSafeMessage,
}

impl CredentialRedactionVector {
    /// Realize the upstream echo message for the key the mock received.
    pub fn render_echo_message(&self, key: &str) -> String {
        self.echo_message
            .replace("{key}", key)
            .replace("{bystander}", &self.bystander)
    }
}

/// Load one provider's row from `credential-redaction.json`.
pub fn load_credential_redaction(provider: &str) -> CredentialRedactionVector {
    let file: CredentialRedactionFile = load_json("credential-redaction.json");
    file.vectors
        .into_iter()
        .find(|v| v.provider == provider)
        .unwrap_or_else(|| panic!("no credential-redaction vector for provider \"{provider}\""))
}

// ── Tool streaming ────────────────────────────────────────────────────────

/// `tool-streaming.json` — gated on `toolCalling` + `streaming`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolStreamingVectors {
    pub provider: String,
    pub suite: String,
    pub request: Value,
    /// As [`StreamingVectors::stream_framing`].
    #[serde(default)]
    pub stream_framing: Option<String>,
    /// Fragmented tool-call deltas the accumulator must assemble.
    pub tool_call_streaming_sse_body: String,
    /// The tool calls the accumulator must reassemble from the SSE body, with
    /// their optional complete per-call signature. Present only where the
    /// vector pins the accumulated result — currently the signed Google case.
    #[serde(default)]
    pub expected_tool_calls: Vec<ExpectedToolCall>,
}

/// Load `<provider>/tool-streaming.json`.
pub fn load_tool_streaming(provider: &str) -> ToolStreamingVectors {
    load_suite(provider, "tool-streaming")
}

// ── Structured output ─────────────────────────────────────────────────────

/// `structured.json` — gated on `structuredOutput`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredVectors {
    pub provider: String,
    pub suite: String,
    /// Request carrying `responseFormat.jsonSchema`.
    pub request: Value,
    pub native_request_subset: Value,
    pub native_response: Value,
    /// Object after `JSON.parse(response.text)` — the cross-provider
    /// JSON-in-text guarantee.
    pub expected_parsed: Value,
}

/// Load `<provider>/structured.json`.
pub fn load_structured(provider: &str) -> StructuredVectors {
    load_suite(provider, "structured")
}

// ── Multiple system messages ──────────────────────────────────────────────

/// `multiple-system.json` — gated on `multipleSystemMessages`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultipleSystemVectors {
    pub provider: String,
    pub suite: String,
    /// Request with 2+ system messages.
    pub request: Value,
    pub native_request_subset: Value,
    pub native_response: Value,
}

/// Load `<provider>/multiple-system.json`.
pub fn load_multiple_system(provider: &str) -> MultipleSystemVectors {
    load_suite(provider, "multiple-system")
}

// ── Parallel tool calls ───────────────────────────────────────────────────

/// One expected canonical tool call (order-preserving). `arguments` is
/// compared after the provider's native argument parsing.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpectedToolCall {
    pub id: String,
    pub name: String,
    pub arguments: Value,
    /// The optional per-call Gemini thought signature (Gap C). Present only on
    /// the signed cases; `None` for every existing tool-call vector.
    #[serde(default)]
    pub signature: Option<String>,
}

/// `parallel-tools.json` — gated on `parallelToolCalls`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParallelToolCallsVectors {
    pub provider: String,
    pub suite: String,
    pub request: Value,
    /// Recorded response carrying 2+ tool calls in one assistant turn.
    pub native_response: Value,
    pub expected_tool_calls: Vec<ExpectedToolCall>,
}

/// Load `<provider>/parallel-tools.json`.
pub fn load_parallel_tool_calls(provider: &str) -> ParallelToolCallsVectors {
    load_suite(provider, "parallel-tools")
}

// ── Reasoning ─────────────────────────────────────────────────────────────

/// Canonical reasoning fields the response must surface. Only the present
/// fields are asserted; when both reasoning + output tokens are pinned, the
/// runner additionally asserts `reasoning_output_tokens <= output_tokens`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpectedReasoning {
    #[serde(default)]
    pub reasoning: Option<String>,
    #[serde(default)]
    pub reasoning_signature: Option<String>,
    #[serde(default)]
    pub reasoning_output_tokens: Option<i64>,
    #[serde(default)]
    pub output_tokens: Option<i64>,
}

/// `reasoning.json` — gated on `reasoning`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReasoningVectors {
    pub provider: String,
    pub suite: String,
    pub request: Value,
    pub native_request_subset: Value,
    pub native_response: Value,
    pub expected_reasoning: ExpectedReasoning,
}

/// Load `<provider>/reasoning.json`.
pub fn load_reasoning(provider: &str) -> ReasoningVectors {
    load_suite(provider, "reasoning")
}

// ── Cache control ─────────────────────────────────────────────────────────

/// `cache-control.json` — gated on the method-bearing `cacheControlHints`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheControlVectors {
    pub provider: String,
    pub suite: String,
    pub request: Value,
    pub native_response: Value,
    /// Substrings that MUST appear in the wire body after
    /// `apply_cache_breakpoints` and be ABSENT without it.
    pub expected_wire_markers: Vec<String>,
}

/// Load `<provider>/cache-control.json`.
pub fn load_cache_control(provider: &str) -> CacheControlVectors {
    load_suite(provider, "cache-control")
}

// ── JSON-Schema strict-patch goldens ──────────────────────────────────────

/// The post-strict-patch result a golden pins.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StrictPatchExpected {
    pub json_schema: Value,
    pub strict_compatible: bool,
}

/// One strict-patch golden: feed `input` to the strict-patcher, assert it
/// produces `expected` byte-for-byte.
#[derive(Debug, Clone, Deserialize)]
pub struct StrictPatchCase {
    pub name: String,
    pub description: String,
    pub input: Value,
    pub expected: StrictPatchExpected,
}

/// `json-schema/strict-patch.json` — the JSON-Schema goldens the Rust
/// `schemars` + strict-patcher must reproduce.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StrictPatchVectors {
    /// End-to-end goldens (equivalent type → schemars → strict-patch must
    /// equal `expected.json_schema`). For these, `input` is the raw zod
    /// output and is often already closed — target `expected.json_schema`.
    pub cases: Vec<StrictPatchCase>,
    /// Generator-agnostic pure-transform vectors: feed `input` to the Rust
    /// strict-patcher; it must emit `expected` byte-for-byte. These exercise
    /// the add-`additionalProperties` / merge-`required` / strip-`$schema` /
    /// incompatibility branches that `cases` cannot.
    pub patcher_cases: Vec<StrictPatchCase>,
}

/// Load `json-schema/strict-patch.json`.
pub fn load_strict_patch() -> StrictPatchVectors {
    load_json("json-schema/strict-patch.json")
}

// ── Run orchestration ────────────────────────────────────────────────────────────────

/// `run/index.json` — the files in the cross-language run suite.
#[derive(Debug, Clone, Deserialize)]
pub struct RunVectorIndex {
    pub suite: String,
    pub files: Vec<String>,
}

/// Load the run suite manifest.
pub fn load_run_index() -> RunVectorIndex {
    load_json("run/index.json")
}

/// A scripted outcome for one invocation of a conformance-vector tool.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum RunToolOutcome {
    Result { result: Value },
    Error { error: String },
}

/// Language-neutral tool data used by the run vectors.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunVectorTool {
    pub name: String,
    pub description: String,
    pub string_parameters: Vec<String>,
    /// `None` deliberately represents a definition-only tool.
    #[serde(default)]
    pub outcomes: Option<Vec<RunToolOutcome>>,
}

/// Portable authoring schema metadata for one typed terminal-output vector.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunVectorOutputSchema {
    pub json_schema: Value,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

/// Input data for one run vector. `max_steps` remains a raw JSON number so the
/// dynamic fractional-negative case can be classified before adapting to the
/// typed Rust `Option<u32>` API.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunVectorInput {
    pub messages: Vec<Message>,
    pub tools: Vec<RunVectorTool>,
    #[serde(default)]
    pub max_steps: Option<Value>,
    #[serde(default)]
    pub output_schema: Option<RunVectorOutputSchema>,
}

/// One scripted run case and its TypeScript-generated golden projection.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunVectorCase {
    pub name: String,
    pub description: String,
    pub input: RunVectorInput,
    pub responses: Vec<ChatResponse>,
    pub expected: Value,
}

/// `run/behavior.json`.
#[derive(Debug, Clone, Deserialize)]
pub struct RunBehaviorVectors {
    pub note: String,
    pub cases: Vec<RunVectorCase>,
}

/// Load all buffered run-orchestration behavior vectors.
pub fn load_run_behavior() -> RunBehaviorVectors {
    load_json("run/behavior.json")
}

/// Load all buffered structured-terminal-output vectors.
pub fn load_run_terminal_output() -> RunBehaviorVectors {
    load_json("run/terminal-output.json")
}

/// One provider stream scripted by `run/stream-events.json`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunStreamScript {
    pub deltas: Vec<tokedex_core::types::ChatDelta>,
    #[serde(default)]
    pub error_after_deltas: Option<String>,
}

/// Input data for one streamed-run vector.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunStreamVectorInput {
    pub messages: Vec<Message>,
    pub tools: Vec<RunVectorTool>,
    #[serde(default)]
    pub max_steps: Option<u32>,
    #[serde(default)]
    pub output_schema: Option<RunVectorOutputSchema>,
    #[serde(default)]
    pub abort_before_start: bool,
}

/// One streamed-run script and its generated golden event projection.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunStreamVectorCase {
    pub name: String,
    pub description: String,
    pub input: RunStreamVectorInput,
    pub streams: Vec<RunStreamScript>,
    pub expected: Value,
}

/// `run/stream-events.json`.
#[derive(Debug, Clone, Deserialize)]
pub struct RunStreamVectors {
    pub note: String,
    pub cases: Vec<RunStreamVectorCase>,
}

/// Load all streamed-run event-order and terminal-semantics vectors.
pub fn load_run_stream_events() -> RunStreamVectors {
    load_json("run/stream-events.json")
}

// ── Internal ──────────────────────────────────────────────────────────────

fn load_suite<T: DeserializeOwned>(provider: &str, suite: &str) -> T {
    load_json(&format!("{provider}/{suite}.json"))
}

// ── Gateway dialects ──────────────────────────────────────────────────────

/// One dialect's tool-call-signature case (`gateway-dialects/tool-call-signature.json`).
///
/// Language-neutral: `egress.response` is canonical IR, `ingress.wire_request`
/// is a complete SERVER-dialect request body, so every language runs the same
/// three fixed points (signed survives, unsigned emits no key, empty is absent)
/// through its own codecs.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayDialectSignatureCase {
    pub name: String,
    pub description: String,
    pub egress: GatewayDialectEgress,
    pub ingress: GatewayDialectIngress,
}

/// Egress half: canonical IR in, the exact expected wire tool-call object out.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayDialectEgress {
    pub response: ChatResponse,
    /// The WHOLE expected wire tool-call object (EXACT match — a missing key is
    /// the point of the unsigned/empty cases).
    pub expected_tool_call_wire: Value,
}

/// Ingress half: a complete dialect request body in, expected IR tool calls out.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayDialectIngress {
    pub wire_request: Value,
    pub expected_tool_calls: Vec<Value>,
}

/// All cases for one server dialect.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayDialectSignatureDialect {
    pub dialect: String,
    /// Documentation-only: where the signature lives on this dialect's wire.
    pub signature_wire_path: String,
    pub tool_call_wire_path: String,
    pub echo_shape: String,
    pub cases: Vec<GatewayDialectSignatureCase>,
}

/// `gateway-dialects/tool-call-signature.json`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayDialectSignatureVectors {
    pub suite: String,
    pub name: String,
    pub meta: GatewayDialectMeta,
    /// The signature string the signed cases use.
    pub signature: String,
    pub dialects: Vec<GatewayDialectSignatureDialect>,
}

/// The encode meta every dialect egress is run with.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayDialectMeta {
    pub id: String,
    pub model: String,
    pub created: i64,
}

/// Load `gateway-dialects/tool-call-signature.json`.
pub fn load_gateway_dialect_signatures() -> GatewayDialectSignatureVectors {
    load_json("gateway-dialects/tool-call-signature.json")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vectors_root_exists() {
        let root = vectors_root();
        assert!(
            root.join("index.json").is_file(),
            "missing {}/index.json",
            root.display()
        );
    }

    #[test]
    fn loads_every_declared_suite_for_every_provider() {
        for provider in ["openai", "anthropic", "google", "local-llm"] {
            let manifest = load_provider_manifest(provider);
            assert_eq!(manifest.provider, provider);
            assert!(manifest.suites.contains(&"base".to_string()));
            // Each declared suite file must deserialize into its typed struct.
            for suite in &manifest.suites {
                match suite.as_str() {
                    "base" => {
                        let b = load_base(provider);
                        assert_eq!(b.provider, provider);
                        // Only the Messages wire carries the untyped 400 case.
                        let expected = if provider == "anthropic" { 4 } else { 3 };
                        assert_eq!(b.negative.len(), expected);
                    }
                    "vision" => {
                        assert!(!load_vision(provider).base64_wire_marker.is_empty());
                    }
                    "streaming" => {
                        assert!(!load_streaming(provider).basic_streaming_sse_body.is_empty());
                    }
                    "tool-streaming" => {
                        assert!(
                            !load_tool_streaming(provider)
                                .tool_call_streaming_sse_body
                                .is_empty()
                        );
                    }
                    "structured" => {
                        assert!(load_structured(provider).expected_parsed.is_object());
                    }
                    "multiple-system" => {
                        let _ = load_multiple_system(provider);
                    }
                    "parallel-tools" => {
                        assert!(
                            !load_parallel_tool_calls(provider)
                                .expected_tool_calls
                                .is_empty()
                        );
                    }
                    "reasoning" => {
                        let _ = load_reasoning(provider);
                    }
                    "cache-control" => {
                        assert!(
                            !load_cache_control(provider)
                                .expected_wire_markers
                                .is_empty()
                        );
                    }
                    "tool-result-images" => {
                        assert!(!load_tool_result_images(provider).cases.is_empty());
                    }
                    "tool-call-signature" => {
                        assert!(
                            !load_tool_call_signature(provider)
                                .expected_tool_calls
                                .is_empty()
                        );
                    }
                    "video" => {
                        assert!(!load_video(provider).cases.is_empty());
                    }
                    other => panic!("unknown suite {other} in {provider} manifest"),
                }
            }
        }
    }

    #[test]
    fn base_negative_cases_carry_expected_subkinds() {
        let base = load_base("openai");
        let kinds: Vec<&str> = base
            .negative
            .iter()
            .map(|n| n.expected.subkind.as_str())
            .collect();
        assert!(kinds.contains(&"Authentication"));
        assert!(kinds.contains(&"RateLimit"));
        assert!(kinds.contains(&"ContextWindowExceeded"));
        let rl = base
            .negative
            .iter()
            .find(|n| n.case == "rateLimit429")
            .unwrap();
        assert_eq!(rl.expected.retry_after_ms, Some(5000));
    }

    #[test]
    fn loads_strict_patch_goldens() {
        let sp = load_strict_patch();
        assert!(!sp.cases.is_empty());
        assert!(!sp.patcher_cases.is_empty());
        // The patcher cases must exercise both compatible and incompatible
        // outcomes (the whole point of the generator-agnostic set).
        assert!(
            sp.patcher_cases
                .iter()
                .any(|c| c.expected.strict_compatible)
        );
        assert!(
            sp.patcher_cases
                .iter()
                .any(|c| !c.expected.strict_compatible)
        );
    }

    #[test]
    fn loads_gateway_dialect_signature_vectors() {
        let v = load_gateway_dialect_signatures();
        assert_eq!(v.suite, "gateway-dialects");
        let dialects: Vec<&str> = v.dialects.iter().map(|d| d.dialect.as_str()).collect();
        assert!(dialects.contains(&"openai-chat"));
        assert!(dialects.contains(&"responses"));
        assert!(dialects.contains(&"anthropic"));
        for d in &v.dialects {
            assert_eq!(d.cases.len(), 3, "each dialect pins all three fixed points");
        }
    }
}
