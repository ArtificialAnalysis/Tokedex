//! Shared conformance vectors: the gateway-dialect tool-call signature.
//!
//! Consumer harness for `conformance/vectors/gateway-dialects/tool-call-signature.json`
//! (owned by the shared conformance suite — see `conformance/VECTORS.md`). Each
//! dialect declares three fixed points, and this drives them through the REAL
//! Rust codecs so the port stays byte-faithful to the TS reference:
//!
//! 1. a signed tool call emits the dialect's signature key on egress and, when
//!    that exact wire object is echoed back, restores `ToolCall.signature`;
//! 2. an unsigned tool call emits NO signature key anywhere (byte-identical to
//!    the pre-signature wire);
//! 3. an empty-string signature is absent in BOTH directions.
//!
//! The per-dialect plumbing (which encoder, where the tool-call object lives in
//! the emitted body, how a client echoes it back) is the only dialect-specific
//! part; the assertions are shared.

use std::sync::Arc;

use libtest_mimic::{Arguments, Trial};
use serde_json::{Value, json};
use tokedex_codecs::{anthropic, openai_chat, responses};
use tokedex_core::codec::EncodeMeta;
use tokedex_core::types::{ChatResponse, Message, ToolCall};
use tokedex_test_suite::vectors::{
    GatewayDialectSignatureCase, GatewayDialectSignatureDialect, load_gateway_dialect_signatures,
};

/// Encode `response` and pull out the single wire tool-call object this dialect
/// carries the signature on.
fn egress_tool_call_wire(dialect: &str, response: &ChatResponse, meta: &EncodeMeta) -> Value {
    match dialect {
        "openai-chat" => {
            let v = serde_json::to_value(openai_chat::encode::encode_response(response, meta))
                .expect("serializes");
            v["choices"][0]["message"]["tool_calls"][0].clone()
        }
        "responses" => {
            let v = serde_json::to_value(responses::encode::encode_response(response, meta))
                .expect("serializes");
            v["output"]
                .as_array()
                .expect("output array")
                .iter()
                .find(|i| i["type"] == json!("function_call"))
                .expect("a function_call item")
                .clone()
        }
        "anthropic" => {
            let v = serde_json::to_value(anthropic::encode::encode_response(response, meta))
                .expect("serializes");
            let content = v["content"]
                .as_array()
                .expect("anthropic response content must be an array");
            let first = content
                .first()
                .expect("anthropic response content must contain a tool_use block at index 0");
            assert_eq!(
                first["type"],
                json!("tool_use"),
                "anthropic response content[0] must be a tool_use block"
            );
            first.clone()
        }
        other => panic!("unknown gateway dialect in the vectors: {other}"),
    }
}

/// Decode a complete dialect request body and collect the assistant tool calls.
fn ingress_tool_calls(dialect: &str, wire_request: Value) -> Vec<ToolCall> {
    let messages = match dialect {
        "openai-chat" => {
            openai_chat::decode_request::decode_request(wire_request)
                .expect("decodes")
                .request
                .messages
        }
        "responses" => {
            responses::decode_request::decode_request(wire_request)
                .expect("decodes")
                .request
                .messages
        }
        "anthropic" => {
            anthropic::decode_request::decode_request(wire_request)
                .expect("decodes")
                .request
                .messages
        }
        other => panic!("unknown gateway dialect in the vectors: {other}"),
    };
    messages
        .iter()
        .filter_map(|m| match m {
            Message::Assistant { tool_calls, .. } => tool_calls.clone(),
            _ => None,
        })
        .flatten()
        .collect()
}

fn run_case(dialect: &str, case: &GatewayDialectSignatureCase, meta: &EncodeMeta) {
    let label = format!("{dialect}/{}: {}", case.name, case.description);

    // Egress: the WHOLE wire tool-call object must match exactly — an extra or
    // missing key is precisely what the unsigned/empty cases pin.
    let actual = egress_tool_call_wire(dialect, &case.egress.response, meta);
    assert_eq!(
        actual, case.egress.expected_tool_call_wire,
        "egress wire mismatch — {label}"
    );

    // Ingress: the complete dialect request body decodes to the expected IR.
    let calls = ingress_tool_calls(dialect, case.ingress.wire_request.clone());
    assert_eq!(
        calls.len(),
        case.ingress.expected_tool_calls.len(),
        "tool-call count mismatch — {label}"
    );
    for (call, expected) in calls.iter().zip(&case.ingress.expected_tool_calls) {
        assert_eq!(
            json!(call.id),
            expected["id"],
            "tool-call id mismatch — {label}"
        );
        assert_eq!(
            json!(call.name),
            expected["name"],
            "tool-call name mismatch — {label}"
        );
        assert_eq!(
            call.arguments, expected["arguments"],
            "tool-call arguments mismatch — {label}"
        );
        // An absent `signature` key in the vector means the IR must carry none.
        let expected_signature = expected.get("signature").and_then(Value::as_str);
        assert_eq!(
            call.signature.as_deref(),
            expected_signature,
            "tool-call signature mismatch — {label}"
        );
    }

    // The signed case must also close the loop: wire -> IR -> the exact same
    // wire object. This catches an encoder/decoder pair that agrees with each
    // half of the vector independently but does not compose to a fixed point.
    if case.name == "signed_survives_wire_to_ir_to_wire" {
        let mut response = case.egress.response.clone();
        response.tool_calls = calls;
        let reencoded = egress_tool_call_wire(dialect, &response, meta);
        assert_eq!(
            reencoded, case.egress.expected_tool_call_wire,
            "re-encode is not a fixed point — {label}"
        );
    }
}

/// The two cases that pin the same canonical state must emit the same
/// key-less wire object: empty and absent signatures are one state.
fn empty_and_unsigned_emit_the_same_wire(dialect: &GatewayDialectSignatureDialect) {
    let unsigned = dialect
        .cases
        .iter()
        .find(|case| case.name == "unsigned_emits_no_signature_key")
        .expect("unsigned signature case");
    let empty = dialect
        .cases
        .iter()
        .find(|case| case.name == "empty_signature_is_absent_in_both_directions")
        .expect("empty signature case");
    assert_eq!(
        empty.egress.expected_tool_call_wire, unsigned.egress.expected_tool_call_wire,
        "{}: empty and unsigned signatures must emit the same wire",
        dialect.dialect
    );
    let wire = serde_json::to_string(&unsigned.egress.expected_tool_call_wire)
        .expect("wire object serializes");
    assert!(
        !wire.contains("signature"),
        "{}: unsigned wire mentions a signature key: {wire}",
        dialect.dialect
    );
}

/// One test per dialect case, named `<dialect>::<case>`, plus each dialect's
/// empty-versus-unsigned check and a floor that keeps a renamed or emptied
/// vector file from passing as an empty suite.
fn main() {
    let arguments = Arguments::from_args();
    let vectors = load_gateway_dialect_signatures();
    let meta = Arc::new(EncodeMeta {
        id: vectors.meta.id.clone(),
        model: vectors.meta.model.clone(),
        created: vectors.meta.created,
        include_reasoning_signature: None,
        include_reasoning_summary: None,
    });
    let count = vectors
        .dialects
        .iter()
        .map(|dialect| dialect.cases.len())
        .sum::<usize>();
    let mut trials = vec![Trial::test("case_count", move || {
        assert!(
            count >= 9,
            "expected at least 9 vector cases, found {count}"
        );
        Ok(())
    })];
    for dialect in vectors.dialects {
        for case in &dialect.cases {
            let (name, case, meta) = (dialect.dialect.clone(), case.clone(), Arc::clone(&meta));
            trials.push(Trial::test(
                format!("{}::{}", dialect.dialect, case.name),
                move || {
                    run_case(&name, &case, &meta);
                    Ok(())
                },
            ));
        }
        trials.push(Trial::test(
            format!("{}::empty_and_unsigned_emit_the_same_wire", dialect.dialect),
            move || {
                empty_and_unsigned_emit_the_same_wire(&dialect);
                Ok(())
            },
        ));
    }
    libtest_mimic::run(&arguments, trials).exit();
}
