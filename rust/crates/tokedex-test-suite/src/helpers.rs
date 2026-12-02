//! Assertion helpers for the conformance suite — chiefly
//! [`assert_json_subset`], the Rust port of the TypeScript contract suite's
//! subset-match convention.
//!
//! **Subset semantics** (see `conformance/VECTORS.md`): `expected` pins the
//! fields that matter; fields absent from `expected` are not asserted. So an
//! implementation may add extra keys to its wire body (e.g. `stream: false`)
//! without failing a `nativeRequestSubset` check. Concretely:
//!
//! - **Object** → `actual` must be an object containing every key in
//!   `expected`, each recursively subset-matching. Extra keys in `actual` are
//!   ignored.
//! - **Array** → `actual` must be an array of the **same length**, matched
//!   element-wise (arrays are positional, not subsets).
//! - **Anything else** (string / number / bool / null) → exact equality.

use serde_json::Value;

/// Assert that `actual` contains `expected` as a subset (see module docs).
/// Panics with a JSON-path-annotated message on the first mismatch.
pub fn assert_json_subset(actual: &Value, expected: &Value) {
    if let Err(msg) = check_json_subset(actual, expected) {
        panic!(
            "JSON subset mismatch: {msg}\n  actual:   {}\n  expected: {}",
            to_pretty(actual),
            to_pretty(expected),
        );
    }
}

/// Non-panicking form: returns `Ok(())` if `actual` contains `expected` as a
/// subset, else `Err(path-annotated message)`.
pub fn check_json_subset(actual: &Value, expected: &Value) -> Result<(), String> {
    let mut path = String::from("$");
    check_inner(actual, expected, &mut path)
}

/// Convenience boolean predicate over [`check_json_subset`].
pub fn is_json_subset(actual: &Value, expected: &Value) -> bool {
    check_json_subset(actual, expected).is_ok()
}

fn check_inner(actual: &Value, expected: &Value, path: &mut String) -> Result<(), String> {
    match expected {
        Value::Object(exp_map) => {
            let act_map = actual
                .as_object()
                .ok_or_else(|| format!("at {path}: expected an object, got {}", kind_of(actual)))?;
            for (key, exp_val) in exp_map {
                let act_val = act_map.get(key).ok_or_else(|| {
                    let mut keys: Vec<&str> = act_map.keys().map(String::as_str).collect();
                    keys.sort_unstable();
                    format!("at {path}.{key}: key missing in actual (present keys: {keys:?})")
                })?;
                let saved = path.len();
                path.push('.');
                path.push_str(key);
                check_inner(act_val, exp_val, path)?;
                path.truncate(saved);
            }
            Ok(())
        }
        Value::Array(exp_arr) => {
            let act_arr = actual
                .as_array()
                .ok_or_else(|| format!("at {path}: expected an array, got {}", kind_of(actual)))?;
            if act_arr.len() != exp_arr.len() {
                return Err(format!(
                    "at {path}: array length differs (actual {}, expected {})",
                    act_arr.len(),
                    exp_arr.len()
                ));
            }
            for (i, (act_val, exp_val)) in act_arr.iter().zip(exp_arr).enumerate() {
                let saved = path.len();
                path.push('[');
                path.push_str(&i.to_string());
                path.push(']');
                check_inner(act_val, exp_val, path)?;
                path.truncate(saved);
            }
            Ok(())
        }
        _ => {
            if actual == expected {
                Ok(())
            } else {
                Err(format!(
                    "at {path}: {} != {}",
                    to_compact(actual),
                    to_compact(expected)
                ))
            }
        }
    }
}

/// Canonicalize a JSON Schema for **order-insensitive** comparison: recursively
/// sort every `required` array.
///
/// `required` is a *set* in JSON Schema (provider strict mode ignores its
/// order), but Rust's `schemars` emits it **sorted** (it backs `required` with a
/// `BTreeSet`) while the shared `conformance/vectors` are in **declaration**
/// order — and the vectors MUST stay declaration-order so the Go / Python ports
/// match them byte-for-byte too. So plain `Value`-equality (or the positional
/// array match in [`assert_json_subset`]) would spuriously fail for any schema
/// whose field names aren't already alphabetical. Run both sides through this
/// first.
///
/// **Only `required` is reordered.** All other arrays (`enum`, `anyOf`, `oneOf`,
/// tuple `items`, …) stay positional: their order is meaningful and already
/// matches across generators.
#[must_use]
pub fn canonicalize_schema(schema: &Value) -> Value {
    let mut out = schema.clone();
    canonicalize_in_place(&mut out);
    out
}

fn canonicalize_in_place(value: &mut Value) {
    match value {
        Value::Object(map) => {
            if let Some(Value::Array(required)) = map.get_mut("required") {
                required.sort_by(|a, b| a.as_str().unwrap_or("").cmp(b.as_str().unwrap_or("")));
            }
            for child in map.values_mut() {
                canonicalize_in_place(child);
            }
        }
        Value::Array(arr) => {
            for child in arr.iter_mut() {
                canonicalize_in_place(child);
            }
        }
        _ => {}
    }
}

/// Assert two JSON Schemas are equal **modulo `required`-array order** (see
/// [`canonicalize_schema`]). Use for end-to-end schema goldens (the
/// `schema_for::<T>()` → strict-patch output vs the zod→patch vectors).
pub fn assert_schema_eq(actual: &Value, expected: &Value) {
    let actual_canon = canonicalize_schema(actual);
    let expected_canon = canonicalize_schema(expected);
    assert!(
        actual_canon == expected_canon,
        "schema mismatch (modulo required-order):\n  actual:   {}\n  expected: {}",
        to_pretty(&actual_canon),
        to_pretty(&expected_canon),
    );
}

/// Subset-match a wire body that embeds JSON Schemas, ignoring `required`-array
/// order on both sides (see [`canonicalize_schema`]). Use this **instead of**
/// [`assert_json_subset`] whenever the body carries a tool/response schema (e.g.
/// `tools[].function.parameters`, `responseFormat.jsonSchema`) — otherwise the
/// positional array match trips on the sorted-vs-declaration `required` order.
pub fn assert_schema_subset(actual: &Value, expected: &Value) {
    assert_json_subset(&canonicalize_schema(actual), &canonicalize_schema(expected));
}

fn kind_of(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "bool",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn to_compact(v: &Value) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "<unserializable>".into())
}

fn to_pretty(v: &Value) -> String {
    serde_json::to_string_pretty(v).unwrap_or_else(|_| "<unserializable>".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extra_keys_in_actual_are_ignored() {
        let actual = json!({ "model": "gpt", "messages": [], "stream": false });
        let expected = json!({ "model": "gpt", "messages": [] });
        assert_json_subset(&actual, &expected);
    }

    #[test]
    fn nested_objects_subset_recursively() {
        let actual = json!({ "a": { "b": 1, "c": 2 } });
        let expected = json!({ "a": { "b": 1 } });
        assert_json_subset(&actual, &expected);
    }

    #[test]
    fn missing_key_fails() {
        let actual = json!({ "a": 1 });
        let expected = json!({ "a": 1, "b": 2 });
        let err = check_json_subset(&actual, &expected).unwrap_err();
        assert!(err.contains("$.b"), "{err}");
    }

    #[test]
    fn value_mismatch_fails_with_path() {
        let actual = json!({ "usage": { "inputTokens": 4 } });
        let expected = json!({ "usage": { "inputTokens": 5 } });
        let err = check_json_subset(&actual, &expected).unwrap_err();
        assert!(err.contains("$.usage.inputTokens"), "{err}");
    }

    #[test]
    fn arrays_match_positionally_and_by_length() {
        let actual = json!([{ "id": "a", "x": 1 }, { "id": "b" }]);
        let expected = json!([{ "id": "a" }, { "id": "b" }]);
        assert_json_subset(&actual, &expected);

        // Length mismatch fails.
        let short = json!([{ "id": "a" }]);
        let err = check_json_subset(&short, &expected).unwrap_err();
        assert!(err.contains("array length differs"), "{err}");
    }

    #[test]
    fn type_mismatch_reports_kinds() {
        let err = check_json_subset(&json!("x"), &json!({ "k": 1 })).unwrap_err();
        assert!(err.contains("expected an object, got string"), "{err}");
    }

    // ── schema canonicalization (required-order-insensitive) ────────────────

    #[test]
    fn canonicalize_sorts_required_recursively() {
        let schema = json!({
            "type": "object",
            "properties": { "zebra": { "type": "string" }, "apple": { "type": "string" } },
            "required": ["zebra", "apple"],
            "additionalProperties": false
        });
        let canon = canonicalize_schema(&schema);
        assert_eq!(canon["required"], json!(["apple", "zebra"]));
    }

    #[test]
    fn assert_schema_eq_ignores_required_order_only() {
        // Same schema, `required` in opposite order — must compare equal.
        let rust_side = json!({
            "type": "object",
            "properties": { "name": { "type": "string" }, "address": { "type": "string" } },
            "required": ["address", "name"],
            "additionalProperties": false
        });
        let vector_side = json!({
            "type": "object",
            "properties": { "name": { "type": "string" }, "address": { "type": "string" } },
            "required": ["name", "address"],
            "additionalProperties": false
        });
        assert_schema_eq(&rust_side, &vector_side);
    }

    #[test]
    fn assert_schema_eq_still_catches_real_differences() {
        let a = json!({ "type": "object", "required": ["x"], "properties": { "x": { "type": "string" } } });
        // A genuinely different schema (extra required field) must NOT pass.
        let b = json!({ "type": "object", "required": ["x", "y"], "properties": { "x": { "type": "string" }, "y": { "type": "string" } } });
        assert_ne!(canonicalize_schema(&a), canonicalize_schema(&b));
    }

    #[test]
    fn canonicalize_leaves_enum_order_untouched() {
        // `enum` order is meaningful and matches across generators — not sorted.
        let schema = json!({ "type": "string", "enum": ["c", "a", "b"] });
        assert_eq!(canonicalize_schema(&schema)["enum"], json!(["c", "a", "b"]));
    }

    #[test]
    fn assert_schema_subset_ignores_required_order_in_embedded_schema() {
        // A wire body whose embedded tool parameters carry `required` in a
        // different order than the pinned expectation — subset must still pass.
        let actual = json!({
            "model": "gpt-4o",
            "tools": [{
                "type": "function",
                "function": {
                    "name": "f",
                    "parameters": {
                        "type": "object",
                        "properties": { "name": { "type": "string" }, "address": { "type": "string" } },
                        "required": ["address", "name"],
                        "additionalProperties": false
                    }
                }
            }],
            "stream": false
        });
        let expected = json!({
            "tools": [{
                "function": {
                    "parameters": {
                        "required": ["name", "address"]
                    }
                }
            }]
        });
        assert_schema_subset(&actual, &expected);
    }
}
