//! Borrowed event views: one stored wire object, typed variants for pattern matching.
use super::{Extra, MessagesEvent, MessagesEventKind, Response, ResponseEvent, ResponseEventKind};
use serde_json::{Map, Value};

/// A known event does not contain the fields required by its native wire contract.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EventViewError {
    /// Missing or incorrectly typed native field.
    pub field: &'static str,
}
impl std::fmt::Display for EventViewError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "invalid native event field: {}", self.field)
    }
}
impl std::error::Error for EventViewError {}
fn string<'a>(fields: &'a Extra, key: &'static str) -> Result<&'a str, EventViewError> {
    fields
        .get(key)
        .and_then(Value::as_str)
        .ok_or(EventViewError { field: key })
}
fn index(fields: &Extra, key: &'static str) -> Result<u64, EventViewError> {
    fields
        .get(key)
        .and_then(Value::as_u64)
        .ok_or(EventViewError { field: key })
}
fn value<'a>(fields: &'a Extra, key: &'static str) -> Result<&'a Value, EventViewError> {
    fields.get(key).ok_or(EventViewError { field: key })
}
fn object<'a>(fields: &'a Extra, key: &'static str) -> Result<&'a Extra, EventViewError> {
    value(fields, key)?
        .as_object()
        .ok_or(EventViewError { field: key })
}
fn optional_string<'a>(
    fields: &'a Extra,
    key: &'static str,
) -> Result<Option<&'a str>, EventViewError> {
    match fields.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_str()
            .map(Some)
            .ok_or(EventViewError { field: key }),
    }
}

/// Typed native Responses event payload borrowing the event's original fields.
#[derive(Clone, Copy, Debug)]
pub enum ResponseEventView<'a> {
    /// A complete or in-progress response snapshot.
    Lifecycle {
        /// Exact lifecycle discriminator.
        kind: ResponseEventKind,
        /// Snapshot carried by this event.
        response: &'a Response,
    },
    /// Incremental text, refusal, reasoning, code, or function arguments.
    Delta {
        /// Exact delta discriminator.
        kind: ResponseEventKind,
        /// Item identity.
        item_id: &'a str,
        /// Output coordinate.
        output_index: u64,
        /// Incremental text.
        delta: &'a str,
    },
    /// Final text, refusal, code, function arguments, or custom tool input.
    Done {
        /// Exact completion discriminator.
        kind: ResponseEventKind,
        /// Item identity.
        item_id: &'a str,
        /// Output coordinate.
        output_index: u64,
        /// Complete string payload.
        value: &'a str,
    },
    /// Audio or audio-transcript text carried independently of output items.
    AudioDelta {
        /// Exact audio discriminator.
        kind: ResponseEventKind,
        /// Response identity.
        response_id: &'a str,
        /// Encoded audio or transcript fragment.
        delta: &'a str,
    },
    /// Audio or transcript completion.
    AudioDone {
        /// Exact audio discriminator.
        kind: ResponseEventKind,
        /// Response identity.
        response_id: &'a str,
    },
    /// An ordered native output item, preserving its dialect-owned payload.
    Item {
        /// Added or done discriminator.
        kind: ResponseEventKind,
        /// Output coordinate.
        output_index: u64,
        /// Native item JSON borrowed from the event.
        item: &'a Value,
    },
    /// A content or reasoning-summary part.
    Part {
        /// Exact part discriminator.
        kind: ResponseEventKind,
        /// Item identity.
        item_id: &'a str,
        /// Output coordinate.
        output_index: u64,
        /// Content or summary part coordinate, as selected by `kind`.
        part_index: u64,
        /// Native part payload.
        part: &'a Value,
    },
    /// A citation or another native annotation.
    Annotation {
        /// Item identity.
        item_id: &'a str,
        /// Output coordinate.
        output_index: u64,
        /// Content coordinate.
        content_index: u64,
        /// Annotation coordinate.
        annotation_index: u64,
        /// Native annotation payload.
        annotation: &'a Value,
    },
    /// Progress reported by a native hosted tool.
    ToolProgress {
        /// Exact tool and progress discriminator.
        kind: ResponseEventKind,
        /// Item identity.
        item_id: &'a str,
        /// Output coordinate.
        output_index: u64,
    },
    /// Native error event.
    Error {
        /// Stable error code.
        code: &'a str,
        /// Error detail.
        message: &'a str,
        /// Associated parameter, when supplied.
        param: Option<&'a str>,
    },
    /// A future protocol extension; all original fields remain accessible.
    Extension {
        /// Unrecognized discriminator.
        kind: &'a str,
        /// Original variant fields.
        fields: &'a Extra,
    },
}
impl ResponseEvent {
    /// Recognized wire discriminator, without changing the original `kind` field.
    pub fn event_kind(&self) -> Option<ResponseEventKind> {
        ResponseEventKind::from_wire(&self.kind)
    }
    /// Borrow a typed variant; malformed known events return an error instead of becoming extensions.
    pub fn view(&self) -> Result<ResponseEventView<'_>, EventViewError> {
        let Some(kind) = self.event_kind() else {
            return Ok(ResponseEventView::Extension {
                kind: &self.kind,
                fields: &self.fields,
            });
        };
        let required = kind.required_fields();
        for field in required {
            let present = match *field {
                "type" | "sequence_number" => true,
                "response" => self.response.is_some(),
                "delta" => self.delta.is_some(),
                _ => self.fields.contains_key(*field),
            };
            if !present {
                return Err(EventViewError { field });
            }
        }
        let fields = &self.fields;
        if required.contains(&"response") {
            return Ok(ResponseEventView::Lifecycle {
                kind,
                response: self
                    .response
                    .as_ref()
                    .ok_or(EventViewError { field: "response" })?,
            });
        }
        if kind == ResponseEventKind::Error {
            return Ok(ResponseEventView::Error {
                code: string(fields, "code")?,
                message: string(fields, "message")?,
                param: optional_string(fields, "param")?,
            });
        }
        if required.contains(&"response_id") {
            let response_id = string(fields, "response_id")?;
            return Ok(if required.contains(&"delta") {
                ResponseEventView::AudioDelta {
                    kind,
                    response_id,
                    delta: self
                        .delta
                        .as_deref()
                        .ok_or(EventViewError { field: "delta" })?,
                }
            } else {
                ResponseEventView::AudioDone { kind, response_id }
            });
        }
        let output_index = index(fields, "output_index")?;
        if required.contains(&"item") {
            return Ok(ResponseEventView::Item {
                kind,
                output_index,
                item: value(fields, "item")?,
            });
        }
        let item_id = string(fields, "item_id")?;
        if required.contains(&"delta") {
            return Ok(ResponseEventView::Delta {
                kind,
                item_id,
                output_index,
                delta: self
                    .delta
                    .as_deref()
                    .ok_or(EventViewError { field: "delta" })?,
            });
        }
        for key in ["text", "refusal", "arguments", "input", "code"] {
            if required.contains(&key) {
                return Ok(ResponseEventView::Done {
                    kind,
                    item_id,
                    output_index,
                    value: string(fields, key)?,
                });
            }
        }
        if required.contains(&"part") {
            return Ok(ResponseEventView::Part {
                kind,
                item_id,
                output_index,
                part_index: index(
                    fields,
                    if required.contains(&"content_index") {
                        "content_index"
                    } else {
                        "summary_index"
                    },
                )?,
                part: value(fields, "part")?,
            });
        }
        if required.contains(&"annotation") {
            return Ok(ResponseEventView::Annotation {
                item_id,
                output_index,
                content_index: index(fields, "content_index")?,
                annotation_index: index(fields, "annotation_index")?,
                annotation: value(fields, "annotation")?,
            });
        }
        Ok(ResponseEventView::ToolProgress {
            kind,
            item_id,
            output_index,
        })
    }
}
/// A native message snapshot borrowed from a Messages stream event.
#[derive(Clone, Copy, Debug)]
pub struct MessagesMessageRef<'a> {
    /// Message identity.
    pub id: &'a str,
    /// Serving or public model identity, as carried by this native event.
    pub model: &'a str,
    /// Ordered native content blocks.
    pub content: &'a [Value],
    /// Native token accounting.
    pub usage: &'a Map<String, Value>,
}
/// Typed incremental Messages content, borrowing rather than copying JSON.
#[derive(Clone, Copy, Debug)]
pub enum MessagesDeltaRef<'a> {
    /// Incremental visible text.
    Text(&'a str),
    /// Incremental thinking text.
    Thinking(&'a str),
    /// Incremental opaque thinking signature.
    Signature(&'a str),
    /// Partial function argument JSON.
    InputJson(&'a str),
    /// Native citation metadata.
    Citation(&'a Map<String, Value>),
    /// A future native delta extension.
    Extension {
        /// Delta discriminator.
        kind: &'a str,
        /// Original delta fields.
        fields: &'a Extra,
    },
}
/// Typed Messages lifecycle and content variants borrowing the original event.
#[derive(Clone, Copy, Debug)]
pub enum MessagesEventView<'a> {
    /// Initial message identity and usage snapshot.
    MessageStart(MessagesMessageRef<'a>),
    /// Start of an ordered native content block.
    ContentBlockStart {
        /// Native block coordinate.
        index: u64,
        /// Native block payload.
        block: &'a Map<String, Value>,
    },
    /// Incremental native block content.
    ContentBlockDelta {
        /// Native block coordinate.
        index: u64,
        /// Typed delta payload.
        delta: MessagesDeltaRef<'a>,
    },
    /// Completion of one content block.
    ContentBlockStop {
        /// Native block coordinate.
        index: u64,
    },
    /// Terminal reason and incremental token accounting.
    MessageDelta {
        /// Native terminal reason, when supplied.
        stop_reason: Option<&'a str>,
        /// Matched stop sequence, when supplied.
        stop_sequence: Option<&'a str>,
        /// Refusal metadata, when supplied.
        stop_details: Option<&'a Value>,
        /// Native usage counters and policy accounting.
        usage: &'a Map<String, Value>,
    },
    /// Successful end of the native event stream.
    MessageStop,
    /// Protocol keepalive.
    Ping,
    /// Native in-band error.
    Error {
        /// Native error discriminator.
        kind: &'a str,
        /// Native error detail.
        message: &'a str,
    },
    /// Future event extension, retaining all its fields.
    Extension {
        /// Unrecognized event discriminator.
        kind: &'a str,
        /// Original event fields.
        fields: &'a Extra,
    },
}
impl MessagesEvent {
    /// Recognized wire discriminator, leaving the original string field intact.
    pub fn event_kind(&self) -> Option<MessagesEventKind> {
        MessagesEventKind::from_wire(&self.kind)
    }
    /// Borrow a typed event variant; no payload JSON is copied or stored a second time.
    pub fn view(&self) -> Result<MessagesEventView<'_>, EventViewError> {
        let Some(kind) = self.event_kind() else {
            return Ok(MessagesEventView::Extension {
                kind: &self.kind,
                fields: &self.fields,
            });
        };
        for field in kind.required_fields() {
            let present = match *field {
                "type" => true,
                "index" => self.index.is_some(),
                _ => self.fields.contains_key(*field),
            };
            if !present {
                return Err(EventViewError { field });
            }
        }
        let fields = &self.fields;
        let coordinate = || self.index.ok_or(EventViewError { field: "index" });
        Ok(match kind {
            MessagesEventKind::MessageStart => {
                let message = object(fields, "message")?;
                MessagesEventView::MessageStart(MessagesMessageRef {
                    id: string(message, "id")?,
                    model: string(message, "model")?,
                    content: value(message, "content")?
                        .as_array()
                        .ok_or(EventViewError { field: "content" })?,
                    usage: object(message, "usage")?,
                })
            }
            MessagesEventKind::ContentBlockStart => MessagesEventView::ContentBlockStart {
                index: coordinate()?,
                block: object(fields, "content_block")?,
            },
            MessagesEventKind::ContentBlockDelta => {
                let delta = object(fields, "delta")?;
                let kind = string(delta, "type")?;
                let delta = match kind {
                    "text_delta" => MessagesDeltaRef::Text(string(delta, "text")?),
                    "thinking_delta" => MessagesDeltaRef::Thinking(string(delta, "thinking")?),
                    "signature_delta" => MessagesDeltaRef::Signature(string(delta, "signature")?),
                    "input_json_delta" => {
                        MessagesDeltaRef::InputJson(string(delta, "partial_json")?)
                    }
                    "citations_delta" => MessagesDeltaRef::Citation(object(delta, "citation")?),
                    _ => MessagesDeltaRef::Extension {
                        kind,
                        fields: delta,
                    },
                };
                MessagesEventView::ContentBlockDelta {
                    index: coordinate()?,
                    delta,
                }
            }
            MessagesEventKind::ContentBlockStop => MessagesEventView::ContentBlockStop {
                index: coordinate()?,
            },
            MessagesEventKind::MessageDelta => {
                let delta = object(fields, "delta")?;
                MessagesEventView::MessageDelta {
                    stop_reason: optional_string(delta, "stop_reason")?,
                    stop_sequence: optional_string(delta, "stop_sequence")?,
                    stop_details: delta.get("stop_details"),
                    usage: object(fields, "usage")?,
                }
            }
            MessagesEventKind::MessageStop => MessagesEventView::MessageStop,
            MessagesEventKind::Ping => MessagesEventView::Ping,
            MessagesEventKind::Error => {
                let error = object(fields, "error")?;
                MessagesEventView::Error {
                    kind: string(error, "type")?,
                    message: string(error, "message")?,
                }
            }
        })
    }
}
