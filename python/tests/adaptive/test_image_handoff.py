"""An image must survive a switch between rungs, whatever produced it.

Images are unlike private reasoning: they are public transcript content that the
client resends every turn, not model-produced state bound to its producer. So no
provenance and no side store are needed - only re-spelling per dialect, plus one
placement rule, because OpenAI tool results are text-only while Anthropic's are
not.

The invariant these guard: shape may differ between rungs, substance may not. A
rung is never shown less than the transcript holds, and never shown anything
that was not there.
"""

from __future__ import annotations

from typing import cast

import pytest

from tokedex.adaptive.ports import JsonObject
from tokedex.adaptive.projection import (
    _content_to_json,  # pyright: ignore[reportPrivateUsage]
)
from tokedex.adaptive.wire import NON_TEXT_LIFT_PREFIX, responses_input
from tokedex.core.types import Base64Source, ImagePart, TextPart

PNG = "data:image/png;base64,BBB"

# What Stirrup's view_image produces: a tool result whose content is a list of a
# text block and an image block.
TOOL_RESULT: JsonObject = {
    "role": "tool",
    "tool_call_id": "t1",
    "content": [
        {"type": "text", "text": "Viewing image at /out/chart.png"},
        {"type": "image_url", "image_url": {"url": PNG}},
    ],
}


def test_the_projection_keeps_an_image_instead_of_refusing_the_turn() -> None:
    projected = _content_to_json(
        [TextPart(text="look"), ImagePart(source=Base64Source(media_type="image/png", data="AAA"))]
    )
    assert projected == [
        {"type": "text", "text": "look"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAA"}},
    ]


def test_parallel_tool_results_keep_their_images_apart() -> None:
    """One assistant turn can make several calls at once, and their results arrive
    consecutively. Flattening every image into one block leaves the receiving model
    unable to tell which picture came back from which call - and it cannot recover the
    mapping from counts, because the results need not return equal numbers."""
    second: JsonObject = {
        "role": "tool",
        "tool_call_id": "t2",
        "content": [
            {"type": "text", "text": "Viewing image at /out/table.png"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,CCC"}},
        ],
    }
    output = responses_input([TOOL_RESULT, second])

    outputs = [item for item in output if item.get("type") == "function_call_output"]
    assert [item["call_id"] for item in outputs] == ["t1", "t2"], "pairing must survive"

    lifted = [item for item in output if item.get("role") == "user"]
    assert len(lifted) == 1, "a user turn between the outputs would break strict pairing"
    content = lifted[0]["content"]
    assert isinstance(content, list)
    labels = [
        str(cast(JsonObject, block)["text"])
        for block in content
        if isinstance(block, dict) and block.get("type") == "input_text"
    ]
    assert labels == [
        f"{NON_TEXT_LIFT_PREFIX} (tool call t1)",
        f"{NON_TEXT_LIFT_PREFIX} (tool call t2)",
    ]
    # Each image must sit between its own label and the next one, which is the whole
    # point: position is what carries the association.
    kinds = [str(cast(JsonObject, block).get("type")) for block in content]
    assert kinds == ["input_text", "input_image", "input_text", "input_image"]
    assert cast(JsonObject, content[1])["image_url"] == PNG
    assert cast(JsonObject, content[3])["image_url"] == "data:image/png;base64,CCC"


def test_responses_does_not_silently_lose_the_picture() -> None:
    """The defect this PR exists for: the image used to vanish with no error, and
    the receiving model reasoned about something it had never been shown."""
    rendered = str(responses_input([TOOL_RESULT]))
    assert "BBB" in rendered, "responses dropped the image data"
    assert "Viewing image at /out/chart.png" in rendered, "responses dropped the text"


def test_text_only_fingerprints_are_unchanged_by_this_change() -> None:
    """Non-text parts contribute to the fingerprint, but a text-only message must hash
    exactly as it did before. Appending an unconditional separator changed every
    existing hash, so on deploy every live conversation would fail the prefix check
    and lose its cache, reasoning and settled-request replay."""
    from tokedex.adaptive.turns import message_fingerprint

    assert message_fingerprint({"role": "assistant", "content": "done"}) == "c7b3b896920f130d"


def test_non_image_media_is_refused_at_the_boundary() -> None:
    """Audio, files and video have no encoder on the Responses or Anthropic paths, so
    letting them cross the boundary would reintroduce the silent drop for them."""
    from tokedex.adaptive.projection import AdaptiveProjectionError
    from tokedex.core.types import AudioPart, FilePart, UrlSource

    for part in (
        AudioPart(source=UrlSource(url="https://example.test/a.mp3")),
        FilePart(source=UrlSource(url="https://example.test/a.pdf")),
    ):
        with pytest.raises(AdaptiveProjectionError):
            _content_to_json([part])


def test_an_image_only_turn_carries_no_empty_text_block() -> None:
    """Responses rejects an empty `input_text`, so emitting one for a turn that is just
    a picture fails upstream instead of reaching the vision model - the exact case this
    path exists to serve."""
    turn: JsonObject = {
        "role": "user",
        "content": [{"type": "image_url", "image_url": {"url": PNG}}],
    }
    content = responses_input([turn])[0]["content"]
    assert isinstance(content, list)
    assert content == [{"type": "input_image", "image_url": PNG}]


def test_text_and_images_keep_their_original_order() -> None:
    """Hoisting all text ahead of all images rewrites the turn: `A <img1> B <img2>`
    becomes `AB <img1> <img2>`, so a caption can attach to the wrong picture."""
    turn: JsonObject = {
        "role": "user",
        "content": [
            {"type": "text", "text": "before"},
            {"type": "image_url", "image_url": {"url": "one"}},
            {"type": "text", "text": "after"},
            {"type": "image_url", "image_url": {"url": "two"}},
        ],
    }
    content = responses_input([turn])[0]["content"]
    assert isinstance(content, list)
    assert content == [
        {"type": "input_text", "text": "before"},
        {"type": "input_image", "image_url": "one"},
        {"type": "input_text", "text": "after"},
        {"type": "input_image", "image_url": "two"},
    ]
