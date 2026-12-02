//! AWS event-stream framing (`application/vnd.amazon.eventstream`), as Bedrock
//! streams responses: the port of TypeScript's `core/src/provider-utils/aws-event-stream.ts`.
//!
//! Each message is a 12-byte prelude (total length, headers length, prelude
//! CRC32), typed headers, a payload and a CRC32 over everything before it.
//! Every SDK reproduces `conformance/vectors/aws-event-stream/frames.json`.
use std::collections::BTreeMap;

const PRELUDE: usize = 12;
const MINIMUM: usize = PRELUDE + 4;
// A local memory bound, not a protocol check: the largest legal frame under
// https://smithy.io/2.0/aws/amazon-eventstream.html (a 24 MiB payload, 128 KiB
// of encoded headers, the prelude and the message CRC). Clients must not
// enforce the payload and header limits themselves, so no legal frame is refused.
const MAX_FRAME: usize = 24 * 1024 * 1024 + 128 * 1024 + MINIMUM;
// Header names are 1..255 bytes and string and byte-array values 1..32767.
const MAX_VALUE: usize = 32767;

const CRC_TABLE: [u32; 256] = {
    let mut table = [0u32; 256];
    let mut n = 0;
    while n < 256 {
        let mut c = n as u32;
        let mut k = 0;
        while k < 8 {
            c = if c & 1 == 1 {
                0xedb8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
            k += 1;
        }
        table[n] = c;
        n += 1;
    }
    table
};

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for byte in bytes {
        crc = CRC_TABLE[((crc ^ u32::from(*byte)) & 0xff) as usize] ^ (crc >> 8);
    }
    crc ^ 0xffff_ffff
}

/// One header value with its wire type.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AwsEventStreamHeader {
    Boolean(bool),
    Byte(i8),
    Short(i16),
    Integer(i32),
    Long(i64),
    Timestamp(i64),
    Bytes(Vec<u8>),
    String(String),
    Uuid(String),
}

/// One decoded message: headers by name, payload bytes uninterpreted.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AwsEventStreamMessage {
    pub headers: BTreeMap<String, AwsEventStreamHeader>,
    pub payload: Vec<u8>,
}

impl AwsEventStreamMessage {
    /// A string header's value.
    pub fn string(&self, name: &str) -> Option<&str> {
        match self.headers.get(name) {
            Some(AwsEventStreamHeader::String(value)) => Some(value),
            _ => None,
        }
    }
}

/// A malformed, oversized or truncated event stream.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct AwsEventStreamError(&'static str);

fn be<const N: usize>(bytes: &[u8]) -> [u8; N] {
    bytes[..N].try_into().expect("length checked")
}

fn take<'a>(
    block: &'a [u8],
    offset: &mut usize,
    count: usize,
) -> Result<&'a [u8], AwsEventStreamError> {
    let chunk = block
        .get(*offset..*offset + count)
        .ok_or(AwsEventStreamError(
            "event-stream header overruns its block",
        ))?;
    *offset += count;
    Ok(chunk)
}

fn parse_headers(
    block: &[u8],
) -> Result<BTreeMap<String, AwsEventStreamHeader>, AwsEventStreamError> {
    let mut headers = BTreeMap::new();
    let mut offset = 0;
    let utf8 = |raw: &[u8]| {
        String::from_utf8(raw.to_vec())
            .map_err(|_| AwsEventStreamError("event-stream text is not UTF-8"))
    };
    while offset < block.len() {
        let name_length = usize::from(take(block, &mut offset, 1)?[0]);
        if name_length == 0 {
            return Err(AwsEventStreamError("event-stream header name is empty"));
        }
        let name = utf8(take(block, &mut offset, name_length)?)?;
        let header = match take(block, &mut offset, 1)?[0] {
            0 => AwsEventStreamHeader::Boolean(true),
            1 => AwsEventStreamHeader::Boolean(false),
            2 => AwsEventStreamHeader::Byte(i8::from_be_bytes(be(take(block, &mut offset, 1)?))),
            3 => AwsEventStreamHeader::Short(i16::from_be_bytes(be(take(block, &mut offset, 2)?))),
            4 => {
                AwsEventStreamHeader::Integer(i32::from_be_bytes(be(take(block, &mut offset, 4)?)))
            }
            5 => AwsEventStreamHeader::Long(i64::from_be_bytes(be(take(block, &mut offset, 8)?))),
            8 => AwsEventStreamHeader::Timestamp(i64::from_be_bytes(be(take(
                block,
                &mut offset,
                8,
            )?))),
            kind @ (6 | 7) => {
                let length = usize::from(u16::from_be_bytes(be(take(block, &mut offset, 2)?)));
                if length == 0 || length > MAX_VALUE {
                    return Err(AwsEventStreamError(
                        "event-stream header value length out of range",
                    ));
                }
                let raw = take(block, &mut offset, length)?;
                if kind == 6 {
                    AwsEventStreamHeader::Bytes(raw.to_vec())
                } else {
                    AwsEventStreamHeader::String(utf8(raw)?)
                }
            }
            9 => {
                let h: String = take(block, &mut offset, 16)?
                    .iter()
                    .map(|byte| format!("{byte:02x}"))
                    .collect();
                AwsEventStreamHeader::Uuid(format!(
                    "{}-{}-{}-{}-{}",
                    &h[0..8],
                    &h[8..12],
                    &h[12..16],
                    &h[16..20],
                    &h[20..]
                ))
            }
            _ => return Err(AwsEventStreamError("unknown event-stream header type")),
        };
        if headers.insert(name, header).is_some() {
            return Err(AwsEventStreamError("duplicate event-stream header"));
        }
    }
    Ok(headers)
}

/// Every refusal the 12-byte prelude alone decides; returns the frame's total length.
fn checked_prelude(prelude: &[u8; PRELUDE]) -> Result<usize, AwsEventStreamError> {
    let total = u32::from_be_bytes(be(prelude)) as usize;
    let headers_length = u32::from_be_bytes(be(&prelude[4..])) as usize;
    if crc32(&prelude[..8]) != u32::from_be_bytes(be(&prelude[8..])) {
        return Err(AwsEventStreamError("event-stream prelude CRC mismatch"));
    }
    if !(MINIMUM..=MAX_FRAME).contains(&total) {
        return Err(AwsEventStreamError(
            "event-stream message length out of range",
        ));
    }
    // `total` is in range here, so the subtraction cannot wrap on any target.
    if headers_length > total - MINIMUM {
        return Err(AwsEventStreamError(
            "event-stream headers overrun the message",
        ));
    }
    Ok(total)
}

/// Decodes one complete frame whose prelude was already checked.
fn decode_frame(frame: &[u8]) -> Result<AwsEventStreamMessage, AwsEventStreamError> {
    let headers_length = u32::from_be_bytes(be(&frame[4..])) as usize;
    let end = frame.len() - 4;
    if crc32(&frame[..end]) != u32::from_be_bytes(be(&frame[end..])) {
        return Err(AwsEventStreamError("event-stream message CRC mismatch"));
    }
    Ok(AwsEventStreamMessage {
        headers: parse_headers(&frame[PRELUDE..PRELUDE + headers_length])?,
        payload: frame[PRELUDE + headers_length..end].to_vec(),
    })
}

/// Push response bytes as they arrive and take the complete messages. The
/// prelude is checked as soon as its 12 bytes arrive; each byte is then copied
/// once, into a buffer of exactly the frame's declared length.
#[derive(Debug, Default)]
pub struct AwsEventStreamDecoder {
    prelude: Vec<u8>,
    frame: Option<(Vec<u8>, usize)>,
}

impl AwsEventStreamDecoder {
    /// Appends bytes and returns every message they complete.
    pub fn push(
        &mut self,
        chunk: &[u8],
    ) -> Result<Vec<AwsEventStreamMessage>, AwsEventStreamError> {
        let mut messages = Vec::new();
        let mut offset = 0;
        while offset < chunk.len() {
            if self.frame.is_none() {
                let count = (PRELUDE - self.prelude.len()).min(chunk.len() - offset);
                self.prelude
                    .extend_from_slice(&chunk[offset..offset + count]);
                offset += count;
                if self.prelude.len() < PRELUDE {
                    break;
                }
                let prelude: [u8; PRELUDE] = be(&self.prelude);
                let total = checked_prelude(&prelude)?;
                let mut frame = Vec::with_capacity(total);
                frame.extend_from_slice(&prelude);
                self.frame = Some((frame, total));
                self.prelude.clear();
            }
            let (frame, total) = self.frame.as_mut().expect("frame in progress");
            let count = (*total - frame.len()).min(chunk.len() - offset);
            frame.extend_from_slice(&chunk[offset..offset + count]);
            offset += count;
            if frame.len() == *total {
                let (frame, _) = self.frame.take().expect("frame in progress");
                messages.push(decode_frame(&frame)?);
            }
        }
        Ok(messages)
    }

    /// Refuses leftover bytes: the stream ended inside a message.
    pub fn end(&self) -> Result<(), AwsEventStreamError> {
        if self.prelude.is_empty() && self.frame.is_none() {
            Ok(())
        } else {
            Err(AwsEventStreamError("event-stream ended inside a message"))
        }
    }
}

/// Decodes a whole buffered event stream.
pub fn decode_aws_event_stream(
    bytes: &[u8],
) -> Result<Vec<AwsEventStreamMessage>, AwsEventStreamError> {
    let mut decoder = AwsEventStreamDecoder::default();
    let messages = decoder.push(bytes)?;
    decoder.end()?;
    Ok(messages)
}

// Bedrock's documented stream exceptions, as the Anthropic error type that
// classifies them the same way. An unlisted one is a plain `api_error`.
fn exception_type(exception: &str) -> &'static str {
    match exception {
        "throttlingException" => "rate_limit_error",
        "serviceUnavailableException" => "overloaded_error",
        "validationException" => "invalid_request_error",
        _ => "api_error",
    }
}

const MALFORMED_CHUNK: AwsEventStreamError =
    AwsEventStreamError("Bedrock stream chunk is malformed");

// A header the message type requires: present, and a string.
fn required<'a>(
    message: &'a AwsEventStreamMessage,
    name: &str,
) -> Result<&'a str, AwsEventStreamError> {
    message.string(name).ok_or(MALFORMED_CHUNK)
}

fn json(bytes: &[u8]) -> Result<serde_json::Value, AwsEventStreamError> {
    let text = std::str::from_utf8(bytes).map_err(|_| MALFORMED_CHUNK)?;
    serde_json::from_str(text).map_err(|_| MALFORMED_CHUNK)
}

fn error_record(kind: &str, message: Option<&str>) -> crate::sse::SseEvent {
    let error = serde_json::json!({"type": "error", "error": {"type": kind, "message": message.unwrap_or("")}});
    crate::sse::SseEvent {
        data: error.to_string(),
        event: Some("error".into()),
    }
}

/// One Bedrock InvokeModelWithResponseStream frame as the Messages SSE record
/// it carries. A `chunk` holds one Messages event as base64 JSON; an exception
/// becomes a Messages `error` event. Another well-formed event type is skipped,
/// as an AWS SDK skips an event its model does not know; a frame missing a
/// header its message type requires is refused.
pub fn bedrock_messages_record(
    message: &AwsEventStreamMessage,
) -> Result<Option<crate::sse::SseEvent>, AwsEventStreamError> {
    use base64::Engine as _;
    match required(message, ":message-type")? {
        "exception" => {
            let exception = required(message, ":exception-type")?;
            let payload = json(&message.payload)?;
            Ok(Some(error_record(
                exception_type(exception),
                payload.get("message").and_then(serde_json::Value::as_str),
            )))
        }
        "error" => {
            required(message, ":error-code")?;
            Ok(Some(error_record(
                "api_error",
                Some(required(message, ":error-message")?),
            )))
        }
        "event" => {
            if required(message, ":event-type")? != "chunk" {
                return Ok(None);
            }
            let payload = json(&message.payload)?;
            let encoded = payload
                .get("bytes")
                .and_then(serde_json::Value::as_str)
                .ok_or(MALFORMED_CHUNK)?;
            // The standard engine refuses missing padding and nonzero padding bits.
            let raw = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|_| MALFORMED_CHUNK)?;
            // Decoded once: the event text is both what is parsed and what is passed on.
            let data = String::from_utf8(raw).map_err(|_| MALFORMED_CHUNK)?;
            let event: serde_json::Value =
                serde_json::from_str(&data).map_err(|_| MALFORMED_CHUNK)?;
            let kind = event
                .get("type")
                .and_then(serde_json::Value::as_str)
                .ok_or(MALFORMED_CHUNK)?
                .to_owned();
            Ok(Some(crate::sse::SseEvent {
                data,
                event: Some(kind),
            }))
        }
        _ => Err(MALFORMED_CHUNK),
    }
}

/// A Bedrock InvokeModelWithResponseStream body as the Messages SSE records it
/// carries. A transport error passes through; a malformed frame, chunk or a
/// stream that ends inside a frame becomes `malformed(error)`.
pub fn bedrock_messages_sse<S, E>(
    body: S,
    malformed: impl Fn(AwsEventStreamError) -> E,
) -> impl futures_util::Stream<Item = Result<crate::sse::SseEvent, E>>
where
    S: futures_util::Stream<Item = Result<bytes::Bytes, E>>,
{
    use futures_util::StreamExt as _;
    async_stream::stream! {
        futures_util::pin_mut!(body);
        let mut decoder = AwsEventStreamDecoder::default();
        while let Some(chunk) = body.next().await {
            let chunk = match chunk {
                Ok(chunk) => chunk,
                Err(error) => {
                    yield Err(error);
                    return;
                }
            };
            let messages = match decoder.push(&chunk) {
                Ok(messages) => messages,
                Err(error) => {
                    yield Err(malformed(error));
                    return;
                }
            };
            for message in &messages {
                match bedrock_messages_record(message) {
                    Ok(Some(record)) => yield Ok(record),
                    Ok(None) => {}
                    Err(error) => {
                        yield Err(malformed(error));
                        return;
                    }
                }
            }
        }
        if let Err(error) = decoder.end() {
            yield Err(malformed(error));
        }
    }
}
