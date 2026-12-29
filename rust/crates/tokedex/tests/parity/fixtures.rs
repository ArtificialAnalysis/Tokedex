use serde_json::Value;
use std::path::Path;

pub(super) fn corpus(path: &str) -> Value {
    // The public proof crate includes these tests by absolute path. In that
    // build CARGO_MANIFEST_DIR names the temporary crate, not the SDK.
    let source = Path::new(file!());
    let sdk = if source.is_absolute() {
        source.ancestors().nth(3).expect("tests/parity/fixtures.rs")
    } else {
        Path::new(env!("CARGO_MANIFEST_DIR"))
    };
    let root = sdk.join("../../../conformance/parity");
    serde_json::from_str(&std::fs::read_to_string(root.join(path)).unwrap()).unwrap()
}

pub(super) fn expand(node: &Value, shared: &Value) -> Value {
    match node {
        Value::Object(members) if members.len() == 1 && members.contains_key("$shared") => {
            expand(&shared[members["$shared"].as_str().unwrap()], shared)
        }
        Value::Object(members) => Value::Object(
            members
                .iter()
                .map(|(key, value)| (key.clone(), expand(value, shared)))
                .collect(),
        ),
        Value::Array(items) => {
            Value::Array(items.iter().map(|item| expand(item, shared)).collect())
        }
        other => other.clone(),
    }
}
