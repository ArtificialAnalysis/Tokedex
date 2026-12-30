"""Execute only the semantic losses explicitly approved by a compiled Group."""

from __future__ import annotations

import copy
import json
from collections.abc import Callable, Iterable, Sequence, Set
from typing import Any

from tokedex.catalogue import group_slices
from tokedex.codecs.anthropic.thinking_origin import foreign_thinking, thinking_label
from tokedex.codecs.canonical import (
    CHAT,
    GOOGLE,
    MESSAGES,
    RESPONSES,
    carries_refused_metadata,
    chat_reasoning_replay,
)
from tokedex.codecs.chat_scope import chat_passthrough_bags
from tokedex.codecs.conversation_details import visible_history
from tokedex.codecs.hosted_search import UNSUPPORTED_SEARCH, refuse_hosted_search
from tokedex.codecs.openai_chat.assistant_history import CHAT_INGRESS, REASONING_ORIGIN
from tokedex.codecs.public import NativeMessagesControls
from tokedex.codecs.request_fields import CONVERSE
from tokedex.codecs.request_issues import encrypted_reasoning_requested, shared_tool_name_issues
from tokedex.codecs.responses_cache import drop_breakpoints
from tokedex.codecs.xai import xai_reasoning_origin
from tokedex.core._internal.json import array_value, is_array, is_object, object_value
from tokedex.core.ir import FidelityDegradation, FidelityError, FidelityIssue, FidelityPolicy
from tokedex.engine.carried_history import (
    history_taken_as_text,
    without_unread_cache_controls,
)
from tokedex.engine.errors import GatewayError
from tokedex.engine.request_admission import is_cached_search, unread_reasoning
from tokedex.engine.response_projection import CHAT_ECHO_OMITTED
from tokedex.engine.search_replay import restore_searches
from tokedex.engine.tool_admission import admit_custom_responses_tools

Json = dict[str, Any]

# Protocol replay families, not provider/model capability facts. Keep aligned with
# the engine's TypeScript NATIVE_REPLAY_STATE_TYPES admission contract.
NATIVE_REPLAY_STATE_TYPES: dict[str, tuple[str, ...]] = {
    "anthropic.messages.conversation": ("anthropic.thinking", "anthropic.redacted_thinking"),
    "minimax.messages.conversation": ("minimax.thinking",),
    # xAI on the Messages wire: Anthropic-shaped thinking signed by xAI, in its own
    # domain, because neither host can read the other's signature.
    "xai.messages.conversation": ("anthropic.thinking", "anthropic.redacted_thinking"),
    # Meta serves Muse on the Messages wire under its own signature custody.
    "meta.messages.conversation": ("anthropic.thinking", "anthropic.redacted_thinking"),
    # Z.ai's GLM thinking blocks are interchangeable with those of the other GLM
    # Messages hosts (Baseten, Verda, FriendliAI, GMI Cloud), which share this
    # domain: each accepts the others' blocks, and none checks a signature.
    "zai.messages.conversation": ("anthropic.thinking", "anthropic.redacted_thinking"),
    # Alibaba serves Qwen on the Messages wire; its thinking returns unsigned.
    "alibaba.messages.conversation": ("anthropic.thinking", "anthropic.redacted_thinking"),
    "google.generate-content.conversation": ("google.thought_signature",),
    # Gemini on Vertex holds its own domain, reading its family's state type: Vertex and
    # the Gemini API refuse each other's signatures, and a Group serving both retries on
    # the other host. Claude on Vertex shares the Anthropic Messages domain.
    "vertex.generate-content.conversation": ("google.thought_signature",),
    "openai.responses.conversation": ("openai.reasoning", "openai.audio"),
    # Azure OpenAI reads OpenAI's state types but refuses OpenAI's encrypted items (and
    # OpenAI Azure's); a Group serving both retries that refusal on the other host.
    "azure.responses.conversation": ("openai.reasoning", "openai.audio"),
    "xai.responses.conversation": ("xai.reasoning",),
    # Bedrock Runtime's OpenAI-compatible Responses API reads OpenAI's reasoning state but
    # refuses another host's encrypted items, so it holds its own domain. The surface serves
    # no audio: an audio item stays foreign here.
    "amazon-bedrock-runtime.responses.conversation": ("openai.reasoning",),
    # Nebius's Responses API, under its own custody of OpenAI-shaped reasoning.
    "nebius.responses.conversation": ("openai.reasoning",),
    "upstage.responses.conversation": ("openai.reasoning",),
    "wafer.responses.conversation": ("openai.reasoning",),
    "bedrock.converse.conversation": ("bedrock.reasoning", "bedrock.redacted_reasoning"),
    "cohere.chat.conversation": (),
    "openai.chat-completions.conversation": (),
}


# What a Group must admit to replay each kind of state a Chat client can carry back.
_CARRIED_STATE_CAPABILITY = {
    "openai.reasoning": "continuation.provider-state",
    "anthropic.thinking": "reasoning.signed-state",
    "anthropic.redacted_thinking": "reasoning.redacted-state",
    "bedrock.reasoning": "reasoning.signed-state",
    "bedrock.redacted_reasoning": "reasoning.redacted-state",
}

_CUSTOM_TOOL_REASON = (
    "The target has no custom tool, so supported unconstrained or text custom tools use a "
    "function tool with one string input; this adaptation does not support custom grammars."
)


_XAI_CONVERSATION = "xai.responses.conversation"
#: What a target gets when a past call's signature is left out.
CALLS_WITHOUT_SIGNATURE = "provider_history_without_signature"


def _describes_custom_format(operation: Json) -> bool:
    """Whether this member's codec describes a custom tool's format to the model.

    Chat, Messages, Gemini and xAI do. A member that sends custom tools to
    another Responses API, Cohere or Bedrock Converse cannot carry a grammar,
    so it refuses one and a router passes over it.
    """
    return (
        operation["providerDialectId"] in (CHAT, MESSAGES, GOOGLE)
        or operation.get("continuationDomainId") == _XAI_CONVERSATION
    )


_STRING_FUNCTION_WIRES = frozenset({MESSAGES, GOOGLE, "cohere.chat", CONVERSE})


def _sends_custom_tools_as_string_functions(operation: Json) -> bool:
    bound = {b["behaviorContractId"] for b in operation.get("effectiveBehaviorBindings", [])}
    return (
        operation["providerDialectId"] in _STRING_FUNCTION_WIRES
        or operation.get("continuationDomainId") == _XAI_CONVERSATION
        or (
            "behavior.openai.responses.translated.custom-roundtrip.v1" in bound
            and "behavior.openai.responses.custom-roundtrip.v1" not in bound
        )
    )


def _custom_tool_path(request: Json) -> str | None:
    for index, tool in enumerate(array_value(request.get("tools"))):
        if tool.get("type") == "custom":
            return f"$.tools[{index}]"
    choice = request.get("toolChoice")
    if is_object(choice) and (
        choice.get("type") == "custom"
        or any(target.get("type") == "custom" for target in array_value(choice.get("tools")))
    ):
        return "$.toolChoice"
    return _custom_history_path(request)


def _custom_history_path(request: Json) -> str | None:
    for field in ("input", "instructions"):
        items = request.get(field)
        for index, item in enumerate(items if is_array(items) else []):
            if is_object(item) and item.get("type") in {
                "custom_tool_call",
                "custom_tool_call_output",
            }:
                return f"$.{field}[{index}]"
    return None


def _custom_format_description(fmt: Json) -> str:
    # Chat nests a grammar one level deeper than Responses; describe it as the
    # flattened Responses format, with the grammar's own fields first.
    if fmt.get("type") == "grammar" and is_object(fmt.get("grammar")):
        fmt = {**fmt["grammar"], **{key: value for key, value in fmt.items() if key != "grammar"}}
    return "Input constrained by the caller's custom format: " + json.dumps(
        fmt, ensure_ascii=False, separators=(",", ":")
    )


_SEARCH_TRANSLATIONS = {
    "translate-cached-web-search": "provider.degradation.responses.cached_search_as_live_search",
    "translate-hosted-web-search-explicit": "provider.degradation.hosted_web_search_translated",
    "translate-hosted-web-search": "provider.degradation.hosted_web_search_translated",
}
_UNVERIFIED_SEARCH = "provider.degradation.hosted_web_search_unverified"


def translates_search(
    losses: Sequence[FidelityDegradation], *, include_history: bool = False
) -> bool:
    return any(
        (loss.code in _SEARCH_TRANSLATIONS.values() or loss.code == _UNVERIFIED_SEARCH)
        and (loss.path == "$.tools" or (include_history and loss.path == "$.input"))
        for loss in losses
    )


def _search_rule(
    request: Json,
    client: str,
    operation: Json,
    group_admission: Json,
    rules: dict[str, Json],
    policy: FidelityPolicy,
) -> str | None:
    """The Group and the member must both approve this exact translation."""
    declared: list[Json] = request.get("tools") or []
    searches = [tool for tool in declared if tool["type"] in {"web_search", "web_search_preview"}]
    history_only = (
        not searches
        and is_array(request.get("input"))
        and any(i["type"] == "web_search_call" for i in array_value(request.get("input")))
    )
    if (
        policy != "best_effort"
        or (
            operation["providerDialectId"] == GOOGLE
            and operation.get("requestContractId") != "google.generate-content.request.v2"
        )
        or (not history_only and len(searches) != 1)
        or (
            request.get("toolChoice") not in (None, "auto")
            and not (
                client == operation["providerDialectId"] == MESSAGES
                and searches
                and request.get("toolChoice") == {"type": "web_search"}
            )
        )
        or request.get("maxToolCalls") is not None
        or (searches and any(tool.get("name") in ("web_search", "web_fetch") for tool in declared))
    ):
        return None
    tool = searches[0] if searches else None
    if (
        tool is not None
        and client == RESPONSES
        and is_cached_search(tool)
        and tool
        == {
            "type": "web_search",
            "extensions": {RESPONSES: {"external_web_access": False}},
        }
    ):
        identifier = "translate-cached-web-search"
    elif (
        tool is None
        or tool.keys() == {"type"}
        or (
            client == RESPONSES
            and tool
            == {"type": "web_search", "extensions": {RESPONSES: {"external_web_access": True}}}
            and tool["extensions"][RESPONSES]["external_web_access"] is True
        )
        or (
            client == operation["providerDialectId"] == MESSAGES
            and tool["type"] == "web_search"
            and set(tool) == {"type", "extensions"}
            and set(tool["extensions"]) == {MESSAGES}
            and is_object(tool["extensions"][MESSAGES])
            and set(tool["extensions"][MESSAGES])
            <= {"max_uses", "allowed_domains", "blocked_domains", "cache_control"}
        )
    ):
        identifier = (
            "translate-hosted-web-search"
            if "translate-hosted-web-search" in rules
            else "translate-hosted-web-search-explicit"
        )
    else:
        return None
    rule = rules.get(identifier)
    if (
        rule is None
        or rule not in group_admission.get("degradationDecisions", [])
        or rule not in operation.get("fidelityAdmission", {}).get("degradationDecisions", [])
        or rule["operationId"] != operation["operationId"]
        or rule["clientDialectId"] != client
        or rule["when"]["semanticFeatureId"] != "operational.hosted-tool-access"
        or rule["when"]["canonicalPath"] != "$.tools"
        or rule["action"] != "approximate"
        or rule["resultContract"]["reportCode"] != _SEARCH_TRANSLATIONS[identifier]
    ):
        return None
    return identifier


def _refuse_raw_chat_controls(request: Json, provider: str) -> None:
    """A Group admits tools and formats from their canonical fields, which raw ones would bypass."""
    extension = object_value(object_value(request.get("extensions")).get("openai.chat"))
    issues = [
        FidelityIssue(
            path=f"$.{location}[{json.dumps(name)}][{json.dumps(key)}]",
            feature="raw control the Group admits by its canonical field",
        )
        for location, name, bag in (
            *chat_passthrough_bags(request, CHAT, provider),
            ("extensions", "openai.chat", extension),
        )
        for key in ("tools", "tool_choice", "parallel_tool_calls", "response_format")
        if key in bag
    ]
    if issues:
        raise FidelityError(issues, "request")


def _custom_approximation(rules: Iterable[Json], deployment: Json, group: Json) -> Json | None:
    """The rule under which a custom tool may be sent as a function with one string input."""
    return next(
        (
            rule
            for rule in rules
            if rule["when"].get("semanticFeatureId") == "operational.custom-tool"
            and rule["when"]["canonicalPath"] == "$.tools"
            and rule["action"] == "approximate"
            and rule["operationId"] == deployment["operation"]["operationId"]
            and rule["clientDialectId"] == group["clientDialectId"]
        ),
        None,
    )


def project_request(
    request: Json,
    deployment: Json,
    group: Json,
    wire: Json,
    capabilities: set[str],
    policy: FidelityPolicy,
    *,
    member_admission: Json | None = None,
    search_scope: tuple[str, str] | None = None,
    native_messages: bool = False,
    messages_providers: frozenset[str] = frozenset(),
    native_controls: NativeMessagesControls = NativeMessagesControls(),
    history_capabilities: Set[str] | None = None,
) -> tuple[Json, list[FidelityDegradation]]:
    """The request one member is sent, and what it gives up.

    ``history_capabilities`` are what the member takes back of an earlier turn, where that is more
    than it takes of this one. What it doesn't take is left out of the history, whatever the other
    members of its Group take.
    """
    request = copy.deepcopy(request)
    admitted = capabilities if history_capabilities is None else history_capabilities
    dialect = deployment["operation"]["providerDialectId"]
    if dialect == CHAT:
        _refuse_raw_chat_controls(request, deployment.get("providerId", "openai"))
    cross = dialect != group["clientDialectId"]
    values, beta_paths, cache_controls = native_controls
    if cross and cache_controls:
        drop_breakpoints(request)
    if group["clientDialectId"] == RESPONSES and "tools.custom-roundtrip" in capabilities:
        admit_custom_responses_tools(
            request,
            responses_target=dialect == RESPONSES,
            best_effort=policy == "best_effort",
        )
    group_admission = wire["fidelityAdmission"]
    admission = group_admission if member_admission is None else member_admission
    rules = {rule["degradationId"]: rule for rule in admission.get("degradationDecisions", [])}
    search_rule = (
        _search_rule(
            request,
            group["clientDialectId"],
            deployment["operation"],
            group_admission,
            rules,
            policy,
        )
        if dialect in (CHAT, MESSAGES, RESPONSES, GOOGLE)
        and (not deployment.get("_custom") or deployment.get("_providerHosted"))
        else None
    )
    history_search = (
        search_rule
        and is_array(request.get("input"))
        and any(i["type"] == "web_search_call" for i in array_value(request.get("input")))
    )
    losses: list[FidelityDegradation] = []
    request, cache_losses = without_unread_cache_controls(request, admitted, rules.values(), policy)
    custom_approximation = _custom_approximation(rules.values(), deployment, group)
    # The selected member must bind custom tools on this Group as well as
    # approve their representation. A Responses host can need the same
    # string carrier as a cross-dialect host.
    custom_rule = custom_approximation if "tools.custom-roundtrip" in capabilities else None
    original = request.get("input")
    signed = is_array(original) and restore_searches(
        request,
        deployment.get("deploymentId", ""),
        search_scope,
        translated_messages=bool(search_rule) and dialect == MESSAGES,
        native_messages=group["clientDialectId"] == MESSAGES,
    )
    if history_search:
        if dialect == MESSAGES:
            used = 0
            for item in reversed(array_value(original)):
                if item["type"] == "message" and item["role"] == "user":
                    break
                used += item["type"] == "web_search_call"
            for index, tool in enumerate(array_value(request.get("tools"))):
                if tool["type"] != "web_search":
                    continue
                options: Json = tool.get("extensions", {}).get(MESSAGES, {})
                if "max_uses" in options:
                    if used >= options["max_uses"]:
                        raise FidelityError(
                            [
                                FidelityIssue(
                                    path=f"$.tools[{index}].max_uses",
                                    feature="web search limit exhausted on this turn",
                                )
                            ],
                            "request",
                        )
                    # The provider counts the restored calls itself.
                    if not signed:
                        options["max_uses"] -= used
        if not signed:
            request["input"] = [visible_history(i) for i in request["input"]]
    history_losses: list[FidelityDegradation] = []
    # A search restored for the member that ran it goes back as it was.
    if not signed:
        request, history_losses = history_taken_as_text(
            request,
            admitted,
            rules.values(),
            policy,
            same_protocol=not cross,
            unapproved_custom=custom_approximation is None
            and _sends_custom_tools_as_string_functions(deployment["operation"]),
        )
    # A past custom call sent as text is never sent as a function.
    custom_history = _custom_history_path(request)
    native_google = (
        not cross
        and dialect == GOOGLE
        and "tools.web-search" in capabilities
        and sum(t["type"] == "web_search" for t in array_value(request.get("tools"))) == 1
        and not deployment.get("_custom")
    )
    if cross or dialect != RESPONSES or search_rule:
        # The translation covers one top-level declaration only. Selectors,
        # nested tools and replayed searches still need their own carriers.
        if native_google:
            refuse_hosted_search(
                {
                    **request,
                    "tools": [
                        t
                        for t in array_value(request.get("tools"))
                        if t != {"type": "web_search", "extensions": {GOOGLE: {"googleSearch": {}}}}
                    ],
                }
            )
        elif search_rule:
            residual = [
                tool
                for tool in array_value(request.get("tools"))
                if tool["type"] not in {"web_search", "web_search_preview"}
            ]
            remaining_request = {**request, "tools": residual}
            if request.get("toolChoice") == {"type": "web_search"}:
                remaining_request.pop("toolChoice")
            refuse_hosted_search(remaining_request)
            # The Gemini projection always includes available search sources.
            if "web_search_call.action.sources" in (request.get("include") or []):
                remaining = [
                    item
                    for item in request.pop("include")
                    if item != "web_search_call.action.sources"
                ]
                if remaining:
                    request["include"] = remaining
        else:
            refuse_hosted_search(request)
    # Strict keeps foreign reasoning, so admission must check its required capability.
    foreign_drop = rules.get("drop-foreign-reasoning-replay")
    drops_foreign = foreign_drop is not None and policy == "best_effort"

    def declare(
        identifier: str,
        feature: str,
        *,
        path: str | None = None,
        related_paths: list[str] | None = None,
        target: str = "omitted",
        source: str | None = None,
        reason: str = (
            "The compiled Group explicitly approves this semantic loss on the selected target."
        ),
    ) -> None:
        rule = rules.get(identifier)
        if rule is None:
            raise FidelityError(
                [
                    FidelityIssue(
                        path=path or "$",
                        feature=feature,
                        reason="the compiled Group approves no representation for this feature",
                    )
                ],
                "request",
            )
        loss = FidelityDegradation(
            code=rule["resultContract"]["reportCode"],
            path=path or rule["when"]["canonicalPath"],
            feature=feature,
            action=rule["action"],
            source=source or rule["when"]["semanticFeatureId"],
            target=target,
            reason=reason,
        )
        if related_paths:
            loss = loss.model_copy(update={"related_paths": related_paths})
        if not any(prior.code == loss.code and prior.path == loss.path for prior in losses):
            losses.append(loss)

    if history_search and search_rule and not signed:
        declare(
            search_rule,
            "web search history",
            path="$.input",
            related_paths=["$.tools"],
            source="web_search_call",
            target="assistant_text",
            reason="Only visible search actions and sources are carried forward, "
            "without provider state.",
        )
    if values and cross:
        if policy != "best_effort" or "drop-anthropic-no-op-beta" not in rules:
            raise FidelityError(
                [
                    FidelityIssue(
                        path="$.headers.anthropic-beta",
                        feature="Anthropic beta semantics on a cross-dialect Group",
                    )
                ],
                "request",
            )
        declare(
            "drop-anthropic-no-op-beta",
            "Anthropic beta header",
            related_paths=list(beta_paths) or None,
            source="anthropic.messages.anthropic-beta",
            target="provider_default",
            reason=(
                "A non-Anthropic target has no carrier for any anthropic-beta value, "
                f"so every requested value is dropped: {', '.join(values)}."
            ),
        )
    if cross and cache_controls:
        if policy != "best_effort" or "drop-cross-dialect-cache-control" not in rules:
            raise FidelityError(
                [
                    FidelityIssue(
                        path=path,
                        feature="Anthropic prompt-cache breakpoint on a cross-dialect Group",
                    )
                    for path in cache_controls
                ],
                "request",
            )
        declare(
            "drop-cross-dialect-cache-control",
            "Anthropic prompt-cache breakpoint",
            source="anthropic.messages.cache_control",
            target="provider_default",
            reason=(
                "The target dialect has no per-block cache breakpoint, "
                "so the caller-chosen boundaries are not forwarded."
            ),
        )

    tools: list[Json] = []
    custom_names: set[str] = set()
    if (
        custom_rule is None
        and "tools.custom-roundtrip" in capabilities
        and _sends_custom_tools_as_string_functions(deployment["operation"])
    ):
        path = _custom_tool_path(request)
        if path is not None:
            raise FidelityError(
                [FidelityIssue(path=path, feature="custom tool sent as a string function")],
                "request",
            )
    declared: list[Json] = request.get("tools") or list[Json]()
    for index, tool in enumerate(declared):
        kind = tool["type"]
        if kind == "custom" and custom_rule is not None:
            raw = object_value(object_value(tool.get("extensions")).get(RESPONSES))
            if dialect == RESPONSES and any(value is not None for value in raw.values()):
                # Another API's codec refuses them on the function it is sent.
                raise FidelityError(
                    [
                        FidelityIssue(
                            path=f"$.tools[{index}].extensions.{RESPONSES}.{field}",
                            feature=f"raw Responses field {field}",
                            reason="The custom tool is sent as a function, which has no place "
                            "for this field.",
                        )
                        for field, value in raw.items()
                        if value is not None
                    ],
                    "request",
                )
            fmt = tool.get("format")
            describes = policy == "best_effort" and _describes_custom_format(
                deployment["operation"]
            )
            if fmt is not None and fmt.get("type") != "text" and not describes:
                raise FidelityError(
                    [
                        FidelityIssue(
                            path=f"$.tools[{index}].format",
                            feature="a string function cannot enforce a custom tool grammar",
                        )
                    ],
                    "request",
                )
            declare(
                custom_rule["degradationId"],
                "custom tool",
                source="custom tool",
                target="string_input_function_tool",
                reason=_CUSTOM_TOOL_REASON,
            )
            custom_names.add(tool["name"])
            tools.append(
                {
                    **{key: value for key, value in tool.items() if key != "format"},
                    "type": "function",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "input": {
                                "type": "string",
                                **(
                                    {}
                                    if fmt is None
                                    else {"description": _custom_format_description(fmt)}
                                ),
                            }
                        },
                        "required": ["input"],
                        **({} if dialect == GOOGLE else {"additionalProperties": False}),
                    },
                }
            )
        elif kind in {"web_search", "web_search_preview"}:
            if search_rule:
                cached = search_rule == "translate-cached-web-search"
                hosted = deployment.get("_providerHosted")
                unchanged = not cross and (dialect == RESPONSES and tool == {"type": "web_search"})
                if not hosted or not unchanged:
                    declare(
                        search_rule,
                        "hosted web search",
                        source="cached_search" if cached else group["clientDialectId"],
                        target="live_search" if cached else "provider_web_search",
                        reason=(
                            "The provider may query the public web instead of a cache "
                            "and incur fees. Only available queries and sources can be returned."
                            if cached
                            else "The basic Messages search tool does not support dynamic "
                            "filtering."
                            if hosted and not cross and dialect == MESSAGES
                            else "The provider may use its own web search. Dynamic filtering, "
                            "rankings, citations and available source details may differ."
                            if hosted
                            else "The provider runs its own web search. Dynamic filtering, "
                            "rankings, citations and available source details may differ."
                        ),
                    )
                if hosted:
                    losses.append(
                        FidelityDegradation(
                            code=_UNVERIFIED_SEARCH,
                            path="$.tools",
                            feature="hosted web search",
                            action="approximate",
                            source="web_search",
                            target="custom_model",
                            reason=(
                                "Tokedex has no evidence that this custom model runs web search."
                            ),
                        )
                    )
                # Only a Messages route can retain its native search controls.
                tools.append(
                    tool if group["clientDialectId"] == MESSAGES else {"type": "web_search"}
                )
                continue
            # A closed declaration asks the provider to search its cache. Even
            # when this turn forbids calls, preserve both the tool and choice.
            automatic = request.get("toolChoice") in (None, "auto")
            supported = "tools.web-search" in capabilities or (
                automatic and "tools.cached-web-search" in capabilities and is_cached_search(tool)
            )
            if not supported or (not automatic and "tools.hosted-tool-choice" not in capabilities):
                raise FidelityError(
                    [FidelityIssue(path=f"$.tools[{index}]", feature=UNSUPPORTED_SEARCH)],
                    "request",
                )
            tools.append(tool)
        else:
            tools.append(tool)
    if request.get("tools") is not None:
        request["tools"] = tools
        # A custom tool's calls come back as function calls, told apart by name. The analysis for
        # Messages, Gemini and xAI refuses a taken name itself, beside whatever else it refuses.
        if (
            custom_names
            and dialect not in {MESSAGES, GOOGLE}
            and deployment["operation"]["continuationDomainId"] != _XAI_CONVERSATION
        ):
            # Beside a custom tool, Chat refuses functions that share a name too.
            names = None if dialect == CHAT else custom_names
            if taken := list(shared_tool_name_issues(request, names)):
                raise FidelityError(taken, "request")
    choice = request.get("toolChoice")
    if custom_names and is_object(choice):
        targets: list[Json] = (
            choice["tools"]
            if dialect == RESPONSES and choice["type"] == "allowed_tools"
            else [choice]
        )
        for target in targets:
            if target["type"] == "custom" and target["name"] in custom_names:
                target["type"] = "function"

    # Chat also restores calls to a custom tool that only the history names.
    if custom_rule is not None and dialect == CHAT:
        history: list[Json] = [
            item
            for field in ("instructions", "input")
            if is_array(request.get(field))
            for item in request[field]
            if is_object(item)
        ]
        functions = {tool["name"] for tool in tools if tool["type"] == "function"} - custom_names
        functions |= {item["name"] for item in history if item.get("type") == "function_call"}
        custom_names |= {item["name"] for item in history if item.get("type") == "custom_tool_call"}
        if custom_names & functions:
            raise FidelityError(
                [FidelityIssue(path="$.input", feature="custom and function tool names collide")],
                "request",
            )

    if (
        custom_approximation is not None
        and custom_history is not None
        and not any(loss.feature == "custom tool" for loss in losses)
    ):
        declare(
            custom_approximation["degradationId"],
            "custom tool",
            path=custom_history,
            related_paths=["$.tools"],
            target="string_input_function_tool",
            source="custom tool",
            reason=_CUSTOM_TOOL_REASON,
        )
    losses.extend([*cache_losses, *history_losses])

    def project_custom_history(item: Json) -> Json:
        if custom_rule is None or item.get("type") not in {
            "custom_tool_call",
            "custom_tool_call_output",
        }:
            return item
        # Messages keeps the custom family for canonical cache placement.
        if dialect == MESSAGES:
            return item
        item = {**item}
        if item["type"] == "custom_tool_call":
            item["type"] = "function_call"
            item["arguments"] = json.dumps({"input": item.pop("input")}, separators=(",", ":"))
        else:
            item["type"] = "function_call_output"
        return item

    if is_array(request.get("input")):
        projected: list[Json] = []
        include_requested = encrypted_reasoning_requested(request)
        unread = unread_reasoning(request, dialect, admitted)
        left_out: dict[str, tuple[str, str, str]] = {}
        for item in request["input"]:
            item = project_custom_history(item)
            foreign = native_messages and foreign_thinking(
                item, deployment, group, messages_providers
            )
            if not foreign and not (
                drops_foreign
                and (foreign_signed_reasoning_item(wire, item, include_requested) or unread(item))
            ):
                projected.append(item)
                continue
            kind = "signed" if _replay_state_kinds(item) else "unsigned"
            left_out.setdefault(
                kind,
                (
                    "foreign signed reasoning item",
                    "reasoning.signed-state",
                    "The item carries reasoning state another provider or model produced, "
                    "which this target cannot read or replay."
                    if foreign
                    else "The item carries another provider's signed reasoning state, "
                    "which this target cannot read or replay.",
                )
                if kind == "signed"
                else (
                    "unsigned thinking" if foreign else "unsigned reasoning",
                    "reasoning",
                    "This target requires a signature on thinking blocks."
                    if foreign
                    else "This target takes back only reasoning it signed.",
                ),
            )
        if left_out:
            # One line for them all, which names a signature when any of them had one.
            feature, source, reason = left_out.get("signed") or left_out["unsigned"]
            declare(
                "drop-foreign-reasoning-replay",
                feature,
                path="$.input",
                source=source,
                target="provider_history_without_reasoning",
                reason=reason,
            )
        request["input"] = projected
    if is_array(request.get("instructions")):
        request["instructions"] = [
            project_custom_history(item) if is_object(item) else item
            for item in request["instructions"]
        ]
    if foreign_drop is not None:
        _drop_unread_call_signatures(request, group, wire, admitted, drops_foreign, declare)
    if custom_names:
        request["_customToolNames"] = custom_names
    reasoning: Json = request.get("reasoning") or Json()
    bound = {
        parameter["parameterId"]
        for binding in wire.get("effectiveBehaviorBindings", [])
        for parameter in binding["parameterBindings"]
    }
    controls = {
        "display": ("reasoning.display", "drop-unbound-reasoning-display"),
    }
    for field, (parameter, identifier) in controls.items():
        if field in reasoning and parameter not in bound and identifier in rules:
            declare(identifier, "unbound reasoning control " + parameter, target="provider_default")
            reasoning.pop(field)
    if reasoning or request.get("reasoning") == {}:
        request["reasoning"] = reasoning
    else:
        request.pop("reasoning", None)
    root_omissions = {
        "metadata": "drop-request-metadata",
        "contextManagement": "noop-context-management",
        "promptCacheBreakpoint": "drop-cross-dialect-cache-control",
    }
    for field, identifier in root_omissions.items():
        if field in request and cross and identifier in rules:
            if (
                field == "contextManagement"
                and dialect == "openai.responses"
                and all(edit.get("type") == "compaction" for edit in array_value(request[field]))
            ):
                continue
            # Responses carries metadata; its host drops only a value it refuses.
            if (
                field == "metadata"
                and dialect == "openai.responses"
                and not carries_refused_metadata(request, deployment["providerId"])
            ):
                continue
            declare(identifier, field)
            request.pop(field)
    extensions = request.get("extensions", {})
    deferred = extensions.get("tokedex.messages-public", {}).get("deferredTools", [])
    if deferred and cross:
        extensions.pop("tokedex.messages-public")
        if not extensions:
            request.pop("extensions")
        if policy != "best_effort" or "drop-anthropic-tool-deferral" not in rules:
            raise FidelityError(
                [
                    FidelityIssue(
                        path=path,
                        feature="Anthropic deferred tool loading on a cross-dialect Group",
                    )
                    for path in deferred
                ],
                "request",
            )
        declare(
            "drop-anthropic-tool-deferral",
            "Anthropic deferred tool loading",
            path="$.publicDialect.anthropicToolDeferral",
            related_paths=deferred,
            source="anthropic.messages.tools.defer_loading",
            target="provider_default",
            reason=(
                "The target dialect cannot defer a tool, "
                "so every declared tool is loaded with the request."
            ),
        )
    return request, losses


def _first_state_type(item: Json) -> object:
    states: list[Json] = item.get("providerState") or []
    return states[0].get("type") if states else None


def _replay_state_kinds(item: Json) -> list[str]:
    # A public reasoning id decodes as an OpenAI reference whoever produced it; the
    # router's id prefix is what names xAI's, on any carrier.
    if xai_reasoning_origin(item):
        return ["xai.reasoning"]
    if item["type"] != "reasoning":
        return []
    states: list[Json] = item.get("providerState") or []
    return [state["type"] for state in states]


def foreign_signed_reasoning_item(wire: Json, item: Json, include_requested: bool) -> bool:
    """A reasoning item signed by a provider this wire's targets cannot read."""
    own = NATIVE_REPLAY_STATE_TYPES.get(wire["continuationDomainId"])
    # A Chat target's own replay is the router's plain envelope or the item's visible text;
    # its codec replays that, or refuses a mismatched echo.
    if own is None or (
        wire["providerDialectId"] == CHAT
        and chat_reasoning_replay(item, include_requested) is not None
    ):
        return False
    return any(kind not in own for kind in _replay_state_kinds(item))


def foreign_signed_tool_call(wire: Json, item: Json) -> bool:
    """A call signed by Google, on a target that reads no Google signature.

    It is a function call's only replay state.
    """
    own = NATIVE_REPLAY_STATE_TYPES.get(wire["continuationDomainId"])
    return (
        own is not None
        and "google.thought_signature" not in own
        and item["type"] == "function_call"
        and _first_state_type(item) == "google.thought_signature"
    )


def holds_provider_state(item: Json) -> bool:
    """Whether an item carries state a provider issued."""
    return (
        item.get("providerState") is not None
        or (
            item["type"] in {"reasoning", "compaction", "context_compaction"}
            and bool(item.get("encryptedContent"))
        )
        or any(
            is_object(part) and part.get("providerState") is not None
            for field in ("content", "summary")
            if is_array(parts := item.get(field))
            for part in parts
        )
    )


def sent_keyed_replay_state(
    wire: Json, item: Json, include_requested: bool, keyless_domains: list[str]
) -> bool:
    """Whether this wire's targets are sent an item's state and may take it only under its key.

    State another provider signed is dropped from the target's request or refuses it; state
    of no known provider counts as sent.
    """
    if foreign_signed_tool_call(wire, item) or foreign_signed_reasoning_item(
        wire, item, include_requested
    ):
        return False
    return wire["continuationDomainId"] not in keyless_domains or not _replay_state_kinds(item)


def _drop_unread_call_signatures(
    request: Json,
    group: Json,
    wire: Json,
    capabilities: Set[str],
    drops_foreign: bool,
    declare: Callable[..., None],
) -> None:
    """Gemini signs the function call itself; a target that can't read that keeps the call
    without it.

    Under strict, refuse with the capability the client requested instead of
    leaving its codec to refuse the path.
    """
    unread = "continuation.signed-tool-state" not in capabilities
    signed = [
        (items, index)
        for field in ("input", "instructions")
        if is_array(items := request.get(field))
        for index, item in enumerate(items)
        if foreign_signed_tool_call(wire, item)
        or (unread and _first_state_type(item) == "google.thought_signature")
    ]
    if not signed:
        return
    if not drops_foreign:
        raise GatewayError(
            "UnsupportedRequest",
            f"compiled public group: Group {group['groupId']} "
            "does not admit requested behavior continuation.signed-tool-state",
        )
    for items, index in signed:
        items[index] = {key: value for key, value in items[index].items() if key != "providerState"}
    declare(
        "drop-foreign-reasoning-replay",
        "foreign signed tool call",
        path="$.input",
        source="continuation.signed-tool-state",
        target=CALLS_WITHOUT_SIGNATURE,
        reason=(
            "The tool call carries another provider's thought signature, which this target "
            "cannot read; the call and its output are kept."
        ),
    )


def chat_member_keeps_echo(request: Json, group: Json) -> bool:
    """A Chat member sends echoed reasoning_content back; a member on another API leaves it out."""
    ingress = (request.get("extensions") or Json()).get(CHAT_INGRESS) or Json()
    return (
        ingress.get("unsignedReasoningEcho") is True
        and ingress.get("replayable") is True
        and any(wire["providerDialectId"] == CHAT for wire in group_slices(group))
    )


def gate_carried_reasoning(
    request: Json, wire: Json, capabilities: Set[str], members: Iterable[Json]
) -> None:
    """Replay the state a Chat caller carried back only to the provider that produced it.

    That is the one provider and model every member of the Group serves. For any other target
    the item becomes the plain echo its visible text already is.
    """
    history = request.get("input")
    carried = [
        item for item in (history if is_array(history) else []) if thinking_label(item) is not None
    ]
    if not carried:
        return
    domain = wire["continuationDomainId"]
    own = NATIVE_REPLAY_STATE_TYPES.get(domain, ())
    serving = {(member["providerId"], member["upstreamModelId"]) for member in members}
    foreign = False
    for item in carried:
        origin = item["extensions"][REASONING_ORIGIN]
        kinds = _replay_state_kinds(item)
        if (
            serving == {(origin["provider"], origin["model"])}
            and origin["continuationDomain"] == domain
            and all(kind in own for kind in kinds)
            and {_CARRIED_STATE_CAPABILITY[kind] for kind in kinds} <= capabilities
        ):
            del item["extensions"]
            continue
        foreign = True
        parts = item["content"] or item["summary"]
        for field in ("id", "encryptedContent", "providerState"):
            item.pop(field, None)
        item.update(
            content=[{"type": "reasoning_text", "text": part["text"]} for part in parts],
            summary=[],
            extensions={CHAT_INGRESS: {"reasoningContentEcho": True}},
        )
    if foreign:
        ingress: Json = request.setdefault("extensions", {}).setdefault(
            CHAT_INGRESS, {"replayable": True}
        )
        ingress["unsignedReasoningEcho"] = True


def prepare_chat_history(request: Json, group: Json, wire: Json, policy: FidelityPolicy) -> bool:
    """Apply the selected Chat projection and report whether it omitted an unsigned echo."""
    if group["clientDialectId"] != CHAT:
        return False
    same = wire["providerDialectId"] == CHAT
    kept_elsewhere = chat_member_keeps_echo(request, group)
    ingress = request.get("extensions", {}).pop(CHAT_INGRESS, {})
    if not ingress:
        return False
    echo = ingress.get("unsignedReasoningEcho") is True
    omit = "chat.unsigned-reasoning-echo" in group["projectionContract"].get(
        "requestInputOmissions", []
    )
    # Only a reasoning_content echo can be replayed; any other echo falls back to the omission.
    # A Chat host's own encoder decides what becomes of a reasoning_content echo.
    replay = (same or wire["continuationDomainId"] == _XAI_CONVERSATION) and (
        ingress.get("replayable") is True or not omit
    )
    if ingress.get("unrepresentableAssistantFields") or (
        echo and not (ingress.get("replayable") if replay else omit)
    ):
        raise FidelityError(
            [
                FidelityIssue(
                    path="$.messages",
                    feature=(
                        "assistant reasoning or signed replay state on a Chat cross-dialect Group"
                    ),
                    reason=(
                        "the public Chat wire has no verified carrier for target-specific "
                        "reasoning replay"
                    ),
                )
            ],
            "request",
        )
    if kept_elsewhere and not replay:
        admit_losses([CHAT_ECHO_OMITTED], policy)
    if echo and not same and is_array(request.get("input")):
        kept: list[Json] = []
        for item in request["input"]:
            if item.get("extensions", {}).pop(CHAT_INGRESS, {}).get("reasoningContentEcho"):
                if not replay:
                    continue
                if not item["extensions"]:
                    del item["extensions"]
            kept.append(item)
        request["input"] = kept
    return echo and not replay


def admit_losses(losses: list[FidelityDegradation], policy: FidelityPolicy) -> None:
    if losses and policy == "strict":
        raise FidelityError(
            [
                FidelityIssue(
                    code=loss.code, path=loss.path, feature=loss.feature, reason=loss.reason
                )
                for loss in losses
            ],
            "request",
        )
