//! Tokedex takes items in a Responses request's `instructions`. The provider's API takes only text
//! there, but it places instructions before the input, so the items open the input instead. A
//! stored conversation or prompt template would come between the two, so beside one they are
//! refused. The TypeScript reference is `codecs/src/responses/provider/instruction-items.ts`.
use serde_json::{Value, json};
use std::borrow::Cow;
use tokedex_core::ir::{FidelityIssue, FidelityReport, unsupported};

/// The request with item-valued instructions as the first items of its input.
pub(crate) fn in_input(request: &Value) -> Cow<'_, Value> {
    if !request["instructions"].is_array() || refusal(request).is_some() {
        return Cow::Borrowed(request);
    }
    let mut request = request.clone();
    let fields = request.as_object_mut().expect("request");
    let mut items = fields.remove("instructions").expect("instructions");
    let opening = items.as_array_mut().expect("instruction items");
    match fields.remove("input") {
        Some(Value::Array(input)) => opening.extend(input),
        Some(Value::String(text)) => {
            opening.push(json!({"type": "message", "role": "user", "content": text}));
        }
        // Whatever else the input is, the encoder refuses it by name.
        Some(input) => items = input,
        None => {}
    }
    fields.insert("input".into(), items);
    Cow::Owned(request)
}

/// The refusal of item instructions that something the provider stored would come after.
pub(crate) fn refusal(request: &Value) -> Option<FidelityIssue> {
    let stored = ["previousResponseId", "conversation", "prompt"]
        .iter()
        .any(|field| !request[*field].is_null());
    (stored && request["instructions"].is_array()).then(|| {
        unsupported(
            "$.instructions",
            "item instructions beside a stored conversation or prompt",
            Some("The Responses API takes items only in its input, where they would follow what it stored."),
        )
    })
}

/// Reports an analysis of [`in_input`] at the paths the caller wrote.
pub(crate) fn at_own_paths(request: &Value, analysis: &mut FidelityReport) {
    let opening = request["instructions"].as_array().map_or(0, Vec::len);
    let place = |path: &mut String| {
        let Some((index, rest)) = path
            .strip_prefix("$.input[")
            .and_then(|path| path.split_once(']'))
            .and_then(|(index, rest)| Some((index.parse::<usize>().ok()?, rest)))
        else {
            return;
        };
        *path = match index.checked_sub(opening) {
            None => format!("$.instructions[{index}]{rest}"),
            Some(_) if request["input"].is_string() => format!("$.input{rest}"),
            Some(index) => format!("$.input[{index}]{rest}"),
        };
    };
    for issue in &mut analysis.issues {
        place(&mut issue.path);
        issue.related_paths.iter_mut().flatten().for_each(place);
    }
    for degradation in &mut analysis.degradations {
        place(&mut degradation.path);
        degradation
            .related_paths
            .iter_mut()
            .flatten()
            .for_each(place);
    }
}
