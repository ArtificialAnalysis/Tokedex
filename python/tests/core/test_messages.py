"""messages.py: the text / image_url / image_base64 / image_bytes constructors.

There is no `messages.test.ts` (the TS helpers are trivial), so this pins the
Python helpers' shapes directly: the discriminated `ContentPart` variant each
returns, the conditional `media_type` omission on `image_url`, and the
fidelity-sensitive `image_bytes` int-array wire lane.
"""

from __future__ import annotations

from tokedex.core.messages import image_bytes, image_url, text
from tokedex.core.types import BytesSource, ImagePart, TextPart, UrlSource


def test_text_builds_a_text_part() -> None:
    part = text("hello")
    assert isinstance(part, TextPart)
    assert part.type == "text"
    assert part.text == "hello"


def test_image_url_without_media_type_omits_it() -> None:
    part = image_url("http://example.com/cat.png")
    assert isinstance(part, ImagePart)
    source = part.source
    assert isinstance(source, UrlSource)
    assert source.url == "http://example.com/cat.png"
    assert source.media_type is None
    # exclude_none drops the absent media_type on the wire (conditional-spread).
    assert "mediaType" not in source.model_dump(by_alias=True, exclude_none=True)


def test_image_bytes_serialises_as_an_int_array() -> None:
    part = image_bytes(b"Hi", "image/png")
    assert isinstance(part, ImagePart)
    source = part.source
    assert isinstance(source, BytesSource)
    assert source.data == b"Hi"
    # The canonical wire form is an array of byte values ([72, 105]), never base64.
    wire = source.model_dump(by_alias=True, exclude_none=True)
    assert wire["data"] == [72, 105]
