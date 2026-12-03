//! Tool definitions + schema generation.
//!
//! Port of `core/src/tools.ts` (the `tool()` factory + `ToolDef` shape) and the
//! schema-generation half of `core/src/structured.ts`. This is the layer that
//! **generates** the raw JSON Schema (via `schemars`) which is then fed into the
//! signed-off [`crate::json_schema::strict_patch`] — i.e. the schemars-vs-zod
//! divergence point. We reconcile layout differences in **generation /
//! normalization** (`normalize_schema_node`), never by blind-patching schemars
//! output:
//!
//! * `schemars` adds a `$schema` root + per-type `title` annotations that
//!   `zod-to-json-schema` omits → stripped.
//! * `schemars` adds numeric `format` hints (`"double"`, `"uint32"`, …) that the
//!   zod goldens don't carry → stripped (semantic string formats are kept).
//! * numeric bounds are retained, including unsigned integers' nonnegative
//!   domain and caller-authored range constraints.
//! * a Rust `///` doc comment becomes a schema `description` (zod only adds one
//!   via explicit `.describe()`). v1 **keeps** it — `description` is benign,
//!   strict-mode-legal, and a faithful surfacing of user intent; it is NOT
//!   stripped. (Golden fidelity tests use doc-comment-free types.)
//! * `Option<T>` defaults to a `["T","null"]` type union in `schemars`; we set
//!   `option_add_null_type = false` so it matches zod `.optional()` (the property
//!   is simply absent from `required`, which `strict_patch` then flags
//!   incompatible). Use [`nullable_schema`] for a required field that can be null.
//! * nested named types default to `$ref` + a `definitions` block in `schemars`;
//!   we set `inline_subschemas = true` so the output is inlined like the zod
//!   goldens (recursive types fall back to a `$ref`, which `strict_patch`
//!   correctly flags strict-incompatible).
//!
//! Known irreducible divergence: without the `preserve_order` feature on
//! `serde_json` + `schemars`, object keys and the `required` array come out in
//! sorted (not declaration) order. This is semantically irrelevant to provider
//! strict mode (`required` is a set), so equality against the zod goldens is
//! asserted modulo `required`-array order. See the module tests + the note
//! flagged to the team.

use std::future::Future;
use std::sync::Arc;

use futures::future::BoxFuture;
use schemars::JsonSchema;
use schemars::r#gen::SchemaGenerator;
use schemars::schema::{Schema, SchemaObject, SubschemaValidation};
use serde::de::DeserializeOwned;
use serde::ser::SerializeStruct;
use serde::{Deserialize, Serialize, Serializer};
use serde_json::Value;

use crate::errors::{BoxError, ConfigurationErrorSubkind, RouterError};
use crate::ir::Presence;
use crate::json_schema::{StrictPatchResult, strict_patch};

/// The type-erased `execute` closure stored on a [`ToolDef`].
///
/// `Arc` (not `Box`) so [`ToolDef`] stays `Clone`. Takes the model's raw
/// arguments as a [`Value`] and returns the tool result as a [`Value`]. The
/// typed [`tool`] factory wraps a `Fn(T) -> impl Future` into this shape,
/// deserializing `Value → T` inside and surfacing a deserialize failure as an
/// [`ArgValidationError`] (a downcastable marker so `run` can classify
/// it as `ToolExecution { subkind: ArgValidationFailed }`).
pub type BoxedExecute =
    Arc<dyn Fn(Value) -> BoxFuture<'static, Result<Value, BoxError>> + Send + Sync>;

/// A type-erased tool invocation split at the validation/execution boundary.
///
/// Calling this function validates and deserializes the model arguments
/// synchronously. Only a successful result contains the future that invokes the
/// user callback. [`crate::run_stream`] uses this seam to guarantee that
/// argument-validation failures are reported before `tool.started`, while
/// callback failures are reported after it.
type BoxedPrepareExecute = Arc<
    dyn Fn(Value) -> Result<BoxFuture<'static, Result<Value, BoxError>>, BoxError> + Send + Sync,
>;

/// Marker error wrapping a tool-argument deserialization failure.
///
/// `run` downcasts the boxed error returned by [`BoxedExecute`]: a
/// `ArgValidationError` → `ToolExecution { ArgValidationFailed }`; anything else
/// → `ToolExecution { ExecuteFailed }`. This keeps the pinned
/// `Result<Value, BoxError>` erased signature while preserving the TS
/// validation-vs-execution distinction.
#[derive(Debug)]
pub struct ArgValidationError(pub BoxError);

impl std::fmt::Display for ArgValidationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "tool argument validation failed: {}", self.0)
    }
}

impl std::error::Error for ArgValidationError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(self.0.as_ref())
    }
}

/// A tool the model may call.
///
/// `parameters` is the strict-patched JSON Schema (the TS `jsonSchema`,
/// generated + cached at construction by [`tool`]). `execute` is the optional,
/// type-erased callback: present → `run` invokes it; absent → the user runs
/// the tool themselves (`run` raises `NoExecuteCallback`).
///
/// `Serialize`/`Deserialize`/`PartialEq`/`Debug` are hand-written to cover only
/// the data fields — the closure is ignored (deserialization yields
/// `execute: None`), so [`ToolDef`] round-trips as data exactly like the TS
/// `ToolDef` wire shape inside `ChatRequest`.
#[derive(Clone)]
pub struct ToolDef {
    /// The tool name the model targets.
    pub name: String,
    /// Human/model-facing description.
    pub description: String,
    /// The strict-patched JSON Schema for the tool's arguments.
    pub parameters: Presence<Value>,
    /// Whether `parameters` is compatible with provider "strict" mode.
    pub strict_compatible: Option<bool>,
    /// A caller-authored cache boundary on this tool declaration.
    pub prompt_cache_breakpoint: Option<crate::types::PromptCacheBreakpoint>,
    /// The type-erased execute callback, if supplied.
    execute: Option<BoxedExecute>,
    /// The same callback split at its synchronous argument-validation boundary.
    prepare_execute: Option<BoxedPrepareExecute>,
}

impl ToolDef {
    /// The type-erased execute callback, if this tool carries one.
    #[must_use]
    pub fn execute(&self) -> Option<&BoxedExecute> {
        self.execute.as_ref()
    }

    /// Validate arguments and prepare the callback future without polling it.
    ///
    /// Crate-private because the ordinary public callback surface remains
    /// [`ToolDef::execute`]; this is an orchestration ordering seam.
    pub(crate) fn prepare_execution(
        &self,
        arguments: Value,
    ) -> Option<Result<BoxFuture<'static, Result<Value, BoxError>>, BoxError>> {
        self.prepare_execute
            .as_ref()
            .map(|prepare| prepare(arguments))
    }

    /// Whether this tool has an executable callback (for `run`'s
    /// `NoExecuteCallback` check).
    #[must_use]
    pub fn has_execute(&self) -> bool {
        self.execute.is_some()
    }

    /// Build a **data-only** [`ToolDef`] from a pre-built JSON Schema, with no
    /// execute callback. For forwarding client/gateway-provided tool definitions
    /// verbatim (gateway ingress + provider decode paths).
    ///
    /// The schema is taken **as-is** — it is NOT analyzed or strict-patched, so
    /// `strict_compatible` is conservatively `false` (use [`tool`] /
    /// [`tool_without_execute`] to generate + strict-patch from a Rust type). A
    /// caller that already knows the schema is strict-closed can set the flag on
    /// the returned value.
    #[must_use]
    pub fn passthrough(
        name: impl Into<String>,
        description: impl Into<String>,
        parameters: Value,
    ) -> Self {
        ToolDef {
            prompt_cache_breakpoint: None,
            name: name.into(),
            description: description.into(),
            parameters: if parameters.is_null() {
                Presence::Null
            } else {
                Presence::Value(parameters)
            },
            strict_compatible: Some(false),
            execute: None,
            prepare_execute: None,
        }
    }
}

impl std::fmt::Debug for ToolDef {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ToolDef")
            .field("name", &self.name)
            .field("description", &self.description)
            .field("parameters", &self.parameters)
            .field("strict_compatible", &self.strict_compatible)
            .field("prompt_cache_breakpoint", &self.prompt_cache_breakpoint)
            .field("execute", &self.execute.as_ref().map(|_| "<fn>"))
            .finish()
    }
}

impl PartialEq for ToolDef {
    /// Equality over the data fields only — the closure is intentionally ignored
    /// (closures have no meaningful equality; `ChatRequest`'s derived `PartialEq`
    /// relies on this).
    fn eq(&self, other: &Self) -> bool {
        self.name == other.name
            && self.description == other.description
            && self.parameters == other.parameters
            && self.strict_compatible == other.strict_compatible
            && self.prompt_cache_breakpoint == other.prompt_cache_breakpoint
    }
}

impl Serialize for ToolDef {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        // Data fields only, camelCase — matches the TS `ToolDef` wire shape.
        let mut state = serializer.serialize_struct(
            "ToolDef",
            2 + usize::from(!self.parameters.is_absent())
                + usize::from(self.strict_compatible.is_some())
                + usize::from(self.prompt_cache_breakpoint.is_some()),
        )?;
        state.serialize_field("name", &self.name)?;
        state.serialize_field("description", &self.description)?;
        if !self.parameters.is_absent() {
            state.serialize_field("parameters", &self.parameters)?;
        }
        if let Some(strict) = self.strict_compatible {
            state.serialize_field("strictCompatible", &strict)?;
        }
        if let Some(marker) = &self.prompt_cache_breakpoint {
            state.serialize_field("promptCacheBreakpoint", marker)?;
        }
        state.end()
    }
}

impl<'de> Deserialize<'de> for ToolDef {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct ToolDefData {
            name: String,
            description: String,
            #[serde(default)]
            parameters: Presence<Value>,
            strict_compatible: Option<bool>,
            #[serde(default)]
            prompt_cache_breakpoint: Option<crate::types::PromptCacheBreakpoint>,
        }
        let data = ToolDefData::deserialize(deserializer)?;
        Ok(ToolDef {
            name: data.name,
            description: data.description,
            parameters: data.parameters,
            strict_compatible: data.strict_compatible,
            prompt_cache_breakpoint: data.prompt_cache_breakpoint,
            execute: None,
            prepare_execute: None,
        })
    }
}

/// The result of generating a strict-patched schema for a user type.
#[derive(Clone, Debug, PartialEq)]
pub struct GeneratedSchema {
    /// The strict-patched JSON Schema.
    pub json_schema: Value,
    /// Whether the schema is provider strict-mode compatible.
    pub strict_compatible: bool,
}

/// Generate `T`'s JSON Schema via `schemars`, normalize it to the zod-equivalent
/// layout, and run [`strict_patch`]. Shared by [`tool`] and [`structured_schema`].
#[must_use]
pub fn schema_for<T: JsonSchema>() -> GeneratedSchema {
    let raw = generate_raw_schema::<T>();
    let StrictPatchResult {
        json_schema,
        strict_compatible,
    } = strict_patch(&raw);
    GeneratedSchema {
        json_schema,
        strict_compatible,
    }
}

/// Generate the schema for a required field that can be null.
///
/// Use `#[schemars(schema_with = "tokedex::nullable_schema::<String>")]` on an
/// `Option<String>` field. Schemars treats the custom schema as required, and
/// the value can be either `T` or null.
pub fn nullable_schema<T: JsonSchema>(generator: &mut SchemaGenerator) -> Schema {
    SchemaObject {
        subschemas: Some(Box::new(SubschemaValidation {
            any_of: Some(vec![
                generator.subschema_for::<T>(),
                <()>::json_schema(generator),
            ]),
            ..Default::default()
        })),
        ..Default::default()
    }
    .into()
}

/// The schema-generation half of `structured()`: generate + normalize +
/// strict-patch a user type's schema for `ResponseFormat::JsonSchema`.
///
/// Provider strict modes only accept an **object** as the top-level response
/// schema, so a bare primitive / array is rejected up-front with an actionable
/// [`RouterError::Configuration`] rather than letting the provider 400.
pub fn structured_schema<T: JsonSchema>() -> Result<GeneratedSchema, RouterError> {
    let generated = schema_for::<T>();
    if generated.json_schema.get("type").and_then(Value::as_str) != Some("object") {
        let observed = generated
            .json_schema
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        return Err(RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: format!(
                "structured() requires an object schema; got \"{observed}\". \
                 Wrap your type in a struct (or use chat() and parse manually)."
            ),
            source: None,
        });
    }
    Ok(generated)
}

/// Compile the caller's native schema, preserving its optional and extra fields.
/// Provider-facing strict schemas may strengthen those fields; local structured
/// and run validation must use the original constraints.
pub(crate) fn output_validator<T: JsonSchema>() -> Result<jsonschema::Validator, RouterError> {
    jsonschema::options()
        .with_draft(jsonschema::Draft::Draft7)
        .build(&generate_raw_schema::<T>())
        .map_err(|_| RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: "structured output schema is invalid".into(),
            source: None,
        })
}

/// Create a [`ToolDef`] from a typed argument struct and an `async` execute
/// callback. Direct port of TS `tool({ name, description, parameters, execute })`.
///
/// `T`'s schema is generated via `schemars`, normalized, strict-patched, and
/// cached. The typed closure is erased into [`BoxedExecute`]: each invocation
/// deserializes the raw `Value` into `T` (failure → [`ArgValidationError`]), runs
/// the callback, and serializes the result back to a `Value`.
pub fn tool<T, F, Fut, R, E>(
    name: impl Into<String>,
    description: impl Into<String>,
    execute: F,
) -> ToolDef
where
    T: JsonSchema + DeserializeOwned + Send + 'static,
    F: Fn(T) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<R, E>> + Send + 'static,
    R: Serialize + 'static,
    E: Into<BoxError> + 'static,
{
    let GeneratedSchema {
        json_schema,
        strict_compatible,
    } = schema_for::<T>();
    let execute = Arc::new(execute);
    let validator = jsonschema::options()
        .with_draft(jsonschema::Draft::Draft7)
        .build(&generate_raw_schema::<T>());
    let prepare_execute: BoxedPrepareExecute = Arc::new(move |args: Value| {
        if !validator
            .as_ref()
            .is_ok_and(|validator| validator.is_valid(&args))
        {
            return Err(Box::new(ArgValidationError(Box::new(std::io::Error::other(
                "tool arguments do not satisfy the declared parameter schema",
            )))) as BoxError);
        }
        let execute = Arc::clone(&execute);
        let typed: T = serde_json::from_value(args)
            .map_err(|e| Box::new(ArgValidationError(Box::new(e))) as BoxError)?;
        Ok(Box::pin(async move {
            let result = (*execute)(typed).await.map_err(Into::into)?;
            let value = serde_json::to_value(result).map_err(|e| Box::new(e) as BoxError)?;
            Ok(value)
        }))
    });
    let erased: BoxedExecute = {
        let prepare_execute = Arc::clone(&prepare_execute);
        Arc::new(move |args: Value| match prepare_execute(args) {
            Ok(future) => future,
            Err(error) => Box::pin(async move { Err(error) }),
        })
    };
    ToolDef {
        prompt_cache_breakpoint: None,
        name: name.into(),
        description: description.into(),
        parameters: Presence::Value(json_schema),
        strict_compatible: Some(strict_compatible),
        execute: Some(erased),
        prepare_execute: Some(prepare_execute),
    }
}

/// Create a [`ToolDef`] with no execute callback — the user runs the tool
/// themselves (`run` raises `NoExecuteCallback` if it encounters one).
/// Mirrors the TS `tool()` call with `execute` omitted (the key is absent, not
/// present-but-undefined).
#[must_use]
pub fn tool_without_execute<T: JsonSchema>(
    name: impl Into<String>,
    description: impl Into<String>,
) -> ToolDef {
    let GeneratedSchema {
        json_schema,
        strict_compatible,
    } = schema_for::<T>();
    ToolDef {
        prompt_cache_breakpoint: None,
        name: name.into(),
        description: description.into(),
        parameters: Presence::Value(json_schema),
        strict_compatible: Some(strict_compatible),
        execute: None,
        prepare_execute: None,
    }
}

// ── schemars generation + zod-layout normalization ─────────────────────────

pub(crate) fn generate_raw_schema<T: JsonSchema>() -> Value {
    // draft-07 (the zod-to-json-schema target family), with subschemas inlined
    // and `Option<T>` kept as a plain optional (no `null` type union) so the
    // output layout matches `zod-to-json-schema`.
    let settings = schemars::r#gen::SchemaSettings::draft07().with(|s| {
        s.inline_subschemas = true;
        s.option_add_null_type = false;
    });
    let generator = settings.into_generator();
    let root = generator.into_root_schema_for::<T>();
    let mut value = serde_json::to_value(root).expect("schemars schema serializes to JSON");
    normalize_schema_node(&mut value);
    value
}

/// Recursively strip the schemars-only annotations that the zod goldens don't
/// carry (`$schema`, `title`, numeric `format`), recursing only into
/// schema-bearing positions (so a *property literally named* `title` is never
/// removed).
fn normalize_schema_node(node: &mut Value) {
    match node {
        Value::Array(arr) => {
            for item in arr.iter_mut() {
                normalize_schema_node(item);
            }
        }
        Value::Object(map) => {
            map.remove("$schema");
            map.remove("title");
            // schemars emits an empty `definitions` block once subschemas are
            // inlined; drop it (a non-empty one means a recursive type kept a
            // `$ref`, which strict_patch flags incompatible regardless).
            if matches!(map.get("definitions"), Some(Value::Object(d)) if d.is_empty()) {
                map.remove("definitions");
            }
            if matches!(map.get("format"), Some(Value::String(fmt)) if is_numeric_format(fmt)) {
                map.remove("format");
            }
            // Recurse into schema-bearing positions only.
            if let Some(Value::Object(props)) = map.get_mut("properties") {
                for value in props.values_mut() {
                    normalize_schema_node(value);
                }
            }
            if let Some(items) = map.get_mut("items") {
                normalize_schema_node(items);
            }
            for combinator in ["anyOf", "oneOf", "allOf"] {
                if let Some(Value::Array(arr)) = map.get_mut(combinator) {
                    for variant in arr.iter_mut() {
                        normalize_schema_node(variant);
                    }
                }
            }
            if let Some(ap) = map.get_mut("additionalProperties")
                && ap.is_object()
            {
                normalize_schema_node(ap);
            }
            if let Some(Value::Object(defs)) = map.get_mut("definitions") {
                for value in defs.values_mut() {
                    normalize_schema_node(value);
                }
            }
        }
        _ => {}
    }
}

fn is_numeric_format(fmt: &str) -> bool {
    matches!(
        fmt,
        "double"
            | "float"
            | "int8"
            | "int16"
            | "int32"
            | "int64"
            | "int128"
            | "uint8"
            | "uint16"
            | "uint32"
            | "uint64"
            | "uint128"
            | "int"
            | "uint"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use schemars::JsonSchema;
    use serde::Deserialize;
    use serde_json::json;

    // ── schemars-vs-zod divergence probes (architect re-review items) ───────

    // Native numeric domains and caller-authored ranges survive both schema
    // and tool generation.
    #[derive(JsonSchema, Deserialize)]
    struct ProbeInts {
        #[allow(dead_code)]
        count: u32,
        #[allow(dead_code)]
        small: u8,
        #[allow(dead_code)]
        big: i64,
        #[allow(dead_code)]
        signed: i32,
        #[schemars(range(min = 1, max = 5))]
        #[allow(dead_code)]
        rated: u32,
    }

    // Probe 2 — unit enum. schemars emits `{type:string, enum:[...]}` (matching
    // zod `z.enum`), NOT `oneOf`/`const`.
    #[derive(JsonSchema, Deserialize)]
    enum ProbeColor {
        Red,
        Green,
        Blue,
    }

    // Probe 3 — defaulted (optional) field. schemars emits the `default`, omits
    // the field from `required`; `normalize` preserves `default`; `strict_patch`
    // flags strict-incompatible (no silent optional→required promotion).
    #[derive(JsonSchema, Deserialize)]
    struct ProbeDefault {
        #[allow(dead_code)]
        name: String,
        #[serde(default)]
        #[allow(dead_code)]
        verbose: bool,
    }

    // Probe 4 — recursive type. `inline_subschemas` can't inline a cycle, so
    // schemars keeps a single `$ref` (+ `definitions`); `strict_patch` flags it
    // incompatible (any `#`/`#/…` ref disqualifies strict).
    #[derive(JsonSchema, Deserialize)]
    struct ProbeNode {
        #[allow(dead_code)]
        value: String,
        #[allow(dead_code)]
        children: Vec<ProbeNode>,
    }

    // Probe 6 — non-alphabetical field names, so a `required`-ordering regression
    // is actually caught (schemars sorts `required`; zod/vectors are declaration
    // order).
    #[derive(JsonSchema, Deserialize)]
    struct ProbeNonAlpha {
        #[allow(dead_code)]
        zebra: String,
        #[allow(dead_code)]
        apple: String,
    }

    #[tokio::test]
    async fn generated_schema_and_public_tool_preserve_and_enforce_explicit_numeric_ranges() {
        let generated = schema_for::<ProbeInts>();
        assert!(generated.strict_compatible);
        for field in ["big", "signed"] {
            assert_eq!(
                generated.json_schema["properties"][field],
                json!({"type":"integer"})
            );
        }
        for field in ["count", "small"] {
            assert_eq!(
                generated.json_schema["properties"][field],
                json!({"type":"integer","minimum":0.0})
            );
        }
        let rated = &generated.json_schema["properties"]["rated"];
        assert_eq!(rated["minimum"].as_f64(), Some(1.0));
        assert_eq!(rated["maximum"].as_f64(), Some(5.0));
        assert!(rated.get("format").is_none());
        let definition = tool_without_execute::<ProbeInts>("rate", "Rate the fixture.");
        assert_eq!(definition.parameters.as_ref(), Some(&generated.json_schema));
        assert_eq!(definition.strict_compatible, Some(true));
        assert_eq!(
            structured_schema::<ProbeInts>().unwrap().json_schema,
            generated.json_schema
        );
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let executed = calls.clone();
        let definition = tool::<ProbeInts, _, _, _, std::convert::Infallible>(
            "rate",
            "Rate the fixture.",
            move |input| {
                executed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                async move { Ok(input.rated) }
            },
        );
        assert_eq!(definition.parameters.as_ref(), Some(&generated.json_schema));
        let execute = definition.execute.as_ref().unwrap();
        for rating in [1, 5] {
            let arguments = json!({"count":0,"small":0,"big":0,"signed":0,"rated":rating,"ignored":"allowed by the original schema"});
            assert_eq!(execute(arguments).await.unwrap(), json!(rating));
        }
        for rating in [0, 6] {
            let arguments = json!({"count":0,"small":0,"big":0,"signed":0,"rated":rating});
            assert!(
                execute(arguments)
                    .await
                    .unwrap_err()
                    .downcast_ref::<ArgValidationError>()
                    .is_some()
            );
        }
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[test]
    fn probe_unit_enum_matches_zod_string_enum() {
        let generated = schema_for::<ProbeColor>();
        assert_eq!(
            generated.json_schema,
            json!({ "type": "string", "enum": ["Red", "Green", "Blue"] })
        );
        assert!(
            generated.json_schema.get("oneOf").is_none(),
            "must not be oneOf"
        );
        assert!(
            generated.json_schema.get("const").is_none(),
            "must not be const"
        );
    }

    #[test]
    fn probe_defaulted_field_preserves_default_and_is_incompatible() {
        let generated = schema_for::<ProbeDefault>();
        assert!(
            !generated.strict_compatible,
            "optional/defaulted field disqualifies strict"
        );
        assert_eq!(
            generated.json_schema["properties"]["verbose"]["default"],
            json!(false)
        );
        let required: Vec<&str> = generated.json_schema["required"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(
            required,
            vec!["name"],
            "defaulted field must NOT be promoted to required"
        );
    }

    #[test]
    fn probe_recursive_type_is_incompatible_via_single_ref() {
        let generated = schema_for::<ProbeNode>();
        assert!(
            !generated.strict_compatible,
            "recursive $ref disqualifies strict"
        );
        // The recursion surfaces as a `$ref` under children.items, left untouched.
        assert!(
            generated.json_schema["properties"]["children"]["items"]
                .get("$ref")
                .is_some(),
            "expected a $ref for the recursive child: {}",
            generated.json_schema
        );
    }

    #[test]
    fn probe_non_alphabetical_required_needs_canonicalization() {
        let generated = schema_for::<ProbeNonAlpha>();
        let required: Vec<&str> = generated.json_schema["required"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        // schemars sorts `required` → ["apple","zebra"], NOT declaration order.
        assert_eq!(
            required,
            vec!["apple", "zebra"],
            "schemars sorts required alphabetically"
        );
        // Declaration-order expectation only matches after canonicalization — this
        // is exactly why codec/provider asserts must use the shared schema helper.
        let declaration_order = json!({
            "type": "object",
            "properties": { "zebra": { "type": "string" }, "apple": { "type": "string" } },
            "required": ["zebra", "apple"],
            "additionalProperties": false
        });
        assert_ne!(
            generated.json_schema, declaration_order,
            "raw Value-eq differs on required order"
        );
        assert_eq!(
            canon(generated.json_schema.clone()),
            canon(declaration_order),
            "equal after canonicalizing required-order"
        );
    }

    // Probe 5 — doc-comment leak. schemars renders a Rust `///` doc comment as a
    // schema `description` (zod only adds one via explicit `.describe()`). v1
    // KEEPS it: `description` is benign, OpenAI-strict-legal, and a faithful
    // surfacing of user intent (the analog of `.describe()`); we do NOT strip it.
    // It's a superset of the bare zod goldens, so golden fidelity tests use
    // doc-comment-free types. Documented here so the behavior is explicit.
    mod doc_leak {
        use super::*;

        /// A documented city argument.
        #[derive(JsonSchema, Deserialize)]
        struct Documented {
            /// The city name.
            #[allow(dead_code)]
            city: String,
        }

        #[test]
        fn probe_doc_comment_leaks_as_description() {
            let generated = schema_for::<Documented>();
            assert_eq!(
                generated.json_schema["description"],
                json!("A documented city argument.")
            );
            assert_eq!(
                generated.json_schema["properties"]["city"]["description"],
                json!("The city name.")
            );
            // Still strict-compatible — `description` doesn't disqualify strict.
            assert!(generated.strict_compatible);
        }
    }

    // ── test argument types (equivalents of the zod golden source schemas) ──

    #[derive(JsonSchema, Deserialize)]
    struct OneProp {
        #[allow(dead_code)]
        city: String,
    }
    #[derive(JsonSchema, Deserialize)]
    struct TwoProps {
        #[allow(dead_code)]
        city: String,
        #[allow(dead_code)]
        country: String,
    }
    #[derive(JsonSchema, Deserialize)]
    struct CityInfo {
        #[allow(dead_code)]
        city: String,
        #[allow(dead_code)]
        population: f64,
    }
    #[derive(JsonSchema, Deserialize)]
    struct Address {
        #[allow(dead_code)]
        street: String,
    }
    #[derive(JsonSchema, Deserialize)]
    struct User {
        #[allow(dead_code)]
        name: String,
        #[allow(dead_code)]
        address: Address,
    }
    #[derive(JsonSchema, Deserialize)]
    struct NestedHolder {
        #[allow(dead_code)]
        user: User,
    }
    #[derive(JsonSchema, Deserialize)]
    struct Item {
        #[allow(dead_code)]
        id: String,
    }
    #[derive(JsonSchema, Deserialize)]
    struct ArrayHolder {
        #[allow(dead_code)]
        items: Vec<Item>,
    }
    #[derive(JsonSchema, Deserialize)]
    struct OptionalProp {
        #[allow(dead_code)]
        a: String,
        #[allow(dead_code)]
        b: Option<String>,
    }
    #[derive(JsonSchema, Deserialize)]
    struct Echo {
        value: String,
    }

    // ── helpers ─────────────────────────────────────────────────────────────

    /// Load a `cases[]` golden by name from the shared conformance vectors.
    fn golden(name: &str) -> (Value, bool) {
        #[derive(Deserialize)]
        struct Goldens {
            cases: Vec<Case>,
        }
        #[derive(Deserialize)]
        struct Case {
            name: String,
            expected: Expected,
        }
        #[derive(Deserialize)]
        struct Expected {
            #[serde(rename = "jsonSchema")]
            json_schema: Value,
            #[serde(rename = "strictCompatible")]
            strict_compatible: bool,
        }
        let goldens: Goldens = serde_json::from_str(include_str!(
            "../../../../conformance/vectors/json-schema/strict-patch.json"
        ))
        .expect("parse strict-patch.json");
        let case = goldens
            .cases
            .into_iter()
            .find(|c| c.name == name)
            .unwrap_or_else(|| panic!("golden case `{name}` not found"));
        (case.expected.json_schema, case.expected.strict_compatible)
    }

    /// Canonicalize a schema for order-insensitive comparison: `required` is a
    /// set (provider strict mode ignores order), and without `preserve_order`
    /// schemars emits it sorted while the zod goldens use declaration order —
    /// sort both before comparing. Everything else compares via `Value` equality
    /// (object keys already order-independent).
    fn canon(mut value: Value) -> Value {
        fn walk(v: &mut Value) {
            match v {
                Value::Object(map) => {
                    if let Some(Value::Array(req)) = map.get_mut("required") {
                        req.sort_by(|a, b| a.as_str().unwrap_or("").cmp(b.as_str().unwrap_or("")));
                    }
                    for val in map.values_mut() {
                        walk(val);
                    }
                }
                Value::Array(arr) => {
                    for val in arr.iter_mut() {
                        walk(val);
                    }
                }
                _ => {}
            }
        }
        walk(&mut value);
        value
    }

    /// Assert a generated schema matches a golden by name (modulo `required` order).
    fn assert_matches_golden<T: JsonSchema>(name: &str) {
        let (expected_schema, expected_strict) = golden(name);
        let generated = schema_for::<T>();
        assert_eq!(
            generated.strict_compatible, expected_strict,
            "strict_compatible mismatch for `{name}`"
        );
        assert_eq!(
            canon(generated.json_schema.clone()),
            canon(expected_schema),
            "schema mismatch for `{name}` (canonicalized). Got: {}",
            serde_json::to_string_pretty(&generated.json_schema).unwrap()
        );
    }

    // ── schemars-vs-zod fidelity: schema-gen reproduces the zod->patch goldens ─

    #[test]
    fn gen_matches_closed_object_single_prop() {
        assert_matches_golden::<OneProp>("closed_object_single_prop");
    }

    #[test]
    fn gen_matches_closed_object_two_props() {
        assert_matches_golden::<TwoProps>("closed_object_two_props");
    }

    #[test]
    fn gen_matches_city_info() {
        // The structured-output fixture shared by every provider. `f64` → "number"
        // (schemars' "double" format stripped); strict-compatible after patch.
        assert_matches_golden::<CityInfo>("city_info");
    }

    #[test]
    fn gen_matches_nested_objects() {
        // Proves inline_subschemas + recursive additionalProperties:false closing.
        assert_matches_golden::<NestedHolder>("nested_objects");
    }

    #[test]
    fn gen_matches_array_of_objects() {
        assert_matches_golden::<ArrayHolder>("array_of_objects");
    }

    #[test]
    fn gen_matches_required_nullable_property() {
        #[derive(JsonSchema)]
        struct RequiredNullable {
            #[schemars(schema_with = "nullable_schema::<String>")]
            #[allow(dead_code)]
            comment: Option<String>,
        }

        assert_matches_golden::<RequiredNullable>("required_nullable_prop");
    }

    #[test]
    fn optional_property_is_strict_incompatible_not_promoted() {
        // schemars `Option<String>` with option_add_null_type=false → `b` absent
        // from `required`, type stays "string" (NOT a ["string","null"] union) —
        // matches zod `.optional()`. strict_patch then flags incompatible.
        let generated = schema_for::<OptionalProp>();
        assert!(
            !generated.strict_compatible,
            "optional prop must be strict-incompatible"
        );
        let required: Vec<&str> = generated.json_schema["required"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert!(required.contains(&"a"));
        assert!(
            !required.contains(&"b"),
            "optional `b` must not be promoted to required"
        );
        // No `null` type union leaked in.
        assert_eq!(
            generated.json_schema["properties"]["b"]["type"],
            json!("string")
        );
    }

    #[test]
    fn open_record_is_strict_incompatible() {
        // z.record(z.string()) equivalent: a free-form map → additionalProperties
        // is a *schema*, which strict mode rejects.
        let generated = schema_for::<std::collections::HashMap<String, String>>();
        assert!(!generated.strict_compatible);
        assert_eq!(generated.json_schema["type"], json!("object"));
        assert!(
            generated
                .json_schema
                .get("additionalProperties")
                .unwrap()
                .is_object()
        );
    }

    // ── tool() factory (port of tools.test.ts) ──────────────────────────────

    #[test]
    fn tool_carries_name_description_and_cached_object_schema() {
        let t = tool::<CityInfo, _, _, _, std::convert::Infallible>(
            "get_weather",
            "Get current weather for a city.",
            |_args| async { Ok(json!({})) },
        );
        assert_eq!(t.name, "get_weather");
        assert_eq!(t.description, "Get current weather for a city.");
        assert_eq!(t.parameters.as_ref().unwrap()["type"], json!("object"));
        assert!(
            t.parameters
                .as_ref()
                .unwrap()
                .get("additionalProperties")
                .is_some()
        );
    }

    #[tokio::test]
    async fn tool_preserves_and_runs_execute_callback() {
        let t = tool::<Echo, _, _, _, std::convert::Infallible>(
            "echo",
            "echo input",
            |args: Echo| async move { Ok(args.value.to_uppercase()) },
        );
        assert!(t.has_execute());
        let result = (t.execute().unwrap())(json!({ "value": "hi" }))
            .await
            .unwrap();
        assert_eq!(result, json!("HI"));
    }

    #[tokio::test]
    async fn execute_surfaces_arg_validation_error_on_bad_input() {
        let t = tool::<Echo, _, _, _, std::convert::Infallible>(
            "echo",
            "echo input",
            |args: Echo| async move { Ok(args.value) },
        );
        // Missing the required `value` field → deserialize fails → ArgValidationError.
        let err = (t.execute().unwrap())(json!({ "wrong": 1 }))
            .await
            .unwrap_err();
        assert!(
            err.downcast_ref::<ArgValidationError>().is_some(),
            "deserialize failure must be a downcastable ArgValidationError, got: {err}"
        );
    }

    #[tokio::test]
    async fn execute_propagates_callback_error_unwrapped() {
        let t = tool::<Echo, _, _, _, BoxError>("boom", "always fails", |_args: Echo| async move {
            Err::<String, BoxError>("kaboom".into())
        });
        let err = (t.execute().unwrap())(json!({ "value": "x" }))
            .await
            .unwrap_err();
        // A callback error is NOT wrapped as ArgValidationError (→ ExecuteFailed).
        assert!(err.downcast_ref::<ArgValidationError>().is_none());
        assert!(err.to_string().contains("kaboom"));
    }

    // ── structured() schema-gen half ────────────────────────────────────────

    #[test]
    fn structured_schema_rejects_non_object_type() {
        // A bare array top-level schema → ConfigurationError InvalidConfig.
        let err = structured_schema::<Vec<String>>().unwrap_err();
        match err {
            RouterError::Configuration {
                subkind, message, ..
            } => {
                assert_eq!(subkind, ConfigurationErrorSubkind::InvalidConfig);
                assert!(message.contains("object schema"));
            }
            other => panic!("expected Configuration error, got {other:?}"),
        }
    }

    // ── data round-trip (port of builder-core's test, via hand-written impls) ─
}
