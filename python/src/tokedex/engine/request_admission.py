"""Focused request admission checks against reviewed deployment capabilities."""

from __future__ import annotations

from collections.abc import Sequence, Set
from typing import Any

from tokedex.catalogue import canonical_json
from tokedex.codecs.anthropic.thinking_origin import native_thinking_origin
from tokedex.codecs.canonical import (
    CHAT,
    GOOGLE,
    MESSAGES,
    RESPONSES,
    chat_inlined_text_file,
    chat_reasoning_include_issues,
    chat_reasoning_replay,
    encrypted_reasoning_requested,
    file_name_issues,
    items,
    refuse,
)
from tokedex.codecs.hosted_search import UNSUPPORTED_SEARCH, has_nested_search
from tokedex.codecs.input_sources import input_requirements, source_parts
from tokedex.codecs.responses_cache import foreign_breakpoints
from tokedex.core._internal.json import is_array, is_object
from tokedex.core.ir import FidelityDegradation, FidelityError, FidelityIssue
from tokedex.engine.errors import GatewayError

# Anthropic and Bedrock sign the reasoning block before a tool call, MiniMax its
# thinking; each is replay-sensitive. Their redacted forms are opaque.
SIGNED_REASONING_STATES = frozenset({"anthropic.thinking", "minimax.thinking", "bedrock.reasoning"})
REDACTED_REASONING_STATES = frozenset({"anthropic.redacted_thinking", "bedrock.redacted_reasoning"})

Json = dict[str, Any]


def admit_replay_capabilities(
    request: Json, provider_dialect: str, group_id: str, capabilities: Set[str]
) -> None:
    """Validate reasoning custody and require the reviewed replay capabilities."""
    positioned = [
        (item, f"$.{field}[{index}]")
        for field in ("input", "instructions")
        if is_array(request.get(field))
        for index, item in enumerate(request[field])
    ]
    input_items = [item for item, _path in positioned]
    for item in input_items:
        if item["type"] != "reasoning":
            continue
        encrypted = item.get("encryptedContent")
        states = item.get("providerState")
        if isinstance(encrypted, str) and encrypted and states is not None:
            if len(states) != 1:
                raise GatewayError(
                    "UnsupportedRequest",
                    "compiled public group: Group request has "
                    "ambiguous provider continuation metadata",
                )
            state = states[0]
            if state["type"] != "openai.reasoning" or state.get("encryptedContent") != encrypted:
                raise GatewayError(
                    "UnsupportedRequest",
                    "compiled public group: Group request has "
                    "incoherent provider continuation metadata",
                )
    replay_capabilities = {
        "reasoning.signed-state": any(
            state["type"] in SIGNED_REASONING_STATES and isinstance(state.get("signature"), str)
            for item in input_items
            if item["type"] == "reasoning"
            for state in item.get("providerState", [])
        ),
        "reasoning.redacted-state": any(
            state["type"] in REDACTED_REASONING_STATES and isinstance(state.get("data"), str)
            for item in input_items
            if item["type"] == "reasoning"
            for state in item.get("providerState", [])
        ),
        "continuation.signed-tool-state": any(
            item["type"] == "function_call"
            and any(
                state["type"] == "google.thought_signature"
                and isinstance(state.get("signature"), str)
                for state in item.get("providerState", [])
            )
            for item in input_items
        )
        or any(
            item["type"] == "reasoning"
            and any(
                state["type"] in SIGNED_REASONING_STATES and isinstance(state.get("signature"), str)
                for state in item.get("providerState", [])
            )
            for item in input_items
        )
        and any(item["type"] in {"function_call", "function_call_output"} for item in input_items),
        "continuation.provider-state": provider_dialect != CHAT
        and any(
            bool(item.get("encryptedContent"))
            or any(state["type"] == "xai.reasoning" for state in item.get("providerState", []))
            for item in input_items
            if item["type"] == "reasoning"
        ),
    }
    for capability, requested_replay in replay_capabilities.items():
        if requested_replay and capability not in capabilities:
            raise GatewayError(
                "UnsupportedRequest",
                f"compiled public group: Group {group_id} "
                f"does not admit requested behavior {capability}",
            )
    if provider_dialect == CHAT:
        for item, path in positioned:
            if (
                item["type"] == "reasoning"
                and item.get("encryptedContent")
                and chat_reasoning_replay(item, encrypted_reasoning_requested(request)) is None
            ):
                raise FidelityError(
                    [
                        FidelityIssue(
                            path=f"{path}.encryptedContent",
                            feature="encrypted reasoning history",
                            reason="This route cannot replay encrypted reasoning history.",
                        )
                    ],
                    "request",
                )


def required_input_capabilities(
    request: Json, client_dialect: str, provider_dialect: str
) -> dict[str, str]:
    """Collect history, cache and multimodal requirements with their diagnostic paths."""
    required: dict[str, str] = {}
    # A message list, or a turn continuing a stored response or conversation, is
    # history; a Group whose projection admits none refuses it before dispatch.
    if (
        is_array(request.get("input"))
        or request.get("previousResponseId") is not None
        or request.get("conversation") is not None
    ):
        required["conversation.history"] = "$.input"
    if client_dialect == RESPONSES and (
        foreign_breakpoints(request)
        or any(key in (request.get("promptCache") or {}) for key in ("mode", "ttl"))
    ):
        required["conversation.explicit-cache-breakpoints"] = "$.promptCacheBreakpoint"
    for part, path in source_parts(request):
        if provider_dialect == CHAT and chat_inlined_text_file(part):
            continue
        for capability in input_requirements(part):
            required["input." + capability] = path
    return required


def admit_provider_state(
    request: Json, provider_dialect: str, provider_id: str, trusted_implementation: str | None
) -> None:
    """Refuse foreign provider state while preserving the codec's custody diagnostics."""
    for index, item in enumerate(items(request)):
        if item["type"] == "reasoning":
            # Typed reasoning admission precedes the native codec's exact
            # custody diagnostics; a generic owner refusal must not replace them.
            continue
        for state in item.get("providerState", []):
            target = provider_dialect
            if item["type"] == "function_call" and target == MESSAGES:
                # The native codec owns the indexed metadata diagnostic.
                continue
            expected = {
                MESSAGES: native_thinking_origin(trusted_implementation) + ".",
                GOOGLE: "google.",
                RESPONSES: "xai." if provider_id == "xai" else "openai.",
                CHAT: provider_id + ".",
            }[target]
            if not state["type"].startswith(expected):
                refuse(
                    f"$.input[{index}].providerState",
                    "signed replay state belongs to another provider",
                )


def is_cached_search(tool: Json) -> bool:
    extension: Json = (tool.get("extensions") or Json()).get(RESPONSES) or Json()
    return tool["type"] == "web_search" and extension.get("external_web_access") is False


def required_tool_capabilities(
    request: Json,
    families: Sequence[Json],
    *,
    native_responses: bool,
    capabilities: Set[str],
    translated_search: bool = False,
) -> tuple[dict[str, str], bool]:
    """Admit tool families and collect capabilities plus the function-tool requirement."""
    required: dict[str, str] = {}
    declarations = {kind: family for family in families for kind in family["declarationTypes"]}
    input_families = {
        kind: family
        for family in families
        for kind in [*family["callItemTypes"], *family["outputItemTypes"]]
    }
    choices = {kind: family for family in families for kind in family["toolChoiceTargets"]}
    search_tools: list[Json] = []

    def admit_tool(family: Json | None, control: str, path: str, kind: str) -> None:
        admission = family.get("admission", "unadmitted") if family else "unadmitted"
        admitted = family is not None and (
            admission == "roundtrip"
            or (
                native_responses
                and admission == "native-responses"
                and control in family.get("nativeControls", [])
            )
        )
        if not admitted or (
            control == "input" and family is not None and family["replay"] != "stateless"
        ):
            if family and family.get("capabilityId") == "tools.web-search":
                refuse(path, UNSUPPORTED_SEARCH)
            refuse(path, f"unadmitted tool {control} family {kind}")
        if family is not None and (
            admission == "roundtrip" or control in family.get("bindingControls", [])
        ):
            capability = family.get("capabilityId")
            if capability is not None:
                required[capability] = path

    def admit_declaration(tool: Json, path: str) -> None:
        # A search binding covers standalone declarations, never a configured tool's members.
        if has_nested_search(tool):
            refuse(path, UNSUPPORTED_SEARCH)
        kind = tool["type"]
        admit_tool(declarations.get(kind), "declaration", path, kind)
        if kind in {"web_search", "web_search_preview"}:
            search_tools.append(tool)
        if kind == "namespace":
            nested: list[Json] = tool["config"].get("tools", [])
            for child in nested:
                if child["type"] not in {"function", "custom"}:
                    refuse(path, "a tool namespace can contain only function/custom tools")
                admit_tool(declarations.get(child["type"]), "declaration", path, child["type"])
            if any(child["type"] == "custom" for child in nested):
                required["tools.namespaced-custom-roundtrip"] = path

    declared: list[Json] = request.get("tools") or []
    for index, tool in enumerate(declared):
        # A reviewed translation carries this declaration without a native Responses binding.
        if translated_search and tool["type"] == "web_search":
            continue
        admit_declaration(tool, f"$.tools[{index}]")
    for index, item in enumerate(items(request)):
        kind = item["type"]
        if kind == "opaque" and is_object(item.get("data")):
            kind = item["data"].get("type", kind)
        # Tools a replayed item declares are admitted as declared ones, by their own path.
        if kind in {"additional_tools", "tool_search_output"} and is_array(item.get("tools")):
            for at, tool in enumerate(item["tools"]):
                if is_object(tool) and isinstance(tool.get("type"), str):
                    admit_declaration(tool, f"$.input[{index}].tools[{at}]")
        family = input_families.get(kind)
        if family is not None:
            admit_tool(family, "input", f"$.input[{index}]", kind)
        if item.get("namespace") is not None:
            # A declaration is named before the history that calls it.
            required.setdefault("tools.namespace", f"$.input[{index}]")
            if item["type"] == "custom_tool_call":
                required["tools.namespaced-custom-roundtrip"] = f"$.input[{index}]"
    choice = request.get("toolChoice")
    named_search = translated_search and choice == {"type": "web_search"}
    if (
        choice is not None
        and choice != "auto"
        and any(
            declarations[tool["type"]]["executor"] == "provider"
            for tool in declared
            if not (named_search and tool["type"] == "web_search")
        )
    ):
        required["tools.hosted-tool-choice"] = "$.toolChoice"
    if is_object(choice) and not named_search:
        targets: list[Json] = (
            choice.get("tools", []) if choice["type"] == "allowed_tools" else [choice]
        )
        for target in targets:
            admit_tool(choices.get(target["type"]), "choice", "$.toolChoice", target["type"])
    # Stateless search calls can replay without a current declaration. Any live,
    # preview or targeted declaration still needs the full hosted-search binding.
    if (
        native_responses
        and "tools.web-search" in required
        and "tools.web-search" not in capabilities
        and "tools.cached-web-search" in capabilities
        and choice in (None, "auto")
        and all(is_cached_search(tool) for tool in search_tools)
    ):
        required["tools.cached-web-search"] = required.pop("tools.web-search")
    with_tools = (
        "tools.function-roundtrip" in required
        or request.get("parallelToolCalls") is True
        or request.get("maxToolCalls") is not None
        or choice == "required"
        and not declared
    )
    return required, with_tools


def pin_tools_effort(
    request: Json, deployment: Json, group: Json, with_tools: bool
) -> FidelityDegradation | None:
    identifier = "pin-reasoning-effort-none-with-tools"
    reasoning: Json = request.get("reasoning") or Json()
    # An effort domain alone does not imply a tool restriction. This claim
    # belongs to the selected member and needs the Group's own approval.
    if (
        not with_tools
        or reasoning.get("effort") == "none"
        or not any(
            rule["degradationId"] == identifier
            for rule in deployment["operation"]["fidelityAdmission"].get("degradationDecisions", [])
        )
    ):
        return None
    decision = next(
        (
            rule
            for rule in group["operation"]["fidelityAdmission"].get("degradationDecisions", [])
            if rule["degradationId"] == identifier
            and rule["action"] == "approximate"
            and rule["when"]["canonicalPath"] == "$.reasoning.effort"
        ),
        None,
    )
    if decision is None:
        refuse("$.reasoning.effort", "tools require an approved reasoning effort none pin")
    source = "provider_default"
    if "effort" in reasoning:
        effort = reasoning["effort"]
        source = effort if isinstance(effort, str) else canonical_json(effort)
    loss = FidelityDegradation(
        code=decision["resultContract"]["reportCode"],
        path=decision["when"]["canonicalPath"],
        feature="reasoning effort with tools",
        action="approximate",
        source=source,
        target="none",
        reason=(
            "This model takes tools here only with reasoning effort none; "
            "its Responses dialect serves reasoning with tools."
        ),
    )
    request["reasoning"] = {**reasoning, "effort": "none"}
    return loss


FORCED_CHOICE_PIN = "pin-reasoning-effort-none-with-forced-tool-choice"


def forced_tool_choice(request: Json) -> bool:
    """A required tool choice, or one naming a tool."""
    choice = request.get("toolChoice")
    return choice == "required" or (
        is_object(choice) and choice.get("type") in {"function", "custom"}
    )


def pin_forced_choice_effort(
    request: Json, deployment: Json, group: Json, policy: str
) -> FidelityDegradation | None:
    """State effort none for a forced tool choice on a member that refuses one while it reasons.

    The claim belongs to the selected member; strict, or a Group that does not approve the pin,
    leaves the member to the Group's other members.
    """
    reasoning: Json = request.get("reasoning") or Json()
    if (
        not forced_tool_choice(request)
        or reasoning.get("effort") == "none"
        or not any(
            rule["degradationId"] == FORCED_CHOICE_PIN
            for rule in deployment["operation"]["fidelityAdmission"].get("degradationDecisions", [])
        )
    ):
        return None
    decision = next(
        (
            rule
            for rule in group["operation"]["fidelityAdmission"].get("degradationDecisions", [])
            if rule["degradationId"] == FORCED_CHOICE_PIN and rule["action"] == "approximate"
        ),
        None,
    )
    reason = (
        "This model takes a required or named tool choice here only with reasoning effort none."
    )
    if decision is None or policy != "best_effort":
        raise FidelityError(
            [
                FidelityIssue(
                    path="$.reasoning.effort",
                    feature="reasoning effort with forced tool choice",
                    code=(
                        decision["resultContract"]["reportCode"]
                        if decision is not None
                        else "provider.parameter.unsupported"
                    ),
                    reason=reason + " Best effort states it.",
                )
            ],
            "request",
        )
    source = "provider_default"
    if reasoning.get("effort") is not None:
        effort = reasoning["effort"]
        source = effort if isinstance(effort, str) else canonical_json(effort)
    request["reasoning"] = {**reasoning, "effort": "none"}
    return FidelityDegradation(
        code=decision["resultContract"]["reportCode"],
        path=decision["when"]["canonicalPath"],
        feature="reasoning effort with forced tool choice",
        action="approximate",
        source=source,
        target="none",
        reason=reason,
    )


REFUSED_STOP = "omit-refused-stop-sequences"


def stop_requested(request: Json) -> bool:
    """Whether the request names at least one stop sequence."""
    stop = request.get("stop")
    if isinstance(stop, str):
        return stop != ""
    return is_array(stop) and len(stop) > 0


def omit_refused_stop(
    request: Json, deployment: Json, group: Json, policy: str
) -> FidelityDegradation | None:
    """Leave out stop sequences on a member whose route refuses them.

    The refusal is the route's fact, whatever the member's fidelity policy. Best effort
    leaves them out only with the member's own reviewed omission; strict, or a member
    without that omission, leaves the request to the Group's other members.
    """
    if (
        not stop_requested(request)
        or deployment["operation"].get("stopSequencesRefused") is not True
    ):
        return None
    decision = next(
        (
            rule
            for rule in group["operation"]["fidelityAdmission"].get("degradationDecisions", [])
            if rule["degradationId"] == REFUSED_STOP and rule["action"] == "omit"
        ),
        None,
    )
    reason = (
        "This model refuses stop sequences here, "
        "so they are left out and the output runs on past them."
    )
    if decision is None or policy != "best_effort":
        raise FidelityError(
            [
                FidelityIssue(
                    path="$.stop",
                    feature="stop sequences",
                    code=(
                        decision["resultContract"]["reportCode"]
                        if decision is not None
                        else "provider.parameter.unsupported"
                    ),
                    reason=reason + " Best effort sends the request without them.",
                )
            ],
            "request",
        )
    del request["stop"]
    return FidelityDegradation(
        code=decision["resultContract"]["reportCode"],
        path=decision["when"]["canonicalPath"],
        feature="stop sequences",
        action="omit",
        source="stop",
        target="provider_default",
        reason=reason,
    )


def seed_decision(decision: Json) -> bool:
    """The seed omission a native operation with no seed carries, whatever its degradation id."""
    when: Json = decision.get("when") or Json()
    return (
        when.get("semanticFeatureId") == "operational.seed"
        and when.get("canonicalPath") == "$.seed"
        and decision.get("action") == "omit"
    )


def omit_unsupported_seed(
    request: Json, deployment: Json, group: Json, policy: str
) -> FidelityDegradation | None:
    """Leave out a seed on a member whose native operation has no field for it.

    Best effort leaves it out only with the member's own omission surviving the Group's
    ceiling; strict, or a member without it, refuses before egress.
    """
    admission: Json = deployment["operation"].get("fidelityAdmission") or Json()
    if request.get("seed") is None or not any(
        seed_decision(rule) for rule in admission.get("degradationDecisions", [])
    ):
        return None
    decision = next(
        (
            rule
            for rule in group["operation"]["fidelityAdmission"].get("degradationDecisions", [])
            if seed_decision(rule)
        ),
        None,
    )
    reason = "This model takes no seed here, so it is left out and sampling is not repeatable."
    if decision is None or policy != "best_effort":
        raise FidelityError(
            [
                FidelityIssue(
                    path="$.seed",
                    feature="seed",
                    code="provider.parameter.unsupported",
                    reason=reason + " Best effort sends the request without it.",
                )
            ],
            "request",
        )
    del request["seed"]
    return FidelityDegradation(
        code=decision["resultContract"]["reportCode"],
        path=decision["when"]["canonicalPath"],
        feature="seed",
        action="omit",
        source="seed",
        target="provider_default",
        reason=reason,
    )


def native_admission_issues(
    request: Json, provider_dialect: str, profile_id: str
) -> list[FidelityIssue]:
    """Disclose provider defaults and native format limitations for the selected route."""
    native_issues = file_name_issues(request, provider_dialect)
    native_issues.extend(chat_reasoning_include_issues(request, provider_dialect))
    if provider_dialect == MESSAGES and "maxOutputTokens" not in request:
        native_issues.append(
            FidelityIssue(
                code="provider.max_output_tokens.provider_default",
                path="$.maxOutputTokens",
                feature="maximum output tokens",
                fidelity="native",
                reason=(
                    "the request states no maximum and the Anthropic wire requires one, "
                    "so the selected model's reviewed ceiling is sent"
                ),
                provider_profile_id=profile_id,
            )
        )
    return native_issues
