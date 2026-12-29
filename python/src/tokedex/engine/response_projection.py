"""Project reviewed response-only omissions without changing native replay state."""

from __future__ import annotations

from typing import Any, cast

from tokedex.codecs.shared.answer_report import AnswerReport
from tokedex.core.ir import (
    CanonicalResponse,
    CanonicalStreamEvent,
    FidelityDecision,
    FidelityDegradation,
)

_ENCRYPTED_REASONING = FidelityDegradation(
    code="provider.degradation.response.encrypted_reasoning_omitted",
    path="$.output[*].encryptedContent",
    feature="encrypted Responses reasoning",
    action="omit",
    source="reasoning.encryptedContent",
    target="public_response_without_encrypted_reasoning",
    reason=(
        "The public Chat or Messages response omits encrypted Responses reasoning; visible "
        "reasoning and summaries are preserved. No lossless replay custody is provided."
    ),
)


CHAT_ECHO_OMITTED = FidelityDegradation(
    code="provider.degradation.chat.reasoning_echo_omitted",
    path="$.messages",
    feature="unsigned assistant reasoning echo",
    action="omit",
    source="chat.unsigned-reasoning-echo",
    reason=(
        "The Chat history carries plain reasoning text without the state needed to replay it "
        "on this target; the assistant answer is retained and its unsigned reasoning echo is "
        "omitted."
    ),
)
_THINKING_SIGNATURE = FidelityDegradation(
    code="provider.degradation.anthropic.thinking_signature_omitted",
    path="$.reasoning",
    feature="Anthropic thinking signature",
    action="omit",
    source="anthropic.thinking",
    reason=(
        "Chat has no carrier for the signature on Anthropic thinking; visible thinking and "
        "summaries are preserved without signed replay state."
    ),
)
_MINIMAX_SIGNATURE = _THINKING_SIGNATURE.model_copy(
    update={
        "feature": "MiniMax thinking signature",
        "source": "minimax.thinking",
        "reason": (
            "Chat has no carrier for the signature on MiniMax thinking; visible thinking and "
            "summaries are preserved without signed replay state."
        ),
    }
)


_REDACTED_THINKING = FidelityDegradation(
    code="provider.degradation.anthropic.redacted_thinking_omitted",
    path="$.reasoning",
    feature="Anthropic redacted thinking",
    action="omit",
    source="anthropic.redacted_thinking",
    reason=(
        "Chat has no carrier for redacted Anthropic thinking; the answer is returned without "
        "it and without its replay state."
    ),
)

_BLOCK_ORDER = FidelityDegradation(
    code="provider.degradation.chat.block_order_changed",
    path="$.output",
    feature="interleaved assistant output",
    action="approximate",
    source="interleaved_output",
    target="reasoning_then_text_then_tool_calls",
    reason=(
        "A buffered Chat Completions message has one place each for reasoning, text and tool "
        "calls, so it cannot show that some text or reasoning came later. All of it is returned, "
        "in order within each place."
    ),
)

# The order a buffered Chat message implies. A hosted search has no place of its own.
_CHAT_PLACE = {
    "web_search_call": 0,
    "reasoning": 0,
    "message": 1,
    "function_call": 2,
    "custom_tool_call": 2,
}


def _chat_order(output: list[dict[str, Any]]) -> list[dict[str, Any]] | None:
    """A buffered reply's items in the order a Chat message implies, or None when they are in it
    already or cannot be moved. Reasoning that still holds state must return to the provider where
    it was, so it is left for the Chat encoder to refuse.
    """
    latest = 0
    moved = False
    for item in output:
        place = _CHAT_PLACE.get(item["type"])
        if place is None:
            return None
        if place < latest and item["type"] != "web_search_call":
            if item["type"] == "reasoning" and (
                "providerState" in item or "encryptedContent" in item
            ):
                return None
            moved = True
        latest = max(latest, place)
    return sorted(output, key=lambda item: _CHAT_PLACE[item["type"]]) if moved else None


class ResponseProjection:
    """Keep a single served attempt's observed loss separate from request admission."""

    def __init__(
        self, admitted: FidelityDecision, omissions: set[str], *, chat_echo_omitted: bool = False
    ) -> None:
        self.admitted = admitted
        self.omissions = omissions
        self.report: FidelityDecision | None = None
        if chat_echo_omitted:
            self.record(CHAT_ECHO_OMITTED)

    def record(self, observed: FidelityDegradation) -> None:
        losses = (self.report or self.admitted).degradations
        if not any(loss.code == observed.code and loss.path == observed.path for loss in losses):
            losses = [*losses, observed.model_copy()]
        self.report = self.admitted.model_copy(
            update={"fidelity": "lossy_transform", "degradations": losses}
        )

    def add(self, unusual: AnswerReport) -> None:
        """Add what was unusual about the answer itself."""
        self.report = unusual.on(self.report or self.admitted)

    def _item(self, item: dict[str, Any]) -> dict[str, Any]:
        if item["type"] != "reasoning":
            return item
        if "encrypted-reasoning" in self.omissions and "encryptedContent" in item:
            if item["encryptedContent"]:
                self.record(_ENCRYPTED_REASONING)
            item = {key: value for key, value in item.items() if key != "encryptedContent"}
        state = next(iter(item.get("providerState", [])), None)
        if (
            "anthropic-thinking-signature" in self.omissions
            and state
            and state["type"] == "anthropic.thinking"
        ):
            if state.get("signature"):
                self.record(_THINKING_SIGNATURE)
            item = {key: value for key, value in item.items() if key != "providerState"}
        self._report_minimax(state)
        if self._omits_redacted(state):
            if state and state.get("data"):
                self.record(_REDACTED_THINKING)
            item = {key: value for key, value in item.items() if key != "providerState"}
        return item

    def _report_minimax(self, state: dict[str, Any] | None) -> None:
        # The state stays: the Chat encoder leaves it out, but refuses a reply whose order
        # would move it.
        if (
            "anthropic-thinking-signature" in self.omissions
            and state
            and state["type"] == "minimax.thinking"
            and state.get("signature")
        ):
            self.record(_MINIMAX_SIGNATURE)

    def _omits_redacted(self, state: dict[str, Any] | None) -> bool:
        # Best effort only: under strict the state stays and the Chat encoder refuses it.
        return bool(
            "anthropic-redacted-thinking" in self.omissions
            and self.admitted.policy == "best_effort"
            and state
            and state["type"] == "anthropic.redacted_thinking"
        )

    def response(self, native: CanonicalResponse, *, buffered: bool = True) -> CanonicalResponse:
        """Copy the public output while keeping the provider's original reasoning intact."""
        output = [self._item(cast(dict[str, Any], item)) for item in native.output]
        # A stream's chunks keep the order they arrived in, so only a buffered reply needs this.
        if (
            buffered
            and "chat-block-order" in self.omissions
            and self.admitted.policy == "best_effort"
            and (ordered := _chat_order(output)) is not None
        ):
            self.record(_BLOCK_ORDER)
            output = ordered
        view = native.model_copy(update={"output": output})
        setattr(view, "_fidelity", self.report or self.admitted)
        return view

    def event(self, native: CanonicalStreamEvent) -> CanonicalStreamEvent | None:
        """Project native snapshots and suppress standalone replay state the client cannot carry."""
        if native.response is not None:
            view = native.model_copy(
                update={"response": self.response(native.response, buffered=False)}
            )
        elif (
            native.type in {"response.output_item.added", "response.output_item.done"}
            and native.item
        ):
            view = native.model_copy(update={"item": self._item(cast(dict[str, Any], native.item))})
        elif (
            "anthropic-thinking-signature" in self.omissions
            and native.type == "response.provider_replay_state.added"
            and native.state
            and native.state["type"] == "anthropic.thinking"
        ):
            if native.state.get("signature"):
                self.record(_THINKING_SIGNATURE)
            return None
        elif native.type == "response.provider_replay_state.added" and self._omits_redacted(
            cast(dict[str, Any] | None, native.state)
        ):
            if native.state and native.state.get("data"):
                self.record(_REDACTED_THINKING)
            return None
        else:
            self._report_minimax(cast(dict[str, Any] | None, native.state))
            view = native
        if self.report:
            setattr(view, "_response_projection_report", self.report)
        return view
