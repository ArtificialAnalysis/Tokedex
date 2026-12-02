//! A base64 data URL carries inline bytes on every native wire.
use serde_json::{Value, json};
pub fn parse_base64_data_url(value: &str) -> Option<(String, String)> {
    if !value
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("data:"))
    {
        return None;
    }
    let (header, data) = value[5..].split_once(',')?;
    let mut parameters = header.split(';').map(str::trim).collect::<Vec<_>>();
    if !parameters.pop()?.eq_ignore_ascii_case("base64") {
        return None;
    }
    let essence = *parameters.first()?;
    if essence.is_empty() {
        return None;
    }
    let charset = parameters.iter().skip(1).find_map(|p| {
        p.get(..8)
            .filter(|prefix| prefix.eq_ignore_ascii_case("charset="))
            .map(|_| p[8..].trim_matches('"'))
    });
    let media = match charset {
        Some(value)
            if !value.eq_ignore_ascii_case("utf-8") && !value.eq_ignore_ascii_case("us-ascii") =>
        {
            format!("{essence};charset={value}")
        }
        _ => essence.into(),
    };
    Some((media, data.into()))
}
pub fn with_inline_data_urls(request: &Value) -> Value {
    fn source(part: &mut Value) {
        if part["source"]["type"] == "url"
            && let Some((media, data)) = part["source"]["url"]
                .as_str()
                .and_then(parse_base64_data_url)
        {
            part["source"] = json!({"type":"base64","mediaType":media,"data":data});
        }
    }
    let mut result = request.clone();
    for field in ["input", "instructions"] {
        for item in result
            .get_mut(field)
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            let key = match item["type"].as_str() {
                Some("message") => "content",
                Some("function_call_output" | "custom_tool_call_output") => "output",
                Some("computer_call_output") => {
                    source(&mut item["output"]);
                    continue;
                }
                _ => continue,
            };
            for part in item[key].as_array_mut().into_iter().flatten() {
                source(part);
            }
        }
    }
    result
}
