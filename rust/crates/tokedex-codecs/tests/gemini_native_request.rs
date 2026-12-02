//! Native Gemini requests send what Google's SDK sends, or refuse it by name.
use serde_json::{Value, json};
use tokedex_codecs::{
    canonical::{MessagesThinkingOrigin, NativePolicy, encode_request},
    public_wire::decode_gemini_request,
};

const V2: &str = "google.generate-content.request.v2";

fn policy() -> NativePolicy {
    NativePolicy {
        provider: "google".into(),
        dialect: "google.generate-content".into(),
        model: "fixture-model".into(),
        catalogue_model: None,
        max_output_tokens: None,
        messages_wire: None,
        caller_cache_placement: false,
        messages_thinking_origin: MessagesThinkingOrigin::Anthropic,
        request_contract_id: Some(V2.into()),
        reviewed_chat: false,
        exact_reasoning_aliases: false,
        chat_media: None,
        responses_cache: None,
        chat_wire: None,
    }
}

fn body(fields: Value) -> Value {
    let mut body = json!({"contents":[{"role":"user","parts":[{"text":"Hi"}]}]});
    body.as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    body
}

fn decode(fields: Value) -> Value {
    serde_json::to_value(decode_gemini_request(&body(fields), "fixture-model", false, V2).unwrap())
        .unwrap()
}

fn wire(request: &Value) -> Value {
    encode_request(request, &policy()).unwrap()
}

fn schema() -> Value {
    json!({"type":"OBJECT","properties":{"answer":{"type":"STRING","nullable":true}},"propertyOrdering":["answer"]})
}

fn json_schema() -> Value {
    json!({"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]})
}

fn safety() -> Value {
    json!([{"category":"HARM_CATEGORY_HARASSMENT","threshold":"BLOCK_ONLY_HIGH"}])
}

fn sampling() -> Value {
    json!({"temperature":0.4,"topP":0.9,"topK":32,"seed":7,"presencePenalty":0.5,"frequencyPenalty":-0.25,"maxOutputTokens":256,"responseLogprobs":true,"logprobs":3})
}

#[test]
fn google_sdk_controls_reach_gemini_as_they_came() {
    let mut first = sampling();
    first["responseMimeType"] = json!("application/json");
    first["responseJsonSchema"] = json_schema();
    for fields in [
        json!({"generationConfig":first,"safetySettings":safety()}),
        json!({"generationConfig":{"responseMimeType":"application/json","responseSchema":schema()}}),
        json!({"generationConfig":{"responseMimeType":"application/json"}}),
        json!({"generationConfig":{"responseMimeType":"text/x.enum","responseSchema":{"type":"STRING","enum":["yes","no"]}}}),
        json!({"generationConfig":{"responseMimeType":"text/plain","responseModalities":["TEXT"],"mediaResolution":"MEDIA_RESOLUTION_LOW","enableEnhancedCivicAnswers":true}}),
    ] {
        let body = wire(&decode(fields.clone()));
        assert_eq!(
            body["generationConfig"], fields["generationConfig"],
            "{fields}"
        );
        assert_eq!(
            body.get("safetySettings"),
            fields.get("safetySettings"),
            "{fields}"
        );
    }
}

#[test]
fn extra_high_thinking_level_still_requires_a_reviewed_model() {
    for level in ["xhigh", "XHIGH"] {
        let request =
            decode(json!({"generationConfig":{"thinkingConfig":{"thinkingLevel":level}}}));
        assert_eq!(request["reasoning"], json!({"effort":"xhigh"}));
        assert!(
            encode_request(&request, &policy())
                .unwrap_err()
                .to_string()
                .contains("effort is outside reviewed model domain")
        );
    }
}

#[test]
fn controls_with_a_canonical_home_take_it() {
    let mut config = sampling();
    config["responseMimeType"] = json!("application/json");
    config["responseJsonSchema"] = json_schema();
    let typed = decode(json!({"generationConfig":config,"safetySettings":safety()}));
    assert_eq!(
        [
            &typed["topK"],
            &typed["seed"],
            &typed["presencePenalty"],
            &typed["frequencyPenalty"]
        ],
        [&json!(32), &json!(7), &json!(0.5), &json!(-0.25)]
    );
    assert_eq!(typed["logprobs"], json!({"enabled":true,"topLogprobs":3}));
    assert_eq!(
        typed["text"],
        json!({"format":{"type":"json_schema","name":"response","schema":json_schema()}})
    );
    assert_eq!(
        typed["providerOptions"],
        json!({"google":{"safetySettings":safety()}})
    );
    let open_api = decode(
        json!({"generationConfig":{"responseMimeType":"application/json","responseSchema":schema()}}),
    );
    assert_eq!(open_api["text"], json!({"format":{"type":"json_object"}}));
    assert_eq!(
        open_api["extensions"],
        json!({"google.gemini.generation-config":{"responseSchema":schema()}})
    );
}

#[test]
fn forced_call_limited_to_several_functions_and_part_media_resolution() {
    let image = json!({"inlineData":{"mimeType":"image/png","data":"AA=="},"mediaResolution":{"level":"MEDIA_RESOLUTION_HIGH"}});
    let request = decode(json!({
        "contents":[{"parts":[{"text":"Look"},image]}],
        "tools":[{"functionDeclarations":[{"name":"weather"},{"name":"time"},{"name":"news"}]}],
        "toolConfig":{"functionCallingConfig":{"mode":"ANY","allowedFunctionNames":["weather","time"]}},
    }));
    assert_eq!(
        request["toolChoice"],
        json!({"type":"allowed_tools","mode":"required","tools":[{"type":"function","name":"weather"},{"type":"function","name":"time"}]})
    );
    let body = wire(&request);
    assert_eq!(
        body["toolConfig"],
        json!({"functionCallingConfig":{"mode":"ANY","allowedFunctionNames":["weather","time"]}})
    );
    assert_eq!(body["contents"][0]["parts"][1], image);
    let video = json!({"fileData":{"fileUri":"gs://fixture/clip.mp4","mimeType":"video/mp4"},"videoMetadata":{"fps":1},"mediaResolution":{"level":"MEDIA_RESOLUTION_LOW"}});
    assert_eq!(
        wire(&decode(json!({"contents":[{"parts":[video]}]})))["contents"][0]["parts"][0],
        video
    );
}

#[test]
fn refuses_what_gemini_or_this_router_cannot_take() {
    let image = |level: &str| json!({"contents":[{"parts":[{"inlineData":{"mimeType":"image/png","data":"AA=="},"mediaResolution":{"level":level}}]}]});
    for (fields, message) in [
        (
            json!({"generationConfig":{"responseMimeType":"application/json","responseSchema":{},"responseJsonSchema":{}}}),
            "mutually exclusive",
        ),
        (
            json!({"generationConfig":{"responseJsonSchema":{"type":"object"}}}),
            "needs a responseMimeType",
        ),
        (
            json!({"generationConfig":{"responseModalities":["TEXT","TEXT"]}}),
            "returns text only",
        ),
        (
            json!({"generationConfig":{"responseModalities":["IMAGE"]}}),
            "returns text only",
        ),
        (
            json!({"generationConfig":{"mediaResolution":"HIGH"}}),
            "MEDIA_RESOLUTION_* level",
        ),
        (
            json!({"generationConfig":{"seed":1.5}}),
            "expected an integer",
        ),
        (
            json!({"generationConfig":{"topK":2.5}}),
            "expected an integer",
        ),
        (
            json!({"generationConfig":{"logprobs":1.5}}),
            "expected an integer",
        ),
        (
            json!({"generationConfig":{"logprobs":3}}),
            "needs responseLogprobs: true",
        ),
        (
            json!({"generationConfig":{"responseLogprobs":false,"logprobs":3}}),
            "needs responseLogprobs: true",
        ),
        (
            json!({"generationConfig":{"speechConfig":{}}}),
            "unsupported Gemini field",
        ),
        (
            json!({"safetySettings":{"category":"HARM_CATEGORY_HARASSMENT"}}),
            "expected an array",
        ),
        (
            json!({"safetySettings":[{"category":"HARM_CATEGORY_HARASSMENT","threshold":"BLOCK_NONE","method":"SEVERITY"}]}),
            "unsupported Gemini field",
        ),
        (
            json!({"cachedContent":"cachedContents/one"}),
            "unsupported Gemini field",
        ),
        (
            json!({"tools":[{"functionDeclarations":[{"name":"a"}]}],"toolConfig":{"functionCallingConfig":{"mode":"AUTO","allowedFunctionNames":["a"]}}}),
            "unsupported mode",
        ),
        (
            json!({"tools":[{"functionDeclarations":[{"name":"a"}]}],"toolConfig":{"functionCallingConfig":{"mode":"ANY","allowedFunctionNames":["a",""]}}}),
            "non-empty strings",
        ),
        (image("LOW"), "MEDIA_RESOLUTION_* level"),
    ] {
        let error = decode_gemini_request(&body(fields.clone()), "fixture-model", false, V2)
            .unwrap_err()
            .to_string();
        assert!(error.contains(message), "{fields}: {error}");
    }
}

#[test]
fn an_extra_field_the_request_already_sets_is_refused() {
    let mut request = decode(
        json!({"generationConfig":{"responseMimeType":"application/json","responseSchema":schema()}}),
    );
    request["extensions"]["google.gemini.generation-config"]["responseMimeType"] =
        json!("text/plain");
    let error = encode_request(&request, &policy()).unwrap_err().to_string();
    assert!(
        error.contains(r#"$.extensions["google.gemini.generation-config"].responseMimeType"#),
        "{error}"
    );
}

#[test]
fn a_whole_generation_config_in_the_passthrough_still_conflicts() {
    let mut request = decode(json!({"generationConfig":{"temperature":0.5}}));
    request["extensions"] = json!({"google.gemini":{"generationConfig":{"topK":3}}});
    assert!(encode_request(&request, &policy()).is_err());
}
