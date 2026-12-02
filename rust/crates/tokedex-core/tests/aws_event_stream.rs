//! The event-stream port reproduces the shared vectors and keeps the TypeScript refusals.
use base64::Engine as _;
use serde_json::{Value, json};
use tokedex_core::provider_utils::aws_event_stream::{
    AwsEventStreamDecoder, AwsEventStreamHeader, AwsEventStreamMessage, decode_aws_event_stream,
};

fn vectors() -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../conformance/vectors/aws-event-stream/frames.json");
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("conformance: cannot read {}: {error}", path.display()));
    serde_json::from_str(&text).expect("vectors json")
}

fn decode(text: &Value) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD
        .decode(text.as_str().unwrap())
        .unwrap()
}

fn encode(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn plain(message: &AwsEventStreamMessage) -> Value {
    let headers: serde_json::Map<String, Value> = message
        .headers
        .iter()
        .map(|(name, header)| {
            let (kind, value) = match header {
                AwsEventStreamHeader::Boolean(value) => ("boolean", json!(value)),
                AwsEventStreamHeader::Byte(value) => ("byte", json!(value)),
                AwsEventStreamHeader::Short(value) => ("short", json!(value)),
                AwsEventStreamHeader::Integer(value) => ("integer", json!(value)),
                AwsEventStreamHeader::Long(value) => ("long", json!(value.to_string())),
                AwsEventStreamHeader::Timestamp(value) => ("timestamp", json!(value.to_string())),
                AwsEventStreamHeader::Bytes(value) => ("bytes", json!(encode(value))),
                AwsEventStreamHeader::String(value) => ("string", json!(value)),
                AwsEventStreamHeader::Uuid(value) => ("uuid", json!(value)),
            };
            (name.clone(), json!({"type": kind, "value": value}))
        })
        .collect();
    json!({"payload": encode(&message.payload), "headers": headers})
}

#[test]
fn decodes_every_shared_vector_whole_and_split_at_every_byte() {
    let vectors = vectors();
    let valid = vectors["valid"].as_array().unwrap();
    assert_eq!(valid.len(), 7);
    for vector in valid {
        let data = decode(&vector["bytes"]);
        let whole: Vec<Value> = decode_aws_event_stream(&data)
            .unwrap()
            .iter()
            .map(plain)
            .collect();
        assert_eq!(Value::from(whole), vector["messages"], "{}", vector["name"]);
        for split in 1..data.len() {
            let mut decoder = AwsEventStreamDecoder::default();
            let mut messages = decoder.push(&data[..split]).unwrap();
            messages.extend(decoder.push(&data[split..]).unwrap());
            decoder.end().unwrap();
            let messages: Vec<Value> = messages.iter().map(plain).collect();
            assert_eq!(
                Value::from(messages),
                vector["messages"],
                "{} at {split}",
                vector["name"]
            );
        }
    }
}

#[test]
fn refuses_a_corrupt_malformed_or_truncated_stream() {
    let vectors = vectors();
    let refused: Vec<&Value> = vectors["invalid"]
        .as_array()
        .unwrap()
        .iter()
        .chain(vectors["truncated"].as_array().unwrap())
        .collect();
    assert_eq!(refused.len(), 15);
    for vector in refused {
        assert!(
            decode_aws_event_stream(&decode(&vector["bytes"])).is_err(),
            "{}",
            vector["name"]
        );
    }
}

#[test]
fn refuses_a_bad_prelude_from_its_12_bytes_alone() {
    let vectors = vectors();
    let refusals = vectors["preludeRefusals"].as_array().unwrap();
    assert_eq!(refusals.len(), 5);
    for vector in refusals {
        let prelude = decode(&vector["bytes"]);
        assert_eq!(prelude.len(), 12);
        assert!(
            AwsEventStreamDecoder::default().push(&prelude).is_err(),
            "{}",
            vector["name"]
        );
    }
}

#[test]
fn decodes_a_large_stream_pushed_in_small_chunks() {
    let frame = decode(&vectors()["valid"][0]["bytes"]);
    let stream = frame.repeat(2000);
    let mut decoder = AwsEventStreamDecoder::default();
    let count: usize = stream
        .chunks(512)
        .map(|chunk| decoder.push(chunk).unwrap().len())
        .sum();
    decoder.end().unwrap();
    assert_eq!(count, 2000);
}

#[test]
fn reads_a_string_header() {
    let vectors = vectors();
    let [message] = &decode_aws_event_stream(&decode(&vectors["valid"][2]["bytes"])).unwrap()[..]
    else {
        panic!("one message");
    };
    assert_eq!(
        message.string(":exception-type"),
        Some("throttlingException")
    );
    assert_eq!(message.string(":missing"), None);
}

#[test]
fn a_bedrock_chunk_nests_at_most_the_shared_json_depth() {
    use std::collections::BTreeMap;
    use tokedex_core::provider_utils::aws_event_stream::bedrock_messages_record;
    // The event object is one level; its array fills the rest. TypeScript and
    // Python check the same limit, serde_json's, before they parse.
    let chunk = |depth: usize| {
        let arrays = depth - 1;
        let inner = format!(
            r#"{{"type":"ping","s":"[[[{{{{","n":{}{}}}"#,
            "[".repeat(arrays),
            "]".repeat(arrays)
        );
        let encoded = base64::engine::general_purpose::STANDARD.encode(inner);
        AwsEventStreamMessage {
            headers: BTreeMap::from([
                (
                    ":event-type".into(),
                    AwsEventStreamHeader::String("chunk".into()),
                ),
                (
                    ":message-type".into(),
                    AwsEventStreamHeader::String("event".into()),
                ),
            ]),
            payload: format!(r#"{{"bytes":"{encoded}"}}"#).into_bytes(),
        }
    };
    assert!(bedrock_messages_record(&chunk(127)).unwrap().is_some());
    for depth in [128, 16_000] {
        assert!(bedrock_messages_record(&chunk(depth)).is_err(), "{depth}");
    }
}
