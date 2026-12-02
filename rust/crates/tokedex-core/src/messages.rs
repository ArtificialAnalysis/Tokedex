//! Helper constructors for [`ContentPart`] values.
//!
//! Port of `core/src/messages.ts`. Thin, allocation-only constructors over the
//! canonical [`crate::types`] enums — no validation, no provider knowledge.

use crate::types::{BinarySource, ContentPart};

/// A text content part — `{ type: "text", text }`.
#[must_use]
pub fn text(value: impl Into<String>) -> ContentPart {
    ContentPart::Text {
        prompt_cache_breakpoint: None,
        text: value.into(),
    }
}

/// An image content part backed by a URL, with an optional MIME type.
///
/// `media_type: None` omits the `mediaType` key entirely (mirrors the TS
/// `mediaType === undefined` branch that builds `{ type: 'url', url }`).
#[must_use]
pub fn image_url(url: impl Into<String>, media_type: Option<String>) -> ContentPart {
    ContentPart::Image {
        prompt_cache_breakpoint: None,
        source: BinarySource::Url {
            url: url.into(),
            media_type,
        },
        detail: None,
    }
}

/// An image content part backed by a base64-encoded payload.
#[must_use]
pub fn image_base64(data: impl Into<String>, media_type: impl Into<String>) -> ContentPart {
    ContentPart::Image {
        prompt_cache_breakpoint: None,
        source: BinarySource::Base64 {
            media_type: media_type.into(),
            data: data.into(),
        },
        detail: None,
    }
}

/// An image content part backed by raw bytes (base64-encoded only at the wire
/// boundary, exactly as the TS does for `Uint8Array`).
#[must_use]
pub fn image_bytes(data: impl Into<Vec<u8>>, media_type: impl Into<String>) -> ContentPart {
    ContentPart::Image {
        prompt_cache_breakpoint: None,
        source: BinarySource::Bytes {
            media_type: media_type.into(),
            data: data.into(),
        },
        detail: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn image_url_without_media_type_omits_the_key() {
        let part = image_url("https://x/y.png", None);
        assert_eq!(
            part,
            ContentPart::Image {
                prompt_cache_breakpoint: None,
                source: BinarySource::Url {
                    url: "https://x/y.png".into(),
                    media_type: None,
                },
                detail: None,
            }
        );
        // No `mediaType` and no `detail` on the wire.
        assert_eq!(
            serde_json::to_value(&part).unwrap(),
            json!({ "type": "image", "source": { "type": "url", "url": "https://x/y.png" } })
        );
    }

    #[test]
    fn image_base64_builds_a_base64_source() {
        let part = image_base64("aGk=", "image/png");
        assert_eq!(
            part,
            ContentPart::Image {
                prompt_cache_breakpoint: None,
                source: BinarySource::Base64 {
                    media_type: "image/png".into(),
                    data: "aGk=".into(),
                },
                detail: None,
            }
        );
        assert_eq!(
            serde_json::to_value(&part).unwrap(),
            json!({
                "type": "image",
                "source": { "type": "base64", "mediaType": "image/png", "data": "aGk=" }
            })
        );
    }

    #[test]
    fn image_bytes_serializes_data_as_a_byte_array() {
        let part = image_bytes(vec![72_u8, 105], "image/png");
        assert_eq!(
            part,
            ContentPart::Image {
                prompt_cache_breakpoint: None,
                source: BinarySource::Bytes {
                    media_type: "image/png".into(),
                    data: vec![72, 105],
                },
                detail: None,
            }
        );
        // Per VECTORS.md: `bytes` data is the IR byte array; base64 at the wire edge.
        assert_eq!(
            serde_json::to_value(&part).unwrap(),
            json!({
                "type": "image",
                "source": { "type": "bytes", "mediaType": "image/png", "data": [72, 105] }
            })
        );
    }
}
