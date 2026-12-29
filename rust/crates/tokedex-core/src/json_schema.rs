//! JSON-Schema strict-patcher — byte-faithful port of
//! `typescript/packages/core/src/internal/json-schema.ts`.
//!
//! OpenAI's strict mode (and the Anthropic / Google strict equivalents) only
//! accept "closed" JSON schemas: every object has `additionalProperties: false`
//! AND `required` lists every property. We auto-patch where possible and report
//! [`StrictPatchResult::strict_compatible`] `= false` when the schema has shapes
//! the spec can't represent strictly (free-form records, `additionalProperties:
//! true`, `$ref` siblings, recursive refs, `allOf`, optional properties).
//!
//! `default` annotations are preserved throughout — patching adds `required`
//! but never strips a property's `default`.
//!
//! This is the generator-agnostic transform: it takes a raw JSON Schema (from
//! `zod-to-json-schema` in TS, or `schemars` in this port) and applies the
//! strip-`$schema` → strict-compat check → patch-closed-objects pipeline. It is
//! the function the conformance `json-schema/strict-patch.json` patcher vectors
//! target, so it must remain byte-faithful to the TS original.

use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

/// Result of [`strict_patch`]: the (possibly patched) schema plus whether it was
/// strict-compatible. Mirrors the TS `ZodToStrictJsonSchemaResult`.
#[derive(Debug, Clone, PartialEq)]
pub struct StrictPatchResult {
    pub json_schema: Value,
    pub strict_compatible: bool,
}

/// Apply the strip-`$schema` → strict-compat check → patch pipeline to a raw
/// JSON Schema. Direct port of TS `strictPatchJsonSchema`.
///
/// A non-object schema (e.g. a bare primitive at the top level) is degenerate:
/// we return an empty object with `strict_compatible = false`, exactly as the
/// TS does (the caller skips the strict bit and passes the raw shape through).
pub fn strict_patch(raw: &Value) -> StrictPatchResult {
    let mut cloned = raw.clone();
    if !cloned.is_object() {
        return StrictPatchResult {
            json_schema: Value::Object(Map::new()),
            strict_compatible: false,
        };
    }
    // Strip the top-level `$schema` (OpenAI strict rejects unknown root keys).
    if let Some(map) = cloned.as_object_mut() {
        map.remove("$schema");
    }
    let strict_compatible = is_strict_compatible(&cloned);
    if strict_compatible {
        patch_closed_objects(&mut cloned);
    }
    StrictPatchResult {
        json_schema: cloned,
        strict_compatible,
    }
}

// ── Strict-compatibility detection ─────────────────────────────────────────
// "Strict" requires every object schema be closed, with no `$ref` siblings,
// no recursive `$ref`, no `allOf`, no free-form `additionalProperties`, and no
// optional properties (every property listed in `required`). Direct port of TS
// `isStrictCompatible`.

fn is_strict_compatible(node: &Value) -> bool {
    let Some(obj) = node.as_object() else {
        // Non-object nodes (primitives, arrays) are trivially compatible.
        return true;
    };

    // `$ref` siblings — a node with `$ref` plus other keys. OpenAI rejects these.
    if obj.contains_key("$ref") && obj.len() > 1 {
        return false;
    }

    // Self / recursive references (`z.lazy`) — `$ref: "#"` or `$ref: "#/..."`.
    if let Some(Value::String(r)) = obj.get("$ref")
        && (r == "#" || r.starts_with("#/"))
    {
        return false;
    }

    // `allOf` (Zod intersections) — strict mode has no AND combinator.
    if obj.contains_key("allOf") || obj.contains_key("oneOf") {
        return false;
    }

    if ![
        "type", "anyOf", "oneOf", "allOf", "$ref", "enum", "const", "not",
    ]
    .iter()
    .any(|key| obj.contains_key(*key))
    {
        return false;
    }

    // Free-form `additionalProperties` (anything other than literal `false`).
    if let Some(ap) = obj.get("additionalProperties")
        && ap != &Value::Bool(false)
    {
        return false;
    }

    // Optional properties — strict mode demands every property appear in
    // `required`. We never silently promote optional → required; flag instead.
    if let Some(Value::Object(properties)) = obj.get("properties") {
        let required_count = match obj.get("required") {
            Some(Value::Array(a)) => a.len(),
            _ => 0,
        };
        if required_count < properties.len() {
            return false;
        }
    }

    // Recurse into known schema-bearing positions.
    if obj.get("type").and_then(Value::as_str) == Some("array") {
        match obj.get("items") {
            Some(Value::Array(items)) => {
                for item in items {
                    if !is_strict_compatible(item) {
                        return false;
                    }
                }
            }
            Some(items @ Value::Object(_)) if !is_strict_compatible(items) => return false,
            _ => {}
        }
    }
    if let Some(Value::Object(properties)) = obj.get("properties") {
        for value in properties.values() {
            if !is_strict_compatible(value) {
                return false;
            }
        }
    }
    for combinator in ["anyOf", "oneOf", "allOf"] {
        if let Some(Value::Array(arr)) = obj.get(combinator) {
            for variant in arr {
                if !is_strict_compatible(variant) {
                    return false;
                }
            }
        }
    }
    if let Some(Value::Object(definitions)) = obj.get("definitions") {
        for def in definitions.values() {
            if !is_strict_compatible(def) {
                return false;
            }
        }
    }
    true
}

// ── Patch ──────────────────────────────────────────────────────────────────
// Add `additionalProperties: false` + ensure `required` lists every property on
// every object schema. Recurses through arrays, combinators, and definitions.
// Preserves `default` annotations. Direct port of TS `patchClosedObjects`.

fn patch_closed_objects(node: &mut Value) {
    let Some(obj) = node.as_object_mut() else {
        return;
    };

    let is_object_schema = obj.get("type").and_then(Value::as_str) == Some("object")
        || matches!(obj.get("properties"), Some(Value::Object(_)));
    if is_object_schema {
        if !obj.contains_key("additionalProperties") {
            obj.insert("additionalProperties".to_string(), Value::Bool(false));
        }
        // Collect property keys (immutable borrow ends before we mutate).
        let all_keys: Option<Vec<String>> = match obj.get("properties") {
            Some(Value::Object(properties)) => Some(properties.keys().cloned().collect()),
            _ => None,
        };
        if let Some(all_keys) = all_keys {
            let existing: Vec<String> = match obj.get("required") {
                Some(Value::Array(a)) => a
                    .iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect(),
                _ => Vec::new(),
            };
            // merged = unique(existing ++ all_keys), preserving first-seen order
            // (existing `required` order first, then any new property names in
            // declaration order) — mirrors TS `Array.from(new Set([...]))`.
            let mut merged: Vec<String> = Vec::with_capacity(existing.len() + all_keys.len());
            let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
            for key in existing.into_iter().chain(all_keys) {
                if seen.insert(key.clone()) {
                    merged.push(key);
                }
            }
            obj.insert(
                "required".to_string(),
                Value::Array(merged.into_iter().map(Value::String).collect()),
            );
            // Recurse into property value schemas.
            if let Some(Value::Object(properties)) = obj.get_mut("properties") {
                for value in properties.values_mut() {
                    patch_closed_objects(value);
                }
            }
        }
    }

    if obj.get("type").and_then(Value::as_str) == Some("array")
        && let Some(items) = obj.get_mut("items")
    {
        match items {
            Value::Array(arr) => {
                for item in arr.iter_mut() {
                    patch_closed_objects(item);
                }
            }
            items @ Value::Object(_) => patch_closed_objects(items),
            _ => {}
        }
    }

    for combinator in ["anyOf", "oneOf", "allOf"] {
        if let Some(Value::Array(arr)) = obj.get_mut(combinator) {
            for variant in arr.iter_mut() {
                patch_closed_objects(variant);
            }
        }
    }

    if let Some(Value::Object(definitions)) = obj.get_mut("definitions") {
        for def in definitions.values_mut() {
            patch_closed_objects(def);
        }
    }
}

// The keywords and string formats that hosts take in a strict schema. A host may
// refuse any other one once `strict` is set, though it takes the same schema
// without the flag. The catalogue names the hosts that take fewer.
const STRICT_KEYWORDS: [&str; 23] = [
    "type",
    "properties",
    "required",
    "additionalProperties",
    "items",
    "anyOf",
    "enum",
    "const",
    "$ref",
    "title",
    "description",
    "default",
    "examples",
    "pattern",
    "format",
    "minLength",
    "maxLength",
    "minItems",
    "maxItems",
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
];
const STRICT_FORMATS: [&str; 9] = [
    "date-time",
    "time",
    "date",
    "duration",
    "email",
    "hostname",
    "ipv4",
    "ipv6",
    "uuid",
];

/// Which properties a closed schema has to require.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum SchemaFields {
    Required,
    Optional,
}

/// What a host's strict mode takes.
#[derive(Clone, Copy, Default)]
pub struct StrictSchemaHost<'a> {
    /// A Responses host. It also takes `multipleOf` and definitions that refer to
    /// themselves, which many Chat hosts refuse.
    pub responses: bool,
    /// The keywords and string formats this host refuses.
    pub refuses: &'a [Value],
}

/// Whether a caller's schema already fits this host's strict mode, exactly as
/// written: every object is closed and, unless `fields` is `Optional`, requires
/// every property.
pub fn accepts_closed_schema(
    schema: &Value,
    fields: SchemaFields,
    host: StrictSchemaHost<'_>,
) -> bool {
    let Some(object) = schema.as_object() else {
        return false;
    };
    if schema["type"] != "object" || object.contains_key("anyOf") {
        return false;
    }
    let mut root = object.clone();
    let mut targets = HashMap::new();
    for key in ["$defs", "definitions"] {
        root.remove(key);
        match object.get(key) {
            None => {}
            Some(Value::Object(definitions)) => targets.extend(
                definitions
                    .iter()
                    .map(|(name, definition)| (format!("#/{key}/{name}"), definition)),
            ),
            Some(_) => return false,
        }
    }
    let references: Vec<_> = targets.keys().cloned().collect();
    let mut check = ClosedSchema {
        fields,
        host,
        targets,
        read: HashMap::from([("#".to_owned(), false)]),
    };
    check.fits(&Value::Object(root)) && references.iter().all(|name| check.follow(name))
}

struct ClosedSchema<'a> {
    fields: SchemaFields,
    host: StrictSchemaHost<'a>,
    targets: HashMap<String, &'a Value>,
    // False while a definition is being read, so meeting it again is a recursion.
    // `#` is the schema itself.
    read: HashMap<String, bool>,
}

impl ClosedSchema<'_> {
    fn follow(&mut self, reference: &str) -> bool {
        if let Some(done) = self.read.get(reference) {
            return *done || self.host.responses;
        }
        let Some(target) = self.targets.get(reference).copied() else {
            return false;
        };
        self.read.insert(reference.to_owned(), false);
        if !self.fits(target) {
            return false;
        }
        self.read.insert(reference.to_owned(), true);
        true
    }

    fn takes(&self, known: &[&str], name: &str) -> bool {
        known.contains(&name) && !self.host.refuses.iter().any(|refused| refused == name)
    }

    fn fits(&mut self, value: &Value) -> bool {
        let Some(node) = value.as_object() else {
            return false;
        };
        if !node.keys().all(|key| {
            self.takes(&STRICT_KEYWORDS, key)
                || (self.host.responses && self.takes(&["multipleOf"], key))
        }) {
            return false;
        }
        if let Some(reference) = node.get("$ref") {
            return node.len() == 1 && reference.as_str().is_some_and(|name| self.follow(name));
        }
        if !["type", "anyOf", "enum", "const"]
            .iter()
            .any(|key| node.contains_key(*key))
        {
            return false;
        }
        if let Some(format) = node.get("format")
            && !format
                .as_str()
                .is_some_and(|name| self.takes(&STRICT_FORMATS, name))
        {
            return false;
        }
        let is = |name: &str| match &value["type"] {
            Value::Array(types) => types.iter().any(|kind| kind == name),
            kind => kind == name,
        };
        if is("object") || node.contains_key("properties") {
            let empty = Map::new();
            let properties = match node.get("properties") {
                None => &empty,
                Some(Value::Object(properties)) => properties,
                Some(_) => return false,
            };
            let required = match node.get("required") {
                None => &[][..],
                Some(Value::Array(required)) => required.as_slice(),
                Some(_) => return false,
            };
            let names: HashSet<_> = required.iter().filter_map(Value::as_str).collect();
            if value["additionalProperties"] != false
                || names.len() != required.len()
                || !names.iter().all(|name| properties.contains_key(*name))
                || (self.fields == SchemaFields::Required && names.len() != properties.len())
                || !properties.values().all(|child| self.fits(child))
            {
                return false;
            }
        }
        if (is("array") || node.contains_key("items"))
            && !node.get("items").is_some_and(|items| self.fits(items))
        {
            return false;
        }
        match node.get("anyOf") {
            None => true,
            Some(Value::Array(branches)) => branches.iter().all(|branch| self.fits(branch)),
            Some(_) => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    // Drive the strict-patcher off the shared conformance goldens. `cases[]` are
    // end-to-end (closed input == expected, the patcher is a no-op for the
    // already-closed shapes) and `patcherCases[]` are the generator-agnostic
    // pure-transform vectors that exercise adding `additionalProperties: false`,
    // recursion, `$schema` stripping, and refusal of incompatible shapes.
    const GOLDENS: &str =
        include_str!("../../../../conformance/vectors/json-schema/strict-patch.json");

    #[derive(Debug, Deserialize)]
    struct Goldens {
        cases: Vec<Case>,
        #[serde(rename = "patcherCases")]
        patcher_cases: Vec<Case>,
    }

    #[derive(Debug, Deserialize)]
    struct Case {
        name: String,
        input: Value,
        expected: Expected,
    }

    #[derive(Debug, Deserialize)]
    struct Expected {
        #[serde(rename = "jsonSchema")]
        json_schema: Value,
        #[serde(rename = "strictCompatible")]
        strict_compatible: bool,
    }

    fn run_case(case: &Case) {
        let result = strict_patch(&case.input);
        assert_eq!(
            result.strict_compatible, case.expected.strict_compatible,
            "strictCompatible mismatch for case `{}`",
            case.name
        );
        assert_eq!(
            result.json_schema, case.expected.json_schema,
            "jsonSchema mismatch for case `{}`",
            case.name
        );
    }

    #[test]
    fn all_goldens_match() {
        let goldens: Goldens = serde_json::from_str(GOLDENS).expect("parse strict-patch.json");
        assert!(!goldens.cases.is_empty(), "expected golden cases");
        assert!(
            !goldens.patcher_cases.is_empty(),
            "expected golden patcherCases"
        );
        for case in goldens.cases.iter().chain(goldens.patcher_cases.iter()) {
            run_case(case);
        }
    }

    // ── Focused unit tests (port of core/internal/json-schema.test.ts) ──────

    #[test]
    fn required_auto_populated_with_every_property() {
        let input = serde_json::json!({
            "type": "object",
            "properties": { "city": { "type": "string" }, "country": { "type": "string" } },
            "required": ["city", "country"]
        });
        let out = strict_patch(&input);
        let mut required: Vec<&str> = out.json_schema["required"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        required.sort_unstable();
        assert_eq!(required, vec!["city", "country"]);
    }

    #[test]
    fn existing_required_order_is_preserved() {
        // A *complete* `required` whose order differs from declaration order: the
        // union keeps `required` order first, then appends genuinely-new keys.
        // Here all keys are already present, so order is preserved as given.
        let input = serde_json::json!({
            "type": "object",
            "properties": { "a": { "type": "string" }, "b": { "type": "string" } },
            "required": ["b", "a"]
        });
        let out = strict_patch(&input);
        let required: Vec<&str> = out.json_schema["required"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(
            required,
            vec!["b", "a"],
            "existing required order is preserved"
        );
    }

    #[test]
    fn optional_property_is_incompatible_and_not_promoted() {
        let input = serde_json::json!({
            "type": "object",
            "properties": { "a": { "type": "string" }, "b": { "type": "string" } },
            "required": ["a"]
        });
        let out = strict_patch(&input);
        assert!(!out.strict_compatible);
        let required: Vec<&str> = out.json_schema["required"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert!(required.contains(&"a"));
        assert!(
            !required.contains(&"b"),
            "optional must not be auto-promoted"
        );
    }

    #[test]
    fn default_value_preserved_and_flags_incompatible() {
        let input = serde_json::json!({
            "type": "object",
            "properties": {
                "city": { "type": "string" },
                "unit": { "type": "string", "enum": ["c", "f"], "default": "c" }
            },
            "required": ["city"]
        });
        let out = strict_patch(&input);
        assert!(!out.strict_compatible);
        assert_eq!(
            out.json_schema["properties"]["unit"]["default"],
            Value::String("c".into())
        );
    }

    #[test]
    fn nested_objects_closed_recursively() {
        let input = serde_json::json!({
            "type": "object",
            "properties": {
                "user": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string" },
                        "address": { "type": "object", "properties": { "street": { "type": "string" } }, "required": ["street"] }
                    },
                    "required": ["name", "address"]
                }
            },
            "required": ["user"]
        });
        let out = strict_patch(&input);
        assert!(out.strict_compatible);
        assert_eq!(out.json_schema["additionalProperties"], Value::Bool(false));
        assert_eq!(
            out.json_schema["properties"]["user"]["additionalProperties"],
            Value::Bool(false)
        );
        assert_eq!(
            out.json_schema["properties"]["user"]["properties"]["address"]["additionalProperties"],
            Value::Bool(false)
        );
    }
}
