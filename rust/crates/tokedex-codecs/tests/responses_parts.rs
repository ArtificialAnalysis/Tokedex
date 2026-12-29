use serde_json::{Value, json};
use tokedex_codecs::canonical::{NativePolicy, encode_request};
use tokedex_codecs::public_wire::decode_responses_request;
use tokedex_core::errors::RouterError;

fn policy(provider: &str) -> NativePolicy {
    NativePolicy {
        provider: provider.into(),
        dialect: "openai.responses".into(),
        model: "invented".into(),
        catalogue_model: None,
        max_output_tokens: None,
        messages_wire: None,
        caller_cache_placement: false,
        messages_thinking_origin: Default::default(),
        request_contract_id: None,
        reviewed_chat: false,
        exact_reasoning_aliases: false,
        chat_media: None,
        responses_cache: None,
        chat_wire: None,
    }
}

#[test]
fn responses_replay_uses_typed_parts_and_keeps_native_citation_keys_opaque() {
    let request = json!({"model":"invented","input":[
        {"type":"message","role":"user","content":[{"type":"input_text","text":"hello","promptCacheBreakpoint":{"type":"prompt_cache_breakpoint"},"extensions":{"anthropic.messages":{"ignored":true}}}]},
        {"type":"message","role":"assistant","id":"message-fixture","assistantMessageId":"turn-fixture","content":[
            {"type":"output_text","text":"answer","annotations":[
                {"type":"url_citation","url":"https://fixture.invalid","title":"fixture","startIndex":0,"endIndex":6},
                {"type":"provider_citation","dialect":"openai.responses","citation":{"type":"provider_annotation","providerKey":"opaque"}},
                {"type":"provider_citation","dialect":"anthropic.messages","citation":{"type":"char_location","cited_text":"answer"}}
            ],"logprobs":[{"token":"answer","logprob":-0.1,"bytes":null,"topLogprobs":[{"token":"other","logprob":-2.0}],"textOffset":0}],"providerState":[{"type":"google.thought_signature","signature":"b3BhcXVlLWN1c3RvZHk=","encoding":"base64"}],"extensions":{"google.gemini":{"privateKey":true}}},
            {"type":"refusal","refusal":"cannot comply","extensions":{"openai.responses":{"fixture_field":true},"google.gemini":{"privateKey":true}}},
            {"type":"output_audio","id":"audio-fixture","data":"AQID","transcript":"answer","expiresAt":null,"format":"wav","providerState":[{"type":"openai.audio","audioId":"audio-fixture"}]}
        ]},
        {"type":"reasoning","id":"reasoning-fixture","assistantMessageId":"turn-fixture","summary":[{"type":"summary_text","text":"summary","extensions":{"google.gemini":{"privateKey":true}}}],"content":[{"type":"reasoning_text","text":"thought","providerState":[{"type":"google.thought_signature","signature":"b3BhcXVlLWN1c3RvZHk=","encoding":"base64"}]}]}
    ]});
    tokedex_core::ir::validate_canonical_value("CanonicalResponseRequestSchema", &request).unwrap();
    let wire = encode_request(&request, &policy("openai")).unwrap();
    assert_eq!(
        wire["input"][0]["content"],
        json!([{"type":"input_text","text":"hello"}])
    );
    assert_eq!(
        wire["input"][1]["content"],
        json!([
            {"type":"output_text","text":"answer","annotations":[
                {"type":"url_citation","url":"https://fixture.invalid","title":"fixture","start_index":0,"end_index":6},
                {"type":"provider_annotation","providerKey":"opaque"}
            ],"logprobs":[{"token":"answer","logprob":-0.1,"bytes":null,"top_logprobs":[{"token":"other","logprob":-2.0}],"text_offset":0}]},
            {"type":"refusal","refusal":"cannot comply","fixture_field":true},
            {"type":"output_audio","id":"audio-fixture","data":"AQID","transcript":"answer","format":"wav"}
        ])
    );
    assert_eq!(
        wire["input"][2]["summary"],
        json!([{"type":"summary_text","text":"summary"}])
    );
    assert_eq!(
        wire["input"][2]["content"],
        json!([{"type":"reasoning_text","text":"thought"}])
    );
    assert!(!wire.to_string().contains("b3BhcXVlLWN1c3RvZHk="));
    assert!(!wire.to_string().contains("privateKey"));
}

#[test]
fn responses_document_context_and_binary_carriers_preserve_order_without_internal_controls() {
    let mut request = json!({"model":"invented","input":[{"type":"message","role":"user","content":[
        {"type":"input_file","source":{"type":"base64","mediaType":"application/pdf","data":"AQID"},"filename":"fixture.pdf","detail":"high","extensions":{"anthropic.messages":{"context":"read this first"}}},
        {"type":"input_file","source":{"type":"base64","mediaType":"application/octet-stream","data":"AQID"}},
        {"type":"input_file","source":{"type":"base64","mediaType":"IMAGE/PNG","data":"AQID"},"detail":"low"},
        {"type":"input_audio","source":{"type":"base64","mediaType":"audio/wav","data":"AQID"}}
    ]}]});
    tokedex_core::ir::validate_canonical_value("CanonicalResponseRequestSchema", &request).unwrap();
    let wire = encode_request(&request, &policy("openai")).unwrap();
    assert_eq!(
        wire["input"][0]["content"],
        json!([
            {"type":"input_text","text":"read this first"},
            {"type":"input_file","file_data":"data:application/pdf;base64,AQID","filename":"fixture.pdf","detail":"high"},
            {"type":"input_file","file_data":"AQID","filename":"file"},
            {"type":"input_image","image_url":"data:image/png;base64,AQID","detail":"low"},
            {"type":"input_audio","input_audio":{"data":"AQID","format":"wav"}}
        ])
    );
    // xAI has no page resolution for a PDF, so a request that sets one is refused.
    let RouterError::FidelityError(error) = encode_request(&request, &policy("xai")).unwrap_err()
    else {
        panic!("expected a fidelity refusal")
    };
    assert_eq!(error.issues[0].path, "$.input[0].content[0].detail");
    request["input"][0]["content"][0]["detail"] = json!("auto");
    let wire = encode_request(&request, &policy("xai")).unwrap();
    let file = &wire["input"][0]["content"][1];
    assert_eq!(file["file_data"], "AQID");
    assert_eq!(file["mime_type"], "application/pdf");
    assert!(file.get("detail").is_none());
    assert!(wire["input"][0]["content"][2].get("mime_type").is_none());
}

#[test]
fn responses_replay_refuses_foreign_citations_and_unrepresentable_output_media() {
    for part in [
        json!({"type":"output_text","text":"answer","annotations":[{"type":"provider_citation","dialect":"google.generate-content","citation":{"native":true}}]}),
        json!({"type":"output_media","modality":"image","source":{"type":"url","url":"https://fixture.invalid/image.png"}}),
    ] {
        let request = json!({"model":"invented","input":[{"type":"message","role":"assistant","id":"message-fixture","assistantMessageId":"turn-fixture","content":[part]}]});
        assert!(matches!(
            encode_request(&request, &policy("openai")),
            Err(RouterError::FidelityError(_))
        ));
    }
}

#[test]
fn an_unknown_field_inside_input_audio_is_refused_where_it_is() {
    let asked = |audio: Value| {
        decode_responses_request(&json!({"model": "fixture", "input": [
            {"role": "user", "content": [{"type": "input_audio", "input_audio": audio}]},
        ]}))
    };
    assert!(asked(json!({"data": "AQID", "format": "wav"})).is_ok());
    for field in ["fixture_field", "transcript"] {
        let mut audio = json!({"data": "AQID", "format": "wav"});
        audio[field] = json!("kept");
        let error = asked(audio).unwrap_err().to_string();
        assert!(error.contains(&format!("$.input_audio.{field}")), "{error}");
    }
}
