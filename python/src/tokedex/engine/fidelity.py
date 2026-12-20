"""Execute only the semantic losses explicitly approved by a compiled Group."""

from __future__ import annotations

import copy
import json
from collections.abc import Callable, Sequence
from typing import Any

from tokedex.codecs.canonical import (
    CHAT,
    GOOGLE,
    MESSAGES,
    RESPONSES,
    carries_refused_metadata,
    chat_reasoning_replay,
    encrypted_reasoning_requested,
)
from tokedex.codecs.hosted_search import UNSUPPORTED_SEARCH, refuse_hosted_search
from tokedex.codecs.search_results import visible_history
from tokedex.codecs.xai import xai_reasoning_origin
from tokedex.core._internal.json import array_value, is_array, is_object
from tokedex.core.ir import FidelityDegradation, FidelityError, FidelityIssue, FidelityPolicy
from tokedex.engine.errors import GatewayError
from tokedex.engine.request_admission import is_cached_search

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
    "openai.chat-completions.conversation": (),
}


_CUSTOM_TOOL_REASON = (
    "The target has no custom tool, so supported unconstrained or text custom tools use a "
    "function tool with one string input; this adaptation does not support custom grammars."
)


def _describes_custom_format(operation: Json) -> bool:
    """Whether this member's codec describes a custom tool's format to the model.

    Chat, Messages, Gemini and xAI do. A member that sends custom tools to
    another Responses API, Cohere or Bedrock Converse cannot carry a grammar,
    so it refuses one and a router passes over it.
    """
    return (
        operation["providerDialectId"] in (CHAT, MESSAGES, GOOGLE)
        or operation["continuationDomainId"] == "xai.responses.conversation"
    )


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


def translates_search(
    losses: Sequence[FidelityDegradation], *, include_history: bool = False
) -> bool:
    return any(
        loss.code in _SEARCH_TRANSLATIONS.values()
        and (loss.path == "$.tools" or (include_history and loss.path == "$.input"))
        for loss in losses
    )


def _search_rule(
    request: Json,
    client: str,
    defaulted: bool,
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
            <= {"max_uses", "allowed_domains", "blocked_domains"}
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
        or (defaulted and rule.get("defaultEligible") is False)
        or rule["when"]["semanticFeatureId"] != "operational.hosted-tool-access"
        or rule["when"]["canonicalPath"] != "$.tools"
        or rule["action"] != "approximate"
        or rule["resultContract"]["reportCode"] != _SEARCH_TRANSLATIONS[identifier]
    ):
        return None
    return identifier


def project_request(
    request: Json,
    deployment: Json,
    group: Json,
    capabilities: set[str],
    policy: FidelityPolicy,
    *,
    defaulted: bool,
    member_admission: Json | None = None,
    preserved: bool = False,
    betas: tuple[list[str], list[str]] = ([], []),
) -> tuple[Json, list[FidelityDegradation]]:
    request = copy.deepcopy(request)
    dialect = deployment["operation"]["providerDialectId"]
    cross = dialect != group["clientDialectId"]
    group_admission = group["operation"]["fidelityAdmission"]
    admission = group_admission if member_admission is None else member_admission
    rules = {rule["degradationId"]: rule for rule in admission.get("degradationDecisions", [])}
    search_rule = (
        _search_rule(
            request,
            group["clientDialectId"],
            defaulted,
            deployment["operation"],
            group_admission,
            rules,
            policy,
        )
        if dialect in (CHAT, MESSAGES, RESPONSES, GOOGLE) and not deployment.get("_custom")
        else None
    )
    history_search = (
        search_rule
        and is_array(request.get("input"))
        and any(i["type"] == "web_search_call" for i in array_value(request.get("input")))
    )
    if history_search:
        if dialect == MESSAGES:
            used = 0
            for item in reversed(request["input"]):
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
                    options["max_uses"] -= used
        request["input"] = [visible_history(i) for i in request["input"]]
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
    # Strict, or a best effort the caller did not ask for under a permission-only
    # drop, keeps foreign reasoning, so admission names the capability it needs.
    foreign_drop = rules.get("drop-foreign-reasoning-replay")
    drops_foreign = (
        foreign_drop is not None
        and policy == "best_effort"
        and not (defaulted and foreign_drop.get("defaultEligible") is False)
    )
    losses: list[FidelityDegradation] = []
    values, beta_paths = betas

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

    if history_search and search_rule:
        declare(
            search_rule,
            "web search history",
            path="$.input",
            related_paths=["$.tools"],
            source="web_search_call",
            target="assistant_text",
            reason="Carry visible search actions and sources without provider state.",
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
            related_paths=beta_paths or None,
            source="anthropic.messages.anthropic-beta",
            target="provider_default",
            reason=(
                "A non-Anthropic target has no carrier for any anthropic-beta value, "
                f"so every requested value is dropped: {', '.join(values)}."
            ),
        )

    tools: list[Json] = []
    custom_names: set[str] = set()
    # The selected member must bind custom tools on this Group as well as
    # approve their representation. A Responses host can need the same
    # string carrier as a cross-dialect host.
    custom_rule = next(
        (
            rule
            for rule in rules.values()
            if "tools.custom-roundtrip" in capabilities
            and rule["when"].get("semanticFeatureId") == "operational.custom-tool"
            and rule["when"]["canonicalPath"] == "$.tools"
            and rule["action"] == "approximate"
            and rule["operationId"] == deployment["operation"]["operationId"]
            and rule["clientDialectId"] == group["clientDialectId"]
        ),
        None,
    )
    declared: list[Json] = request.get("tools") or list[Json]()
    for index, tool in enumerate(declared):
        kind = tool["type"]
        if kind == "custom" and custom_rule is not None:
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
                    "type": "function",
                    "name": tool["name"],
                    **(
                        {"description": tool["description"]}
                        if tool.get("description") is not None
                        else {}
                    ),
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
                declare(
                    search_rule,
                    "hosted web search",
                    source="cached_search" if cached else group["clientDialectId"],
                    target="live_search" if cached else "provider_web_search",
                    reason=(
                        "The provider may query the public web instead of a cache and incur fees. "
                        "Only available queries and sources can be returned."
                        if cached
                        else "The provider runs its own web search. Dynamic filtering, rankings, "
                        "citations and available source details may differ."
                    ),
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
        names = [tool["name"] for tool in tools if "name" in tool]
        # A custom tool's calls come back as function calls, told apart by name.
        if custom_names and len(names) != len(set(names)):
            raise FidelityError(
                [FidelityIssue(path="$.tools", feature="projected tool names collide")], "request"
            )
        request["tools"] = tools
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
    if is_array(request.get("input")):
        projected: list[Json] = []
        for index, item in enumerate(request["input"]):
            if (
                item["type"] in {"custom_tool_call", "custom_tool_call_output"}
                and custom_rule is not None
            ):
                if not any(loss.feature == "custom tool" for loss in losses):
                    declare(
                        custom_rule["degradationId"],
                        "custom tool",
                        path=f"$.input[{index}]",
                        related_paths=["$.tools"],
                        target="string_input_function_tool",
                        source="custom tool",
                        reason=_CUSTOM_TOOL_REASON,
                    )
                # Messages keeps the custom family for canonical cache placement.
                if dialect != MESSAGES:
                    item = {**item}
                    if item["type"] == "custom_tool_call":
                        custom_names.add(item["name"])
                        item["type"] = "function_call"
                        item["arguments"] = json.dumps(
                            {"input": item.pop("input")}, separators=(",", ":")
                        )
                    else:
                        item["type"] = "function_call_output"
            if drops_foreign:
                kinds = (
                    ["xai.reasoning"]
                    if xai_reasoning_origin(item)
                    else [state["type"] for state in item.get("providerState", [])]
                    if item["type"] == "reasoning"
                    else []
                )
                domain = group["operation"]["continuationDomainId"]
                own = NATIVE_REPLAY_STATE_TYPES.get(domain)
                replay = (
                    chat_reasoning_replay(item, encrypted_reasoning_requested(request))
                    if dialect == CHAT
                    else None
                )
                if replay is None and own is not None and any(kind not in own for kind in kinds):
                    declare(
                        "drop-foreign-reasoning-replay",
                        "foreign signed reasoning item",
                        path="$.input",
                        source="reasoning.signed-state",
                        target="provider_history_without_reasoning",
                        reason=(
                            "The item carries another provider's signed reasoning state, "
                            "which this target cannot read or replay."
                        ),
                    )
                    continue
            projected.append(item)
        request["input"] = projected
    _drop_foreign_tool_call_signatures(
        request, group, foreign_drop, drops_foreign, preserved, declare
    )
    if custom_names:
        request["_customToolNames"] = custom_names
    reasoning: Json = request.get("reasoning") or Json()
    bound = {
        parameter["parameterId"]
        for binding in group["operation"].get("effectiveBehaviorBindings", [])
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
    if (
        cross
        and "reasoning.encrypted_content" in (request.get("include") or [])
        and dialect != "openai.responses"
        and dialect != CHAT
        and dialect != MESSAGES
        and dialect != GOOGLE
    ):
        declare("drop-encrypted-reasoning-request", "encrypted reasoning request")
        request["include"] = [
            value for value in request["include"] if value != "reasoning.encrypted_content"
        ]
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


def _drop_foreign_tool_call_signatures(
    request: Json,
    group: Json,
    foreign_drop: Json | None,
    drops_foreign: bool,
    preserved: bool,
    declare: Callable[..., None],
) -> None:
    """Gemini signs the function call itself; another target keeps the call without it.

    A Group that may drop the signature but was not permitted to (strict, or a defaulted
    best effort under a permission-only drop) refuses naming the capability, rather than
    leaving its codec to refuse the path. A preserved native Messages body keeps its bytes.
    """
    own = NATIVE_REPLAY_STATE_TYPES.get(group["operation"]["continuationDomainId"])
    if foreign_drop is None or own is None or "google.thought_signature" in own or preserved:
        return
    signed = [
        (items, index)
        for field in ("input", "instructions")
        if is_array(items := request.get(field))
        for index, item in enumerate(items)
        if item["type"] == "function_call" and _first_state_type(item) == "google.thought_signature"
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
        target="provider_history_without_signature",
        reason=(
            "The tool call carries another provider's thought signature, which this target "
            "cannot read; the call and its output are kept."
        ),
    )


def prepare_chat_history(request: Json, group: Json) -> bool:
    """Apply the selected Chat projection and report whether it omitted an unsigned echo."""
    operation = group["operation"]
    if group["clientDialectId"] != CHAT or operation["providerDialectId"] == CHAT:
        return False
    ingress = request.get("extensions", {}).pop("tokedex.chat-public", {})
    if not ingress:
        return False
    echo = ingress.get("unsignedReasoningEcho") is True
    omit = "chat.unsigned-reasoning-echo" in group["projectionContract"].get(
        "requestInputOmissions", []
    )
    # Only a reasoning_content echo can be replayed; any other echo falls back to the omission.
    replay = operation["continuationDomainId"] == "xai.responses.conversation" and (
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
    if echo and is_array(request.get("input")):
        kept: list[Json] = []
        for item in request["input"]:
            if (
                item.get("extensions", {})
                .pop("tokedex.chat-public", {})
                .get("reasoningContentEcho")
            ):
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
