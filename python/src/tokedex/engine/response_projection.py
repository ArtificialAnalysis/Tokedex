"""Project reviewed response-only omissions without changing native replay state."""

from __future__ import annotations

from typing import Any, cast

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


_CHAT_ECHO = FidelityDegradation(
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


class ResponseProjection:
    """Keep a single served attempt's observed loss separate from request admission."""

    def __init__(
        self, admitted: FidelityDecision, omissions: set[str], *, chat_echo_omitted: bool = False
    ) -> None:
        self.admitted = admitted
        self.omissions = omissions
        self.report: FidelityDecision | None = None
        if chat_echo_omitted:
            self._record(_CHAT_ECHO)

    def _record(self, observed: FidelityDegradation) -> None:
        losses = (self.report or self.admitted).degradations
        if not any(loss.code == observed.code and loss.path == observed.path for loss in losses):
            losses = [*losses, observed.model_copy()]
        self.report = self.admitted.model_copy(
            update={"fidelity": "lossy_transform", "degradations": losses}
        )

    def _item(self, item: dict[str, Any]) -> dict[str, Any]:
        if item["type"] != "reasoning":
            return item
        if "encrypted-reasoning" in self.omissions and "encryptedContent" in item:
            if item["encryptedContent"]:
                self._record(_ENCRYPTED_REASONING)
            item = {key: value for key, value in item.items() if key != "encryptedContent"}
        state = next(iter(item.get("providerState", [])), None)
        if (
            "anthropic-thinking-signature" in self.omissions
            and state
            and state["type"] == "anthropic.thinking"
        ):
            if state.get("signature"):
                self._record(_THINKING_SIGNATURE)
            item = {key: value for key, value in item.items() if key != "providerState"}
        if self._omits_redacted(state):
            if state and state.get("data"):
                self._record(_REDACTED_THINKING)
            item = {key: value for key, value in item.items() if key != "providerState"}
        return item

    def _omits_redacted(self, state: dict[str, Any] | None) -> bool:
        # Best effort only: under strict the state stays and the Chat encoder refuses it.
        return bool(
            "anthropic-redacted-thinking" in self.omissions
            and self.admitted.policy == "best_effort"
            and state
            and state["type"] == "anthropic.redacted_thinking"
        )

    def response(self, native: CanonicalResponse) -> CanonicalResponse:
        """Copy the public output while keeping the provider's original reasoning intact."""
        view = native.model_copy(
            update={"output": [self._item(cast(dict[str, Any], item)) for item in native.output]}
        )
        setattr(view, "_fidelity", self.report or self.admitted)
        return view

    def event(self, native: CanonicalStreamEvent) -> CanonicalStreamEvent | None:
        """Project native snapshots and suppress standalone replay state the client cannot carry."""
        if native.response is not None:
            view = native.model_copy(update={"response": self.response(native.response)})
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
                self._record(_THINKING_SIGNATURE)
            return None
        elif native.type == "response.provider_replay_state.added" and self._omits_redacted(
            cast(dict[str, Any] | None, native.state)
        ):
            if native.state and native.state.get("data"):
                self._record(_REDACTED_THINKING)
            return None
        else:
            view = native
        if self.report:
            setattr(view, "_response_projection_report", self.report)
        return view
