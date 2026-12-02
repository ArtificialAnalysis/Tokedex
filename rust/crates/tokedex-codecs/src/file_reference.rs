//! Provider file stores are scoped by their issuing provider and routed account.
use serde_json::{Value, json};
use tokedex_catalogue::Catalogue;
use tokedex_core::{
    errors::{FidelityError, FidelityPhase, RouterError},
    ir::FidelityIssue,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileReference {
    pub path: String,
    pub part: String,
    pub kind: String,
    pub carrier: &'static str,
    pub provider: Option<String>,
}
pub fn provider_file_url_owner(url: &str) -> Option<&'static str> {
    let (scheme, _) = url.split_once("://")?;
    let facts = Catalogue::bundled().ok()?.facts();
    let scheme = scheme.to_ascii_lowercase();
    if let Some(owner) = facts["providerFileUrlSchemes"].get(&scheme) {
        return owner.as_str();
    }
    // Every URL on a reviewed origin is the owner's, whatever its path, so a
    // spelling the store did not issue still reaches only that provider.
    if scheme != "https" {
        return None;
    }
    let origin = url::Url::parse(url).ok()?.origin().ascii_serialization();
    facts["providerFileUrlOrigins"].get(origin)?.as_str()
}
fn reference(source: &Value, part: &str, kind: &str, path: String) -> Option<FileReference> {
    let (carrier, provider) = match source["type"].as_str() {
        Some("file_id") => ("file_id", source["provider"].as_str().map(str::to_owned)),
        Some("url") => (
            "url",
            Some(provider_file_url_owner(source["url"].as_str()?)?.into()),
        ),
        _ => return None,
    };
    Some(FileReference {
        path,
        part: part.into(),
        kind: kind.into(),
        carrier,
        provider,
    })
}
fn parts(parts: &Value, path: &str, out: &mut Vec<FileReference>) {
    for (index, part) in parts.as_array().into_iter().flatten().enumerate() {
        let kind = match part["type"].as_str() {
            Some("input_image") => "image",
            Some("input_file") => {
                if part["source"]["mediaType"]
                    .as_str()
                    .is_some_and(|mime| mime.trim().to_ascii_lowercase().starts_with("image/"))
                {
                    "image"
                } else {
                    "file"
                }
            }
            Some("input_audio") => "audio",
            Some("input_video") => "video",
            Some("output_media") => {
                if part["modality"] == "file"
                    && part["source"]["mediaType"]
                        .as_str()
                        .is_some_and(|mime| mime.trim().to_ascii_lowercase().starts_with("image/"))
                {
                    "image"
                } else {
                    part["modality"].as_str().unwrap_or("")
                }
            }
            _ => continue,
        };
        if let Some(found) = reference(
            &part["source"],
            part["type"].as_str().unwrap_or(""),
            kind,
            format!("{path}[{index}].source"),
        ) {
            out.push(found)
        }
    }
}
fn tools(tools: &Value, path: &str, depth: usize, out: &mut Vec<FileReference>) {
    if depth > 8 {
        return;
    }
    for (index, tool) in tools.as_array().into_iter().flatten().enumerate() {
        let at = format!("{path}[{index}]");
        if tool["type"] == "code_interpreter" {
            for key in ["fileIds", "file_ids"] {
                for (index, id) in tool["container"][key]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .enumerate()
                {
                    if id.is_string() {
                        out.push(FileReference {
                            path: format!("{at}.container.{key}[{index}]"),
                            part: "code_interpreter_container".into(),
                            kind: "file".into(),
                            carrier: "file_id",
                            provider: None,
                        });
                    }
                }
            }
        } else {
            self::tools(
                &tool["config"]["tools"],
                &format!("{at}.config.tools"),
                depth + 1,
                out,
            );
            self::tools(&tool["tools"], &format!("{at}.tools"), depth + 1, out);
        }
    }
}
fn variables(variables: &Value, path: &str, out: &mut Vec<FileReference>) {
    for (name, part) in variables.as_object().into_iter().flatten() {
        if matches!(part["type"].as_str(), Some("input_image" | "input_file"))
            && part["file_id"].is_string()
        {
            out.push(FileReference {
                path: format!("{path}[{}]", json!(name)),
                part: part["type"].as_str().unwrap().into(),
                kind: if part["type"] == "input_image" {
                    "image"
                } else {
                    "file"
                }
                .into(),
                carrier: "file_id",
                provider: None,
            });
        }
    }
}
pub fn requested_file_references(request: &Value) -> Vec<FileReference> {
    let mut out = Vec::new();
    for root in ["instructions", "input"] {
        for (index, item) in request[root].as_array().into_iter().flatten().enumerate() {
            let at = format!("$.{root}[{index}]");
            match item["type"].as_str() {
                Some("message") => parts(&item["content"], &format!("{at}.content"), &mut out),
                Some("function_call_output" | "custom_tool_call_output") => {
                    parts(&item["output"], &format!("{at}.output"), &mut out)
                }
                Some("computer_call_output") => {
                    if let Some(found) = reference(
                        &item["output"]["source"],
                        "computer_screenshot",
                        "image",
                        format!("{at}.output.source"),
                    ) {
                        out.push(found)
                    }
                }
                Some("additional_tools" | "tool_search_output") => {
                    tools(&item["tools"], &format!("{at}.tools"), 0, &mut out)
                }
                _ => {}
            }
        }
    }
    variables(
        &request["prompt"]["variables"],
        "$.prompt.variables",
        &mut out,
    );
    variables(
        &request["prompt"]["extensions"]["openai.responses"]["variables"],
        "$.prompt.extensions.openai.responses.variables",
        &mut out,
    );
    variables(
        &request["extensions"]["openai.responses"]["prompt"]["variables"],
        "$.extensions.openai.responses.prompt.variables",
        &mut out,
    );
    tools(&request["tools"], "$.tools", 0, &mut out);
    tools(
        &request["extensions"]["openai.responses"]["tools"],
        "$.extensions.openai.responses.tools",
        0,
        &mut out,
    );
    out
}
pub fn carries_file_reference(provider: &str, dialect: &str, reference: &FileReference) -> bool {
    if reference
        .provider
        .as_ref()
        .is_some_and(|owner| owner != provider)
    {
        return false;
    }
    if reference.part == "code_interpreter_container" {
        return dialect == "openai.responses";
    }
    let content = matches!(reference.part.as_str(), "input_image" | "input_file")
        && matches!(reference.kind.as_str(), "image" | "file");
    if reference.carrier == "url" && dialect == "google.generate-content" {
        return reference.part != "computer_screenshot";
    }
    if reference.carrier == "url" {
        return dialect == "openai.chat-completions" && content && reference.kind == "image";
    }
    match dialect {
        "openai.responses" => content || reference.part == "computer_screenshot",
        "openai.chat-completions" => provider == "openai" && content && reference.kind == "file",
        "anthropic.messages" => provider == "anthropic" && content,
        _ => false,
    }
}
pub fn foreign_file_reference_issues(
    request: &Value,
    provider: &str,
    dialect: &str,
) -> Vec<FidelityIssue> {
    let owner = match dialect {
        "openai.responses" => Some(provider),
        "anthropic.messages" | "google.generate-content" => Some(provider),
        "openai.chat-completions" if matches!(provider, "openai" | "kimi") => Some(provider),
        _ => None,
    };
    requested_file_references(request)
        .into_iter()
        .filter(|reference| {
            reference
                .provider
                .as_deref()
                .is_some_and(|provider| Some(provider) != owner)
                || !carries_file_reference(provider, dialect, reference)
        })
        .map(|reference| {
            let foreign = reference
                .provider
                .as_deref()
                .is_some_and(|provider| Some(provider) != owner);
            let mut issue = tokedex_core::ir::unsupported(
                &reference.path,
                "provider file reference",
                Some(&if foreign {
                    let target = match dialect { "openai.responses" => "The Responses API", "anthropic.messages" => "Anthropic Messages", "google.generate-content" => "Gemini", _=>"This Chat Completions host" };
                    let provider = reference.provider.as_deref().unwrap_or("");
                    format!("{target} cannot read a file held by {provider}: only {provider} can, through the account that uploaded it")
                } else {
                    "The selected provider wire has no carrier for this file reference.".into()
                }),
            );
            if foreign {
                issue.code = Some("provider.file_reference.foreign_owner".into());
            }
            issue
        })
        .collect()
}
pub fn assert_file_references(
    request: &Value,
    provider: &str,
    dialect: &str,
) -> Result<(), RouterError> {
    let issues = foreign_file_reference_issues(request, provider, dialect);
    if issues.is_empty() {
        Ok(())
    } else {
        Err(FidelityError::new(issues, FidelityPhase::Request).into())
    }
}
pub fn anthropic_betas(request: &Value) -> Vec<String> {
    let mut betas = request
        .pointer("/providerOptions/anthropic/betas")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect::<Vec<_>>();
    if requested_file_references(request).iter().any(|reference| {
        reference.carrier == "file_id"
            && reference.part != "code_interpreter_container"
            && reference
                .provider
                .as_deref()
                .is_none_or(|owner| owner == "anthropic")
    }) && !betas.iter().any(|beta| beta == "files-api-2025-04-14")
    {
        betas.push("files-api-2025-04-14".into());
    }
    betas
}
