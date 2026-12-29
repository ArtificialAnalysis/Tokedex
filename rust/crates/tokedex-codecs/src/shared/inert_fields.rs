//! Request fields whose value asks for what leaving the field out gives.

use std::borrow::Cow;

use serde_json::Value;

use super::json::js_json_stringify;

/// The body without the fields that ask for nothing, so no provider refuses or reports them.
/// `inert` lists those values for each field. Numbers match by value: `0` and `0.0` are the same.
pub(crate) fn without_inert_fields<'a>(mut body: Cow<'a, Value>, inert: &Value) -> Cow<'a, Value> {
    let asks_for_nothing = |name: &str, value: &Value| {
        inert[name].as_array().is_some_and(|idle| {
            let value = js_json_stringify(value);
            idle.iter().any(|idle| js_json_stringify(idle) == value)
        })
    };
    // Most requests have none, and a body can hold large files, so it is copied only when needed.
    if body.as_object().is_some_and(|fields| {
        fields
            .iter()
            .any(|(name, value)| asks_for_nothing(name, value))
    }) && let Some(fields) = body.to_mut().as_object_mut()
    {
        fields.retain(|name, value| !asks_for_nothing(name, value));
    }
    body
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_field_is_dropped_only_at_a_listed_value() {
        let inert = json!({"penalty": [null, 0], "edits": [null, {"edits": []}]});
        let asked = |body: Value| without_inert_fields(Cow::Owned(body), &inert).into_owned();
        for idle in [
            json!({"penalty": null}),
            json!({"penalty": 0}),
            json!({"penalty": 0.0}),
            json!({"edits": {"edits": []}}),
        ] {
            assert_eq!(asked(idle.clone()), json!({}), "{idle}");
        }
        for kept in [
            json!({"penalty": 0.5}),
            json!({"penalty": "0"}),
            json!({"penalty": false}),
            json!({"edits": {"edits": [{}]}}),
            json!({"edits": {"edits": [], "other": null}}),
            json!({"other": null}),
        ] {
            assert_eq!(asked(kept.clone()), kept);
        }
    }

    #[test]
    fn a_body_that_asks_for_something_in_every_field_is_not_copied() {
        let body = json!({"model": "m", "penalty": 0.5});
        let asked = without_inert_fields(Cow::Borrowed(&body), &json!({"penalty": [0]}));
        assert!(matches!(asked, Cow::Borrowed(_)));
    }
}
