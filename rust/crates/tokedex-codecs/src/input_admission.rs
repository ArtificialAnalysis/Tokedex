//! Standalone native clients admit attachments from installed per-model authority or explicit declarations.
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};
use tokedex_catalogue::Catalogue;
use tokedex_core::{
    canonical_execution::CanonicalClient,
    errors::{ConfigurationErrorSubkind, RouterError},
    types::InputModality,
};
fn issues(
    request: &Value,
    provider: &str,
    dialect: &str,
    declared: Option<&[InputModality]>,
    refuse_unreviewed: bool,
    chat_host: Option<&str>,
) -> Result<Vec<tokedex_core::ir::FidelityIssue>, RouterError> {
    let catalogue = Catalogue::bundled()
        .map_err(|_| crate::canonical::unsupported("$", "catalogue unavailable"))?;
    let model = chat_host
        .and_then(|host| crate::chat_scope::winning(request, dialect, host, "model"))
        .filter(|_| dialect == "openai.chat-completions")
        .and_then(|(_, model)| model.as_str())
        .unwrap_or_else(|| request["model"].as_str().unwrap_or(""));
    let model = if provider == "anthropic" {
        catalogue.facts()["anthropic"]["aliases"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|row| row[0] == model)
            .and_then(|row| row[1].as_str())
            .unwrap_or(model)
    } else {
        model
    };
    let reviewed = catalogue.compiled()["deployments"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|deployment| {
            deployment["providerId"] == provider && deployment["upstreamModelId"] == model
        })
        .flat_map(|deployment| {
            let operations = deployment["operations"].as_array().into_iter().flatten();
            operations.map(move |operation| (deployment, operation))
        })
        .filter(|(_, operation)| operation["providerDialectId"] == dialect)
        .collect::<Vec<_>>();
    let provider_api = reviewed
        .first()
        .and_then(|(deployment, _)| deployment["providerApiId"].as_str());
    let reason = |feature: &str| match provider_api {
        Some(api) => format!("the catalogue does not admit {feature} for {model} on {api}"),
        None if declared.is_some() => format!(
            "{model} has no reviewed input authority, and this client's input_modalities do not declare {feature}"
        ),
        None => format!(
            "{model} has no reviewed input authority; declare input_modalities on the client to send it {feature}"
        ),
    };
    let operations = reviewed
        .into_iter()
        .map(|(_, operation)| operation)
        .collect::<Vec<_>>();
    let encoder_decides = operations.is_empty() && declared.is_none() && !refuse_unreviewed;
    let accepted = if operations.is_empty() {
        declared
            .unwrap_or(&[])
            .iter()
            .copied()
            .collect::<BTreeSet<_>>()
    } else {
        operations
            .into_iter()
            .flat_map(|operation| {
                operation["effectiveBehaviorBindings"]
                    .as_array()
                    .into_iter()
                    .flatten()
            })
            .filter_map(|binding| {
                catalogue.registries()["behaviorContract"]["behaviorContracts"]
                    .as_array()?
                    .iter()
                    .find(|definition| {
                        definition["behaviorContractId"] == binding["behaviorContractId"]
                    })
            })
            .filter_map(|definition| match definition["capabilityId"].as_str() {
                Some("input.image") => Some(InputModality::Image),
                Some("input.file") => Some(InputModality::File),
                Some("input.audio") => Some(InputModality::Audio),
                Some("input.video") => Some(InputModality::Video),
                _ => None,
            })
            .collect()
    };
    let mut seen = BTreeSet::new();
    let mut result = vec![];
    let sent = chat_host.map(|host| crate::chat_scope::sent_request(request, dialect, host));
    let effective = sent.as_ref().unwrap_or(request);
    let mut located = Vec::new();
    for root in ["input", "instructions"] {
        for (index, item) in request[root].as_array().into_iter().flatten().enumerate() {
            if !effective[root]
                .as_array()
                .is_some_and(|items| items.contains(item))
            {
                continue;
            }
            if item["type"] == "computer_call_output" {
                located.push((
                    format!("$.{root}[{index}]"),
                    [InputModality::Image].into_iter().collect(),
                ));
            }
            let field = if matches!(
                item["type"].as_str(),
                Some("function_call_output" | "custom_tool_call_output")
            ) {
                "output"
            } else {
                "content"
            };
            for (part_index, part) in item[field].as_array().into_iter().flatten().enumerate() {
                located.push((
                    format!("$.{root}[{index}].{field}[{part_index}]"),
                    part_kinds(part, dialect),
                ));
            }
        }
    }
    if let Some(variables) = request
        .pointer("/prompt/variables")
        .and_then(Value::as_object)
    {
        for part in variables.values() {
            located.push((
                "$.prompt.variables".into(),
                raw_part_kinds(part, "openai.responses"),
            ));
        }
    }
    let mut misplaced = None;
    if let Some(host) = chat_host {
        for key in if dialect == "openai.chat-completions" {
            &["messages"][..]
        } else {
            &["systemInstruction", "system_instruction", "contents"][..]
        } {
            if let Some((path, raw)) = crate::chat_scope::winning(request, dialect, host, key) {
                let mut kinds = BTreeSet::new();
                raw_kinds(raw, dialect, &mut kinds);
                located.push((path.clone(), kinds));
                if provider == "openai" && dialect == "openai.chat-completions" {
                    for (index, message) in raw.as_array().into_iter().flatten().enumerate() {
                        for (part_index, part) in message["content"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .enumerate()
                        {
                            if part["type"] == "image_url"
                                && declared_document_mime(&image_url_mime(part))
                                && misplaced.is_none()
                            {
                                misplaced = Some(format!(
                                    "{path}[{index}].content[{part_index}].image_url"
                                ));
                            }
                        }
                    }
                }
            }
        }
    } else {
        let fields: &[&str] = match dialect {
            "google.generate-content" => &["systemInstruction", "system_instruction"],
            "anthropic.messages" => &["system"],
            "openai.responses" => &["instructions", "prompt"],
            _ => &[],
        };
        for key in fields {
            let raw = if dialect == "google.generate-content" {
                crate::chat_scope::winning(request, dialect, provider, key)
            } else {
                let mut values = Vec::new();
                if dialect == "anthropic.messages"
                    && let Some(value) = request
                        .pointer("/providerOptions/other")
                        .and_then(|other| other.get(provider))
                        .and_then(|values| values.get(*key))
                {
                    values.push((
                        format!(
                            "$.providerOptions.other[{}][{}]",
                            serde_json::to_string(provider).expect("provider"),
                            serde_json::to_string(key).expect("field")
                        ),
                        value,
                    ));
                }
                let namespace = if dialect == "anthropic.messages" {
                    "anthropic.messages"
                } else {
                    "openai.responses"
                };
                if let Some(value) = request
                    .get("extensions")
                    .and_then(|extensions| extensions.get(namespace))
                    .and_then(|values| values.get(*key))
                {
                    values.push((
                        format!(
                            "$.extensions[{}][{}]",
                            serde_json::to_string(namespace).expect("namespace"),
                            serde_json::to_string(key).expect("field")
                        ),
                        value,
                    ));
                }
                values.pop()
            };
            if let Some((path, value)) = raw {
                let mut kinds = BTreeSet::new();
                raw_kinds(value, dialect, &mut kinds);
                located.push((path, kinds));
            }
        }
    }
    if !encoder_decides {
        for (path, kinds) in located {
            for kind in kinds {
                if accepted.contains(&kind) || !seen.insert(kind) {
                    continue;
                }
                let (code, feature) = match kind {
                    InputModality::Image => ("provider.image_input.unsupported", "image input"),
                    InputModality::File => {
                        ("provider.document_input.unsupported", "document input")
                    }
                    InputModality::Audio => ("provider.audio_input.unsupported", "audio input"),
                    InputModality::Video => ("provider.video_input.unsupported", "video input"),
                };
                let mut issue =
                    tokedex_core::ir::unsupported(&path, feature, Some(&reason(feature)));
                issue.code = Some(code.into());
                result.push(issue);
            }
        }
    }
    if let Some(path) = misplaced {
        let mut issue = tokedex_core::ir::unsupported(
            &path,
            "document in image_url (send it in a file part)",
            Some(
                "an image_url part carries only an image, whatever the model accepts; send a document in a file part",
            ),
        );
        issue.code = Some("provider.document_input.in_image_url".into());
        result.push(issue);
    }
    Ok(result)
}
pub fn bind(
    client: &mut CanonicalClient,
    provider: &str,
    dialect: &str,
    declared: Option<&[InputModality]>,
    refuse_unreviewed: bool,
) -> Result<(), RouterError> {
    if declared
        .is_some_and(|kinds| kinds.iter().copied().collect::<BTreeSet<_>>().len() != kinds.len())
    {
        return Err(RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: "input_modalities must contain distinct kinds".into(),
            source: None,
        });
    }
    let provider = provider.to_owned();
    let dialect = dialect.to_owned();
    let declared = declared.map(<[InputModality]>::to_vec);
    if let Some(chat) = &mut client.chat_projection {
        let host = (dialect != "anthropic.messages").then(|| client.provider.clone());
        let chat_policy = (provider.clone(), dialect.clone(), declared.clone(), host);
        let prepare = chat.prepare.clone();
        chat.prepare = Arc::new(move |request| {
            let issues = issues(
                request,
                &chat_policy.0,
                &chat_policy.1,
                chat_policy.2.as_deref(),
                refuse_unreviewed,
                chat_policy.3.as_deref(),
            )?;
            if !issues.is_empty() {
                return Err(tokedex_core::errors::FidelityError::new(
                    issues,
                    tokedex_core::errors::FidelityPhase::Request,
                )
                .into());
            }
            prepare(request)
        });
    }
    let analyze = client.analyze.clone().expect("native analyzer");
    let policy = (provider.clone(), dialect.clone(), declared.clone());
    client.analyze = Some(Arc::new(move |request| {
        let mut report = analyze(request)?;
        report.issues.extend(issues(
            request,
            &policy.0,
            &policy.1,
            policy.2.as_deref(),
            refuse_unreviewed,
            None,
        )?);
        Ok(tokedex_core::ir::fidelity_report(
            report.issues,
            report.policy,
            report.degradations,
        ))
    }));
    let encode = client.encode.clone();
    client.encode = Arc::new(move |request| {
        let issues = issues(
            request,
            &provider,
            &dialect,
            declared.as_deref(),
            refuse_unreviewed,
            None,
        )?;
        if !issues.is_empty() {
            return Err(tokedex_core::errors::FidelityError::new(
                issues,
                tokedex_core::errors::FidelityPhase::Request,
            )
            .into());
        }
        encode(request)
    });
    Ok(())
}

/// A reviewed host row from the sealed provider authority.
pub fn reviewed_host(id: &str) -> Result<&'static Value, RouterError> {
    Catalogue::bundled()
        .map_err(|_| crate::canonical::unsupported("$", "catalogue unavailable"))?
        .facts()["openAiCompatibleHosts"]
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["providerId"] == id))
        .ok_or_else(|| RouterError::Configuration {
            subkind: ConfigurationErrorSubkind::InvalidConfig,
            message: "reviewed_host is not installed".into(),
            source: None,
        })
}

/// Chat carries UTF-8 text attachments as text, without requiring document capability.
pub fn chat_inlined_text_file(part: &Value) -> bool {
    if part["type"] != "input_file" || part["source"]["type"] != "base64" {
        return false;
    }
    let Some(media) = part["source"]["mediaType"].as_str() else {
        return false;
    };
    let mut pieces = media
        .split(';')
        .map(|piece| piece.trim().to_ascii_lowercase());
    let essence = pieces.next().unwrap_or_default();
    static TEXT_ESSENCE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^(?:text/[^/\s]+|application/(?:[a-z0-9_.-]+\+)?(?:json|xml|yaml)|application/(?:x-)?(?:yaml|ndjson|jsonl|javascript|ecmascript|typescript|sql|toml|csv|sh))$")
            .expect("valid text media-type pattern")
    });
    TEXT_ESSENCE.is_match(&essence)
        && pieces.all(|parameter| {
            parameter.strip_prefix("charset=").is_none_or(|charset| {
                let charset = charset.strip_prefix('"').unwrap_or(charset);
                matches!(
                    charset.strip_suffix('"').unwrap_or(charset),
                    "utf-8" | "us-ascii"
                )
            })
        })
}

fn mime(value: &str) -> String {
    value
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}
fn data_mime(value: &Value) -> String {
    let value = value.as_str().unwrap_or("").trim();
    if value
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("data:"))
    {
        mime(value[5..].split([',', ';']).next().unwrap_or(""))
    } else {
        String::new()
    }
}
fn declared_document_mime(value: &str) -> bool {
    value.contains('/')
        && value != "application/octet-stream"
        && !["image/", "audio/", "video/"]
            .iter()
            .any(|prefix| value.starts_with(prefix))
}
fn image_url_mime(part: &Value) -> String {
    data_mime(part["image_url"].get("url").unwrap_or(&part["image_url"]))
}
fn raw_part_kinds(part: &Value, dialect: &str) -> BTreeSet<InputModality> {
    use InputModality::{Audio, File, Image, Video};
    let mut kinds = BTreeSet::new();
    let kind = part["type"].as_str().unwrap_or("");
    let mut add_mime = |media: String, unknown: bool| {
        if media.starts_with("image/")
            || unknown && (media.is_empty() || media == "application/octet-stream")
        {
            kinds.insert(Image);
        }
        if declared_document_mime(&media)
            || unknown && (media.is_empty() || media == "application/octet-stream")
        {
            kinds.insert(File);
        }
        if media.starts_with("audio/") {
            kinds.insert(Audio);
        }
        if media.starts_with("video/") {
            kinds.insert(Video);
        }
    };
    match dialect {
        "openai.chat-completions" => match kind {
            "image_url" => {
                add_mime(image_url_mime(part), false);
                kinds.insert(Image);
            }
            "input_audio" => {
                kinds.insert(Audio);
            }
            "file" => {
                add_mime(data_mime(&part["file"]["file_data"]), true);
            }
            _ => {}
        },
        "google.generate-content" => {
            for key in ["inlineData", "inline_data", "fileData", "file_data"] {
                if let Some(source) = part.get(key).and_then(Value::as_object) {
                    if !["data", "fileUri", "file_uri"]
                        .iter()
                        .any(|key| source.get(*key).is_some_and(Value::is_string))
                    {
                        continue;
                    }
                    let types = ["mimeType", "mime_type"]
                        .into_iter()
                        .filter_map(|key| source.get(key))
                        .collect::<Vec<_>>();
                    if types.is_empty() {
                        add_mime(String::new(), true);
                    }
                    for media in types {
                        add_mime(mime(media.as_str().unwrap_or("")), true);
                    }
                }
            }
        }
        "openai.responses" => {
            let source = match kind {
                "input_image" => &part["image_url"],
                "input_file" => part.get("file_data").unwrap_or(&part["file_url"]),
                _ => &Value::Null,
            };
            let media = part
                .get("mime_type")
                .and_then(Value::as_str)
                .map(mime)
                .unwrap_or_else(|| data_mime(source));
            match kind {
                "input_image" => {
                    add_mime(media, false);
                    kinds.insert(Image);
                }
                "input_file" => {
                    add_mime(media, true);
                }
                "input_audio" => {
                    kinds.insert(Audio);
                }
                _ => {}
            }
        }
        "anthropic.messages" if matches!(kind, "image" | "document") => {
            let media = part["source"]
                .get("media_type")
                .or_else(|| part["source"].get("mediaType"))
                .and_then(Value::as_str)
                .map(mime)
                .unwrap_or_default();
            add_mime(media, true);
            if kind == "image" {
                kinds.insert(Image);
            }
        }
        _ => {}
    }
    kinds
}
fn raw_kinds(value: &Value, dialect: &str, kinds: &mut BTreeSet<InputModality>) {
    kinds.extend(raw_part_kinds(value, dialect));
    if let Some(values) = value.as_array() {
        for value in values {
            raw_kinds(value, dialect, kinds);
        }
    } else if let Some(values) = value.as_object() {
        for key in ["content", "parts", "variables", "output"] {
            if let Some(value) = values.get(key) {
                raw_kinds(value, dialect, kinds);
            }
        }
        if dialect == "openai.responses" && value.get("type").is_none() {
            for value in values.values() {
                if value.is_object() {
                    raw_kinds(value, dialect, kinds);
                }
            }
        }
    }
}

fn part_kinds(part: &Value, dialect: &str) -> BTreeSet<InputModality> {
    use InputModality::{Audio, File, Image, Video};
    let mut result = BTreeSet::new();
    let kind = part["type"].as_str().unwrap_or("");
    if !matches!(
        kind,
        "input_image" | "input_file" | "input_audio" | "input_video" | "output_media"
    ) {
        return result;
    }
    if dialect == "openai.chat-completions" && chat_inlined_text_file(part) {
        return result;
    }
    let mime = part["source"]["mediaType"]
        .as_str()
        .map(mime)
        .unwrap_or_else(|| data_mime(&part["source"]["url"]));
    let nominal = if kind == "output_media" {
        part["modality"].as_str().unwrap_or("")
    } else {
        kind.strip_prefix("input_").unwrap_or("")
    };
    if nominal == "image" || mime.starts_with("image/") {
        result.insert(Image);
    }
    if nominal == "file" {
        if !mime.starts_with("image/") && !mime.starts_with("audio/") && !mime.starts_with("video/")
        {
            result.insert(File);
        }
        if mime.is_empty() && part["source"]["type"] != "url" {
            result.insert(Image);
        }
    } else if declared_document_mime(&mime) {
        result.insert(File);
    }
    for (modality, kind) in [("audio", Audio), ("video", Video)] {
        if mime.starts_with(&format!("{modality}/"))
            || nominal == modality
                && (mime.is_empty()
                    || !["image/", "audio/", "video/", "application/pdf", "text/"]
                        .iter()
                        .any(|prefix| mime.starts_with(prefix)))
            || kind == Audio
                && part["type"] == "input_audio"
                && part.get("format").is_some_and(|format| !format.is_null())
        {
            result.insert(kind);
        }
    }
    result
}

/// Whether a Responses caller chose cache placement or its lifetime.
/// Ignore ordinary affinity keys and markers inside user tool schemas.
pub fn explicit_cache_requested(request: &Value) -> bool {
    !request["promptCache"]["mode"].is_null()
        || !request["promptCache"]["ttl"].is_null()
        || crate::foreign_cache::present(request, true)
}

/// Input kinds carried by canonical content and native stored-prompt variables.
/// Shared by compiled capability routing and the standalone authority classifier.
pub fn requested_modalities(request: &Value, dialect: &str) -> BTreeSet<InputModality> {
    requested_modality_parts(request, dialect)
        .into_keys()
        .collect()
}

/// Keep the first carrier of each required capability for precise refusals.
/// An unrelated uploaded document must not change an earlier image error.
pub fn requested_modality_parts<'a>(
    request: &'a Value,
    dialect: &str,
) -> BTreeMap<InputModality, &'a Value> {
    fn parts<'a>(value: &'a Value, dialect: &str, found: &mut BTreeMap<InputModality, &'a Value>) {
        match value {
            Value::Array(items) => {
                for item in items {
                    parts(item, dialect, found);
                }
            }
            Value::Object(item) => {
                for kind in part_kinds(value, dialect) {
                    found.entry(kind).or_insert(value);
                }
                if item
                    .get("type")
                    .is_some_and(|kind| kind == "computer_call_output")
                {
                    found.entry(InputModality::Image).or_insert(value);
                }
                for key in ["input", "instructions", "content", "output"] {
                    if let Some(child) = item.get(key) {
                        parts(child, dialect, found);
                    }
                }
            }
            _ => {}
        }
    }
    let mut found = BTreeMap::new();
    parts(request, dialect, &mut found);
    for path in [
        "/prompt/variables",
        "/prompt/extensions/openai.responses/variables",
        "/extensions/openai.responses/prompt/variables",
    ] {
        for variable in request
            .pointer(path)
            .and_then(Value::as_object)
            .into_iter()
            .flat_map(|variables| variables.values())
        {
            for kind in raw_part_kinds(variable, "openai.responses") {
                found.entry(kind).or_insert(variable);
            }
        }
    }
    found
}
