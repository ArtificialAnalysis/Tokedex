"""Content-part helper constructors (text / image_url / image_base64 / image_bytes).

Direct port of `messages.ts`. v0.1 surface is **text + image only** — the
`audio`/`file` `ContentPart` variants are typed in `core.types` (so the canonical
wire shape is stable for v0.2), but no provider consumes them yet, so — exactly
as TS does — no helper constructors ship for them. They come back with the
providers that consume them.

Each helper returns a `ContentPart` (the discriminated union); the `image_bytes`
lane carries raw `bytes` (serialised as an int array at the wire boundary by the
`BytesSource` field serializer — never base64 here).
"""

from __future__ import annotations

from tokedex.core.types import (
    Base64Source,
    BinarySource,
    BytesSource,
    ContentPart,
    ImagePart,
    TextPart,
    UrlSource,
)

__all__ = ["image_base64", "image_bytes", "image_url", "text"]


def text(value: str) -> ContentPart:
    """A text content part."""
    return TextPart(text=value)


def image_url(url: str, media_type: str | None = None) -> ContentPart:
    """An image part sourced from a URL. `media_type` is omitted when absent
    (the TS conditional-spread)."""
    source: BinarySource = (
        UrlSource(url=url) if media_type is None else UrlSource(url=url, media_type=media_type)
    )
    return ImagePart(source=source)


def image_base64(data: str, media_type: str) -> ContentPart:
    """An image part sourced from base64-encoded data + its media type."""
    return ImagePart(source=Base64Source(media_type=media_type, data=data))


def image_bytes(data: bytes, media_type: str) -> ContentPart:
    """An image part sourced from raw bytes + its media type (the int-array wire
    lane; base64 happens only at the provider boundary)."""
    return ImagePart(source=BytesSource(media_type=media_type, data=data))
