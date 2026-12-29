"""Stop sequences on a member whose native API has none: the engine cuts the answer itself."""

from __future__ import annotations

import copy
from collections.abc import AsyncIterator, Callable, Hashable, Sequence
from dataclasses import dataclass, field
from typing import Any, TypeVar

from tokedex.codecs.canonical import CHAT, MESSAGES, RESPONSES
from tokedex.core._internal.json import array_value, is_object, object_value
from tokedex.core._internal.schema_failure import names_schema_failure
from tokedex.core._internal.streams import closing_stream
from tokedex.core.ir import (
    CanonicalResponse,
    CanonicalStreamEvent,
    ModelInvocationResult,
    ModelStreamEvent,
)

Json = dict[str, Any]
_T = TypeVar("_T")

_TERMINAL = frozenset({"response.completed", "response.incomplete", "response.failed"})


# A reasoning model's native stop also matches inside its reasoning on many Chat and
# Messages hosts, which then end the reply before any answer; some hosts ignore it.
_REASONING_CONTRACTS = frozenset(
    {
        "behavior.openai.chat-completions.reasoning.v1",
        "behavior.chat.reasoning-output-observation.v1",
        "behavior.anthropic.messages.reasoning.v1",
        "behavior.anthropic.messages.adaptive-reasoning.v1",
    }
)


def emulates_stop_sequences(operation: Json) -> bool:
    """Whether the engine cuts the answer at the stop sequences itself and never sends them.

    Responses has no ``stop``; a route that refuses stop sequences has none either; and a
    reasoning member on Chat Completions or Messages may apply a native stop to its
    reasoning too, so the answer could end before it starts, unless reviewed live
    evidence shows its host ends only the answer there.
    """
    dialect = operation.get("providerDialectId")
    if dialect == RESPONSES or operation.get("stopSequencesRefused") is True:
        return True
    if operation.get("stopSequencesAnswerOnly") is True:
        return False
    return dialect in (CHAT, MESSAGES) and any(
        binding.get("behaviorContractId") in _REASONING_CONTRACTS
        for binding in array_value(operation.get("effectiveBehaviorBindings"))
    )


def stop_sequences(request: Json) -> tuple[str, ...]:
    """The request's stop sequences, empty ones left out."""
    stop = request.get("stop")
    values: list[Any] = [stop] if isinstance(stop, str) else array_value(stop)
    return tuple(value for value in values if isinstance(value, str) and value)


@dataclass(frozen=True)
class _Match:
    start: int
    sequence: str

    @property
    def end(self) -> int:
        return self.start + len(self.sequence)


def _earliest_match(text: str, start: int, stops: Sequence[str]) -> _Match | None:
    # The match that ends first wins; of two ending together, the longer is removed.
    best: _Match | None = None
    for sequence in stops:
        found = text.find(sequence, start)
        if found < 0:
            continue
        match = _Match(found, sequence)
        if best is None or match.end < best.end or (match.end == best.end and found < best.start):
            best = match
    return best


def _logprobs_within(logprobs: Sequence[Json], length: int) -> list[Json]:
    """The tokens whose text lies wholly within the first ``length`` characters."""
    kept: list[Json] = []
    used = 0
    for entry in logprobs:
        token = entry.get("token")
        used += len(token) if isinstance(token, str) else 0
        if used > length:
            break
        kept.append(entry)
    return kept


def _chat_logprobs(node: Json) -> Json | None:
    """Chat's own ``logprobs`` object, which a Chat decoder keeps verbatim beside the
    tokens on a text part or delta and a Chat caller reads first."""
    extensions = node.get("extensions")
    chat = extensions.get("openai.chat") if is_object(extensions) else None
    logprobs = chat.get("logprobs") if is_object(chat) else None
    return logprobs if is_object(logprobs) else None


def _chat_logprobs_within(logprobs: Json, length: int) -> Json:
    """Chat logprobs keeping only the tokens within the first ``length`` characters."""
    content = logprobs.get("content")
    if not isinstance(content, list):
        return logprobs
    return {**logprobs, "content": _logprobs_within(array_value(content), length)}


def _joined_chat_logprobs(logprobs: Sequence[Json]) -> Json | None:
    """Several deltas' Chat logprobs as one delta's, their tokens in order."""
    if len(logprobs) <= 1:
        return logprobs[0] if logprobs else None
    content = [
        entry
        for each in logprobs
        if isinstance(each.get("content"), list)
        for entry in array_value(each["content"])
    ]
    return {**logprobs[0], "content": content}


def _with_chat_logprobs(node: Json, logprobs: Json | None) -> Json:
    """The node with its Chat logprobs replaced, or left out when there are none."""
    result = {key: value for key, value in node.items() if key != "extensions"}
    extensions: Json = dict(node.get("extensions") or {})
    chat = {
        key: value
        for key, value in object_value(extensions.get("openai.chat") or {}).items()
        if key != "logprobs"
    }
    if logprobs is not None:
        extensions["openai.chat"] = {**chat, "logprobs": logprobs}
    elif chat:
        extensions["openai.chat"] = chat
    else:
        extensions.pop("openai.chat", None)
    if extensions:
        result["extensions"] = extensions
    return result


def _annotation_within(annotation: Json, length: int) -> bool:
    end = annotation.get("endIndex") if "endIndex" in annotation else annotation.get("index")
    return isinstance(end, bool) or not isinstance(end, int | float) or end <= length


def _cut_text_part(part: Json, length: int, logprobs: Sequence[Json] | None = None) -> Json:
    if logprobs is None and "logprobs" in part:
        logprobs = _logprobs_within(array_value(part["logprobs"]), length)
    result = {key: value for key, value in part.items() if key != "logprobs"}
    result["text"] = part["text"][:length]
    result["annotations"] = [
        annotation
        for annotation in array_value(part.get("annotations"))
        if _annotation_within(annotation, length)
    ]
    if logprobs:
        result["logprobs"] = list(logprobs)
    chat = _chat_logprobs(part)
    kept = None if chat is None else _chat_logprobs_within(chat, length)
    return _with_chat_logprobs(result, kept)


def _stopped_output(response: Json, output: list[Json], sequence: str) -> Json:
    rest = {key: value for key, value in response.items() if key != "incompleteDetails"}
    return {
        **rest,
        "status": "completed",
        "output": output,
        "termination": {"reason": "stop", "stopSequence": sequence},
    }


def _completed_item(item: Json, content: Any) -> Json:
    return {
        **item,
        "content": content,
        **({"status": "completed"} if item.get("status") is not None else {}),
    }


def _stopped_response_value(response: Json, stops: Sequence[str]) -> Json | None:
    """The response cut at its first stop sequence; later items never happened."""
    # Cutting a turn that must be discarded would present it as a finished answer.
    if response.get("status") not in {"completed", "incomplete"}:
        return None
    output: list[Json] = array_value(response.get("output"))
    # A Chat caller reads every assistant text part as one answer, so a match may span parts.
    segments: list[tuple[int, int | None, int]] = []
    joined = ""
    for index, item in enumerate(output):
        if item.get("type") != "message" or item.get("role") != "assistant":
            continue
        content = item.get("content")
        if isinstance(content, str):
            segments.append((index, None, len(joined)))
            joined += content
            continue
        for part_index, part in enumerate(array_value(content)):
            if part.get("type") == "output_text":
                segments.append((index, part_index, len(joined)))
                joined += part["text"]
    match = _earliest_match(joined, 0, stops)
    if match is None:
        return None
    item_index, part_index, start = next(
        segment for segment in reversed(segments) if segment[2] <= match.start
    )
    item = output[item_index]
    offset = match.start - start
    if part_index is None:
        kept = _completed_item(item, item["content"][:offset])
    else:
        parts: list[Json] = array_value(item["content"])
        cut = _cut_text_part(parts[part_index], offset)
        kept = _completed_item(item, [*parts[:part_index], cut])
    if names_schema_failure(response.get("termination")):
        if any(part["type"] in {"function_call", "custom_tool_call"} for part in output):
            return None
        return {**response, "output": [*output[:item_index], kept]}
    return _stopped_output(response, [*output[:item_index], kept], match.sequence)


def stopped_response(response: CanonicalResponse, stops: Sequence[str]) -> CanonicalResponse:
    """A buffered response cut at its first stop sequence."""
    value = _stopped_response_value(response.model_dump(by_alias=True, exclude_unset=True), stops)
    return response if value is None else CanonicalResponse.model_validate(value)


def stopped_result(result: ModelInvocationResult, stops: Sequence[str]) -> ModelInvocationResult:
    """A buffered result with every response cut at its first stop sequence."""
    responses = [stopped_response(response, stops) for response in result.responses]
    if all(cut is response for cut, response in zip(responses, result.responses, strict=True)):
        return result
    return result.model_copy(update={"responses": responses})


def _held_from(text: str, start: int, stops: Sequence[str]) -> int:
    """Where the text that could still begin a stop sequence starts; all before it can be sent."""
    longest = max(len(sequence) for sequence in stops)
    for position in range(max(start, len(text) - longest + 1), len(text)):
        rest = text[position:]
        if any(len(sequence) > len(rest) and sequence.startswith(rest) for sequence in stops):
            return position
    return len(text)


@dataclass
class _Segment:
    """One assistant text part, placed in the stream's joined text."""

    key: tuple[int, int]
    response_id: Any
    item_id: Any
    start: int
    end: int
    ended: bool = False
    # Each delta's tokens as (start, end, tokens, Chat logprobs), released with the last
    # of its text.
    pending: list[tuple[int, int, list[Json], Json | None]] = field(
        default_factory=list[tuple[int, int, list[Json], Json | None]]
    )
    released: list[Json] = field(default_factory=list[Json])
    # What followed this part's text, sent once all of that text is.
    after: list[Json] = field(default_factory=list[Json])

    def template(self, sequence: int) -> Json:
        return {
            "sequenceNumber": sequence,
            "responseId": self.response_id,
            "itemId": self.item_id,
            "outputIndex": self.key[0],
            "contentIndex": self.key[1],
        }


@dataclass
class _Step:
    # Each event with whether it is the arriving event's own (rather than a new one).
    events: list[tuple[Json, bool]]
    # Set once a stop matched: the terminal event, given the upstream's final usage.
    completed: Callable[[Any], Json] | None = None
    finished: bool = False


def _key(event: Json) -> tuple[int, int]:
    return event.get("outputIndex", 0), event.get("contentIndex", 0)


def _delta_event(
    template: Json, delta: str, logprobs: Sequence[Json], chat: Sequence[Json]
) -> Json:
    event = {
        "type": "response.output_text.delta",
        "sequenceNumber": template["sequenceNumber"],
        "responseId": template["responseId"],
        "itemId": template["itemId"],
        "outputIndex": template.get("outputIndex", 0),
        "contentIndex": template.get("contentIndex", 0),
        "delta": delta,
        **({"logprobs": list(logprobs)} if logprobs else {}),
    }
    return _with_chat_logprobs(event, _joined_chat_logprobs(chat))


def _taken(segment: _Segment, until: int) -> tuple[list[Json], list[Json]]:
    """The pending deltas wholly within ``until``, taken from the segment."""
    logprobs: list[Json] = []
    chat: list[Json] = []
    while segment.pending and segment.pending[0][1] <= until:
        _, _, tokens, raw = segment.pending.pop(0)
        logprobs.extend(tokens)
        if raw is not None:
            chat.append(raw)
    return logprobs, chat


class _StopCutter:
    """One stream's cut. Text that could begin a stop sequence is held, across part
    boundaries too, and what follows a part waits for its last text."""

    def __init__(self, stops: Sequence[str]) -> None:
        self.stops = stops
        self.snapshot: Json | None = None
        self.added: dict[int, Json] = {}
        self.finished: dict[int, Json] = {}
        self.parts: dict[tuple[int, int], Json] = {}
        self.segments: list[_Segment] = []
        self.text = ""
        self.sent = 0
        self.last: int | None = None

    def numbered(self, event: Json) -> Json:
        # One upstream event can become several, so events are renumbered.
        sequence: int = event["sequenceNumber"]
        self.last = sequence if self.last is None else max(self.last + 1, sequence)
        return {**event, "sequenceNumber": self.last}

    def _release(self, sequence: int, up_to: int) -> list[tuple[Json, bool]]:
        """The joined text up to ``up_to``; a finished part's followers come after its text."""
        out: list[tuple[Json, bool]] = []
        for segment in self.segments:
            until = min(up_to, segment.end)
            logprobs, chat = _taken(segment, until)
            segment.released.extend(logprobs)
            delta = self.text[max(self.sent, segment.start) : until] if until > self.sent else ""
            self.sent = max(self.sent, until)
            if delta or logprobs or chat:
                event = _delta_event(segment.template(sequence), delta, logprobs, chat)
                out.append((self.numbered(event), False))
            if up_to < segment.end or not segment.ended:
                return out
            out.extend((self.numbered(follower), False) for follower in segment.after)
            segment.after.clear()
        return out

    def _holder(self) -> _Segment | None:
        # An event that follows text still held waits behind it.
        return next(
            (
                segment
                for segment in reversed(self.segments)
                if segment.ended and segment.end > self.sent
            ),
            None,
        )

    def _pass(self, event: Json, events: list[tuple[Json, bool]]) -> _Step:
        waiting = self._holder()
        if waiting is None:
            events.append((self.numbered(event), True))
        else:
            waiting.after.append(event)
        return _Step(events)

    def feed(self, event: Json) -> _Step:
        kind = event["type"]
        if kind in {"response.created", "response.queued", "response.in_progress"}:
            self.snapshot = copy.deepcopy(event["response"])
        elif kind == "response.output_item.added":
            self.added[event.get("outputIndex", 0)] = copy.deepcopy(event["item"])
        elif kind == "response.output_item.done":
            self.finished[event.get("outputIndex", 0)] = copy.deepcopy(event["item"])
        elif kind in {"response.content_part.added", "response.content_part.done"}:
            self.parts[_key(event)] = copy.deepcopy(event["part"])
        elif kind == "response.output_text.annotation.added":
            key = _key(event)
            part = self.parts.get(key)
            if part is not None and part.get("type") == "output_text":
                annotations = list(array_value(part.get("annotations")))
                index = event.get("annotationIndex", len(annotations))
                annotation = copy.deepcopy(event["annotation"])
                if index < len(annotations):
                    annotations[index] = annotation
                else:
                    annotations.append(annotation)
                self.parts[key] = {**part, "annotations": annotations}
        elif kind in {"response.output_text.delta", "response.output_text.done"}:
            item = self.added.get(event.get("outputIndex", 0))
            if (
                self.snapshot is not None
                and item is not None
                and item.get("type") == "message"
                and item.get("role") == "assistant"
            ):
                return self._text(event)
        sequence: int = event["sequenceNumber"]
        if kind in _TERMINAL:
            # Held text is released before the response ends.
            events = self._release(sequence, len(self.text))
            # A response whose text arrived only whole is cut whole.
            if kind != "response.failed" and not self.segments:
                response = _stopped_response_value(event["response"], self.stops)
                if response is not None:
                    cut = {**event, "type": "response." + response["status"], "response": response}
                    events.append((self.numbered(cut), True))
                    return _Step(events, finished=True)
            events.append((self.numbered(event), True))
            return _Step(events)
        # Anything but an annotation ends the part streaming; its held text then
        # waits only on a possible match.
        events: list[tuple[Json, bool]] = []
        active = self.segments[-1] if self.segments else None
        if (
            kind != "response.output_text.annotation.added"
            and active is not None
            and not active.ended
        ):
            active.ended = True
            events = self._release(sequence, _held_from(self.text, self.sent, self.stops))
        return self._pass(event, events)

    def _text(self, event: Json) -> _Step:
        key = _key(event)
        segment = self.segments[-1] if self.segments else None
        if segment is None or segment.key != key:
            if segment is not None:
                segment.ended = True
            segment = _Segment(
                key=key,
                response_id=event["responseId"],
                item_id=event["itemId"],
                start=len(self.text),
                end=len(self.text),
            )
            self.segments.append(segment)
        delta = event["type"] == "response.output_text.delta"
        seen = self.text[segment.start : segment.end]
        full = event.get("text")
        arriving = (
            event.get("delta") or ""
            if delta
            else full[len(seen) :]
            if isinstance(full, str) and full.startswith(seen)
            else ""
        )
        start = len(self.text)
        self.text += arriving
        segment.end = len(self.text)
        chat = _chat_logprobs(event) if delta else None
        if delta and (event.get("logprobs") or chat is not None):
            tokens = list(array_value(event.get("logprobs") or []))
            segment.pending.append((start, len(self.text), tokens, chat))
        match = _earliest_match(self.text, self.sent, self.stops)
        if match is not None:
            return self._stopped(event, match)
        sequence: int = event["sequenceNumber"]
        events = self._release(sequence, _held_from(self.text, self.sent, self.stops))
        if delta:
            return _Step(events)
        segment.ended = True
        return self._pass(event, events)

    def _stopped(self, event: Json, match: _Match) -> _Step:
        """The events that end the matched part and its item there, and the closing response."""
        assert self.snapshot is not None
        # The match begins in this part or one before it whose tail was held.
        segment = next(entry for entry in reversed(self.segments) if entry.start <= match.start)
        sequence: int = event["sequenceNumber"]
        events = self._release(sequence, segment.start)
        delta = self.text[max(self.sent, segment.start) : match.start]
        logprobs, chat = _taken(segment, match.start)
        if segment.pending and segment.pending[0][0] < match.start:
            start, _, tokens, raw = segment.pending[0]
            logprobs.extend(_logprobs_within(tokens, match.start - start))
            if raw is not None:
                chat.append(_chat_logprobs_within(raw, match.start - start))
        if delta or logprobs or chat:
            cut_delta = _delta_event(segment.template(sequence), delta, logprobs, chat)
            events.append((self.numbered(cut_delta), False))
        tokens = [*segment.released, *logprobs]
        output_index, content_index = segment.key
        base = {
            "responseId": segment.response_id,
            "itemId": segment.item_id,
            "outputIndex": output_index,
            "contentIndex": content_index,
        }
        current = self.parts.get(segment.key)
        source: Json = (
            current
            if current is not None and current.get("type") == "output_text"
            else {"type": "output_text", "annotations": []}
        )
        text = self.text[segment.start : segment.end]
        part = _cut_text_part({**source, "text": text}, match.start - segment.start, tokens)
        done = {
            **base,
            "type": "response.output_text.done",
            "sequenceNumber": sequence,
            "text": part["text"],
            **({"logprobs": tokens} if tokens else {}),
        }
        events.append((self.numbered(done), False))
        part_done = {
            **base,
            "type": "response.content_part.done",
            "sequenceNumber": sequence,
            "part": part,
        }
        events.append((self.numbered(part_done), False))
        earlier = [
            self.parts[(output_index, index)]
            for index in range(content_index)
            if (output_index, index) in self.parts
        ]
        item = _completed_item(self.added[output_index], [*earlier, part])
        item_done = {
            "type": "response.output_item.done",
            "sequenceNumber": sequence,
            "responseId": segment.response_id,
            "outputIndex": output_index,
            "item": item,
        }
        events.append((self.numbered(item_done), False))
        output = [
            found
            for index in range(output_index)
            if (found := self.finished.get(index, self.added.get(index))) is not None
        ]
        snapshot = self.snapshot

        def completed(usage: Any) -> Json:
            response = _stopped_output(
                {**snapshot, **({"usage": usage} if usage is not None else {})},
                [*output, item],
                match.sequence,
            )
            return self.numbered(
                {
                    "type": "response.completed",
                    "sequenceNumber": sequence,
                    "responseId": segment.response_id,
                    "response": response,
                }
            )

        return _Step(events, completed=completed)


@dataclass
class _Candidate:
    """One candidate's cut, and once a stop matched, what ends it."""

    cutter: _StopCutter
    completed: Callable[[Any], Json] | None = None
    packet: Any = None
    done: bool = False
    hidden_call: bool = False


async def _stopped(
    source: AsyncIterator[_T],
    stops: Sequence[str],
    unwrap: Callable[[_T], Json | None],
    wrap: Callable[[_T, Json, bool], _T],
    key: Callable[[_T], Hashable],
) -> AsyncIterator[_T]:
    """Each candidate cut apart: one candidate's text never completes another's match,
    and one candidate stopping leaves the others streaming."""
    candidates: dict[Hashable, _Candidate] = {}
    async with closing_stream(source) as packets:
        async for packet in packets:
            event = unwrap(packet)
            if event is None:
                yield packet
                continue
            candidate = candidates.setdefault(key(packet), _Candidate(_StopCutter(stops)))
            if candidate.done:
                continue
            if candidate.completed is not None:
                # The provider bills what it goes on generating, so the rest is read unsent.
                if event["type"] == "response.output_item.added":
                    candidate.hidden_call |= event["item"]["type"] in {
                        "function_call",
                        "custom_tool_call",
                    }
                if event["type"] in _TERMINAL:
                    response = event.get("response") or Json()
                    candidate.done = True
                    if names_schema_failure(response.get("termination")):
                        if candidate.hidden_call:
                            response["termination"]["details"] = {"hiddenToolCall": True}
                        event = {
                            **event,
                            "response": _stopped_response_value(response, stops) or response,
                        }
                        yield wrap(packet, candidate.cutter.numbered(event), True)
                    else:
                        completed = candidate.completed(response.get("usage"))
                        yield wrap(candidate.packet, completed, False)
                continue
            step = candidate.cutter.feed(event)
            for value, own in step.events:
                yield packet if own and value == event else wrap(packet, value, own)
            if step.finished:
                candidate.done = True
            elif step.completed is not None:
                candidate.completed, candidate.packet = step.completed, packet
        for candidate in candidates.values():
            if candidate.completed is not None and not candidate.done:
                yield wrap(candidate.packet, candidate.completed(None), False)


def stopped_stream(source: AsyncIterator[Json], stops: Sequence[str]) -> AsyncIterator[Json]:
    """Canonical stream events cut at their first stop sequence."""
    # Each candidate is its own response, so its events share a response id.
    return _stopped(
        source,
        stops,
        lambda event: event,
        lambda _packet, event, _own: event,
        lambda event: str(event.get("responseId", "")),
    )


def _candidate_event(packet: ModelStreamEvent) -> Json | None:
    if not isinstance(packet.event, CanonicalStreamEvent):
        return None
    value: Json = packet.event.model_dump(by_alias=True, exclude_unset=True)
    return value


def _model_event(packet: ModelStreamEvent, event: Json, own: bool) -> ModelStreamEvent:
    if own:
        return packet.model_copy(update={"event": CanonicalStreamEvent.model_validate(event)})
    return ModelStreamEvent.model_validate(
        {
            "responseIndex": packet.response_index,
            "inputIndex": packet.input_index,
            "candidateIndex": packet.candidate_index,
            "event": event,
        }
    )


def stopped_model_stream(
    source: AsyncIterator[ModelStreamEvent], stops: Sequence[str]
) -> AsyncIterator[ModelStreamEvent]:
    """A model stream's candidate events, each candidate cut at its first stop sequence."""
    return _stopped(
        source,
        stops,
        _candidate_event,
        _model_event,
        lambda packet: (packet.response_index, packet.input_index, packet.candidate_index),
    )
