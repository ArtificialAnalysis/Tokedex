//! Operation-owned credential capabilities. Public requests carry only native strings.
use serde_json::Value;
use std::sync::Arc;
use tokedex_core::{
    errors::RouterError,
    ir::{
        CanonicalResponseRequest, InvocationSecretRegistry, SensitiveReference,
        SensitiveValueResolver,
    },
};

struct Secrets(InvocationSecretRegistry);
impl SensitiveValueResolver for Secrets {
    fn resolve(&self, reference: &SensitiveReference) -> Result<String, RouterError> {
        self.0.resolve(reference)
    }
}
impl Drop for Secrets {
    fn drop(&mut self) {
        self.0.dispose();
    }
}

pub(crate) fn messages(
    mut body: Value,
    options: &mut tokedex_engine::CallOptions,
    headers: &indexmap::IndexMap<String, String>,
) -> Result<tokedex_codecs::public_wire::MessagesRequestSnapshot, RouterError> {
    let registry = InvocationSecretRegistry::new();
    let mut references = Vec::new();
    for server in body
        .get_mut("mcp_servers")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        if let Some(token) = server.get_mut("authorization_token") {
            let value = token.as_str().ok_or_else(|| {
                tokedex_codecs::canonical::unsupported(
                    "$.mcp_servers.authorization_token",
                    "expected a string",
                )
            })?;
            let reference = registry.store(value);
            *token = serde_json::to_value(&reference).expect("typed reference");
            references.push(reference);
        }
    }
    let headers = headers
        .iter()
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect();
    let snapshot = tokedex_codecs::public_wire::MessagesRequestSnapshot::decode_with_references(
        &body,
        &headers,
        &references,
    )?;
    options.secrets = Some(Arc::new(Secrets(registry)));
    options.sensitive_references = references;
    Ok(snapshot)
}

pub(crate) fn bind(
    mut value: Value,
    options: &mut tokedex_engine::CallOptions,
) -> Result<CanonicalResponseRequest, RouterError> {
    fn tools(
        value: &mut Value,
        registry: &InvocationSecretRegistry,
        references: &mut Vec<SensitiveReference>,
    ) {
        for tool in value.as_array_mut().into_iter().flatten() {
            if tool["type"] == "mcp" {
                for key in ["authorization", "headers"] {
                    if let Some(value) = tool.get_mut(key) {
                        let mut capture = |value: &mut Value| {
                            if let Some(secret) = value.as_str() {
                                let reference = registry.store(secret);
                                *value = serde_json::to_value(&reference).expect("typed reference");
                                references.push(reference);
                            }
                        };
                        if key == "headers" {
                            for value in value
                                .as_object_mut()
                                .into_iter()
                                .flat_map(|v| v.values_mut())
                            {
                                capture(value);
                            }
                        } else {
                            capture(value);
                        }
                    }
                }
            } else if matches!(
                tool["type"].as_str(),
                Some("namespace" | "deferred" | "tool_search")
            ) {
                if let Some(nested) = tool.get_mut("tools") {
                    tools(nested, registry, references);
                }
                if let Some(nested) = tool
                    .get_mut("config")
                    .and_then(|config| config.get_mut("tools"))
                {
                    tools(nested, registry, references);
                }
            }
        }
    }
    let registry = InvocationSecretRegistry::new();
    let mut references = Vec::new();
    if let Some(value) = value.get_mut("tools") {
        tools(value, &registry, &mut references);
    }
    for item in value
        .get_mut("input")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        if matches!(
            item["type"].as_str(),
            Some("additional_tools" | "tool_search_output")
        ) && let Some(value) = item.get_mut("tools")
        {
            tools(value, &registry, &mut references);
        }
    }
    options.secrets = Some(Arc::new(Secrets(registry)));
    options.sensitive_references = references;
    tokedex_codecs::public_wire::decode_responses_request_with_references(
        &value,
        &options.sensitive_references,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn native_strings_become_private_capabilities_for_every_tool_location() {
        let tool = json!({"type":"mcp", "server_label":"fixture", "server_url":"https://mcp.example.test", "authorization":"fixture-auth", "headers":{"x-fixture":"fixture-header"}});
        let request = json!({
            "model":"fixture", "input":[{"type":"additional_tools","role":"user","tools":[tool.clone()]}],
            "tools":[{"type":"namespace","name":"fixture","tools":[tool]}]
        });
        let mut first = tokedex_engine::CallOptions::default();
        let mut second = tokedex_engine::CallOptions::default();
        let bound = bind(request.clone(), &mut first).unwrap();
        bind(request, &mut second).unwrap();
        assert_eq!(first.sensitive_references.len(), 4);
        let json = serde_json::to_string(&bound).unwrap();
        assert!(!json.contains("fixture-auth") && !json.contains("fixture-header"));
        for reference in &first.sensitive_references {
            assert!(first.secrets.as_ref().unwrap().resolve(reference).is_ok());
            assert!(second.secrets.as_ref().unwrap().resolve(reference).is_err());
        }
    }

    #[test]
    fn configured_tools_capture_credentials_in_both_native_forms() {
        for kind in ["namespace", "deferred", "tool_search"] {
            let tool = json!({"type":"mcp", "server_label":"fixture", "server_url":"https://mcp.example.test", "authorization":"fixture-auth"});
            let mut options = tokedex_engine::CallOptions::default();
            let request = bind(json!({"model":"fixture", "input":"hello", "tools":[{"type":kind,"config":{"name":"fixture","tools":[tool]}}]}), &mut options).unwrap();
            let canonical = serde_json::to_value(request).unwrap();
            assert_eq!(canonical["tools"][0]["config"]["name"], "fixture");
            assert!(!canonical.to_string().contains("fixture-auth"));
            assert_eq!(options.sensitive_references.len(), 1);
            assert_eq!(
                options
                    .secrets
                    .as_ref()
                    .unwrap()
                    .resolve(&options.sensitive_references[0])
                    .unwrap(),
                "fixture-auth"
            );
            assert!(bind(json!({"model":"fixture","input":"hello","tools":[{"type":kind,"config":{"tools":[]},"tools":[]}]}), &mut options).is_err());
        }
    }

    #[test]
    fn native_credentials_reject_public_reference_objects() {
        let registry = InvocationSecretRegistry::new();
        for key in ["authorization", "headers"] {
            let mut tool = json!({"type":"mcp", "server_label":"fixture", "server_url":"https://mcp.example.test"});
            tool[key] = if key == "headers" {
                json!({"x-fixture":registry.store("secret")})
            } else {
                json!(registry.store("secret"))
            };
            assert!(
                tokedex_codecs::public_wire::decode_responses_request(
                    &json!({"model":"fixture", "input":"hello", "tools":[tool]})
                )
                .is_err()
            );
        }
    }

    #[test]
    fn messages_credentials_are_private_and_do_not_enter_native_snapshots() {
        let input = json!({"model":"fixture", "messages":[{"role":"user","content":"hello"}], "mcp_servers":[{"type":"url","name":"fixture","url":"https://mcp.example.test","authorization_token":"fixture-token","tool_configuration":{"enabled":true}}]});
        let mut options = tokedex_engine::CallOptions::default();
        let snapshot = messages(input.clone(), &mut options, &Default::default()).unwrap();
        assert_eq!(options.sensitive_references.len(), 1);
        assert!(!format!("{snapshot:?}").contains("fixture-token"));
        assert!(
            !serde_json::to_string(snapshot.request())
                .unwrap()
                .contains("fixture-token")
        );
        assert_eq!(
            options
                .secrets
                .as_ref()
                .unwrap()
                .resolve(&options.sensitive_references[0])
                .unwrap(),
            "fixture-token"
        );
        let mut streamed = input;
        streamed["stream"] = json!(true);
        assert!(messages(streamed, &mut Default::default(), &Default::default()).is_err());
    }
}
