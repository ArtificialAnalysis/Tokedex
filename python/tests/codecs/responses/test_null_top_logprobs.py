"""A null Responses top_logprobs is OpenAI's unset default and asks for no logprobs."""

from tokedex.codecs.public import responses_request


def test_null_top_logprobs_asks_for_no_logprobs() -> None:
    base = {"model": "fixture", "input": "hi"}
    assert "logprobs" not in responses_request({**base, "top_logprobs": None})
    assert responses_request({**base, "top_logprobs": 2})["logprobs"] == {
        "enabled": True,
        "topLogprobs": 2,
    }
    assert responses_request(
        {**base, "top_logprobs": None, "include": ["message.output_text.logprobs"]}
    )["logprobs"] == {"enabled": True}
