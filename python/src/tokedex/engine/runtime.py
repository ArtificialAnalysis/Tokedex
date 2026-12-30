"""In-process compiled serving, independent of HTTP hosts and persistence drivers."""

from __future__ import annotations

import asyncio
import copy
import hashlib
import inspect
import json
import math
import os
import re
import secrets
import time
from collections.abc import (
    AsyncGenerator,
    AsyncIterator,
    Awaitable,
    Callable,
    Generator,
    Iterator,
    Mapping,
    Sequence,
)
from contextlib import contextmanager
from dataclasses import dataclass, replace
from dataclasses import field as dataclass_field
from datetime import UTC, datetime
from functools import lru_cache
from typing import Any, Literal, TypeVar, cast
from urllib.parse import quote, urlsplit, urlunsplit

import httpx2

from tokedex.catalogue import (
    assert_seal,
    canonical_json,
    content_digest,
    deployment_operation,
    group_member_ids,
    group_slices,
    load_provider_facts,
    load_runtime,
    member_slice,
    read_runtime,
    runtime_assets,
)
from tokedex.catalogue.resolved_routers import load_installed_resolved_router_rows
from tokedex.codecs import bedrock_converse as converse_codec
from tokedex.codecs import cohere as cohere_codec
from tokedex.codecs.anthropic.thinking_origin import messages_origin, thinking_label
from tokedex.codecs.canonical import (
    CHAT,
    COHERE,
    CONVERSE,
    GOOGLE,
    MESSAGES,
    RESPONSES,
    NativeModelStream,
    NativeStream,
    anthropic_request_betas,
    chat_inlined_text_file,
    chat_wire_host,
    decode_invocation,
    decode_response,
    encode_request,
    items,
    refuse,
    reviewed_chat_implementation,
)
from tokedex.codecs.custom_tools import (
    CustomToolStreamProjection,
    custom_tool_names,
    restore_custom_calls,
)
from tokedex.codecs.hosted_search import (
    MESSAGES_SEARCH_TOOL,
    UNSUPPORTED_SEARCH,
    refuse_hosted_search,
)
from tokedex.codecs.input_sources import (
    file_references,
    inline_data_urls,
    input_requirements,
    provider_file_url_owner,
    source_parts,
)
from tokedex.codecs.public import (
    NativeMessagesControls,
    admit_messages_rewrite,
    admit_native_messages,
    messages_request,
    native_messages_betas,
    native_messages_body,
    native_messages_controls,
    native_messages_snapshot,
)
from tokedex.codecs.request_issues import encrypted_reasoning_requested, image_detail_paths
from tokedex.codecs.shared.answer_report import AnswerReport, answer_report, reports_answer
from tokedex.codecs.shared.errors import anthropic_stream_failure
from tokedex.codecs.shared.inert_fields import asked_messages_body
from tokedex.codecs.xai import normalized_xai_error_body
from tokedex.core._internal.json import is_array, is_json_object_text, is_object, object_value
from tokedex.core._internal.reported_failure import failed_without_answer, reported_failure
from tokedex.core._internal.runner_shared import BackoffAborted, admitted_error, default_sleep
from tokedex.core._internal.schema_failure import (
    SCHEMA_FAILURE,
    failed_report,
    has_call,
    is_schema_failure,
    reports_failure,
    schema_failure_error,
)
from tokedex.core._internal.sensitive import resolve_sensitive_values
from tokedex.core._internal.streams import closing_stream
from tokedex.core._ir_preservation import (
    issue_native_request_preservation_permit,
    revoke_native_request_preservation_permit,
)
from tokedex.core._response_state import materialize_replay
from tokedex.core.documents import prepare_document_parts, with_fetched_document_placeholders
from tokedex.core.errors import (
    AllRoutesFailedErrorData,
    NetworkError,
    NetworkErrorData,
    ProviderErrorData,
    RouterError,
    ServerError,
    is_credential_fault,
    materialize_router_error,
    not_found_target,
)
from tokedex.core.ir import (
    CanonicalResponse,
    CanonicalResponseRequest,
    CanonicalStreamEvent,
    ContinuationLeaseStore,
    FidelityDecision,
    FidelityDegradation,
    FidelityError,
    FidelityIssue,
    FidelityPolicy,
    ModelInvocationResult,
    ModelStreamEvent,
    SensitiveReference,
    SensitiveValueResolver,
    assert_native_request_preservation,
    assert_native_request_preservation_permit,
    continuation_lookup_references,
    create_in_memory_continuation_lease_store,
    native_request_preservation,
    native_request_preservation_capability,
    request_dict,
)
from tokedex.core.json_schema import accepts_closed_schema
from tokedex.core.provider import CancelToken, RequestContext
from tokedex.core.types import REASONING_EFFORTS
from tokedex.engine import aws_sigv4, aws_sts, snowflake_keypair
from tokedex.engine.accounts import AccountCache, DeploymentAccounts
from tokedex.engine.admission import FidelityAdmission, caller_admitted, requested_policy
from tokedex.engine.carried_history import HISTORY_AS_TEXT, codec_takes_cache_marks
from tokedex.engine.credentials import CredentialLookup as CredentialLookup
from tokedex.engine.credentials import CredentialSource
from tokedex.engine.custom import (
    HOSTED_CUSTOM_PROTOCOLS,
    SERVER_CUSTOM_PROTOCOLS,
    CustomProtocol,
    admit_custom_request,
    hosted_price_blend,
)
from tokedex.engine.custom import CustomModel as CustomModel
from tokedex.engine.endpoint import resolve_endpoint
from tokedex.engine.errors import (
    GatewayError,
    ResponseContinuationBoundsError,
    ResponseContinuationInputTooLargeError,
)
from tokedex.engine.fidelity import (
    CALLS_WITHOUT_SIGNATURE,
    NATIVE_REPLAY_STATE_TYPES,
    admit_losses,
    chat_member_keeps_echo,
    gate_carried_reasoning,
    holds_provider_state,
    prepare_chat_history,
    project_request,
    sent_keyed_replay_state,
    translates_search,
)
from tokedex.engine.file_affinity import bind_file_references, refuse_file_route
from tokedex.engine.follow_up import (
    MAX_NATIVE_CALLS_PER_REQUEST,
    RetryFailure,
    follow_up_retry_wait,
    is_follow_up_turn,
)
from tokedex.engine.native_fallback import (
    NativeFallback,
    authority_targets,
    same_account,
)
from tokedex.engine.native_fallback import (
    account_digest as native_account_digest,
)
from tokedex.engine.oauth import OAuthTokens, checked_profile
from tokedex.engine.provider_pin import (
    PROVIDER_ORDER_HEADER,
    PROVIDER_PIN_HEADER,
    ProviderPinError,
    Served,
    call_provider_pin,
    not_served,
    order_by_providers,
    router_provider_order,
)
from tokedex.engine.reasoning_admission import prepare_reasoning, report_reasoning
from tokedex.engine.request_admission import (
    admit_provider_state,
    admit_replay_capabilities,
    native_admission_issues,
    omit_unsupported_seed,
    pin_forced_choice_effort,
    pin_tools_effort,
    required_input_capabilities,
    required_tool_capabilities,
)
from tokedex.engine.response_projection import ResponseProjection
from tokedex.engine.schema_failure import CompletedCallHold, RefusedTurn, holds_completed_calls
from tokedex.engine.search_replay import check_search_origin, raw_signed_search, search_ids
from tokedex.engine.snowflake_hosts import AUTH_PROFILE as SNOWFLAKE_AUTH_PROFILE
from tokedex.engine.snowflake_hosts import AUTH_PROFILE_ID as SNOWFLAKE_AUTH_PROFILE_ID
from tokedex.engine.snowflake_hosts import ROW as SNOWFLAKE_ROW
from tokedex.engine.snowflake_hosts import assert_snowflake_bindings
from tokedex.engine.state import (
    ReservableResponseContinuationStore,
    ResponseReservation,
    StoredContinuation,
    bounded_response_record_bytes,
    create_in_memory_response_continuation_store,
    exceeds_response_record,
)
from tokedex.engine.stop_emulation import (
    emulates_stop_sequences,
    stop_sequences,
    stopped_model_stream,
    stopped_response,
    stopped_result,
    stopped_stream,
)
from tokedex.engine.strategy import (
    Placement,
    permitted_providers,
    provider_confined,
    request_basis,
    select,
    task_metric,
)
from tokedex.engine.strategy import rank as rank_strategy
from tokedex.engine.token_count import estimate_input_tokens, prefer_context_fits
from tokedex.engine.tool_admission import admit_namespaced_responses_tools
from tokedex.engine.tool_custody import ToolCustody, comparable_history
from tokedex.engine.tool_custody import has_handles as has_public_tool_handles
from tokedex.engine.tool_custody import restore as restore_tool_custody
from tokedex.engine.tool_custody import supports as supports_tool_custody
from tokedex.engine.tool_namespace import flatten_tool_namespaces
from tokedex.engine.vertex_hosts import assert_vertex_bindings, mixes_continuation_domains
from tokedex.engine.workload_identity import (
    AwsWorkloadIdentityProfile,
    IdentitySource,
    WorkloadIdentityMinter,
    principal_set,
    workload_identity_of,
    workload_identity_use,
)
from tokedex.engine.workload_identity import authorize as workload_identity_authorize
from tokedex.providers import bedrock_converse as converse_host
from tokedex.providers.canonical import (
    NativeDecoder,
    http_error,
    invalid_response,
    project_response_include,
    read_response,
    request_secrets,
    scope_prompt_cache,
    scrubbed_invocation,
    scrubbed_response,
    send_json,
    stream_events,
)
from tokedex.providers.cohere import compiled as cohere_host
from tokedex.providers.error_body import bounded_failure
from tokedex.providers.request_analysis import (
    RequestAnalysis,
    protocol_profile_id,
    refused_beta_issues,
)

Json = dict[str, Any]
LifecycleObserver = Callable[[Json], Any]


_RouteKey = tuple[str, ...]


def _hides_failed_response(group: Json) -> bool:
    """Whether the client's API has no failed response of its own, so a provider's failed
    response is raised as the provider's failure. Responses returns one as it is, and Gemini
    ends the candidate with its finish reason."""
    return group["clientDialectId"] in {CHAT, MESSAGES}


def _stream_failure(event: Json, deployment: Json, group: Json) -> RouterError | None:
    """The failure a stream event reports, classified as the member's dialect documents it."""
    if event["type"] == "error":
        error = object_value(event.get("error"))
    elif event["type"] == "response.failed" and _hides_failed_response(group):
        error = object_value(event["response"].get("error"))
    else:
        return None
    return reported_failure(
        deployment["providerId"],
        deployment["upstreamModelId"],
        error,
        anthropic_stream_failure(error.get("code"))
        if member_slice(group, deployment)["providerDialectId"] == MESSAGES
        else None,
    )


def _has_container(value: Any) -> bool:
    return isinstance(value, str) or (
        is_object(value)
        and (
            any(value.get(key) is not None for key in ("id", "containerId", "container_id"))
            or any(is_array(ids) and ids for ids in (value.get("fileIds"), value.get("file_ids")))
            or any(
                skill.get("skill_id") is not None or skill.get("skillId") is not None
                for skill in _entries(value.get("skills"))
            )
        )
    )


def _entries(value: Any) -> list[Json]:
    return [entry for entry in value if is_object(entry)] if is_array(value) else []


def _tools_reference_resource(tools: Any) -> bool:
    for tool in _entries(tools):
        config = tool.get("config")
        config = config if is_object(config) else {}
        match tool.get("type"):
            case "code_interpreter":
                if _has_container(tool.get("container")):
                    return True
            case "image_generation":
                extension = (tool.get("extensions") or Json()).get("openai.responses") or Json()
                masks = (
                    tool.get("inputImageMask"),
                    tool.get("input_image_mask"),
                    extension.get("input_image_mask"),
                )
                if any(is_object(mask) and _has_file_id(mask) for mask in masks):
                    return True
            case "file_search":
                if (
                    tool.get("vectorStoreIds") is not None
                    or tool.get("vector_store_ids") is not None
                ):
                    return True
            case "shell" | "function_shell":
                if _has_container(tool.get("environment")) or _has_container(
                    config.get("environment")
                ):
                    return True
            case "namespace" | "tool_search" | "deferred":
                if _tools_reference_resource(tool.get("tools")) or _tools_reference_resource(
                    config.get("tools")
                ):
                    return True
            case _:
                pass
    return False


def _has_file_id(value: Json) -> bool:
    return value.get("fileId") is not None or value.get("file_id") is not None


def _item_references_resource(item: Json) -> bool:
    match item.get("type"):
        case "item_reference" | "code_interpreter_call":
            return True
        case "shell_call":
            return _has_container(item.get("environment"))
        case "file_search_call":
            return any(_has_file_id(result) for result in _entries(item.get("results")))
        case "additional_tools" | "tool_search_output":
            return _tools_reference_resource(item.get("tools"))
        case "message":
            return any(
                _has_file_id(annotation)
                for part in _entries(item.get("content"))
                if part.get("type") == "output_text"
                for annotation in _entries(part.get("annotations"))
            )
        case _:
            return False


def _references_resource(request: Json) -> bool:
    options = request.get("providerOptions") or Json()
    other = options.get("other") or Json()
    extensions = request.get("extensions") or Json()
    if (
        file_references(request)
        or _has_container((options.get("anthropic") or Json()).get("container"))
        or _has_container((other.get("anthropic") or Json()).get("container"))
        or _has_container((extensions.get("anthropic.messages") or Json()).get("container"))
        or (options.get("google") or Json()).get("cachedContent") is not None
        or (other.get("google") or Json()).get("cachedContent") is not None
        or (extensions.get("google.gemini") or Json()).get("cachedContent") is not None
    ):
        return True
    extension = extensions.get("openai.responses")
    return any(
        any(
            root.get(key) is not None
            for key in (
                "previousResponseId",
                "previous_response_id",
                "conversation",
                "prompt",
                "batch",
                "batchId",
                "batch_id",
            )
        )
        or any(
            _item_references_resource(item)
            for field in ("input", "instructions")
            for item in _entries(root.get(field))
        )
        or _tools_reference_resource(root.get("tools"))
        for root in (request, extension)
        if is_object(root)
    )


def _private_model(model: str) -> bool:
    return (
        model.startswith(("ft:", "ft-", "tunedModels/", "arn:"))
        or ":ft-" in model
        or ".ft-" in model
        or ":peft:" in model
        or (model.startswith("accounts/") and not model.startswith("accounts/fireworks/models/"))
    )


def _can_fail_over_404(data: ProviderErrorData, request: Json, deployment: Json | None) -> bool:
    if not data.model or _private_model(data.model) or _private_model(request.get("model", "")):
        return False
    custom_server = deployment is not None and _server_custom(deployment)
    return _matches_missing_model(data, request, allow_unspecified=not custom_server)


def _matches_missing_model(
    data: ProviderErrorData, request: Json, *, allow_unspecified: bool = False
) -> bool:
    if (
        data.status_code != 404
        or data.credential_fault
        or data.invalid_response
        or not data.model
        or _references_resource(request)
    ):
        return False
    upstream = data.upstream
    if not upstream or (upstream.get("truncated") and not upstream.get("notFound")):
        return False
    target = upstream.get("notFound") or not_found_target(upstream["body"], data.model)
    return target == "model" or (allow_unspecified and target == "unspecified")


def _observed_event(event: CanonicalStreamEvent, decision: FidelityDecision) -> Json:
    return {
        "responseIndex": 0,
        "inputIndex": 0,
        "candidateIndex": 0,
        "event": event.model_dump(by_alias=True, exclude_unset=True),
        "fidelity": decision.model_dump(by_alias=True, exclude_unset=True),
    }


def _route_key(group: Json) -> _RouteKey:
    return group.get("_routePath", (group["groupId"],))


@dataclass
class _RouteAttempts:
    """A request's attempt budgets, which count visits, and its native calls."""

    used: int = 0
    by_group: dict[_RouteKey, int] = dataclass_field(default_factory=dict[_RouteKey, int])
    by_candidate: dict[str, int] = dataclass_field(default_factory=dict[str, int])
    failures: dict[_RouteKey, str] = dataclass_field(default_factory=dict[_RouteKey, str])
    last_failure: _RouteKey | None = None
    # The member whose refusal of another continuation domain's signed state was a route's
    # last failure, in a Group whose members span domains.
    signer_refusals: dict[_RouteKey, str] = dataclass_field(default_factory=dict[_RouteKey, str])
    # Every native call, in-place retries included, against the absolute cap.
    native_calls: int = 0
    # The next native call repeats the visit's deployment: it is not charged as a visit.
    retrying: bool = False
    # Set by the candidate walk before a retry; the consumer waits this long first.
    pending_wait_ms: float | None = None
    # The last native call's failure, and whether it may be retried in place at all.
    last_error: Exception | None = None
    retry_in_place: bool = True
    # The number, from zero, of the visit's native call the pending wait comes before.
    pending_attempt: int = 0
    # Each dispatched attempt's failure, its route and the model it was for, oldest first.
    dispatched_failures: list[tuple[_RouteKey, str, Exception]] = dataclass_field(
        default_factory=list[tuple[_RouteKey, str, Exception]]
    )
    # The failure classes that move a walk on to the next model.
    fallback_classes: set[str] = dataclass_field(default_factory=set[str])
    # The walk tried every candidate and the last failure would have moved it on.
    walk_exhausted: bool = False

    def begin(self, path: _RouteKey) -> None:
        self.native_calls += 1
        if self.retrying:
            self.retrying = False
            return
        self.used += 1
        self.by_group[path] = self.by_group.get(path, 0) + 1
        self.by_candidate[path[0]] = self.by_candidate.get(path[0], 0) + 1

    def permits(self, group: Json, candidate_limit: int) -> bool:
        path = _route_key(group)
        routing = group["routing"]
        failure = self.failures.get(path)
        return (
            self.by_candidate.get(path[0], 0) < candidate_limit
            and self.by_group.get(path, 0) < routing["maxTotalNativeAttempts"]
            and (
                failure is None
                # Another domain's member may be the host that signed the refused state.
                or path in self.signer_refusals
                or failure in routing.get("withinGroupRetryableFailureClasses", [])
            )
        )


_DECISION_IDENTITY = ("degradationId", "clientDialectId", "reportCarrierId")


def _decision_key(decision: Json) -> tuple[str, ...]:
    return tuple(decision[key] for key in _DECISION_IDENTITY)


def _ceiling_admits(ceiling: Json, decision: Json) -> bool:
    return decision["degradationId"] in ceiling["allowedDegradationIds"] and any(
        all(carrier[key] == decision[key] for key in ("clientDialectId", "reportCarrierId"))
        for carrier in ceiling["reportCarriers"]
    )


def _narrowed_admission(admission: Json, ceiling: Json) -> Json:
    """One member's admission under a projection's fidelity ceiling, as the compiler narrows it."""
    modes = [mode for mode in admission["requestModes"] if mode in ceiling["allowedRequestModes"]]
    decisions = (
        [
            decision
            for decision in admission["degradationDecisions"]
            if _ceiling_admits(ceiling, decision)
        ]
        if "best_effort" in modes
        else []
    )
    if "best_effort" in modes and not decisions:
        return {"defaultMode": "strict", "requestModes": ["strict"], "degradationDecisions": []}
    default = "best_effort" if "best_effort" in modes else "strict"
    return {"defaultMode": default, "requestModes": modes, "degradationDecisions": decisions}


def _merge_member_decisions(decisions: list[Json]) -> list[Json]:
    """Members' decisions merged at their (degradation, dialect, carrier) identity.

    Members agreeing on everything but default eligibility merge to the default-eligible
    decision when any of them is; any other disagreement is refused. Sorted, so member order
    never changes the result.
    """
    merged: dict[tuple[str, ...], Json] = {}
    for decision in decisions:
        key = _decision_key(decision)
        existing = merged.get(key)
        if existing is None:
            merged[key] = decision
            continue
        if {k: v for k, v in existing.items() if k != "defaultEligible"} != {
            k: v for k, v in decision.items() if k != "defaultEligible"
        }:
            raise ValueError(
                f"Deployment Group members disagree on degradation {decision['degradationId']}"
                f" for {decision['clientDialectId']}"
            )
        if decision.get("defaultEligible") is not False:
            merged[key] = decision
    return [merged[key] for key in sorted(merged)]


def _same_rule(left: Json, right: Json) -> bool:
    return {k: v for k, v in left.items() if k != "defaultEligible"} == {
        k: v for k, v in right.items() if k != "defaultEligible"
    }


# Classified Chat controls and the request feature each one governs.
_CHAT_CONTROL_SEMANTIC_FEATURES = {
    "tools.named-function-choice": "operational.named-tool-choice",
    "tools.required-choice": "operational.required-tool-choice",
    "tools.parallel-calls-disabled": "operational.parallel-tool-calls-false",
    "output.json-object": "operational.json-object-format",
    "output.json-schema": "operational.json-schema-format",
}


def _exact_control_features(bindings: list[Json], contracts: Json, domains: Json) -> frozenset[str]:
    """The request features a Group promises to honour exactly: a classified Chat control bound
    to the EXACT domain alone. A member that honours one only lossily is left out for it."""
    features: set[str] = set()
    for binding in bindings:
        contract = contracts.get(binding["behaviorContractId"])
        feature = (
            _CHAT_CONTROL_SEMANTIC_FEATURES.get(contract["capabilityId"]) if contract else None
        )
        parameters = binding.get("parameterBindings", [])
        domain: Json | None = (
            (domains.get(parameters[0]["parameterDomainId"]) or Json()).get("domain")
            if len(parameters) == 1
            else None
        )
        if (
            feature is not None
            and domain is not None
            and domain.get("kind") == "enum"
            and domain.get("values") == ["EXACT"]
        ):
            features.add(feature)
    return frozenset(features)


def _requested_chat_controls(request: Json) -> dict[str, tuple[str, str]]:
    """The classified Chat controls a request exercises: capability to (feature, path)."""
    choice = request.get("toolChoice")
    text: Json = request.get("text") or Json()
    output: Any = (text.get("format") or Json()).get("type")
    requested: dict[str, bool] = {
        "tools.named-function-choice": is_object(choice) and choice.get("type") == "function",
        "tools.required-choice": choice == "required",
        "tools.parallel-calls-disabled": request.get("parallelToolCalls") is False
        and bool(request.get("tools")),
        "output.json-object": output == "json_object",
        "output.json-schema": output == "json_schema",
    }
    paths = {
        "tools.named-function-choice": "$.toolChoice",
        "tools.required-choice": "$.toolChoice",
        "tools.parallel-calls-disabled": "$.parallelToolCalls",
        "output.json-object": "$.text.format.type",
        "output.json-schema": "$.text.format.type",
    }
    return {
        capability: (_CHAT_CONTROL_SEMANTIC_FEATURES[capability], paths[capability])
        for capability, used in requested.items()
        if used
    }


# Each classified control's reported loss when a target forwards it without honouring it.
_CONTROL_REPORT_CODES = {
    "tools.named-function-choice": "provider.degradation.tools.named_choice_unhonoured",
    "tools.required-choice": "provider.degradation.tools.required_choice_unhonoured",
    "tools.parallel-calls-disabled": "provider.degradation.tools.parallel_false_unhonoured",
    "output.json-object": "provider.degradation.output.json_object_unhonoured",
    "output.json-schema": "provider.degradation.output.json_schema_unhonoured",
}
_CONTROL_REFUSAL_CODES = frozenset(_CONTROL_REPORT_CODES.values())
_SIGNED_REPLAY_CAPABILITIES = frozenset(
    {
        "reasoning.signed-state",
        "reasoning.redacted-state",
        "continuation.signed-tool-state",
    }
)
_RESPONSES_CONTROL_CONTRACTS = frozenset(
    "responses." + capability for capability in _CHAT_CONTROL_SEMANTIC_FEATURES
)


def _holds_classified_controls(operation: Json) -> bool:
    """Whether a route holds callers' classified controls to its reviewed bindings: every Chat
    Completions route, and a Responses route that binds one of them."""
    dialect = operation["providerDialectId"]
    return dialect == CHAT or (
        dialect == RESPONSES
        and any(
            binding["behaviorContractId"] in _RESPONSES_CONTROL_CONTRACTS
            for binding in operation.get("effectiveBehaviorBindings", [])
        )
    )


def _held_classified_controls(deployment: Json) -> frozenset[str]:
    if _holds_classified_controls(deployment["operation"]):
        return frozenset(_CHAT_CONTROL_SEMANTIC_FEATURES)
    return frozenset() if deployment.get("_custom") else frozenset({"output.json-schema"})


_SCHEMA_PATHS = {
    MESSAGES: "$.output_config.format.schema",
    GOOGLE: "$.generationConfig.responseJsonSchema",
}


def _fits_strict_mode(
    schema: Json, fields: Literal["required", "optional"], operation: Json
) -> bool:
    return accepts_closed_schema(
        schema,
        fields,
        responses=operation["providerDialectId"] == RESPONSES,
        refuses=operation.get("strictSchemaRefuses", ()),
    )


def _schema_delivery(
    request: Json, client: str, operation: Json, *, exact: bool
) -> Literal["unchanged", "strict", "loss"]:
    """Messages and GenerateContent imply enforcement. Use the member's own wire proof."""
    text: Json = request.get("text") or {}
    fmt: Json = text.get("format") or {}
    if (
        fmt.get("type") != "json_schema"
        or "strict" in fmt
        or client not in _SCHEMA_PATHS
        or operation["providerDialectId"] not in (CHAT, RESPONSES)
    ):
        return "unchanged"
    schema: Json = fmt["schema"]
    if _fits_strict_mode(schema, "required", operation):
        return "strict"
    optional = operation.get("optionalSchemaProperties")
    if exact and optional is not None and _fits_strict_mode(schema, "optional", operation):
        if optional == "with-strict":
            return "strict"
        if optional == "without-strict":
            return "unchanged"
    return "loss"


def _refused_controls(error: FidelityError) -> list[str]:
    """The paths of the classified controls a member refused, when the refusal is theirs alone.

    Admission refuses those controls before the rest of the request, so a refusal naming only
    them has not yet judged the rest.
    """
    if (
        error.phase != "request"
        or not error.issues
        or any(issue.code not in _CONTROL_REFUSAL_CODES for issue in error.issues)
    ):
        return []
    return list(dict.fromkeys(issue.path for issue in error.issues))


def _without_controls(request: Json, paths: Sequence[str]) -> Json:
    """The request without the classified controls at ``paths``, for admission to judge the rest."""
    rest: Json = {**request}
    if "$.parallelToolCalls" in paths:
        rest.pop("parallelToolCalls", None)
    if "$.toolChoice" in paths:
        rest.pop("toolChoice", None)
    text = rest.get("text")
    if is_object(text) and any(
        path in paths for path in ("$.text.format.type", *_SCHEMA_PATHS.values())
    ):
        rest["text"] = {key: value for key, value in text.items() if key != "format"}
    return rest


def _admission_refusal(error: Exception) -> bool:
    """Whether admission refused the request as sent, rather than failing for another reason."""
    return isinstance(error, FidelityError) or (
        isinstance(error, GatewayError) and error.kind in {"BadRequest", "UnsupportedRequest"}
    )


def _also_refused(error: FidelityError, rest: Exception, paths: Sequence[str]) -> FidelityError:
    """One refusal naming every setting: the refused controls, then what the rest of the
    request met once they were left out, apart from what leaving them out changed."""
    issues = [
        *error.issues,
        *(
            [issue for issue in rest.issues if issue.path not in paths]
            if isinstance(rest, FidelityError)
            else []
        ),
    ]
    combined = FidelityError(issues, "request")
    if not isinstance(rest, FidelityError):
        combined.args = (f"{combined}; {rest}",)
    return combined


def _control_shortfalls(
    capability: str, ceiling: list[Json], member: list[Json], contracts: Json, domains: Json
) -> list[str]:
    """Why a member's binding of a classified control, paired with the Group's, cannot promise
    EXACT honouring: "missing" or "domain-mismatch", none when it can."""
    allowed = [
        binding
        for binding in ceiling
        if (contracts.get(binding["behaviorContractId"]) or Json()).get("capabilityId")
        == capability
    ]
    selected: list[list[Json]] = []
    for binding in member:
        restriction = next(
            (
                entry
                for entry in allowed
                if entry["behaviorContractId"] == binding["behaviorContractId"]
            ),
            None,
        )
        if restriction is None:
            continue
        shared = {entry["parameterId"] for entry in binding.get("parameterBindings", [])} & {
            entry["parameterId"] for entry in restriction.get("parameterBindings", [])
        }
        selected.append(
            [
                parameter
                for parameter in [
                    *binding.get("parameterBindings", []),
                    *restriction.get("parameterBindings", []),
                ]
                if parameter["parameterId"] in shared
            ]
        )
    if not selected:
        return ["missing"]
    honoring = [
        parameters
        for parameters in selected
        if any(parameter["parameterId"] == "control.honoring" for parameter in parameters)
    ]
    shortfalls = [] if honoring else ["missing"]
    for parameters in honoring or selected:
        for parameter in parameters:
            row: Json | None = domains.get(parameter["parameterDomainId"])
            if (
                row is None
                or row.get("parameterId", parameter["parameterId"]) != (parameter["parameterId"])
            ):
                raise ValueError("Invalid classified control authority")
            domain: Json = row.get("domain") or Json()
            if parameter["parameterId"] == "control.honoring" and not (
                domain.get("kind") == "enum" and "EXACT" in domain.get("values", [])
            ):
                shortfalls.append("domain-mismatch")
    return list(dict.fromkeys(shortfalls))


def _admits_default_summary(operation: Json, summary: str, domains: Json) -> bool:
    """Whether a member's own Responses summary binding admits its Group's default summary."""
    for binding in operation.get("effectiveBehaviorBindings", []):
        if binding["behaviorContractId"] != "behavior.openai.responses.reasoning-summary.v1":
            continue
        for parameter in binding.get("parameterBindings", []):
            domain: Json = (domains.get(parameter["parameterDomainId"]) or Json()).get(
                "domain"
            ) or Json()
            if (
                parameter.get("parameterId") == "reasoning.summary"
                and domain.get("kind") == "enum"
                and summary in domain.get("values", [])
            ):
                return True
    return False


def _without_exact(decisions: list[Json], exact: frozenset[str]) -> list[Json]:
    return [
        decision
        for decision in decisions
        if decision.get("when", {}).get("semanticFeatureId", "") not in exact
    ]


def _group_operation_fidelity(
    members: list[Json], projection: Json, exact: frozenset[str] = frozenset()
) -> tuple[Json, list[Json] | None]:
    """A Group admits what any member admits within its projection: each member is narrowed to
    the ceiling, then the union is taken. It defaults to best effort when some member does.
    A member's loss of a control the Group binds EXACT (`exact`) is left out first."""
    ceiling = projection["fidelityCeiling"]
    narrowed = [
        _narrowed_admission(
            {
                **member["fidelityAdmission"],
                "degradationDecisions": _without_exact(
                    member["fidelityAdmission"]["degradationDecisions"], exact
                ),
            },
            ceiling,
        )
        for member in members
    ]
    modes = [
        mode
        for mode in ("strict", "best_effort")
        if any(mode in admission["requestModes"] for admission in narrowed)
    ]
    default = (
        "best_effort"
        if any(admission["defaultMode"] == "best_effort" for admission in narrowed)
        else "strict"
    )
    decisions = _merge_member_decisions(
        [decision for admission in narrowed for decision in admission["degradationDecisions"]]
    )
    approvals = _merge_member_decisions(
        [
            decision
            for member in members
            for decision in _without_exact(member.get("reviewedDegradationApprovals", []), exact)
            if decision["clientDialectId"] == projection["clientDialectId"]
            and _ceiling_admits(ceiling, decision)
        ]
    )
    return {
        "defaultMode": default,
        "requestModes": modes,
        "degradationDecisions": decisions,
    }, approvals or None


# The projection the gateway binds for each client API a provider-hosted model answers on.
_HOSTED_PROJECTIONS: dict[str, tuple[str, str]] = {
    CHAT: ("gateway.openai-chat.v5", "5.0.0"),
    RESPONSES: ("gateway.openai-responses.v2", "2.0.0"),
    MESSAGES: ("gateway.anthropic-messages.v4", "4.0.0"),
    GOOGLE: ("gateway.google-generate-content.v3", "3.0.0"),
}
_HOSTED_GROUP_SUFFIX = {
    CHAT: "chat",
    RESPONSES: "responses",
    MESSAGES: "messages",
    GOOGLE: "generate-content",
}
_GOOGLE_TOOL_PROOF = {
    "behaviorContractId": "behavior.google.generate-content.opaque-signed-tool-continuation.v1",
    "parameterBindings": [
        {
            "parameterId": "continuation.signed-state-kind",
            "parameterDomainId": "domain.google.signed-tool-state.v1",
        }
    ],
}
_PASSTHROUGH_ID_MAX_LENGTH = 512
_PASSTHROUGH_PROTOCOLS = (CHAT, RESPONSES, MESSAGES)
_PASSTHROUGH_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f]")
_PASSTHROUGH_FALLBACK = {
    "provider-unavailable",
    "rate-limited",
    "timeout",
    "transport-error",
    "context-length-exceeded",
}


def _operator_route(model_group: Json) -> bool:
    # Built-in routers also select per dialect, but their reviewed strategy ranks the members.
    return (
        model_group.get("candidateCoverage") == "per-dialect"
        and model_group.get("strategySource") == "operator"
    )


def _public_model_claims(authority: Json) -> frozenset[str]:
    return frozenset(
        row["publicModelId"]
        for kind in ("deploymentGroups", "modelGroups")
        for row in authority.get(kind, [])
    )


def _provider_model_ids(deployments: list[Json]) -> dict[tuple[str, str], str]:
    names: dict[tuple[str, str], str] = {}
    for deployment in deployments:
        for name in (deployment["upstreamModelId"], deployment.get("wireModelId")):
            if name is not None:
                names.setdefault((deployment["providerId"], name), deployment["modelId"])
    return names


@lru_cache(maxsize=1)
def _installed_model_claims() -> tuple[frozenset[str], dict[tuple[str, str], str]]:
    authority = load_runtime()["compiled"]
    return _public_model_claims(authority), _provider_model_ids(authority["deployments"])


_NATIVE_REASONING_PARAMETERS = {
    CHAT: {"reasoning.effort"},
    RESPONSES: {"reasoning.effort", "reasoning.summary", "reasoning.context"},
    MESSAGES: {"reasoning.effort", "reasoning.mode", "reasoning.thinking-budget-tokens"},
    GOOGLE: {"reasoning.thinking-budget-tokens", "reasoning.include-thoughts"},
}

_SERVER_REASONING_CONTRACTS = {
    CHAT: {"behavior.openai.chat-completions.reasoning.v1"},
    RESPONSES: {
        "behavior.openai.responses.reasoning.v1",
        "behavior.openai.responses.reasoning-summary.v1",
        "behavior.openai.responses.reasoning-context.v1",
    },
    MESSAGES: {
        "behavior.anthropic.messages.reasoning.v1",
        "behavior.anthropic.messages.adaptive-reasoning.v1",
    },
}


def _reasoning_parameters(binding: Json, domains: dict[str, Json]) -> dict[str, Json]:
    return {
        parameter["parameterId"]: domains[parameter["parameterDomainId"]]["domain"]
        for parameter in binding["parameterBindings"]
    }


def _narrow_reasoning_domain(
    parameter: str, ceiling: Json, projection: Json, *, messages: bool
) -> Json | None:
    if ceiling["kind"] == projection["kind"] == "enum":
        values = [value for value in ceiling["values"] if value in projection["values"]]
        if parameter == "reasoning.effort":
            values = [
                effort
                for effort in REASONING_EFFORTS
                if effort in values and (effort != "minimal" or not messages)
            ]
        return {"kind": "enum", "values": values} if values else None
    if ceiling["kind"] != "integer-range" or projection["kind"] != "integer-range":
        return None
    if ceiling == projection:
        return ceiling
    if ceiling["step"] != projection["step"] or ceiling["step"] != 1:
        return None
    minimum = max(ceiling["minimum"], projection["minimum"])
    maximum = min(ceiling["maximum"], projection["maximum"])
    if minimum > maximum:
        return None
    return {"kind": "integer-range", "minimum": minimum, "maximum": maximum, "step": 1}


def _provider_hosted_degradations(template: Json, siblings: list[tuple[Json, Json]]) -> list[Json]:
    """The losses a provider-hosted model may take when a client calls it on another API: those
    every reviewed model on its provider's API is approved for. The catalogue approves losses
    model by model, so one approved for only some of the provider's models is never taken for
    a model nobody reviewed."""
    decisions_of = [
        operation["fidelityAdmission"]["degradationDecisions"] for _, operation in siblings
    ]
    offered = {
        _decision_key(decision): decision
        for decision in [
            *template["fidelityAdmission"]["degradationDecisions"],
            *(d for decisions in decisions_of for d in decisions if _explicit_custom_tool(d)),
        ]
        # Custom models receive adaptive thinking and manual budgets unchanged.
        if decision["degradationId"]
        not in (
            "approximate-adaptive-thinking-manual-budget",
            "forward-unhonoured-thinking-budget",
        )
    }
    shared = [
        decision
        for decision in offered.values()
        if all(
            any(
                _decision_key(candidate) == _decision_key(decision)
                or (
                    _explicit_custom_tool(decision)
                    and candidate.get("defaultEligible") is not False
                    and _same_loss(candidate, decision)
                )
                for candidate in decisions
            )
            for decisions in decisions_of
        )
    ]
    # A reviewed model can hold a custom tool back to explicit best effort; a model the operator
    # chose takes it unless the caller asks for strict.
    return [
        {
            field: copy.deepcopy(value)
            for field, value in decision.items()
            if field != "defaultEligible" or not _explicit_custom_tool(decision)
        }
        for decision in shared
        if not _explicit_custom_tool(decision)
        or not any(
            other.get("defaultEligible") is not False and _same_loss(other, decision)
            for other in shared
        )
    ]


def _explicit_custom_tool(decision: Json) -> bool:
    """A reviewed model approving a custom tool's string function by default also approves it
    on explicit request."""
    return (
        decision.get("defaultEligible") is False
        and decision["when"].get("semanticFeatureId") == "operational.custom-tool"
    )


def _same_loss(left: Json, right: Json) -> bool:
    return all(
        left[field] == right[field] for field in ("clientDialectId", "reportCarrierId", "action")
    ) and all(
        left["when"].get(field) == right["when"].get(field)
        for field in ("semanticFeatureId", "canonicalPath")
    )


def _provider_hosted_admission(shared: list[Json]) -> Json:
    """A provider-hosted deployment's admission: best effort within the shared losses, or
    strict on every API when there are none."""
    if not shared:
        return {
            "fidelityAdmission": {
                "defaultMode": "strict",
                "requestModes": ["strict"],
                "degradationDecisions": [],
            }
        }
    return {
        "fidelityAdmission": {
            "defaultMode": "best_effort",
            "requestModes": ["strict", "best_effort"],
            "degradationDecisions": sorted(shared, key=lambda decision: decision["degradationId"]),
        },
        "reviewedDegradationApprovals": sorted(shared, key=_decision_key),
    }


def _hosted_replay_requires_lease(
    request: Json, targets: list[Json], keyless_domains: list[str]
) -> bool:
    """Whether a tool result with no lease on record is refused for what its history holds.

    Whether a provider takes the state a client held under another key is unproven, so it is
    refused when more than one key among the hosted ``targets`` would be sent it.
    """
    history = [*items(request)]
    instructions = request.get("instructions")
    if isinstance(instructions, list):
        history.extend(cast(list[Json], instructions))
    if has_public_tool_handles(history) or any(
        item["type"] == "item_reference" for item in history
    ):
        return True
    include_requested = encrypted_reasoning_requested(request)
    return any(
        holds_provider_state(item)
        and len(
            {
                target["credentialResolverRef"]["reference"]
                for target in targets
                if sent_keyed_replay_state(
                    target["_replayWire"], item, include_requested, keyless_domains
                )
            }
        )
        > 1
        for item in history
    )


# The raw fields that set how a model reasons. Any other raw field beside `reasoning` is its
# codec's to send or refuse.
_RAW_REASONING_CONTROLS = frozenset({"effort", "mode", "summary", "context", "budget_tokens"})


def _sets_reasoning(raw: Json) -> bool:
    return any(not _RAW_REASONING_CONTROLS.isdisjoint(object_value(bag)) for bag in raw.values())


def _server_custom(deployment: Json) -> bool:
    """A custom model on its own server URL: one API, strict, with no reviewed projection."""
    return bool(deployment.get("_custom")) and not deployment.get("_providerHosted")


def _scoped_group(group: Json, deployment: Json) -> Json:
    """The Group as one member serves it: its decisions are that member's own, narrowed to the
    projection's ceiling, so a member never serves a degradation another member approved."""
    operation = deployment["operation"]
    if _server_custom(deployment) or "requestModes" not in operation.get("fidelityAdmission", {}):
        return group
    own = _narrowed_admission(
        operation["fidelityAdmission"], group["projectionContract"]["fidelityCeiling"]
    )
    wire = member_slice(group, deployment)
    return {**group, "operations": [{**wire, "fidelityAdmission": own}]}


class _UnstableDegradationReport(Exception):
    """A candidate would lose something the request's first admitted attempt did not."""


# Hints one API carries and another has no field for: losing one never keeps a fallback away.
_HINT_LOSSES = frozenset(
    {
        "cache_control_omitted",
        "context_management_noop",
        "conversation_detail_omitted",
        "image_detail_omitted",
        "message_name_omitted",
        "metadata_omitted",
        "prompt_cache_hint_omitted",
        "prompt_cache_options_omitted",
        "public_beta_omitted",
        "reasoning_control_omitted",
        "reasoning_display_noop",
        "unknown_field_omitted",
        "reasoning_display_omitted",
        "request_metadata_omitted",
        "tool_deferral_omitted",
    }
)


# How part of a conversation reaches a member that has no place for it: an earlier search or tool
# call as text, a later instruction in the user's turn. The words still arrive, so that never keeps
# a fallback away. At ``$.tools`` the same codes are about a tool this turn asks for. Reasoning
# isn't here: while a member that can read it is only busy, the turn waits for that member.
_CONVERSATION_LOSSES = frozenset(
    {
        "custom_tool_as_string_function",
        "hosted_web_search_translated",
        "non_leading_instruction_hoisted",
        "tool_namespace_flattened",
    }
)
_CONVERSATION_PATH = re.compile(r"\$\.(?:input|instructions)(?:$|\[)")


def _degradation_set(degradations: list[Any]) -> frozenset[tuple[str, str]]:
    # Each API has its own code for one loss, so only the code's last segment is compared. A setting
    # left out and one sent but ignored are the same loss: the host runs at its own default.
    losses: set[tuple[str, str]] = set()
    for loss in degradations:
        name = loss.code.rpartition(".")[2]
        if name in _HINT_LOSSES or (
            name in _CONVERSATION_LOSSES and _CONVERSATION_PATH.match(loss.path)
        ):
            continue
        ignored = loss.action in {"provider_default", "forward_unhonoured"}
        losses.add((loss.path, "unhonoured" if ignored else name))
    return frozenset(losses)


@dataclass(frozen=True)
class ContinuationOptions:
    """Shared continuation stores. Supply both stores together, with ``owner_key``."""

    store: ReservableResponseContinuationStore | None = None
    lease_store: ContinuationLeaseStore | None = None
    owner_key: str | None = None
    ttl_ms: int = 24 * 60 * 60 * 1000


@dataclass(frozen=True)
class CallOptions:
    """Options for one Router call: cancellation, fidelity, secrets and a timeout."""

    cancel: CancelToken | None = None
    fidelity: FidelityPolicy | None = None
    secrets: SensitiveValueResolver | None = None
    timeout_ms: int | None = None
    """The whole call's budget: preparation, retries, fallback and streamed reads.
    Running out raises ``NetworkError`` with subkind ``Timeout``."""
    on_fidelity_decision: FidelityAdmission | None = None
    admit_fidelity: FidelityAdmission | None = None
    providers: tuple[str, ...] | None = None
    """The providers allowed to serve this call, already parsed: only they are tried,
    in the order the model's routing gives them, and when none can serve the call
    raises ``ProviderNotServedError`` rather than going elsewhere."""
    provider_order: tuple[str, ...] | None = None
    """The providers this call prefers, already parsed, most preferred first. Each
    Group tries their deployments first, then the rest in its own order; a named
    provider that cannot serve is skipped. An id that is no provider here is refused."""
    on_served: Callable[[Served], Any] | None = None
    """Hears which provider served the call, once, before its result or first event."""
    on_response_projection_report: FidelityAdmission | None = None
    """Observe what a buffered reply lost or what was unusual about it, separately from admission.
    The report can hold only a note, so check `degradations` before you treat it as a loss. A
    stream carries its report on the terminal event or error. Only a Gemini stream has no field
    for it, so its report comes here too."""


@dataclass(frozen=True)
class _PreservedRequest:
    source: CanonicalResponseRequest
    original: Json
    upstream: CanonicalResponseRequest
    association: Json


@dataclass
class _PreparedAttempt:
    """Request-local execution state, separate from the installed deployment facts."""

    deployment: Json
    admitted: Json
    decision: FidelityDecision
    body: Json
    sensitive_values: list[str]
    request_betas: list[str]
    cache_headers: dict[str, str]
    preservation: _PreservedRequest | None
    lease_ttl: float
    chat_echo_omitted: bool = False
    endpoint_origin: str | None = None
    account_digest: str | None = None
    native_fallback: NativeFallback | None = None
    signer: aws_sigv4.Signer | None = None
    federated: bool = False
    # Cut from the answer here because the member's native API never receives them.
    stop_sequences: tuple[str, ...] = ()


_T = TypeVar("_T")

EngineSleep = Callable[[float, CancelToken | None], Awaitable[None]]
"""Waits a follow-up's in-place retry backoff, in milliseconds; raises ``BackoffAborted``
when the cancel token aborts first."""


async def _engine_sleep(ms: float, cancel: CancelToken | None) -> None:
    if cancel is None:
        if ms > 0:
            await asyncio.sleep(ms / 1000)
        return
    await default_sleep(ms, cancel)


def _snowflake_chat_url(origin: str) -> str:
    """The one URL Snowflake's Chat row sends to: its resolved origin, path prefix and Chat path."""
    return origin.rstrip("/") + SNOWFLAKE_ROW["pathPrefix"] + "/chat/completions"


STATIC_AUTH_KINDS = frozenset({"bearer", "api-key"})
SIGNING_AUTH_KINDS = frozenset({"aws-sigv4", snowflake_keypair.KIND})


class CallDeadline:
    """What is left of one public call's ``timeout_ms``; unbounded without one."""

    __slots__ = ("_at", "_cancel")

    def __init__(self, timeout_ms: int | None, cancel: CancelToken | None = None) -> None:
        self._at = None if timeout_ms is None else time.monotonic() + timeout_ms / 1000
        self._cancel = cancel

    def remaining_ms(self) -> int | None:
        if self._at is None:
            return None
        return max(0, math.ceil((self._at - time.monotonic()) * 1000))

    def expired(self) -> bool:
        return self._at is not None and time.monotonic() >= self._at

    def error(self, provider: str, model: str) -> NetworkError:
        # A caller that cancelled keeps its cancellation.
        if self._cancel is not None and self._cancel.aborted:
            data = NetworkErrorData(
                subkind="Abort", provider=provider, model=model, message="request cancelled"
            )
        else:
            data = NetworkErrorData(
                subkind="Timeout",
                provider=provider,
                model=model,
                message="request exceeded its overall timeout",
            )
        return NetworkError(data)

    def check(self, provider: str, model: str) -> None:
        if self.expired():
            raise self.error(provider, model)

    async def wait(self, model: str, operation: Callable[[], Awaitable[_T]]) -> _T:
        """Await ``operation`` within the budget. A late result is still too late."""
        self.check("tokedex", model)
        remaining = self.remaining_ms()
        scope = asyncio.timeout(None if remaining is None else remaining / 1000)
        try:
            async with scope:
                result = await operation()
        except TimeoutError:
            if scope.expired():
                raise self.error("tokedex", model) from None
            raise
        self.check("tokedex", model)
        return result


@dataclass(frozen=True)
class _CallSecrets:
    method: Callable[[SensitiveReference], str]

    def resolve(self, reference: SensitiveReference) -> str:
        return self.method(reference)


def _call_options(
    options: CallOptions | None, default_providers: tuple[str, ...] | None
) -> CallOptions:
    options = options or CallOptions()
    if options.providers is None and default_providers is not None:
        options = replace(options, providers=default_providers)
    return (
        replace(options, secrets=_CallSecrets(options.secrets.resolve))
        if options.secrets
        else options
    )


def _authority_snapshot(value: Any) -> str:
    def check(child: Any) -> None:
        if isinstance(child, dict):
            members = cast(dict[object, Any], child)
            if any(not isinstance(key, str) for key in members):
                raise ValueError("canonical JSON requires string object keys")
            for member in members.values():
                check(member)
        elif is_array(child):
            for member in child:
                check(member)
        elif child is not None and not isinstance(child, str | bool | int | float):
            raise ValueError("canonical JSON requires JSON values")

    check(value)
    return json.dumps(value, ensure_ascii=True, allow_nan=False, separators=(",", ":"))


@lru_cache(maxsize=1)
def _authority_installation() -> tuple[bytes, ...]:
    root = runtime_assets()
    return tuple(
        hashlib.sha256(root.joinpath(name).read_bytes()).digest()
        for name in ("runtime.v1.json", "provider-facts.v1.json", "canonical-ir.v1.json")
    )


def _exact_reasoning_aliases(deployment: Json) -> bool:
    """Whether Chat reasoning aliases must agree: TypeScript's compiled OpenAI-compatible lane.

    That lane is a reviewed host's compatible binding or a custom Chat model; native OpenAI
    and native-endpoint Chat take ``reasoning`` over ``reasoning_content`` without refusing.
    """
    return deployment.get("_custom", False) is True or reviewed_chat_implementation(deployment)


def _custom_origin(base_url: str) -> str:
    """Name a custom server. The client adds ``/v1``, so a ``/v1`` URL is the same server."""
    url = urlsplit(base_url)
    path = url.path.rstrip("/").removesuffix("/v1")
    return urlunsplit((url.scheme, url.netloc, path, "", ""))


def _served_url(url: str) -> str:
    """Compare servers as the transport reaches them: case-free scheme and host, no default port."""
    parts = urlsplit(url)
    scheme = parts.scheme.lower()
    try:
        port = parts.port
    except ValueError:
        return url
    default = {"http": 80, "https": 443}.get(scheme)
    name = parts.hostname or ""
    host = (f"[{name}]" if ":" in name else name) + (
        "" if port is None or port == default else f":{port}"
    )
    return urlunsplit((scheme, host, parts.path.rstrip("/"), "", ""))


def messages_envelope(deployment: Json) -> Json | None:
    """A Messages deployment's reviewed envelope: the model in the path, the version in the body."""
    if deployment["operation"]["providerDialectId"] != MESSAGES:
        return None
    native = deployment.get("nativeTransport")
    envelope = native.get("messagesEnvelope") if native else None
    return envelope if is_object(envelope) else None


_FALLBACK_STOP = "stop sequences with provider-managed fallback"
# A Group default effort a member must change for a required or named tool choice.
FORCED_TOOL_CHOICE_EFFORT_REFUSAL = (
    'a required or named tool_choice on this model needs reasoning effort "none"; '
    'send "none", or send tool_choice "auto"'
)


def refused_betas(deployment: Json) -> tuple[str, ...]:
    """The ``anthropic-beta`` values a Messages deployment's host answers with a 400, as its
    reviewed envelope lists them; none when it lists none."""
    refused: list[str] = (messages_envelope(deployment) or Json()).get("refusedBetas", [])
    return tuple(refused)


def enveloped_messages_body(body: Json, envelope: Json, betas: Sequence[str]) -> Json:
    """The Messages body as an enveloped host takes it: no ``model``, the reviewed
    ``anthropic_version``, no ``stream`` when the path chooses streaming, and the
    betas as ``anthropic_beta`` when the host reads them from the body."""
    rest = {
        key: value
        for key, value in body.items()
        if key not in {"model", "anthropic_version", "anthropic_beta"}
        and not (key == "stream" and envelope.get("stream") == "path")
    }
    enveloped: Json = {"anthropic_version": envelope["anthropicVersion"], **rest}
    if envelope.get("betas") == "body" and betas:
        enveloped["anthropic_beta"] = list(dict.fromkeys(betas))
    return enveloped


class CompiledEngine:
    @staticmethod
    @lru_cache(maxsize=4)
    def _validated_authority(snapshot: str, _installation: tuple[bytes, ...]) -> str:
        installed = load_runtime()
        installed_compiled = installed["compiled"]
        authority: Json = json.loads(snapshot)
        if authority.get("schemaVersion") == "compiled-catalogue-runtime.v1":
            supplied = read_runtime(authority)
            for key, registry in supplied["registries"].items():
                if registry["contentDigest"] != installed["registries"][key]["contentDigest"]:
                    raise ValueError("authority replaces an installed registry")
            installed = supplied
        else:
            assert_seal(authority)
            installed["compiled"] = authority
        CompiledEngine._assert_installed_authority(
            installed["compiled"], installed_compiled, installed["registries"]
        )
        return json.dumps(installed, ensure_ascii=True, allow_nan=False, separators=(",", ":"))

    def __init__(
        self,
        *,
        credentials: CredentialLookup | None = None,
        custom_models: list[CustomModel] | None = None,
        continuation: ContinuationOptions | None = None,
        observer: LifecycleObserver | None = None,
        http_client: httpx2.AsyncClient | None = None,
        authority: Json | None = None,
        fetch_document: httpx2.AsyncBaseTransport | None = None,
        now: Callable[[], float] = time.time,
        sleep: EngineSleep | None = None,
        provider_order: Mapping[str, Sequence[str]] | None = None,
        providers: Sequence[str] | None = None,
        identity_sources: Mapping[str, IdentitySource] | None = None,
    ) -> None:
        # Immutable cached bytes become fresh objects before serving state is added.
        self._sleep: EngineSleep = sleep or _engine_sleep
        # The order a call to each model prefers when it names none of its own.
        self._provider_order = router_provider_order(
            {} if provider_order is None else provider_order
        )
        self._default_providers = call_provider_pin(providers, None)
        installed = (
            load_runtime()
            if authority is None
            else json.loads(
                self._validated_authority(_authority_snapshot(authority), _authority_installation())
            )
        )
        self.authority = installed["compiled"]
        self._public_model_claims = _public_model_claims(self.authority)
        self.registries = installed["registries"]
        self.metadata = installed["modelMetadata"]
        self.facts = load_provider_facts()
        resolved_routers = (
            load_installed_resolved_router_rows(installed, self.facts) if authority is None else []
        )
        self._model_groups: list[Json] = self.authority.get("modelGroups", [])
        if resolved_routers is not None:
            self._model_groups = [
                group
                for group in self._model_groups
                if not group["publicModelId"].startswith("aa/")
            ] + resolved_routers
        # Bedrock's Converse row and Cohere's binding are reviewed in code until the
        # catalogue projects them.
        bindings = [*self.facts["providerBindings"], converse_host.BINDING, cohere_host.BINDING]
        self._binding_credentials = {binding["credential"] for binding in bindings}
        reviewed_bindings = {
            (
                binding["providerId"],
                binding["trustedImplementationId"],
                binding["origin"],
                binding["providerTenantId"],
            )
            for binding in bindings
        }
        for deployment in self.authority["deployments"]:
            identity = (
                deployment["providerId"],
                deployment["trustedImplementationId"],
                deployment["providerApiOrigin"],
                deployment["providerTenantId"],
            )
            if identity not in reviewed_bindings:
                raise ValueError("compiled deployment does not name an installed provider binding")
        for group in self.authority["deploymentGroups"]:
            # Converse signs its reasoning, and a Group that replays signed state is
            # reviewed on Responses alone. One that admits none may serve Chat and Messages.
            if any(
                wire.get("providerDialectId") == CONVERSE for wire in group["operations"]
            ) and group["clientDialectId"] not in (
                (RESPONSES,)
                if _SIGNED_REPLAY_CAPABILITIES.intersection(group["capabilities"])
                else (RESPONSES, CHAT, MESSAGES)
            ):
                raise ValueError(
                    f"Compiled Deployment Group {group['groupId']} serves {CONVERSE} on "
                    f"{group['clientDialectId']}, which can't carry Bedrock signed reasoning "
                    "state yet"
                )
        # Before any credential is read: the reviewed Vertex rows and their reserved key.
        assert_vertex_bindings(self.authority["deployments"], self._auth_profile)
        # And Snowflake's reviewed row and its reserved key and user.
        assert_snowflake_bindings(self.authority["deployments"], self._auth_profile)
        # And Cohere's reviewed binding and its reserved key.
        cohere_host.assert_cohere_bindings(self.authority["deployments"], self._auth_profile)
        self.revision: str = self.authority["revision"]
        self._credentials = (
            credentials
            if isinstance(credentials, CredentialSource)
            else CredentialSource(os.environ if credentials is None else credentials)
        )
        self._accounts = DeploymentAccounts(
            self.authority,
            self.credential,
            self._binding_credentials,
            self._auth_profile,
        )
        self._now = now
        self._observer = observer
        self._owns_client = http_client is None
        self._client = http_client or httpx2.AsyncClient(follow_redirects=False, timeout=120.0)
        self._oauth = OAuthTokens(self._client, now)
        self._workload_identity = (
            None
            if identity_sources is None
            else WorkloadIdentityMinter(self._client, identity_sources, now)
        )
        self._snowflake = snowflake_keypair.SnowflakeJwts(now)
        self._fetch_document = fetch_document
        self._analyses: dict[tuple[str, str], RequestAnalysis] = {}
        self._passthrough = False
        options = continuation or ContinuationOptions()
        if (options.store is None) != (options.lease_store is None):
            raise ValueError("continuation store and lease_store must be supplied together")
        if options.store is not None and not options.owner_key:
            raise ValueError("a shared continuation store requires owner_key")
        if options.ttl_ms <= 0:
            raise ValueError("continuation ttl_ms must be positive")
        self._store = options.store or create_in_memory_response_continuation_store(now=now)
        self._leases = options.lease_store or create_in_memory_continuation_lease_store(
            now=lambda: now() * 1000
        )
        self._owner = options.owner_key or "sdk_" + secrets.token_hex(16)
        self._search_scope: tuple[str, str] = (self.authority["tenantId"], self._owner)
        self._ttl = options.ttl_ms / 1000
        self._deployments: dict[str, Json] = {
            entry["deploymentId"]: entry for entry in self.authority["deployments"]
        }
        # The ids a pin or an order may name; a server-URL custom model has no catalogue provider.
        self._catalogue_providers = frozenset(
            entry["providerId"] for entry in self.authority["deployments"]
        )
        self._provider_model_ids = _provider_model_ids(self.authority["deployments"])
        self._groups: dict[str, Json] = {
            entry["groupId"]: entry for entry in self.authority["deploymentGroups"]
        }
        self._domains = {
            entry["parameterDomainId"]: entry
            for entry in self.authority["parameterDomainDefinitions"]
        }
        self._behaviors = {
            entry["behaviorContractId"]: entry
            for entry in self.authority["behaviorContractDefinitions"]
        }
        # After the behavior registry: a provider-hosted model binds the inputs it declares.
        # Every private Group of a custom model, its own API's first.
        self._custom: dict[str, list[Json]] = {}
        self._hosted_model_groups: dict[str, Json] = {}
        # Compile the alternate routes separately. Calls with and without an output
        # limit can run concurrently and neither retries a refusal on another API.
        self._without_limit: CompiledEngine | None = None
        self._api_choices: dict[tuple[str, str], CustomProtocol] = {}
        models = custom_models or []
        alternate = copy.copy(self)
        alternate._deployments = self._deployments.copy()
        alternate._groups = self._groups.copy()
        self._install_custom_models(models)
        if self._api_choices:
            alternate._custom = {}
            alternate._hosted_model_groups = {}
            alternate._analyses = {}
            alternate._install_custom_models(
                [
                    replace(model, protocol=self._api_choices[(model.model, model.provider)])
                    if model.provider and (model.model, model.provider) in self._api_choices
                    else model
                    for model in models
                ]
            )
            self._without_limit = alternate

    @staticmethod
    def _assert_installed_authority(authority: Json, installed: Json, registries: Json) -> None:
        for field in (
            "adapterRegistryDigest",
            "behaviorContractRegistry",
            "projectionContractRegistryDigest",
            "routingStrategyRegistryDigest",
        ):
            if authority["revisionInputs"].get(field) != installed["revisionInputs"].get(field):
                raise ValueError("authority replaces an installed registry")
        # The detached base has no inline ModelGroups, so it doesn't carry this pin.
        # An explicit plan with ModelGroups still binds to the installed sibling registry.
        strategy_digest = authority["revisionInputs"].get("modelGroupStrategyRegistryDigest")
        if (strategy_digest is not None or authority.get("modelGroups")) and (
            strategy_digest is None
            or strategy_digest != registries.get("modelGroupStrategy", {}).get("contentDigest")
        ):
            raise ValueError("authority replaces an installed ModelGroup strategy registry")
        for field, identity in (
            ("behaviorContractDefinitions", "behaviorContractId"),
            ("parameterDomainDefinitions", "parameterDomainId"),
        ):
            reviewed = {entry[identity]: entry for entry in installed[field]}
            if any(reviewed.get(entry[identity]) != entry for entry in authority[field]):
                raise ValueError("authority changes an installed behavior or parameter domain")
        for rows, key in (
            ("deployments", "deploymentId"),
            ("deploymentGroups", "groupId"),
            ("modelGroups", "modelGroupId"),
        ):
            entries: list[Json] = authority.get(rows, [])
            if len({row[key] for row in entries}) != len(entries):
                raise ValueError(f"authority repeats {key}")
            if rows != "deployments" and any(
                row["publicModelId"].startswith("aa/") for row in entries
            ):
                raise ValueError("explicit authority cannot serve a reserved router address")
        selected_deployments = {row["deploymentId"]: row for row in authority["deployments"]}
        reviewed_deployments = {entry["deploymentId"]: entry for entry in installed["deployments"]}
        for deployment in authority["deployments"]:
            reviewed = reviewed_deployments.get(deployment["deploymentId"])
            if reviewed is None:
                raise ValueError("authority introduces an unreviewed deployment")
            for field in (
                "providerId",
                "upstreamModelId",
                "providerApiOrigin",
                "providerTenantId",
                "trustedImplementationId",
                "adapterManifestRef",
                "credentialResolverRef",
                "native",
                "nativeTransport",
                "modelPathSegments",
                "slots",
                "slotResolverRefs",
            ):
                if deployment.get(field) != reviewed.get(field):
                    raise ValueError("authority changes reviewed provider execution facts")
            batch = deployment.get("nativeBatchTransport")
            installed_batch = reviewed.get("nativeBatchTransport")
            if "nativeBatchTransport" in deployment and (
                not is_object(batch)
                or installed_batch is None
                or batch.keys() != installed_batch.keys()
                or any(
                    batch.get(field) != installed_batch.get(field)
                    for field in ("driverId", "basePath", "originPolicy")
                )
                or not is_array(batch["operations"])
                or not batch["operations"]
                or any(op not in installed_batch["operations"] for op in batch["operations"])
                or len({op["nativeOperationId"] for op in batch["operations"]})
                != len(batch["operations"])
            ):
                raise ValueError("authority changes reviewed Batch transport")
            for field, maximum in deployment["limits"].items():
                if field not in reviewed["limits"] or maximum > reviewed["limits"][field]:
                    raise ValueError("authority widens reviewed provider limits")
            if deployment_operation(deployment) not in reviewed["operations"]:
                raise ValueError("authority changes a reviewed provider operation")
        behaviors = {
            entry["behaviorContractId"]: entry["capabilityId"]
            for entry in installed["behaviorContractDefinitions"]
        }
        contracts = {
            entry["behaviorContractId"]: entry for entry in installed["behaviorContractDefinitions"]
        }
        parameter_domains = {
            entry["parameterDomainId"]: entry for entry in installed["parameterDomainDefinitions"]
        }
        for group in authority["deploymentGroups"]:
            projection = group["projectionContract"]
            if projection not in registries["projectionContract"]["contracts"]:
                raise ValueError("authority changes an installed public projection")
            if group["routingStrategy"] not in registries["routingStrategy"]["strategies"]:
                raise ValueError("authority changes an installed routing strategy")
            routing = group["routing"]
            maximum = group["totalNativeAttemptCeiling"]
            member_ids = group_member_ids(group, selected_deployments)
            if (
                type(maximum) is not int
                or maximum < 1
                or type(routing["maxTotalNativeAttempts"]) is not int
                or maximum != routing["maxTotalNativeAttempts"]
                or maximum
                > sum(
                    selected_deployments[key]["limits"]["maxNativeAttempts"] for key in member_ids
                )
                or maximum > group["routingStrategy"]["maximumNativeAttempts"]
            ):
                raise ValueError("Group native-attempt ceiling exceeds its members or strategy")
            if projection["clientDialectId"] != group["clientDialectId"]:
                raise ValueError("authority changes a projection's protocol binding")
            if set(group["capabilities"]) != {
                behaviors[binding["behaviorContractId"]]
                for wire in group_slices(group)
                for binding in wire["effectiveBehaviorBindings"]
            }:
                raise ValueError("authority widens a compiled capability ceiling")
            ceiling = {binding["behaviorContractId"] for binding in projection["behaviorCeiling"]}
            natives = {key: deployment_operation(selected_deployments[key]) for key in member_ids}
            dialects = [wire["providerDialectId"] for wire in group["operations"]]
            if len(set(dialects)) != len(dialects) or set(dialects) != {
                native["providerDialectId"] for native in natives.values()
            }:
                raise ValueError("operation tuple is not derived from its members")
            for operation in group["operations"]:
                bindings = operation["effectiveBehaviorBindings"]
                if any(binding["behaviorContractId"] not in ceiling for binding in bindings):
                    raise ValueError("authority exceeds an installed projection behavior ceiling")
                slice_ids = [
                    key
                    for key in member_ids
                    if natives[key]["providerDialectId"] == operation["providerDialectId"]
                ]
                members = [natives[key] for key in slice_ids]
                for native in members:
                    if native["operationId"] != operation["operationId"]:
                        raise ValueError("authority selects an uninstalled provider operation")
                    # A Group on a dialect whose hosts refuse each other's signed state may span
                    # continuation domains: the engine retries that refusal on another member.
                    mixed = mixes_continuation_domains(operation["providerDialectId"])
                    if group.get("continuationPolicyId") != native.get("continuationPolicyId"):
                        raise ValueError("operation tuple is not derived from its members")
                    for field in (
                        *(() if mixed else ("continuationDomainId",)),
                        "errorContractId",
                        "nativeOperationId",
                        "providerDialectId",
                        "replayContractId",
                        "replayRetentionMs",
                        "requestContractId",
                        "responseContractId",
                        "streamContractId",
                    ):
                        if operation.get(field) != native.get(field):
                            raise ValueError("operation tuple is not derived from its members")
                fidelity, approvals = _group_operation_fidelity(
                    members,
                    projection,
                    _exact_control_features(
                        operation["effectiveBehaviorBindings"], contracts, parameter_domains
                    ),
                )
                if (
                    operation["operationId"]
                    not in [
                        projection["semanticOperationId"],
                        *projection.get("targetOperationIds", []),
                    ]
                    or operation["fidelityAdmission"] != fidelity
                    or operation.get("reviewedDegradationApprovals") != approvals
                ):
                    raise ValueError("operation tuple is not derived from its members")
                available = {
                    binding["behaviorContractId"]
                    for deployment_id in slice_ids
                    for native in reviewed_deployments[deployment_id]["operations"]
                    if native["operationId"] == operation["operationId"]
                    for binding in native["effectiveBehaviorBindings"]
                }
                if any(binding["behaviorContractId"] not in available for binding in bindings):
                    raise ValueError("authority selects an unreviewed provider behavior binding")
                reviewed_losses = [
                    decision
                    for deployment_id in slice_ids
                    for native in reviewed_deployments[deployment_id]["operations"]
                    if native["operationId"] == operation["operationId"]
                    for decision in [
                        *native["fidelityAdmission"]["degradationDecisions"],
                        *native.get("reviewedDegradationApprovals", []),
                    ]
                ]
                if any(
                    decision not in reviewed_losses
                    for decision in operation["fidelityAdmission"]["degradationDecisions"]
                ):
                    raise ValueError("authority introduces an unreviewed degradation")

        groups = {group["groupId"]: group for group in authority["deploymentGroups"]}
        capacities: dict[str, int] = {}

        def capacity(key: str, path: set[str]) -> int:
            if key in capacities:
                return capacities[key]
            if key in path or key not in groups:
                raise ValueError("Group fallback plan is cyclic or incomplete")
            group = groups[key]
            rules = group["routing"].get("fallbackRules", [])
            total = group["totalNativeAttemptCeiling"] + max(
                (
                    sum(capacity(target, path | {key}) for target in rule["fallbackGroupIds"])
                    for rule in rules
                ),
                default=0,
            )
            budget = group["routing"].get("maxRequestNativeAttempts")
            if (budget is not None and (type(budget) is not int or budget < 1)) or (
                rules and budget != total
            ):
                raise ValueError(
                    "Group request attempt budget must match its reachable fallback plan"
                )
            capacities[key] = total
            return total

        for key in groups:
            capacity(key, set())
        # A follow-up turn's in-place retries stay inside the strategy's attempt
        # maximum and are not combined with cross-group fallback.
        for group in authority["deploymentGroups"]:
            strategy = group["routingStrategy"]
            follow_up_retry = strategy.get("followUpRetry")
            if follow_up_retry is not None and (
                group["totalNativeAttemptCeiling"] * follow_up_retry["attemptsPerDeployment"]
                > strategy["maximumNativeAttempts"]
                or group["routing"].get("fallbackRules")
            ):
                raise ValueError(
                    "Group follow-up retries exceed its strategy or meet cross-group fallback"
                )

    async def close(self) -> None:
        await self._oauth.close()
        if self._workload_identity is not None:
            await self._workload_identity.close()
        if self._owns_client:
            await self._client.aclose()

    def credential(self, name: str) -> str | None:
        secret = self._credentials(name)
        return secret.get_secret_value() if secret else None

    def _install_custom_models(self, models: list[CustomModel]) -> None:
        known = {group["publicModelId"] for group in self._groups.values()} | {
            group["publicModelId"] for group in self._model_groups
        }
        by_id: dict[str, list[CustomModel]] = {}
        for declaration in models:
            # Snapshot and revalidate nested declaration data at client construction.
            model = replace(declaration, messages=copy.deepcopy(declaration.messages))
            if not model.model.strip() or model.model.startswith("aa/") or model.model in known:
                raise ValueError(
                    "custom model id collides with the catalogue or another declaration"
                )
            by_id.setdefault(model.model, []).append(model)
        for members in by_id.values():
            if len(members) == 1:
                self._add_custom(members[0])
            else:
                self._install_hosted_model_group(members)

    def _install_hosted_model_group(self, members: list[CustomModel]) -> None:
        public_id = members[0].model
        providers = {member.provider for member in members}
        if (
            None in providers
            or len(providers) != len(members)
            or any(member.listed != members[0].listed for member in members)
        ):
            raise ValueError(
                f"custom model {public_id} collides with another declaration. "
                "Shared IDs require distinct hosted providers and matching listed settings"
            )
        strategies = self.registries["modelGroupStrategy"]["strategies"]
        ordered = next(
            strategy for strategy in strategies if strategy["id"] == "model-group.ordered.v1"
        )
        cost = next(strategy for strategy in strategies if strategy["id"] == "model-group.cost.v1")
        weights = cost["facts"]["price"]["priceBlend"]

        def default_order(member: CustomModel) -> tuple[bool, int, str]:
            price = hosted_price_blend(
                member.price, weights["inputWeight"], weights["outputWeight"]
            )
            assert member.provider is not None
            return price is None, price or 0, member.provider

        candidates: dict[str, list[Json]] = {}
        placements: list[Json] = []
        for member in sorted(members, key=default_order):
            groups = self._add_provider_hosted(member, grouped=True)
            references: list[Json] = []
            for group in groups:
                dialect = group["clientDialectId"]
                references.append({"clientDialectId": dialect, "groupId": group["groupId"]})
                candidates.setdefault(dialect, []).append({"groupId": group["groupId"]})
            placements.append(
                {"modelId": groups[0]["canonicalModelId"], "deploymentGroups": references}
            )
        self._hosted_model_groups[public_id] = {
            "modelGroupId": f"operator-hosted-model-group:{public_id}",
            "publicModelId": public_id,
            "enabled": True,
            "candidateCoverage": "per-dialect",
            "strategySource": "operator",
            "discovery": {"listed": members[0].listed},
            "modelGroupStrategy": {
                "modelGroupStrategyId": "operator-hosted-provider-order",
                "strategy": ordered["strategy"],
                "facts": ordered["facts"],
            },
            "maxRequestNativeAttempts": min(ordered["maximumNativeAttempts"], len(members)),
            "fallbackEligibleFailureClasses": ordered["fallbackEligibleFailureClasses"],
            "models": placements,
            "clientDialects": [
                {"clientDialectId": dialect, "candidates": groups}
                for dialect, groups in candidates.items()
            ],
        }

    def _add_custom(self, model: CustomModel) -> None:
        if model.provider is not None:
            self._add_provider_hosted(model)
            return
        assert model.base_url is not None and model.protocol is not None
        url = urlsplit(model.base_url)
        if (
            url.scheme not in {"http", "https"}
            or not url.hostname
            or url.username
            or url.password
            or url.query
            or url.fragment
        ):
            raise ValueError(
                "custom model base_url must be an HTTP(S) server URL "
                "without credentials, query or fragment"
            )
        identifier = "operator:" + model.model
        projection = self._installed_projection(*_HOSTED_PROJECTIONS[model.protocol])
        reasoning = self._bind_custom_reasoning(
            model.protocol,
            identifier,
            [
                binding
                for binding in projection["behaviorCeiling"]
                if binding["behaviorContractId"] in _SERVER_REASONING_CONTRACTS[model.protocol]
            ],
            {},
        )[None]
        deployment: Json = {
            "deploymentId": identifier,
            "enabled": True,
            "providerId": "openai-compatible",
            "modelId": model.model,
            "upstreamModelId": model.upstream_model or model.model,
            "providerApiOrigin": _custom_origin(model.base_url),
            "limits": {
                "maxNativeAttempts": 1,
                **(
                    {"maxOutputTokens": model.messages["max_output_tokens"]}
                    if model.messages is not None
                    else {}
                ),
            },
            "credentialResolverRef": {"kind": "custom", "reference": identifier},
            "_apiKey": model.api_key,
            "_custom": True,
            "operations": [
                {
                    "operationId": "responses"
                    if model.protocol == RESPONSES
                    else "chat.completions",
                    "providerDialectId": model.protocol,
                    "authProfileId": "openai.bearer",
                    "authProfile": (
                        {"type": "api-key", "header": "x-api-key"}
                        if model.protocol == MESSAGES
                        else {"type": "bearer", "header": "authorization"}
                    ),
                    "continuationPolicyId": "canonical-history",
                    "continuationDomainId": identifier,
                    "effectiveBehaviorBindings": reasoning,
                    "fidelityAdmission": {"defaultMode": "strict"},
                }
            ],
        }
        if model.protocol == CHAT:
            # A server a reviewed host row names takes the cap in that row's documented field.
            served = _served_url(deployment["providerApiOrigin"] + "/v1")
            host = next(
                (
                    row
                    for row in self.facts["openAiCompatibleHosts"]
                    if _served_url(row.get("origin", "") + row.get("pathPrefix", "/v1")) == served
                ),
                None,
            )
            if host is not None and host.get("maxTokensField"):
                deployment["_maxTokensField"] = host["maxTokensField"]
        if model.messages is not None:
            deployment["native"] = {"messagesWire": self._custom_messages_wire(reasoning)}
        if model.protocol != CHAT:
            # Keep the existing Chat caller-policy contract; new protocols are strict-only.
            deployment_operation(deployment)["fidelityAdmission"]["requestModes"] = ["strict"]
        group: Json = {
            "groupId": identifier,
            "publicModelId": model.model,
            "enabled": True,
            "clientDialectId": model.protocol,
            "deploymentIds": [identifier],
            "capabilities": [
                "conversation.history",
                "streaming.lifecycle",
                "tools.function-roundtrip",
            ],
            "discovery": {"listed": model.listed},
            "continuationPolicyId": deployment_operation(deployment)["continuationPolicyId"],
            "operations": [deployment_operation(deployment)],
            "routing": {"maxTotalNativeAttempts": 1, "withinGroupRetryableFailureClasses": []},
            "totalNativeAttemptCeiling": 1,
        }
        self._deployments[identifier] = deployment
        self._groups[identifier] = group
        self._custom[model.model] = [group]

    def _on_compatible_host_origin(self, deployment: Json, dialect: str) -> bool:
        """Whether a custom model may be hosted on this deployment's OpenAI wire.

        A provider with an OpenAI-compatible host row hosts any model on its OpenAI
        wires there, at that row's origin. Its other reviewed OpenAI APIs (Bedrock
        Runtime beside Mantle) serve the models reviewed on them, not custom ones.
        """
        if dialect not in {CHAT, RESPONSES}:
            return True
        row = next(
            (
                host
                for host in self.facts.get("openAiCompatibleHosts", [])
                if host["providerId"] == deployment.get("providerId")
            ),
            None,
        )
        return row is None or row.get("origin") == deployment.get("providerApiOrigin")

    def _provider_hosted_templates(
        self, provider: str, *, passthrough: bool = False, requested: str | None = None
    ) -> dict[str, list[tuple[Json, Json]]]:
        """The reviewed APIs of a provider that can host a custom model, by protocol."""
        protocols: dict[str, list[tuple[Json, Json]]] = {}
        for deployment in self.authority["deployments"]:
            reference = deployment["credentialResolverRef"]
            if (
                deployment["providerId"] != provider
                or not deployment.get("enabled", True)
                or reference["kind"] != "environment"
                or reference["reference"].startswith(("TOKEDEX_", "AA_ROUTER_"))
            ):
                continue
            if passthrough and any(
                field in deployment
                for field in ("slots", "slotResolverRefs", "nativeTransport", "modelPathSegments")
            ):
                continue
            for operation in deployment["operations"]:
                dialect = operation["providerDialectId"]
                if dialect not in (
                    _PASSTHROUGH_PROTOCOLS if passthrough else HOSTED_CUSTOM_PROTOCOLS
                ) or not self._on_compatible_host_origin(deployment, dialect):
                    continue
                try:
                    profile = self._auth_profile(operation)
                    if not self._installs_auth_profile(operation) or not self._signing_pinned(
                        deployment, operation
                    ):
                        continue
                except Exception:
                    continue
                expected = {
                    CHAT: ("bearer", "authorization"),
                    RESPONSES: ("bearer", "authorization"),
                    MESSAGES: ("api-key", "x-api-key"),
                    GOOGLE: ("api-key", "x-goog-api-key"),
                }.get(dialect)
                auth = (profile.get("type"), profile.get("header"))
                declared_only = profile.get("type") in {"aws-sigv4", "oauth2-jwt-bearer"} or (
                    dialect == MESSAGES and auth == ("bearer", "authorization")
                )
                if auth != expected and (passthrough or not declared_only):
                    continue
                protocols.setdefault(dialect, []).append((deployment, operation))

        def identity(entry: tuple[Json, Json]) -> str:
            deployment, operation = entry
            return json.dumps(
                [
                    deployment.get("providerApiId"),
                    deployment["providerApiOrigin"],
                    deployment.get("trustedImplementationId"),
                    deployment.get("adapterManifestRef"),
                    deployment.get("providerTenantId"),
                    deployment["credentialResolverRef"],
                    deployment.get("slots"),
                    deployment.get("slotResolverRefs"),
                    deployment.get("nativeTransport"),
                    operation["operationId"],
                    operation.get("nativeOperationId"),
                    operation["authProfileId"],
                    operation.get("authProfile"),
                ],
                sort_keys=True,
            )

        offered: dict[str, list[tuple[Json, Json]]] = {}
        for dialect, entries in protocols.items():
            if len({identity(entry) for entry in entries}) == 1:
                offered[dialect] = entries
            elif dialect == requested:
                raise ValueError(
                    f"provider {provider} has ambiguous API or credential bindings for {requested}"
                )
        return offered

    def _bind_hosted_reasoning(
        self, template: Json, operation: Json, identifier: str, projections: dict[str, Json]
    ) -> dict[str | None, list[Json]]:
        """Use the installed adapter ceiling, then narrow it for each client API."""
        native = operation["providerDialectId"]
        result: dict[str | None, list[Json]] = {None: [], **{key: [] for key in projections}}
        if native not in _NATIVE_REASONING_PARAMETERS or (
            native == GOOGLE
            and operation["requestContractId"] != "google.generate-content.request.v2"
        ):
            return result
        return self._bind_custom_reasoning(
            native, identifier, self._hosted_adapter_ceiling(template, operation), projections
        )

    def _hosted_adapter_ceiling(self, template: Json, operation: Json) -> list[Json]:
        manifest = next(
            entry
            for entry in self.registries["adapter"]["manifests"]
            if entry["adapterId"] == template["adapterManifestRef"]["adapterId"]
            and entry["adapterVersion"] == template["adapterManifestRef"]["adapterVersion"]
        )
        adapter = next(
            entry
            for entry in manifest["operations"]
            if entry["operationId"] == operation["operationId"]
            and operation["nativeOperationId"] in entry["nativeOperationIds"]
        )
        return adapter["behaviorCeiling"]

    def _bind_hosted_custom_tools(
        self, template: Json, operation: Json, projections: dict[str, Json]
    ) -> dict[str | None, list[Json]]:
        """The adapter's custom tool bindings, then those each client API's projection carries."""
        contracts = {
            entry["behaviorContractId"]: entry
            for entry in self.registries["behaviorContract"]["behaviorContracts"]
            if entry["capabilityId"] == "tools.custom-roundtrip"
        }
        bound: list[Json] = [
            {"behaviorContractId": binding["behaviorContractId"], "parameterBindings": []}
            for binding in self._hosted_adapter_ceiling(template, operation)
            if binding["behaviorContractId"] in contracts
        ]
        for binding in bound:
            identifier = binding["behaviorContractId"]
            self._behaviors[identifier] = contracts[identifier]
        result: dict[str | None, list[Json]] = {None: bound}
        for dialect, projection in projections.items():
            carried = {entry["behaviorContractId"] for entry in projection["behaviorCeiling"]}
            result[dialect] = [
                binding for binding in bound if binding["behaviorContractId"] in carried
            ]
        return result

    def _bind_custom_reasoning(
        self, native: str, identifier: str, bindings: list[Json], projections: dict[str, Json]
    ) -> dict[str | None, list[Json]]:
        """Register typed reasoning controls within the native and public wire ceilings."""
        registry = self.registries["behaviorContract"]
        definitions = {
            entry["behaviorContractId"]: entry for entry in registry["behaviorContracts"]
        }
        domains = {entry["parameterDomainId"]: entry for entry in registry["parameterDomains"]}
        result: dict[str | None, list[Json]] = {None: [], **{key: [] for key in projections}}
        for binding in bindings:
            contract_id = binding["behaviorContractId"]
            contract = definitions[contract_id]
            if (
                contract["capabilityId"] not in {"reasoning.control", "reasoning.include-thoughts"}
                or contract["requiredBehaviorContractIds"]
            ):
                continue
            required = {
                requirement["parameterId"]
                for requirement in contract["parameterRequirements"]
                if requirement["required"]
            }
            ceiling = _reasoning_parameters(binding, domains)
            for dialect, selected in result.items():
                restriction = ceiling
                if dialect is not None:
                    projected = next(
                        (
                            entry
                            for entry in projections[dialect]["behaviorCeiling"]
                            if entry["behaviorContractId"] == contract_id
                        ),
                        None,
                    )
                    if projected is None:
                        continue
                    restriction = _reasoning_parameters(projected, domains)
                allowed = (
                    {"reasoning.effort"}
                    if dialect == CHAT
                    else _NATIVE_REASONING_PARAMETERS[native]
                )
                controls = {
                    parameter: narrowed
                    for parameter in ceiling.keys() & restriction.keys() & allowed
                    if (
                        narrowed := _narrow_reasoning_domain(
                            parameter,
                            ceiling[parameter],
                            restriction[parameter],
                            messages=MESSAGES in (native, dialect),
                        )
                    )
                    is not None
                }
                if not controls or not required <= controls.keys():
                    continue
                self._behaviors[contract_id] = contract
                parameters: list[Json] = []
                for parameter, domain in sorted(controls.items()):
                    domain_id = f"{identifier}:{dialect}:{contract_id}:{parameter}"
                    self._domains[domain_id] = {
                        "parameterDomainId": domain_id,
                        "parameterId": parameter,
                        "domain": domain,
                    }
                    parameters.append({"parameterId": parameter, "parameterDomainId": domain_id})
                selected.append(
                    {"behaviorContractId": contract_id, "parameterBindings": parameters}
                )
        return result

    def _custom_messages_wire(self, bindings: list[Json], *, hosted: bool = False) -> Json:
        parameters = {
            ref["parameterId"] for binding in bindings for ref in binding["parameterBindings"]
        }
        efforts = self._effort_values(bindings)
        return {
            "midConversationSystem": "accepted" if hosted else "absent",
            "thinkingBlock": "accepted"
            if "reasoning.thinking-budget-tokens" in parameters
            else "absent",
            "adaptiveThinking": "accepted" if "reasoning.mode" in parameters else "absent",
            "outputEffort": "accepted" if any(effort != "none" for effort in efforts) else "absent",
            "disabledThinking": "accepted" if "none" in efforts else "absent",
        }

    def _add_provider_hosted(self, model: CustomModel, *, grouped: bool = False) -> list[Json]:
        """Serve a model a catalogue provider lacks through that provider's reviewed API.

        The deployment copies the provider's API identity and key name from one of its
        reviewed deployments and sends the declared upstream model. Like a model on a
        server URL it takes text, tools and the inputs it lists. Unlike one, it answers on
        its reviewed client APIs, and takes only the losses every reviewed model on its provider's
        API is approved for, as TypeScript's ``compileOperatorAuthority`` does.
        """
        assert model.provider is not None and model.upstream_model is not None
        provider = model.provider
        templates = self._provider_hosted_templates(provider, requested=model.protocol)
        offered = [dialect for dialect in HOSTED_CUSTOM_PROTOCOLS if dialect in templates]
        if not offered and model.protocol is not None:
            raise ValueError(f"provider {provider} cannot serve a custom model on {model.protocol}")
        if not offered:
            raise ValueError(
                f"provider {provider} has no API that can serve a custom model "
                "through a reviewed binding"
            )
        protocol = model.protocol or next(
            (dialect for dialect in (MESSAGES, RESPONSES, CHAT) if dialect in templates), offered[0]
        )
        if protocol not in templates:
            raise ValueError(
                f"provider {provider} cannot serve a custom model on {protocol}; "
                f"it can on {', '.join(offered)}"
            )
        if model.protocol is None and protocol == MESSAGES and model.messages is None:
            for alternative in (RESPONSES, CHAT):
                if alternative in templates:
                    self._api_choices[model.model, provider] = alternative
                    break
        if model.protocol == MESSAGES and model.messages is None:
            raise ValueError(
                "a custom model on a Messages provider needs messages max_output_tokens"
            )
        if protocol != MESSAGES and model.messages is not None:
            raise ValueError("messages configuration requires the anthropic.messages protocol")
        shadowed = self._provider_model_ids.get((provider, model.upstream_model))
        if shadowed is not None:
            raise ValueError(
                f"provider {provider} already serves {model.upstream_model} "
                f"as catalogue model {shadowed}"
            )
        deployment, groups = self._provider_hosted_route(
            model.model,
            model.upstream_model,
            protocol,
            templates[protocol],
            declared_inputs=model.inputs,
            listed=model.listed,
            output_ceiling=model.messages["max_output_tokens"]
            if model.messages is not None
            else None,
            grouped=grouped,
        )
        self._deployments[deployment["deploymentId"]] = deployment
        for group in groups:
            self._groups[group["groupId"]] = group
        self._custom.setdefault(model.model, []).extend(groups)
        return groups

    def _provider_hosted_route(
        self,
        model: str,
        upstream_model: str,
        protocol: str,
        siblings: list[tuple[Json, Json]],
        *,
        declared_inputs: Sequence[str] = (),
        listed: bool = False,
        output_ceiling: int | None = None,
        client_dialect: str | None = None,
        grouped: bool = False,
    ) -> tuple[Json, list[Json]]:
        template, template_operation = siblings[0]
        transport = template.get("nativeTransport", {})
        if any("{model}" in transport.get(name, "") for name in ("requestPath", "streamPath")) and (
            not 1 <= len(upstream_model) <= 512
            or upstream_model in {".", ".."}
            or re.search(r"[\x00-\x1f\x7f]", upstream_model) is not None
        ):
            raise ValueError("the upstream model id is not a valid model path segment")
        identifier = "operator:" + model
        if client_dialect is not None:
            address = canonical_json(
                [
                    template["providerId"],
                    template.get("providerApiId"),
                    template["providerTenantId"],
                    protocol,
                    upstream_model,
                ]
            )
            identifier = "passthrough:" + hashlib.sha256(address.encode()).hexdigest()
        elif grouped:
            binding = content_digest(
                "sdk-custom-provider-target.v1",
                [
                    model,
                    template["providerId"],
                    template["providerTenantId"],
                    upstream_model,
                ],
            )
            identifier = "operator-hosted:" + binding.removeprefix("sha256:")
        # Converse's signed state only has a reviewed Responses projection.
        if client_dialect is not None:
            clients = (client_dialect,)
        elif protocol == CONVERSE:
            clients = (RESPONSES,)
        else:
            # Keep the unsuffixed Group on the same client API across both routes.
            primary = MESSAGES if (model, template["providerId"]) in self._api_choices else protocol
            clients = (
                primary,
                *(dialect for dialect in SERVER_CUSTOM_PROTOCOLS if dialect != primary),
            )
        projections = {
            dialect: self._installed_projection(*_HOSTED_PROJECTIONS[dialect])
            for dialect in clients
        }
        reasoning: dict[str | None, list[Json]] = (
            {None: [], **{dialect: [] for dialect in clients}}
            if client_dialect is not None
            else self._bind_hosted_reasoning(template, template_operation, identifier, projections)
        )
        custom_tools = self._bind_hosted_custom_tools(template, template_operation, projections)
        inputs = {"image": "input.image", "file": "input.file"}
        # The declared inputs as the behaviors request analysis reads them, unparameterized.
        declared = {inputs[value] for value in declared_inputs}
        input_bindings: list[Json] = [
            {"behaviorContractId": identifier_, "parameterBindings": []}
            for identifier_, contract in sorted(self._behaviors.items())
            if contract["capabilityId"] in declared
            and contract.get("semanticOperationId") == template_operation["operationId"]
            and not contract.get("parameterRequirements")
        ]
        # A signed turn needs the function binding as well as its opaque
        # transport proof. Carry only bindings shared by every reviewed sibling.
        if protocol == GOOGLE:
            signed_bindings: tuple[Json, ...] = (
                _GOOGLE_TOOL_PROOF,
                {
                    "behaviorContractId": "behavior.google.generate-content.function-roundtrip.v1",
                    "parameterBindings": [],
                },
            )
            for binding in signed_bindings:
                if all(binding in op["effectiveBehaviorBindings"] for _, op in siblings):
                    input_bindings.append(copy.deepcopy(binding))
        shared = _provider_hosted_degradations(template_operation, siblings)
        excluded_facts = {
            "effectiveBehaviorBindings",
            "fidelityAdmission",
            "reviewedDegradationApprovals",
            "stopSequencesRefused",
            "stopSequencesAnswerOnly",
            "maxToolDefinitions",
            "requiresExplicitToolChoice",
            "optionalSchemaProperties",
            "strictSchemaRefuses",
        }
        if protocol in _NATIVE_REASONING_PARAMETERS:
            excluded_facts.update(("hostDefaultReasoningEffort", "thinkingBudgetLevels"))
        operation: Json = {
            **{
                key: value for key, value in template_operation.items() if key not in excluded_facts
            },
            "continuationPolicyId": "canonical-history",
            "continuationDomainId": identifier,
            "effectiveBehaviorBindings": [
                *input_bindings,
                *reasoning[None],
                *custom_tools[None],
            ],
            **_provider_hosted_admission(shared),
        }
        deployment: Json = {
            **{
                key: copy.deepcopy(template[key])
                for key in (
                    "providerId",
                    "providerApiId",
                    "providerApiOrigin",
                    "providerTenantId",
                    "trustedImplementationId",
                    "adapterManifestRef",
                    "credentialResolverRef",
                    "slots",
                    "slotResolverRefs",
                    "nativeTransport",
                )
                if key in template
            },
            "deploymentId": identifier,
            "endpointId": identifier,
            "enabled": True,
            "modelId": identifier if grouped else model,
            "upstreamModelId": upstream_model,
            "limits": {
                "maxNativeAttempts": 1,
                **({"maxOutputTokens": output_ceiling} if output_ceiling is not None else {}),
            },
            "_custom": True,
            "_providerHosted": True,
            # Its own domain names this target, so the provider's says what state it reads.
            "_replayWire": {
                "providerDialectId": protocol,
                "continuationDomainId": template_operation["continuationDomainId"],
            },
            "operations": [operation],
        }
        if protocol == MESSAGES:
            deployment["native"] = {
                "adapterId": template.get("adapterManifestRef", {}).get("adapterId"),
                "messagesWire": self._custom_messages_wire(reasoning[None], hosted=True)
                if client_dialect is None
                else {
                    "midConversationSystem": "accepted",
                    "thinkingBlock": "absent",
                    "adaptiveThinking": "accepted",
                    "outputEffort": "accepted",
                    "disabledThinking": "absent",
                },
            }
        elif protocol == CONVERSE:
            deployment["native"] = {
                "adapterId": template["adapterManifestRef"]["adapterId"],
                "converseWire": {"namedToolChoice": "absent", "toolResultStatus": "absent"},
            }
        groups: list[Json] = []
        for index, dialect in enumerate(clients):
            projection = projections[dialect]
            if operation["operationId"] not in (
                projection["semanticOperationId"],
                *projection.get("targetOperationIds", []),
            ):
                raise ValueError(
                    f"provider {template['providerId']}'s {protocol} API "
                    f"has no {dialect} projection"
                )
            fidelity, approvals = _group_operation_fidelity([operation], projection)
            group_operation: Json = {
                **{
                    key: value
                    for key, value in operation.items()
                    if key not in {"reviewedDegradationApprovals", "continuationPolicyId"}
                },
                "effectiveBehaviorBindings": [
                    *input_bindings,
                    *reasoning[dialect],
                    *custom_tools[dialect],
                ],
                "fidelityAdmission": fidelity,
                **({"reviewedDegradationApprovals": approvals} if approvals else {}),
            }
            groups.append(
                {
                    "groupId": identifier
                    if index == 0
                    else f"{identifier}:{_HOSTED_GROUP_SUFFIX[dialect]}",
                    "publicModelId": model,
                    **({"canonicalModelId": identifier, "addressable": False} if grouped else {}),
                    "enabled": True,
                    "clientDialectId": dialect,
                    "deploymentIds": [identifier],
                    "capabilities": [
                        "conversation.history",
                        "streaming.lifecycle",
                        "tools.function-roundtrip",
                        *(["tools.custom-roundtrip"] if custom_tools[dialect] else []),
                        *(inputs[value] for value in declared_inputs),
                    ],
                    "discovery": {"listed": listed},
                    "continuationPolicyId": operation["continuationPolicyId"],
                    "operations": [group_operation],
                    "projectionContract": projection,
                    "routing": {
                        "maxTotalNativeAttempts": 1,
                        "withinGroupRetryableFailureClasses": [],
                        **({"maxRequestNativeAttempts": 2} if client_dialect is not None else {}),
                    },
                    "totalNativeAttemptCeiling": 1,
                }
            )
        return deployment, groups

    def _request_host(
        self, request: Json, dialect: str, options: CallOptions, *, count: bool = False
    ) -> CompiledEngine:
        """Choose the declared API before admission, or build an unlisted call-local route."""
        model = request.get("model", "")
        if (
            not count
            and model in self._custom
            and request.get("maxOutputTokens") is None
            and self._without_limit
        ):
            return self._without_limit
        if (
            options.providers is None
            or dialect not in _PASSTHROUGH_PROTOCOLS
            or model.startswith("aa/")
            or model in self._custom
            or model in self._public_model_claims
        ):
            return self
        installed_claims, installed_targets = _installed_model_claims()
        if model in installed_claims:
            return self
        try:
            utf16_length = len(model.encode("utf-16-le")) // 2
        except UnicodeEncodeError:
            raise GatewayError(
                "BadRequest", "passthrough model id must contain valid Unicode"
            ) from None
        if utf16_length > _PASSTHROUGH_ID_MAX_LENGTH:
            raise GatewayError(
                "BadRequest",
                f"passthrough model id must be at most {_PASSTHROUGH_ID_MAX_LENGTH} "
                "UTF-16 code units",
            )
        if (
            not model
            or model[0].isspace()
            or model[-1].isspace()
            or model.startswith("\ufeff")
            or model.endswith("\ufeff")
            or _PASSTHROUGH_CONTROL.search(model)
        ):
            raise GatewayError(
                "BadRequest",
                "passthrough model id must be nonempty without surrounding whitespace "
                "or control characters",
            )
        order = self.provider_order_for(model, options.provider_order)
        if order is not None:
            self._assert_order_known(order)
        self._assert_pin_known(options.providers)
        projection = self._installed_projection(*_HOSTED_PROJECTIONS[dialect])
        operations = {projection["semanticOperationId"], *projection.get("targetOperationIds", [])}
        deployments: dict[str, Json] = {}
        groups: list[Json] = []
        unavailable: list[str] = []
        for provider in order_by_providers(options.providers, order, lambda provider: provider):
            target = (provider, model)
            shadowed = self._provider_model_ids.get(target) or installed_targets.get(target)
            if shadowed is not None:
                unavailable.append(
                    f"{provider} already serves that model as {shadowed}; "
                    "use its catalogue model id"
                )
                continue
            templates = {
                protocol: siblings
                for protocol, siblings in self._provider_hosted_templates(
                    provider, passthrough=True
                ).items()
                if siblings[0][1]["operationId"] in operations
            }
            protocol = (
                dialect
                if dialect in templates
                else (next(iter(templates)) if len(templates) == 1 else None)
            )
            if protocol is None:
                unavailable.append(
                    f"{provider} can translate through several upstream APIs; "
                    "call one of those APIs directly on the Router"
                    if templates
                    else f"{provider} has no eligible passthrough API"
                )
                continue
            deployment, provider_groups = self._provider_hosted_route(
                model, model, protocol, templates[protocol], client_dialect=dialect
            )
            deployments[deployment["deploymentId"]] = deployment
            groups.extend(provider_groups)
        if not groups:
            raise GatewayError(
                "NotFound",
                f"model {model} is unavailable for passthrough: " + "; ".join(unavailable),
            )
        # The active call can use the normal routing, account and continuation machinery.
        # Only its view can see the synthesized Groups; discovery and concurrent calls stay on self.
        host = copy.copy(self)
        host._deployments = self._deployments | deployments
        host._groups = self._groups | {group["groupId"]: group for group in groups}
        host._custom = self._custom | {model: groups}
        host._analyses = {}
        host._passthrough = True
        return host

    def _installed_projection(self, identifier: str, version: str) -> Json:
        """A public projection contract from the installed registry, by id and version."""
        projection = next(
            (
                contract
                for contract in self.registries["projectionContract"]["contracts"]
                if contract["projectionContractId"] == identifier
                and contract["projectionContractVersion"] == version
            ),
            None,
        )
        if projection is None:
            raise ValueError(f"the installed projection registry has no {identifier}@{version}")
        return projection

    def _auth_profile(self, operation: Json) -> Json:
        explicit = operation.get("authProfile")
        if explicit:
            return explicit
        identifier = operation["authProfileId"]
        # Snowflake's profile is its reviewed row's, whether or not delivered facts carry it yet.
        if identifier == SNOWFLAKE_AUTH_PROFILE_ID:
            return SNOWFLAKE_AUTH_PROFILE
        # So is Bedrock Converse's: no catalogue row names it yet.
        if identifier == converse_host.PROFILE_ID:
            return converse_host.PROFILE
        # A host row that signs names its profile `<id>.<type>`; its `<id>.bearer`
        # is never installed, so a signing secret is never sent as a bearer key.
        for row in self.facts.get("openAiCompatibleHosts", []):
            signing = row.get("authProfile")
            if signing is None:
                continue
            if identifier == f"{row['providerId']}.{signing['type']}":
                return signing
            if identifier == f"{row['providerId']}.bearer":
                return {"type": "uninstalled"}
        # A signing profile id no delivered row defines is never served as a
        # static profile: missing signing metadata refuses before any read.
        if identifier.rsplit(".", 1)[-1] in SIGNING_AUTH_KINDS:
            return {"type": "uninstalled"}
        return self.facts["staticAuthProfiles"].get(
            identifier, {"type": "bearer", "header": "authorization"}
        )

    def _installs_auth_profile(self, operation: Json) -> bool:
        profile = self._auth_profile(operation)
        kind = profile.get("type")
        if kind == "oauth2-jwt-bearer":
            checked_profile(profile)
            return True
        if kind == "aws-sigv4":
            aws_sigv4.checked_profile(profile)
            return True
        if kind == snowflake_keypair.KIND:
            snowflake_keypair.checked_profile(profile)
            return True
        return isinstance(kind, str) and kind in STATIC_AUTH_KINDS

    def _signing_admissible(self, deployment: Json, origin: str, reference: str) -> bool:
        """Every signing refusal that needs no credential (an ambient AWS name): before any read."""
        for operation in deployment.get("operations", [deployment.get("operation", {})]):
            profile = self._auth_profile(operation)
            try:
                if profile.get("type") == "aws-sigv4":
                    aws_sigv4.precheck(profile, origin, reference)
                elif profile.get("type") == snowflake_keypair.KIND:
                    snowflake_keypair.chat_account("POST", _snowflake_chat_url(origin))
            except GatewayError:
                return False
        return True

    def _signing_ready(self, deployment: Json) -> bool:
        """A signing deployment's required companions, or its Bedrock API key, are set.

        A Snowflake user is valid as well.
        """
        for operation in deployment.get("operations", [deployment.get("operation", {})]):
            profile = self._auth_profile(operation)
            if not aws_sigv4.authorization_ready(
                profile, True, lambda name: bool(self.credential(name))
            ):
                return False
            for name in snowflake_keypair.companion_references(profile):
                try:
                    snowflake_keypair.checked_user(self.credential(name))
                except GatewayError:
                    return False
        return True

    def _dual(self, deployment: Json) -> bool:
        """Every operation's SigV4 profile names a Bedrock API key."""
        operations = deployment.get("operations", [deployment.get("operation", {})])
        return bool(operations) and all(
            aws_sigv4.bearer_reference(self._auth_profile(operation)) is not None
            for operation in operations
        )

    def _dual_ready(self, deployment: Json, reference: str) -> bool:
        """The key pair complete, or else the Bedrock API key; a read that fails is unready."""
        for operation in deployment.get("operations", [deployment.get("operation", {})]):
            profile = self._auth_profile(operation)
            secret = aws_sigv4.signing_secret(profile, reference, self.credential)
            if secret is None and not self.credential(str(aws_sigv4.bearer_reference(profile))):
                return False
        return True

    def _installs_auth(self, deployment: Json) -> bool:
        return all(
            self._installs_auth_profile(operation) and self._signing_pinned(deployment, operation)
            for operation in deployment.get("operations", [])
        )

    def _signing_pinned(self, deployment: Json, operation: Json) -> bool:
        """A signing host row's deployment is served only with that row's own profile."""
        implementation = deployment.get("trustedImplementationId", "")
        if deployment.get("providerId") == "amazon-bedrock" or str(implementation).startswith(
            "amazon-bedrock"
        ):
            if not isinstance(workload_identity_of(deployment), AwsWorkloadIdentityProfile):
                return False
            service = (
                "bedrock-mantle"
                if implementation == "amazon-bedrock.openai-compatible"
                else "bedrock"
            )
            if (
                self._auth_profile(operation) != {**converse_host.PROFILE, "service": service}
                or deployment["credentialResolverRef"]["reference"]
                != converse_host.HOST["credential"]
            ):
                return False
        # An OpenAI-compatible row pins only its own wires on its own origin: a
        # Messages deployment of the same provider (Bedrock InvokeModel beside
        # Mantle) has its own pin, and so does another surface of the same provider
        # on the same wires (Bedrock Runtime's OpenAI APIs beside Mantle's).
        row = next(
            (
                host
                for host in self.facts.get("openAiCompatibleHosts", [])
                if host["providerId"] == deployment.get("providerId")
                and host.get("origin") == deployment.get("providerApiOrigin")
                and operation.get("providerDialectId") in {CHAT, RESPONSES}
            ),
            None,
        )
        signing = None if row is None else row.get("authProfile")
        if signing is not None and self._auth_profile(operation) != signing:
            return False
        # A Cohere deployment is its reviewed binding, sent with Cohere's bearer profile only.
        if operation.get("providerDialectId") == COHERE or cohere_host.is_cohere(deployment):
            return cohere_host.pinned(deployment, self._auth_profile)
        # An AWS event-stream Messages host is an AWS endpoint: it is served only
        # signed, so its secret is never sent as an API key.
        envelope = messages_envelope({**deployment, "operation": operation})
        if envelope is not None and envelope.get("streamFraming") == "aws-event-stream":
            return self._auth_profile(operation).get("type") == "aws-sigv4"
        # A Converse deployment is its reviewed host row, signed with that row's profile only.
        if operation.get("providerDialectId") == CONVERSE or converse_host.is_converse(deployment):
            return self._auth_profile(operation) == converse_host.PROFILE and converse_host.pinned(
                deployment
            )
        return True

    def _key_ready(self, deployment: Json, reference: str, origin: str) -> bool:
        """A principal that is set decides alone: ready where this host mints for it."""
        identity = workload_identity_of(deployment)
        region = None
        if isinstance(identity, AwsWorkloadIdentityProfile):
            region = aws_sigv4.bedrock_region(
                origin, self._auth_profile(deployment_operation(deployment))
            )
        principal = None if identity is None else self.credential(identity.reference)
        if identity is not None and workload_identity_use(principal_set(principal)).principal:
            return (
                (region is None or aws_sts.public_region(region))
                and self._workload_identity is not None
                and principal is not None
                and self._workload_identity.admits(identity, principal)
            )
        if not self._signing_ready(deployment):
            return False
        if self._dual(deployment):
            return self._dual_ready(deployment, reference)
        return self.credential(reference) is not None

    def deployment_ready(self, deployment: Json) -> bool:
        if not deployment.get("enabled", False):
            return False
        if not self._installs_auth(deployment):
            return False
        try:
            origin, _, _ = resolve_endpoint(
                deployment,
                self.credential,
                self._binding_credentials,
            )
        except Exception:
            return False
        reference = deployment["credentialResolverRef"]
        if reference["kind"] == "custom":
            return True
        try:
            return (
                reference["kind"] == "environment"
                and self._signing_admissible(deployment, origin, reference["reference"])
                and self._key_ready(deployment, reference["reference"], origin)
            )
        except Exception:
            # Discovery and candidate readiness never expose credential backend
            # errors, just as missing endpoint slots make a target unavailable.
            return False

    def google_request_v2(self, model: str) -> bool:
        if re.fullmatch(r"[a-zA-Z0-9._-]+(?:/[a-zA-Z0-9._-]+)?", model) is None or any(
            part in {".", ".."} for part in model.split("/")
        ):
            raise GatewayError("NotFound", "Invalid Gemini model path")
        groups, _ = self._plan(model, (GOOGLE,))
        return any(
            wire.get("requestContractId") == "google.generate-content.request.v2"
            for group in groups
            for wire in group["operations"]
        )

    def provider_order_for(
        self, model: str, order: tuple[str, ...] | None = None
    ) -> tuple[str, ...] | None:
        """A call's own order, or else the one configured for the exact model it names."""
        return order if order is not None else self._provider_order.get(model)

    def provider_pin_for(self, providers: Sequence[str] | None = None) -> Sequence[str] | None:
        """A call's own allowed providers, or the configured default."""
        return providers if providers is not None else self._default_providers

    def address_deployments(
        self,
        model: str,
        dialect: str,
        *,
        pin: tuple[str, ...] | None = None,
        order: tuple[str, ...] | None = None,
    ) -> list[Json]:
        groups, model_group = self._plan(model, (dialect,), pin=pin, order=order)
        return self._address_members(self._rank(groups, model_group))

    def model_routing(self, model: str, dialect: str) -> Json | None:
        """How a model's Group on one API picks a provider; none for a router.

        An embedded SDK has no operator, so the catalogue always set the strategy. In
        order (``routing.ordered.v1``) also reports its providers in member order.
        """
        group = next(
            (
                group
                for group in self._groups.values()
                if group["enabled"]
                and group["publicModelId"] == model
                and group["clientDialectId"] == dialect
                and group.get("addressable", True) is not False
            ),
            None,
        )
        # A custom model has one deployment and no catalogue strategy to report.
        if group is None or "routingStrategy" not in group:
            return None
        strategy = group["routingStrategy"]["routingStrategyId"]
        routing: Json = {"strategy": strategy, "set_by": "catalogue"}
        if strategy == "routing.ordered.v1":
            order: dict[str, None] = {}
            for deployment_id in self._default_order(group):
                deployment = self._deployments.get(deployment_id)
                if deployment is not None and self.deployment_ready(deployment):
                    order[deployment["providerId"]] = None
            routing["order"] = list(order)
        return routing

    def ready_provider_ids(self, model: str, dialect: str) -> list[str]:
        """The providers a model's address on one API can reach now, through its fallbacks."""
        try:
            roots, model_group = self._plan(model, (dialect,))
        except (GatewayError, FidelityError):
            return []
        if model_group is None:
            for source in self._groups.values():
                alternate = source.get("routing", {}).get("whenUnavailableGroupId")
                if (
                    alternate
                    and source["enabled"]
                    and source["publicModelId"] == model
                    and source["clientDialectId"] == dialect
                ):
                    roots = [source, self._groups[alternate]]
                    break
        return sorted(
            {
                self._deployments[key]["providerId"]
                for group in self._reachable_groups(roots)
                for key in group["deploymentIds"]
                if self.deployment_ready(self._deployments[key])
            }
        )

    def _effort_values(self, bindings: list[Json]) -> list[str]:
        """The reasoning efforts every binding's domain admits, in the first one's order."""
        sets: list[list[str]] = []
        for binding in bindings:
            for parameter in binding.get("parameterBindings", []):
                if parameter["parameterId"] != "reasoning.effort":
                    continue
                domain = self._domains.get(parameter["parameterDomainId"], {}).get("domain", {})
                values = cast(
                    list[object], domain.get("values", []) if domain.get("kind") == "enum" else []
                )
                sets.append([value for value in values if isinstance(value, str)])
        if not sets:
            return []
        return [value for value in dict.fromkeys(sets[0]) if all(value in other for other in sets)]

    def model_detail(self, model: str, batch_supported: Callable[[Json], bool]) -> Json:
        """The providers a caller can reach for a model across its APIs, as a gateway lists."""
        by_provider: dict[str, list[tuple[Json, Json]]] = {}
        for group in self._groups.values():
            if not group["enabled"] or group["publicModelId"] != model:
                continue
            for key in group["deploymentIds"]:
                deployment = self._deployments[key]
                if self.deployment_ready(deployment):
                    by_provider.setdefault(deployment["providerId"], []).append((deployment, group))
        providers: list[Json] = []
        for provider in sorted(by_provider):
            served = by_provider[provider]
            windows = [d.get("limits", {}).get("contextWindowTokens") for d, _ in served]
            outputs = [d.get("limits", {}).get("maxOutputTokens") for d, _ in served]
            efforts: dict[str, None] = {}
            batch = False
            for deployment, group in served:
                operation = deployment_operation(deployment)
                wire = member_slice(group, deployment)
                from tokedex.engine.reasoning_admission import accepts_disabled_thinking

                if accepts_disabled_thinking(
                    deployment
                ) and "reasoning.control" in self._member_capabilities(
                    wire, {**deployment, "operation": operation}
                ):
                    efforts["none"] = None
                # The efforts the Group's operation admits that this deployment's also does.
                admitted = self._effort_values(wire.get("effectiveBehaviorBindings", []))
                own = self._effort_values(operation.get("effectiveBehaviorBindings", []))
                for effort in admitted:
                    if effort in own:
                        efforts[effort] = None
                batch = batch or batch_supported({**deployment, "operation": operation})
            entry: Json = {
                "id": provider,
                "client_dialect_ids": sorted({group["clientDialectId"] for _, group in served}),
                "upstream_model_id": served[0][0]["upstreamModelId"],
                "reasoning_efforts": sorted(efforts, key=_effort_rank),
                "native_batch": batch,
            }
            if windows and all(isinstance(value, int) for value in windows):
                entry["context_window"] = max(cast(list[int], windows))
            if outputs and all(isinstance(value, int) for value in outputs):
                entry["max_output_tokens"] = max(cast(list[int], outputs))
            providers.append(entry)
        return {"providers": providers}

    def _address_members(self, groups: list[Json]) -> list[Json]:
        return [
            {**member, "operation": deployment_operation(member)}
            for group in groups
            if group["enabled"]
            for identifier in group["deploymentIds"]
            for member in (self._deployments[identifier],)
        ]

    def model_addresses(self) -> list[tuple[str, str, list[Json], int | None]]:
        """Discover one entry per listed model and dialect with its admitted deployments."""
        rows: list[tuple[str, str, list[Json], int | None]] = []

        def listed_group(group: Json) -> None:
            if not group["enabled"] or not group["discovery"]["listed"]:
                return
            members = self._address_members([self._available_transport(group)])
            if any(self.deployment_ready(member) for member in members):
                windows = [
                    member.get("limits", {}).get("contextWindowTokens") for member in members
                ]
                window = (
                    max(windows)
                    if windows and all(isinstance(value, int) for value in windows)
                    else None
                )
                rows.append((group["publicModelId"], group["clientDialectId"], members, window))

        for group in self._groups.values():
            if group["publicModelId"] not in self._custom:
                listed_group(group)

        def listed_model_group(entry: Json) -> None:
            if not entry["enabled"] or not entry["discovery"]["listed"]:
                return
            for dialect in entry["clientDialects"]:
                candidates = [
                    self._groups[row["groupId"]]
                    for row in dialect["candidates"]
                    if self._groups[row["groupId"]]["enabled"]
                ]
                try:
                    members = self._address_members(
                        self._rank(self._model_group_candidates(candidates, entry), entry)
                    )
                except (GatewayError, FidelityError, ServerError):
                    continue
                if any(self.deployment_ready(member) for member in members):
                    rows.append(
                        (
                            entry["publicModelId"],
                            dialect["clientDialectId"],
                            members,
                            dialect.get("contextWindowTokens"),
                        )
                    )

        for entry in self._model_groups:
            listed_model_group(entry)
        for public_id, groups in self._custom.items():
            grouped = self._hosted_model_groups.get(public_id)
            if grouped is None:
                for group in groups:
                    listed_group(group)
            else:
                listed_model_group(grouped)
        return rows

    def models(self) -> list[str]:
        return list(dict.fromkeys(model for model, _, _, _ in self.model_addresses()))

    def _model_group(self, model: str) -> Json | None:
        return self._hosted_model_groups.get(model) or next(
            (
                group
                for group in self._model_groups
                if group["enabled"] and group["publicModelId"] == model
            ),
            None,
        )

    def _enabled_transport_alternate(self, group: Json) -> Json | None:
        alternate_id = group.get("routing", {}).get("whenUnavailableGroupId")
        if alternate_id is None:
            return None
        other = self._groups[alternate_id]
        if not other["enabled"]:
            return None
        if other.get("addressable") is not False or any(
            other[key] != group[key]
            for key in (
                "publicModelId",
                "canonicalModelId",
                "clientDialectId",
                "projectionContract",
            )
        ):
            raise GatewayError("Configuration", "provider route leaves its model or client API")
        return other

    def _available_transport(
        self, group: Json, pinned: str | None = None, pin: tuple[str, ...] | None = None
    ) -> Json:
        other = self._enabled_transport_alternate(group)
        if other is None:
            return group
        if pinned is not None:
            return other if pinned in other["deploymentIds"] else group

        def ready(candidate: Json) -> bool:
            return any(
                (pin is None or self._deployments[key]["providerId"] in pin)
                and self.deployment_ready(self._deployments[key])
                for key in candidate["deploymentIds"]
            )

        return other if not ready(group) and ready(other) else group

    def _plan(
        self,
        model: str,
        dialects: tuple[str, ...],
        *,
        pinned: str | None = None,
        pin: tuple[str, ...] | None = None,
        order: tuple[str, ...] | None = None,
        request: Json | None = None,
        fidelity: FidelityPolicy | None = None,
        preserved: bool = False,
    ) -> tuple[list[Json], Json | None]:
        """The Groups a call to ``model`` walks, refusing a pin that leaves nothing to serve it.

        With ``request``, a pin refusal recommends only providers that admit it as sent,
        under ``fidelity`` and ``preserved`` as the walk admits it.
        """
        model_group = self._model_group(model)
        if (
            request is not None
            and model in self._custom
            and model_group is None
            and any(
                _server_custom(self._deployments[key])
                for group in self._custom[model]
                for key in group["deploymentIds"]
            )
        ):
            refuse_hosted_search(request)
        if order is not None:
            if model in self._custom and model_group is None:
                # A singleton custom model retains its existing order semantics.
                order = None
            else:
                self._assert_order_known(order)
        helpers = {
            route.get("targetGroupId") or route["groupId"]
            for group in self._groups.values()
            for route in group.get("routing", {}).get("capabilityRoutes", [])
        }
        for dialect in dialects:
            matching = [
                group
                for group in self._groups.values()
                if group["enabled"]
                and group.get("addressable") is not False
                and group["groupId"] not in helpers
                and group["publicModelId"] == model
                and group["clientDialectId"] == dialect
                and model not in self._hosted_model_groups
            ]
            if matching:
                if raw_signed_search(request):
                    providers = frozenset(pin) if pin is not None else None
                    roots = [self._confined_group(group, providers) for group in matching]
                    for group in matching:
                        routing = group["routing"]
                        targets = [
                            route.get("targetGroupId") or route["groupId"]
                            for route in routing.get("capabilityRoutes", [])
                        ]
                        if "whenUnavailableGroupId" in routing:
                            targets.append(routing["whenUnavailableGroupId"])
                        roots.extend(
                            self._confined_group(self._groups[key], providers) for key in targets
                        )
                    check_search_origin(self._reachable_groups(roots), self._deployments)
                matching = [self._available_transport(group, pinned, pin) for group in matching]
                if pin is None:
                    return [self._confined_group(group, None, order) for group in matching], None
                if request is not None:
                    # A request needing an input its Group cannot read goes to the Group its
                    # capability route names, so the pin is judged on that Group's providers.
                    matching = [
                        self._capability_group(group, request, None, pinned) for group in matching
                    ]
                self._assert_pin_servable(
                    matching, None, pin, pinned, request, fidelity=fidelity, preserved=preserved
                )
                return [
                    self._confined_group(group, frozenset(pin), order) for group in matching
                ], None
            if model_group:
                binding = next(
                    (
                        entry
                        for entry in model_group["clientDialects"]
                        if entry["clientDialectId"] == dialect
                    ),
                    None,
                )
                if binding:
                    candidates = [self._groups[item["groupId"]] for item in binding["candidates"]]
                    if pin is not None:
                        self._assert_pin_servable(
                            candidates,
                            model_group,
                            pin,
                            pinned,
                            request,
                            fidelity=fidelity,
                            preserved=preserved,
                        )
                    roots = self._model_group_candidates(
                        candidates, model_group, pinned=pinned, pin=pin, order=order
                    )
                    if raw_signed_search(request):
                        check_search_origin(self._reachable_groups(roots), self._deployments)
                    return roots, model_group
        raise GatewayError("NotFound", f"model {model} is not served by this Router")

    def _default_order(self, group: Json) -> list[str]:
        members: list[str] = group["deploymentIds"]
        if (
            len(members) < 2
            or group.get("routingStrategy", {}).get("routingStrategyId") != "routing.ordered.v1"
        ):
            return members
        cutoff = self._now() + 14 * 86_400

        def retiring(key: str) -> bool:
            day = self._deployments[key].get("deprecatedAt")
            return bool(
                day and datetime.fromisoformat(day).replace(tzinfo=UTC).timestamp() <= cutoff
            )

        return sorted(members, key=retiring)

    def _confined_group(
        self,
        group: Json,
        providers: frozenset[str] | None,
        order: tuple[str, ...] | None = None,
    ) -> Json:
        """A Group's members for one call: the caller's order ranks them, then a pin filters.

        Both travel with the Group, so its capability-routed and fallback Groups are
        ordered and confined the same way. The order never reorders Groups.
        """
        members = self._default_order(group)
        if providers is None and not order and members is group["deploymentIds"]:
            return group
        routed: Json = {**group}
        if order:
            routed["_providerOrder"] = order
            members = order_by_providers(
                members, order, lambda key: self._deployments[key]["providerId"]
            )
        if providers is not None:
            routed["_permittedProviders"] = providers
            members = [key for key in members if self._deployments[key]["providerId"] in providers]
        return {**routed, "deploymentIds": members}

    def _assert_order_known(self, order: tuple[str, ...]) -> None:
        """Refuse a caller order naming an id no catalogue deployment is on, before the pin."""
        unknown = [provider for provider in order if provider not in self._catalogue_providers]
        if unknown:
            raise ProviderPinError(
                f"{PROVIDER_ORDER_HEADER} names {', '.join(unknown)}, which "
                f"{'is not a provider' if len(unknown) == 1 else 'are not providers'} here",
                PROVIDER_ORDER_HEADER,
            )

    def _assert_pin_known(self, pin: tuple[str, ...]) -> None:
        unknown = [provider for provider in pin if provider not in self._catalogue_providers]
        if unknown:
            raise ProviderPinError(
                f"{PROVIDER_PIN_HEADER} names {', '.join(unknown)}, which "
                f"{'is not a provider' if len(unknown) == 1 else 'are not providers'} here"
            )

    def _model_group_candidates(
        self,
        candidates: list[Json],
        model_group: Json,
        *,
        pinned: str | None = None,
        pin: tuple[str, ...] | None = None,
        order: tuple[str, ...] | None = None,
    ) -> list[Json]:
        members = {member["modelId"]: member for member in model_group["models"]}
        result: list[Json] = []
        confined = False
        for group in candidates:
            if not group["enabled"]:
                continue
            member = members[group["canonicalModelId"]]
            providers = permitted_providers(model_group, member)
            if pin is not None:
                # The request's own pin narrows after the router's provider limits.
                providers = frozenset(pin) if providers is None else providers & frozenset(pin)
            candidate = self._confined_group(group, providers, order)
            if not candidate["deploymentIds"]:
                confined |= providers is not None
                continue
            # A member's price uses its authored endpoints across all dialects.
            groups = member.get("deploymentGroups", [{"groupId": group["groupId"]}])
            endpoints = [
                self._deployments[key]["endpointId"]
                for entry in groups
                for key in self._groups[entry["groupId"]]["deploymentIds"]
                if providers is None or self._deployments[key]["providerId"] in providers
            ]
            result.append({**candidate, "_rankingEndpoints": endpoints})
        if not result and confined:
            raise provider_confined(model_group)
        if (
            pinned is not None
            and not any(
                pinned in group["deploymentIds"] for group in self._reachable_groups(result)
            )
            and any(
                pinned in group["deploymentIds"] for group in self._reachable_groups(candidates)
            )
        ):
            raise provider_confined(model_group)
        if _operator_route(model_group) and order:
            return order_by_providers(
                result,
                order,
                lambda candidate: self._deployments[candidate["deploymentIds"][0]]["providerId"],
            )
        return result

    def _assert_pin_servable(
        self,
        roots: list[Json],
        model_group: Json | None,
        pin: tuple[str, ...],
        pinned: str | None,
        request: Json | None = None,
        *,
        fidelity: FidelityPolicy | None = None,
        preserved: bool = False,
    ) -> None:
        """Refuse, before routing, a pin that leaves nothing that can serve, naming what could.

        An unknown provider id is a malformed pin. A pin to providers that serve the
        target but that the router's own provider limits leave out is left to the walk,
        which refuses it as that limit. A follow-up whose stored state belongs to a
        provider the pin leaves out names that provider. With ``request``, the refusal
        names only providers that admit it as sent; with none, it says what the providers
        that have keys here refuse instead.
        """
        # A custom model on a server URL has no reviewed provider a pin could name;
        # a hosted singleton is served by its one provider.
        for root in roots:
            if model_group is not None or root["publicModelId"] not in self._custom:
                continue
            hosted = self._deployments[root["deploymentIds"][0]]
            if not hosted.get("_providerHosted") or hosted["providerId"] not in pin:
                raise not_served(
                    pin,
                    [hosted["providerId"]] if hosted.get("_providerHosted") else [],
                    "not-serving",
                )
            return
        self._assert_pin_known(pin)
        # Each member with the Group the walk reaches it through, and whether the router's
        # own provider limits allow its provider.
        members: list[tuple[Json, Json, bool]] = []
        models = {member["modelId"]: member for member in (model_group or {}).get("models", [])}
        for root in roots:
            if not root["enabled"]:
                continue
            allowed = (
                None
                if model_group is None
                else permitted_providers(model_group, models[root["canonicalModelId"]])
            )
            for group in self._reachable_groups([root]):
                for key in group["deploymentIds"]:
                    deployment = self._deployments[key]
                    members.append(
                        (deployment, group, allowed is None or deployment["providerId"] in allowed)
                    )
        if pinned is not None:
            served = self._deployments.get(pinned)
            if (
                served is not None
                and served["providerId"] not in pin
                and any(deployment is served for deployment, _, _ in members)
            ):
                raise not_served(pin, [served["providerId"]], "continuation")
        ready = [
            (deployment, group)
            for deployment, group, allowed in members
            if allowed and self.deployment_ready(deployment)
        ]
        if any(deployment["providerId"] in pin for deployment, _ in ready):
            return
        named = [allowed for deployment, _, allowed in members if deployment["providerId"] in pin]
        if named and not any(named):
            return
        # Recommend only a provider that would serve the request as sent; with none, say
        # what the providers that have keys here refuse instead.
        # Only a root Group's members count: the walk reaches a same-model fallback only
        # through a ready root member, which a pin to the fallback's provider alone leaves none of.
        root_ids = {root["groupId"] for root in roots}
        in_root = [
            (deployment, group) for deployment, group in ready if group["groupId"] in root_ids
        ]
        serving, refusal = (
            ([deployment["providerId"] for deployment, _ in ready], None)
            if request is None
            else self._pin_alternatives(in_root, request, fidelity, preserved)
        )
        raise not_served(pin, serving, "not-ready" if named else "not-serving", refusal)

    def _pin_alternatives(
        self,
        ready: list[tuple[Json, Json]],
        request: Json,
        fidelity: FidelityPolicy | None,
        preserved: bool,
    ) -> tuple[list[str], Exception | None]:
        """The providers of the members a call could dispatch to without its pin that admit
        the request as the walk admits it, and, when none does, the first one's refusal:
        what the caller must change for any provider configured here to serve it."""
        serving: list[str] = []
        refusal: Exception | None = None
        for deployment, group in ready:
            if deployment["providerId"] in serving:
                continue
            policy = requested_policy(request.get("fidelity"), fidelity)
            try:
                self._admit(
                    request,
                    {**deployment, "operation": deployment_operation(deployment)},
                    group,
                    member_slice(group, deployment),
                    policy,
                    preserved=preserved,
                )
            except (FidelityError, GatewayError) as error:
                # Any other failure is the walk's to report, not the pin's: the member is
                # simply not one to recommend.
                if refusal is None and _admission_refusal(error):
                    refusal = error
                continue
            serving.append(deployment["providerId"])
        return serving, refusal

    def _fallback_group(self, root: Json, path: _RouteKey) -> Json | None:
        group = self._confined_group(
            self._groups[path[-1]], root.get("_permittedProviders"), root.get("_providerOrder")
        )
        if not group["enabled"] or not group["deploymentIds"]:
            return None
        return {
            **group,
            "_routePath": path,
            "_rootProjection": root.get("projectionContract"),
            "_rankedEffort": root.get("_rankedEffort"),
            "_rankedEffortNote": root.get("_rankedEffortNote"),
        }

    def _reachable_groups(self, roots: list[Json]) -> Iterator[Json]:
        """Enumerate each group once per candidate's provider scope for pins and file ownership."""
        for root in roots:
            if not root["enabled"]:
                continue
            root_id = root["groupId"]
            pending = [root]
            seen = {root_id}
            for group in pending:
                yield group
                for rule in group.get("routing", {}).get("fallbackRules", []):
                    for group_id in rule["fallbackGroupIds"]:
                        if group_id in seen:
                            continue
                        seen.add(group_id)
                        selected = self._fallback_group(root, (root_id, group_id))
                        if selected is not None:
                            pending.append(selected)

    def _dispatch_groups(self, roots: list[Json], failures: dict[_RouteKey, str]) -> Iterator[Json]:
        """Follow the rule for the failure observed after dispatching a group."""

        def walk(group: Json, root: Json) -> Generator[Json, None, str | None]:
            yield group
            path = _route_key(group)
            failure = failures.get(path)
            if failure is None:
                return None
            targets: list[str] = next(
                (
                    rule["fallbackGroupIds"]
                    for rule in group.get("routing", {}).get("fallbackRules", [])
                    if rule["failureClassId"] == failure
                ),
                list[str](),
            )
            for group_id in targets:
                if group_id in path:
                    continue
                selected = self._fallback_group(root, (*path, group_id))
                if selected is None:
                    continue
                branch_failure = yield from walk(selected, root)
                # A new terminal failure no longer authorizes this rule's remaining siblings.
                if branch_failure is not None and branch_failure != failure:
                    return branch_failure
            return failure

        for root in roots:
            if root["enabled"]:
                yield from walk(root, root)

    def _prepare_group_ranking_request(self, group: Json, request: Json) -> Json:
        admitted: list[Json] = []
        refusal: Exception | None = None
        # Call-level overrides are already on the ranking request. Use the same
        # Group default and member permissions as dispatch when it has none.
        policy = requested_policy(request.get("fidelity"), None)
        for key in group["deploymentIds"]:
            member = self._deployments[key]
            try:
                candidate, decision, _ = self._admit(
                    request,
                    {**member, "operation": deployment_operation(member)},
                    group,
                    member_slice(group, member),
                    policy,
                )
                admitted.append({**candidate, "fidelity": decision.policy})
            except Exception as error:
                if refusal is None:
                    refusal = error
        if not admitted:
            raise refusal or GatewayError("Configuration", "strategy candidate has no deployment")
        common = copy.deepcopy(request)
        common["fidelity"] = admitted[0]["fidelity"]
        if common.get("reasoning"):
            common["reasoning"] = {
                key: value
                for key, value in common["reasoning"].items()
                if any(key in (candidate.get("reasoning") or {}) for candidate in admitted)
            }
        return common

    def _rank(
        self,
        groups: list[Json],
        model_group: Json | None,
        *,
        request: Json | None = None,
        pinned: str | None = None,
        native_default: str | None = None,
        preserve_native: bool = False,
    ) -> list[Json]:
        if model_group is None or _operator_route(model_group):
            return groups

        def ready_ids(group: Json) -> list[str]:
            return [
                member["deploymentId"]
                for member in self._address_members([group])
                if (pinned is None or member["deploymentId"] == pinned)
                and self.deployment_ready(member)
            ]

        ranked = rank_strategy(
            groups,
            model_group,
            self.metadata,
            self._deployments,
            self._domains,
            request=request,
            pinned=pinned,
            prepare=self._prepare_group_ranking_request,
            order=lambda placements, candidates: self._rank_at(
                candidates,
                model_group,
                placements,
                pinned=pinned is not None,
            ),
            native_default=native_default,
            ready_ids=None if preserve_native else ready_ids,
        )
        if not ranked:
            raise GatewayError(
                "NotFound", f"ModelGroup {model_group['publicModelId']} has no qualifying member"
            )
        return ranked

    def _rank_at(
        self,
        groups: list[Json],
        model_group: Json,
        placements: Mapping[str, Placement],
        *,
        pinned: bool,
    ) -> list[Json]:
        pipeline = model_group["modelGroupStrategy"]["strategy"]["pipeline"]
        facts = model_group["modelGroupStrategy"].get("facts", {})
        prices = {entry["endpointId"]: entry["prices"] for entry in self.metadata["endpoints"]}

        pinned_variants: dict[str, Json] = {}
        if facts.keys() & {"cost-per-task", "time-per-task"}:
            pins = {
                member["modelId"]: member.get("rankingVariantId")
                for member in model_group["models"]
            }
            pinned_variants = {
                model["modelId"]: variant
                for model in self.metadata["models"]
                for variant in model["variants"]
                if variant["variantId"] == pins.get(model["modelId"])
            }

        def fact(group: Json, key: str) -> float | None:
            if key == "intelligence":
                return placements[group["groupId"]].value
            if key in ("cost-per-task", "time-per-task"):
                if facts[key].get("metric") != self.metadata.get("qualityMetric"):
                    return None
                # A measured slot carries its own task metrics; otherwise read the pinned variant.
                slot = dict(placements[group["groupId"]].tasks)
                if key in slot:
                    return slot[key]
                variant = pinned_variants.get(group["canonicalModelId"])
                return task_metric(variant, key) if variant else None
            if key == "price":
                blend = facts["price"]["priceBlend"]
                values = [prices.get(endpoint) for endpoint in group["_rankingEndpoints"]]
                price = values[0] if values else None
                if price is None or any(
                    value is None
                    or any(value[field] != price[field] for field in ("input", "output"))
                    for value in values
                ):
                    return None
                return (
                    float(price["input"]) * blend["inputWeight"]
                    + float(price["output"]) * blend["outputWeight"]
                ) / (blend["inputWeight"] + blend["outputWeight"])
            raise GatewayError("Configuration", f"strategy reads an uninstalled fact {key}")

        result = select(pipeline, groups, fact)
        return [
            {
                **group,
                "_rankedEffort": placements[group["groupId"]].send,
                "_rankedEffortNote": placements[group["groupId"]].note,
            }
            for group in result
        ]

    def _capabilities(self, operation: Json, group: Json) -> set[str]:
        caps = {
            self._behaviors[binding["behaviorContractId"]]["capabilityId"]
            for binding in operation.get("effectiveBehaviorBindings", [])
        }
        return caps | set(group.get("capabilities", []))

    def _member_capabilities(self, wire: Json, deployment: Json) -> set[str]:
        selected = {
            binding["behaviorContractId"] for binding in wire.get("effectiveBehaviorBindings", [])
        }
        return {
            self._behaviors[identifier]["capabilityId"]
            for binding in deployment["operation"].get("effectiveBehaviorBindings", [])
            if (identifier := binding["behaviorContractId"]) in selected
        }

    def _responses_cache_policy(self, deployment: Json) -> Json | None:
        operation = deployment["operation"]
        binding = next(
            (
                entry
                for entry in operation.get("effectiveBehaviorBindings", [])
                if entry["behaviorContractId"]
                == "behavior.openai.responses.explicit-cache-breakpoints.v1"
            ),
            None,
        )
        if binding is None:
            return None
        if (
            deployment["providerId"],
            operation["operationId"],
            operation["providerDialectId"],
            operation["nativeOperationId"],
            operation["requestContractId"],
        ) != (
            "openai",
            "responses",
            RESPONSES,
            "openai.responses.create",
            "openai.responses.request.v1",
        ):
            raise ValueError("compiled Responses cache policy binds an uninstalled operation")
        domains = {
            ref["parameterId"]: self._domains[ref["parameterDomainId"]]["domain"]
            for ref in binding["parameterBindings"]
        }
        expected = {
            "prompt-cache.mode": ["explicit"],
            "prompt-cache.ttl": ["30m"],
            "prompt-cache.breakpoint-placement": [
                "message.input_text",
                "message.input_image",
                "function_call_output.input_text",
            ],
        }
        count = domains.get("prompt-cache.breakpoint-count")
        if (
            set(domains) != {*expected, "prompt-cache.breakpoint-count"}
            or any(
                domains[key].get("kind") != "enum"
                or sorted(domains[key]["values"]) != sorted(values)
                for key, values in expected.items()
            )
            or count is None
            or count != {"kind": "integer-range", "minimum": 1, "maximum": 4, "step": 1}
        ):
            raise ValueError("compiled Responses cache policy has an unreviewed parameter domain")
        return {
            "mode": domains["prompt-cache.mode"]["values"][0],
            "ttl": domains["prompt-cache.ttl"]["values"][0],
            "placements": list(domains["prompt-cache.breakpoint-placement"]["values"]),
            "maxBreakpoints": count["maximum"],
        }

    def _admit(
        self,
        request: Json,
        deployment: Json,
        group: Json,
        wire: Json,
        policy: FidelityPolicy,
        *,
        preserved: bool = False,
        native_messages: bool = False,
        native_controls: NativeMessagesControls = NativeMessagesControls(),
    ) -> tuple[Json, FidelityDecision, bool]:
        """One member's admission of a request: what it sends, and what that loses.

        A refusal of classified controls the member cannot honour, such as
        ``parallel_tool_calls: false``, does not stop at them: the rest of the request is
        judged without them, and a further refusal joins the same error, so following one
        refusal's advice never meets another.
        """
        try:
            return self._admit_once(
                request,
                deployment,
                group,
                wire,
                policy,
                preserved=preserved,
                native_messages=native_messages,
                native_controls=native_controls,
            )
        except FidelityError as error:
            paths = _refused_controls(error)
            if not paths:
                raise
            rest: Exception | None = None
            try:
                self._admit_once(
                    _without_controls(request, paths),
                    deployment,
                    group,
                    wire,
                    policy,
                    preserved=preserved,
                    native_messages=native_messages,
                    native_controls=native_controls,
                )
            except Exception as other:  # noqa: BLE001 - any other failure leaves the refusal as it was
                # A refusal only of what leaving the controls out changed (such as a member that
                # needs an explicit tool choice once it is gone) is not one the request meets.
                if _admission_refusal(other) and not (
                    isinstance(other, FidelityError)
                    and all(issue.path in paths for issue in other.issues)
                ):
                    rest = other
            if rest is None:
                raise
            raise _also_refused(error, rest, paths) from None

    def _admit_once(
        self,
        request: Json,
        deployment: Json,
        group: Json,
        wire: Json,
        policy: FidelityPolicy,
        *,
        preserved: bool,
        native_messages: bool = False,
        native_controls: NativeMessagesControls,
    ) -> tuple[Json, FidelityDecision, bool]:
        request = copy.deepcopy(request)
        # The router keeps canonical history by default. Asking for it explicitly
        # must not ask a stateless upstream to persist the turn too.
        if request.get("store") is True and (
            group["continuationPolicyId"] == "canonical-history"
            or self._model_group(request["model"]) is not None
        ):
            request.pop("store")
        # The mode is the Group's; the degradations a member may serve are its own.
        own = _scoped_group(group, deployment)
        own_wire = member_slice(own, deployment)
        group_default = group.get("defaultReasoningEffort")
        host_default = deployment["operation"].get("hostDefaultReasoningEffort")
        apply_default = (
            group_default is not None
            and (
                group.get("alwaysSendDefaultReasoningEffort") is True
                or (host_default is not None and group_default != host_default)
            )
            and group.get("_rankedEffort") is None
            and request_basis(request).kind == "best"
        )
        if apply_default:
            if preserved:
                refuse(
                    "$.nativePreservation",
                    "member default effort cannot preserve the native request",
                )
            request["reasoning"] = {**(request.get("reasoning") or {}), "effort": group_default}
        if deployment.get("_custom"):
            admit_custom_request(
                request,
                deployment["operation"]["providerDialectId"],
                hosted=bool(deployment.get("_providerHosted")),
            )
        # Narrow the policy for an exact-only projection without rewriting the native request.
        modes = wire["fidelityAdmission"].get("requestModes")
        if policy == "best_effort" and modes is not None and "best_effort" not in modes:
            if "strict" in modes:
                policy = "strict"
        # The Group's own projection, before any history item is dropped.
        namespaces = flatten_tool_namespaces(request, group, wire, policy)
        maximum = deployment["limits"].get("maxOutputTokens")
        requested = request.get("maxOutputTokens")
        if requested is not None and maximum is not None and requested > maximum:
            raise FidelityError(
                [
                    FidelityIssue(
                        path="$.maxOutputTokens",
                        feature="Requested output exceeds the deployment maximum",
                    )
                ],
                "request",
            )
        caps = (
            self._capabilities(wire, group)
            if deployment.get("_custom")
            else self._member_capabilities(wire, deployment)
        )
        if group["clientDialectId"] == CHAT:
            gate_carried_reasoning(
                request,
                wire,
                caps,
                (
                    self._deployments[key]
                    for key in self._groups[group["groupId"]]["deploymentIds"]
                    if not deployment.get("_custom")
                ),
            )
        # A custom Messages model declares no replay, but takes back the thinking it was labelled
        # as the origin of.
        replay_caps = (
            caps | _SIGNED_REPLAY_CAPABILITIES
            if native_messages
            and deployment.get("_custom")
            and group["clientDialectId"] == deployment["operation"]["providerDialectId"] == MESSAGES
            and any(thinking_label(item) for item in items(request))
            else caps
        )
        request, losses = project_request(
            request,
            deployment,
            group,
            wire,
            caps,
            policy,
            member_admission=own_wire["fidelityAdmission"],
            search_scope=self._search_scope,
            native_messages=native_messages,
            # Every provider of the Group, not only those this call may use: a pin or
            # missing key decides who serves the turn, not who issued its thinking.
            messages_providers=frozenset(
                self._deployments[key]["providerId"]
                for key in self._groups[group["groupId"]]["deploymentIds"]
            )
            if native_messages and not deployment.get("_custom")
            else frozenset(),
            native_controls=native_controls,
            history_capabilities=replay_caps,
        )
        tool_limit = deployment["operation"].get("maxToolDefinitions")
        if tool_limit is not None and len(request.get("tools") or []) > tool_limit:
            raise FidelityError(
                [
                    FidelityIssue(
                        path="$.tools", feature="Declared tool count exceeds the deployment maximum"
                    )
                ],
                "request",
            )
        dialect = deployment["operation"]["providerDialectId"]
        required = required_input_capabilities(
            request,
            group["clientDialectId"],
            dialect,
            codec_takes_marks=codec_takes_cache_marks(
                request,
                dialect,
                own_wire["fidelityAdmission"].get("degradationDecisions", []),
                policy,
            ),
        )
        # A member without streaming cannot reach reasoning replay. Keep
        # the delivery issue alongside the other unmet input requirements.
        if request.get("stream") and "streaming.lifecycle" not in caps:
            required["streaming.lifecycle"] = "$.stream"
        else:
            admit_replay_capabilities(
                request,
                deployment["operation"]["providerDialectId"],
                group["groupId"],
                replay_caps,
            )
            admit_provider_state(
                request,
                deployment["operation"]["providerDialectId"],
                deployment["providerId"],
                deployment.get("trustedImplementationId"),
            )
        try:
            tool_capabilities = required_tool_capabilities(
                request,
                self.facts["toolFamilies"],
                requires_explicit_choice=deployment["operation"].get(
                    "requiresExplicitToolChoice", False
                ),
                capabilities=caps,
                native_responses=group["clientDialectId"] == RESPONSES
                and deployment["operation"]["providerDialectId"] == RESPONSES,
                translated_search=translates_search(losses)
                or (group["clientDialectId"] == GOOGLE and "tools.web-search" in caps),
            )
            # A valid declaration first owes the host's required choice.
            # Chat can carry a custom tool only after an approved conversion.
            if deployment["operation"]["providerDialectId"] == CHAT:
                for index, tool in enumerate(request.get("tools") or []):
                    if tool["type"] == "custom":
                        refuse(f"$.tools[{index}]", "unadmitted custom tool")
        except FidelityError as error:
            raise namespaces.caller_position(error, request.get("tools"))
        required.update(tool_capabilities)
        # Classified controls are judged before the reasoning rules, and refused on their own:
        # `_admit` then judges the rest of the request without them.
        control_issues: list[FidelityIssue] = []
        control_losses: list[FidelityDegradation] = []
        control_issues, control_losses = self._classified_controls(
            request, deployment, wire, own_wire, policy, group["clientDialectId"]
        )
        if control_issues:
            raise namespaces.caller_position(
                FidelityError(control_issues, "request"), request.get("tools")
            )
        effort_loss = pin_tools_effort(
            request, deployment, own_wire, "tools.function-roundtrip" in tool_capabilities
        )
        if effort_loss is not None:
            admit_losses([effort_loss], policy)
            losses.append(effort_loss)
        forced_loss = pin_forced_choice_effort(request, deployment, own_wire, policy)
        if forced_loss is not None:
            losses.append(forced_loss)
        if emulates_stop_sequences(deployment["operation"]):
            request.pop("stop", None)
        seed_loss = omit_unsupported_seed(request, deployment, own_wire, policy)
        if seed_loss is not None:
            losses.append(seed_loss)
        fmt = object_value(object_value(request.get("text")).get("format"))
        if deployment["operation"]["providerDialectId"] == CHAT and fmt.get("type") in {
            "json_object",
            "json_schema",
        }:
            required["output." + fmt["type"].replace("_", "-")] = "$.text.format"

        def unsupported_feature(capability: str, path: str) -> str:
            if capability == "tools.web-search":
                return UNSUPPORTED_SEARCH
            # An untyped file needs both image and file support. Report the
            # failed requirement together with the carrier the caller sent.
            if capability in {"input.image", "input.file"} and any(
                ref["kind"] == "file" and ref["path"] == path + ".source"
                for ref in file_references(request)
            ):
                return f"{capability} for a file reference"
            return capability

        issues = [
            FidelityIssue(
                path=path,
                feature=unsupported_feature(capability, path),
                code=capability.replace(".", "-") + "-unsupported",
            )
            for capability, path in required.items()
            if capability not in caps
        ]
        # Strict refuses a changed tool or dropped history at the Group. The
        # member must accept the input and delivery before selecting an effort.
        if any(issue.path == "$.stream" for issue in issues):
            namespaces.admit(policy, group, own_wire)
            admit_losses([loss for loss in losses if loss.path in {"$.tools", "$.input"}], policy)
            raise namespaces.caller_position(FidelityError(issues, "request"), request.get("tools"))
        reasoning_losses = prepare_reasoning(
            request,
            own,
            own_wire,
            deployment,
            self._behaviors,
            self._domains,
            policy,
            custom_model=bool(deployment.get("_custom")),
        )
        losses.extend(reasoning_losses)
        chat_echo_omitted = prepare_chat_history(request, group, wire, policy)
        if apply_default and (
            (request.get("reasoning") or Json()).get("effort") != group_default
            or any(loss.path == "$.reasoning.effort" for loss in losses)
        ):
            forced = any(
                loss.feature == "reasoning effort with forced tool choice" for loss in losses
            )
            refuse(
                "$.reasoning.effort",
                FORCED_TOOL_CHOICE_EFFORT_REFUSAL
                if forced
                else "The selected member cannot preserve the exact Group default reasoning effort",
            )
        reasoning = request.get("reasoning")
        if (
            is_object(reasoning)
            and "reasoning.control" not in caps
            and any(
                value is not None
                and key != "display"
                and (key != "extensions" or _sets_reasoning(value))
                for key, value in reasoning.items()
            )
        ):
            issues.append(
                FidelityIssue(
                    path="$.reasoning",
                    feature="reasoning.control",
                    code="reasoning-control-unsupported",
                )
            )
        # A control best effort forwards unhonoured is reported after the reasoning losses.
        losses.extend(control_losses)
        # The gateway reports tool deferral after reasoning and control losses.
        # Projection checks it earlier, so move only that disclosure to the end.
        if len(losses) > 1:
            losses.sort(key=lambda loss: loss.path == "$.publicDialect.anthropicToolDeferral")
        if issues:
            # Strict names the custom tool it can't send before anything the tool carries.
            admit_losses([loss for loss in losses if loss.feature == "custom tool"], policy)
            raise namespaces.caller_position(FidelityError(issues, "request"), request.get("tools"))
        if group["clientDialectId"] == RESPONSES:
            admit_namespaced_responses_tools(
                request, same_native=deployment["operation"]["providerDialectId"] == RESPONSES
            )
        namespaces.admit(policy, group, own_wire)
        losses[:0] = namespaces.degradations
        tools = {tool.get("name") for tool in request.get("tools") or list[Any]()}
        choice = request.get("toolChoice")
        if (
            is_object(choice)
            and choice.get("type") in {"function", "custom"}
            and choice.get("name") not in tools
        ):
            refuse("$.toolChoice", "tool choice does not name a declared tool")
        profile_id = protocol_profile_id(
            self.facts, deployment["operation"]["providerDialectId"], deployment["providerId"]
        )
        native_issues = native_admission_issues(
            request, deployment["operation"]["providerDialectId"], profile_id
        )
        admit_losses(losses, policy)
        decision = FidelityDecision(
            policy=policy,
            provider_profile_id=profile_id,
            fidelity="lossy_transform" if losses else "native",
            degradations=losses,
            **({"issues": native_issues} if native_issues else {}),
        )
        return request, decision, chat_echo_omitted

    def _classified_controls(
        self,
        request: Json,
        deployment: Json,
        operation: Json,
        own: Json,
        policy: FidelityPolicy,
        client: str,
    ) -> tuple[list[FidelityIssue], list[FidelityDegradation]]:
        """Classified controls on a route that binds them: honoured exactly, forwarded unhonoured
        at best effort with the member's own reviewed decision, or refused."""
        ceiling: list[Json] = operation.get("effectiveBehaviorBindings", [])
        selected = {binding["behaviorContractId"] for binding in ceiling}
        member = [
            binding
            for binding in deployment["operation"].get("effectiveBehaviorBindings", [])
            if binding["behaviorContractId"] in selected
        ]
        group_approvals: list[Json] = operation.get("reviewedDegradationApprovals") or []
        member_approvals: list[Json] = (
            deployment["operation"].get("reviewedDegradationApprovals") or []
        )
        issues: list[FidelityIssue] = []
        losses: list[FidelityDegradation] = []
        held = _held_classified_controls(deployment)
        for capability, (feature, path) in _requested_chat_controls(request).items():
            if capability not in held:
                continue
            code = _CONTROL_REPORT_CODES[capability]
            shortfalls = _control_shortfalls(
                capability, ceiling, member, self._behaviors, self._domains
            )
            schema_path = _SCHEMA_PATHS.get(client) if capability == "output.json-schema" else None
            schema_loss = False
            if schema_path:
                delivery = _schema_delivery(
                    request, client, deployment["operation"], exact=not shortfalls
                )
                if delivery == "strict":
                    request["text"]["format"]["strict"] = True
                elif delivery == "loss" and not shortfalls:
                    schema_loss = True
                    feature = "operational.json-schema-enforcement"
                    path = "$.text.format.schema"
                    shortfalls.append("domain-mismatch")
            decision = next(
                (
                    candidate
                    for candidate in own["fidelityAdmission"].get("degradationDecisions", [])
                    if candidate.get("operationId") == operation["operationId"]
                    and (
                        not schema_loss
                        or (
                            candidate.get("degradationId") == "forward-unverified-json-schema"
                            and candidate.get("clientDialectId") == client
                        )
                    )
                    and candidate["when"].get("semanticFeatureId") == feature
                    and candidate["when"].get("canonicalPath") == path
                    and candidate.get("semanticClass") == "operational"
                    and candidate["action"] == "forward_unhonoured"
                    and candidate["resultContract"].get("kind") == "reported-degradation"
                    and candidate["resultContract"].get("reportCode") == code
                    and any(_same_rule(candidate, approval) for approval in group_approvals)
                    and candidate in member_approvals
                ),
                None,
            )
            for shortfall in shortfalls:
                if shortfall == "domain-mismatch" and policy == "best_effort" and decision:
                    losses.append(
                        FidelityDegradation(
                            code=code,
                            path=path,
                            feature=capability,
                            action="forward_unhonoured",
                            source="requested",
                            target="unchanged",
                            reason="The target receives the unchanged control "
                            "without its honoring guarantee.",
                        )
                    )
                    continue
                if schema_loss:
                    reason = (
                        "This provider cannot guarantee this schema. Set additionalProperties "
                        "to false and list every property in required on each object, or choose "
                        "another provider."
                    )
                elif schema_path:
                    reason = "Choose a provider that enforces JSON schemas or remove the schema."
                elif shortfall == "domain-mismatch":
                    reason = "The target requires an approved loss of this control guarantee."
                else:
                    reason = "This control has no reviewed exact authority."
                issues.append(
                    FidelityIssue(
                        code=code,
                        path=schema_path or path,
                        feature=reason if schema_path else capability,
                        reason=reason,
                    )
                )
        fmt: Json = (request.get("text") or Json()).get("format") or Json()
        if (
            fmt.get("type") == "json_schema"
            and "strict" not in fmt
            and deployment["operation"]["providerDialectId"] == RESPONSES
            and client != RESPONSES
            and not _fits_strict_mode(fmt["schema"], "required", deployment["operation"])
        ):
            # A Responses host reads an omitted flag as true and refuses a schema that does
            # not fit. No other client API means that by leaving the flag out.
            fmt["strict"] = False
        return issues, losses

    def _honouring_first(self, request: Json, members: list[Json], group: Json) -> list[Json]:
        client = group["clientDialectId"]
        text_format: Json = (request.get("text") or Json()).get("format") or Json()
        schema = text_format.get("type") == "json_schema"
        budget = (request.get("reasoning") or Json()).get("budgetTokens") is not None
        echo = chat_member_keeps_echo(request, group)
        detail = bool(image_detail_paths(request))
        if not schema and not budget and not echo and not detail:
            return members

        def honoured(member: Json) -> tuple[bool, bool, bool, bool]:
            wire = (member.get("native") or Json()).get("messagesWire") or Json()
            return (
                schema
                and _schema_delivery(request, client, member["operation"], exact=True) != "loss"
                and "operational.json-schema-format"
                in _exact_control_features(
                    member["operation"].get("effectiveBehaviorBindings", []),
                    self._behaviors,
                    self._domains,
                ),
                budget and wire.get("thinkingBudget") not in ("ignored", "absent"),
                echo and member_slice(group, member)["providerDialectId"] == CHAT,
                detail
                and member_slice(group, member)["providerDialectId"] not in (MESSAGES, GOOGLE),
            )

        return sorted(members, key=honoured, reverse=True)

    async def _notify(self, event: Json) -> None:
        if self._observer is not None:
            try:
                result = self._observer(event)
                if inspect.isawaitable(result):
                    await result
            except Exception:
                # Observers cannot turn a completed provider call into a retry.
                pass

    async def _lifecycle(
        self, stage: str, deployment: Json, group: Json, request_id: str, **payload: Any
    ) -> None:
        await self._notify(
            {
                "protocol": "responses",
                "stage": stage,
                "providerName": deployment["providerId"],
                "model": deployment["upstreamModelId"],
                "attempt": 0,
                "routeIndex": group["deploymentIds"].index(deployment["deploymentId"]),
                "requestId": "req_" + request_id,
                "at": datetime.fromtimestamp(self._now(), UTC)
                .isoformat(timespec="milliseconds")
                .replace("+00:00", "Z"),
                "deploymentId": deployment["deploymentId"],
                **payload,
            }
        )

    async def _attempt_started(
        self, deployment: Json, group: Json, admitted: Json, token: str, *, stream: bool
    ) -> float:
        await self._lifecycle(
            "route-select",
            deployment,
            group,
            token,
            route={
                "provider": {"name": deployment["providerId"]},
                "model": deployment["upstreamModelId"],
                "deploymentId": deployment["deploymentId"],
            },
        )
        await self._lifecycle(
            "pre-submit",
            deployment,
            group,
            token,
            request={
                **admitted,
                "model": deployment["upstreamModelId"],
            },
        )
        if stream:
            await self._lifecycle("stream-start", deployment, group, token)
        return self._now()

    @staticmethod
    def _safe_error(error: Exception) -> Json:
        data = getattr(error, "data", None)
        return (
            data.model_dump(by_alias=True, exclude_none=True, exclude={"cause", "raw", "upstream"})
            if isinstance(data, ProviderErrorData)
            else {
                "kind": getattr(data, "kind", "Configuration"),
                "message": "provider execution failed",
            }
        )

    async def _attempt_error(
        self, error: Exception, deployment: Json, group: Json, token: str, started: float
    ) -> None:
        await self._lifecycle(
            "error",
            deployment,
            group,
            token,
            error=self._safe_error(error),
            durationMs=max(0, (self._now() - started) * 1000),
        )

    async def _retry_wait(
        self,
        attempts: _RouteAttempts,
        deployment: Json,
        group: Json,
        token: str,
        options: CallOptions,
        deadline: CallDeadline,
    ) -> None:
        """Wait before a follow-up's in-place retry; an abort ends the call, with no new call."""
        wait = cast(float, attempts.pending_wait_ms)
        attempts.pending_wait_ms = None
        if attempts.last_error is not None:
            await self._lifecycle(
                "retry-attempt",
                deployment,
                group,
                token,
                attempt=attempts.pending_attempt,
                error=self._safe_error(attempts.last_error),
                backoffMs=wait,
            )
        try:
            await self._sleep(wait, options.cancel)
        except BackoffAborted:
            raise deadline.error(deployment["providerId"], deployment["upstreamModelId"]) from None
        if options.cancel is not None and options.cancel.aborted:
            raise deadline.error(deployment["providerId"], deployment["upstreamModelId"])

    async def _attempt_completed(
        self,
        response: CanonicalResponse,
        decision: FidelityDecision,
        deployment: Json,
        group: Json,
        token: str,
        started: float,
    ) -> None:
        await self._lifecycle(
            "completion",
            deployment,
            group,
            token,
            result={
                "responses": [response.model_dump(by_alias=True, exclude_unset=True)],
                "coordinates": [{"responseIndex": 0, "inputIndex": 0, "candidateIndex": 0}],
                "fidelity": decision.model_dump(by_alias=True, exclude_unset=True),
            },
            durationMs=max(0, (self._now() - started) * 1000),
        )

    @staticmethod
    def _preserve_request(
        source: CanonicalResponseRequest | Mapping[str, Any],
        original: Json,
        request: Json,
        admitted: Json,
        deployment: Json,
        group: Json,
    ) -> _PreservedRequest | None:
        marker = native_request_preservation(source)
        if marker is None:
            return None
        if deployment.get("_custom"):
            refuse("$", "custom endpoints have no installed native request preservation contract")
        association = {
            "clientDialectId": group["clientDialectId"],
            "requestContractId": group["projectionContract"]["requestContractId"],
        }
        try:
            assert_native_request_preservation(source, association, original["model"])
        except ValueError:
            refuse("$", "native request preservation belongs to another serving projection")
        if (
            group["clientDialectId"] != deployment["operation"]["providerDialectId"]
            or request != original
            or admitted != request
        ):
            refuse("$", "member transformation cannot preserve the admitted native request")
        if not isinstance(source, CanonicalResponseRequest):
            refuse("$", "native request preservation requires the original typed request")
        upstream = source.model_copy(update={"model": deployment["upstreamModelId"]})
        return _PreservedRequest(source, request_dict(source), upstream, association)

    @staticmethod
    @contextmanager
    def _preservation_permit(preserved: _PreservedRequest | None) -> Generator[object | None]:
        if preserved is None:
            yield None
            return
        source, original = preserved.source, preserved.original
        upstream, association = preserved.upstream, preserved.association
        if request_dict(source) != original or native_request_preservation_capability(
            source
        ) is not native_request_preservation_capability(upstream):
            refuse("$", "native request preservation changed before provider dispatch")
        permit = issue_native_request_preservation_permit(upstream, association)
        try:
            assert_native_request_preservation_permit(upstream, permit, association)
            yield permit
        finally:
            revoke_native_request_preservation_permit(permit)

    def _lease_lookup(self, request: Json) -> Json:
        if request["model"] in self._hosted_model_groups:
            references = continuation_lookup_references({"input": request.get("input")})
            return {
                "ownerKey": self._owner,
                "publicModelGroup": request["model"],
                "keys": [reference["key"] for reference in references],
            }
        return {
            "ownerKey": self._owner,
            "publicModelGroup": request["model"],
            "keys": [
                {"type": "tool_call", "callId": item["callId"]}
                for item in items(request)
                if item["type"] in {"function_call_output", "custom_tool_call_output"}
            ],
        }

    def _continuation_target(self, deployment: Json) -> Json:
        operation = deployment["operation"]
        identifier = deployment["deploymentId"]
        return {
            "originDeploymentId": identifier,
            "providerProfileId": protocol_profile_id(
                self.facts, operation["providerDialectId"], deployment["providerId"]
            ),
            "provider": deployment["providerId"],
            "continuationDomain": operation.get("continuationDomainId", identifier),
            "model": deployment["upstreamModelId"],
        }

    async def _resume(
        self,
        request: Json,
        token: str,
        accounts: AccountCache,
        cancel: CancelToken | None,
    ) -> tuple[Json, StoredContinuation | None, ResponseReservation | None]:
        previous = request.get("previousResponseId")
        if not previous:
            return request, None, None
        stored = await self._store.get(self._owner, previous)
        if stored is None or stored.tool_custody is not None:
            raise GatewayError(
                "PreviousResponseNotFound", "stored response was not found or has expired"
            )
        if stored.revision != self.revision or stored.model != request["model"]:
            raise GatewayError(
                "PreviousResponseNotFound",
                "stored response belongs to another configuration or model",
            )
        if stored.deployment_id not in self._deployments:
            raise GatewayError(
                "PreviousResponseNotFound", "stored response deployment is no longer installed"
            )
        deployment = self._deployments[stored.deployment_id]
        if stored.account_digest != (await self._accounts.continuation(deployment, accounts))[1]:
            raise GatewayError(
                "PreviousResponseNotFound", "stored response belongs to another provider account"
            )
        request = copy.deepcopy(request)
        # Hosted declarations replay canonical history. Their previous operation
        # may belong to another API and need not exist on this turn's deployment.
        if stored.provider_response_id is not None and any(
            entry["operationId"] == stored.operation_id
            and entry["continuationPolicyId"] == "preserve-provider-state"
            for entry in deployment["operations"]
        ):
            request["previousResponseId"] = stored.provider_response_id
        else:
            request["input"] = [
                *copy.deepcopy(stored.history),
                *items({key: value for key, value in request.items() if key != "instructions"}),
            ]
            request.pop("previousResponseId", None)
        lease_seconds = min(self._ttl, 300)
        await self._store.reserve(self._owner, previous, token, self._now() + lease_seconds)
        reservation = ResponseReservation(
            self._store, self._owner, previous, token, lease_seconds, self._now, cancel
        )
        return request, stored, reservation

    def _lease_ttl(self, group: Json) -> float:
        # Stored before the turn that replays it picks a member, so the shortest applies.
        retentions = [
            wire["replayRetentionMs"] / 1000
            for wire in group["operations"]
            if wire.get("replayRetentionMs") is not None
        ]
        return min([self._ttl, *retentions])

    async def _persist_calls(
        self, request: Json, calls: list[Json], attempt: _PreparedAttempt
    ) -> bool:
        if not calls:
            return False
        deployment = attempt.deployment
        assert attempt.account_digest is not None
        expiration = self._now() + attempt.lease_ttl
        target = self._continuation_target(deployment)
        replay = [
            {key: item[key] for key in ("type", "callId", "name", "arguments", "providerState")}
            for item in calls
            if item["type"] == "function_call"
            and item.get("providerState", [{}])[0].get("type") == "google.thought_signature"
        ]
        await self._leases.put(
            {
                "schemaVersion": 1,
                "leaseId": "lease_" + secrets.token_hex(16),
                "ownerKey": self._owner,
                "publicModelGroup": request["model"],
                "target": target,
                "reason": "client_tool_calls",
                "keys": [{"type": "tool_call", "callId": item["callId"]} for item in calls],
                "createdAt": self._now() * 1000,
                "expiresAt": expiration * 1000,
                **({"replayItems": replay} if replay else {}),
                "nativeWitness": {
                    "version": 1,
                    "dispatchTarget": target,
                    "authorityDigest": self.revision,
                    "accountDigest": attempt.account_digest,
                    "blocks": [],
                },
            }
        )
        return True

    async def _persist(
        self,
        request: Json,
        response: CanonicalResponse,
        attempt: _PreparedAttempt,
        group: Json,
        *,
        chat_lane: bool = False,
        retain_tool_leases: bool = False,
    ) -> None:
        # Anthropic requires a turn that never matched its schema to stay out of the history.
        if response.status not in {"completed", "incomplete"} or (
            is_schema_failure(response)
            and not reports_failure(getattr(response, "_fidelity", None))
        ):
            return
        deployment = attempt.deployment
        assert attempt.account_digest is not None
        created_at = int(self._now() * 1000)
        expiration = created_at / 1000 + self._ttl
        output: list[Json] = (
            []
            if reports_failure(getattr(response, "_fidelity", None))
            else [dict(item) for item in response.output]
        )
        record: StoredContinuation | None = None
        if request.get("store") is not False and (
            not chat_lane or group["clientDialectId"] == RESPONSES
        ):
            operation = deployment["operation"]
            native_handle = (
                operation["continuationPolicyId"] == "preserve-provider-state"
                and response.provider_response_id is not None
            )
            history = (
                []
                if native_handle
                else [
                    *items({key: value for key, value in request.items() if key != "instructions"}),
                    *output,
                ]
            )
            root_id = _route_key(group)[0]
            root = self._groups.get(root_id, group)
            model_group = self._model_group(request["model"])
            model_group_id = model_group["modelGroupId"] if model_group is not None else None
            authority = {
                "tenantId": self.authority["tenantId"],
                "configurationRevision": self.revision,
                "configurationContentDigest": self.authority["contentDigest"],
                "groupId": root_id,
                "servingGroupId": group["groupId"],
                "deploymentId": deployment["deploymentId"],
                **({"modelGroupId": model_group_id} if model_group_id is not None else {}),
            }
            if native_handle:
                authority["nativeResponseId"] = response.provider_response_id
            else:
                authority.update(
                    continuationDomainId="+".join(
                        wire["continuationDomainId"] for wire in root["operations"]
                    ),
                    continuationPolicyId="canonical-history",
                )
            wire = {
                "schemaVersion": 1,
                "responseId": response.id,
                "ownerKey": self._owner,
                "publicModelGroup": model_group_id or root_id,
                "originDeploymentId": deployment["deploymentId"],
                "history": history,
                "createdAt": created_at,
                "expiresAt": round(expiration * 1000),
                "compiledNativeHandle" if native_handle else "compiledCanonicalHistory": authority,
            }
            record = StoredContinuation(
                response_id=response.id,
                owner_key=self._owner,
                revision=self.revision,
                model=request["model"],
                history=history,
                deployment_id=deployment["deploymentId"],
                serving_group_id=group["groupId"],
                provider_response_id=response.provider_response_id,
                account_digest=attempt.account_digest,
                operation_id=operation["operationId"],
                expires_at=expiration,
                wire_bytes=bounded_response_record_bytes(wire),
            )
        lookup = self._lease_lookup(request)
        if lookup["keys"] and not retain_tool_leases:
            await self._leases.consume(lookup)
        calls = [item for item in output if item["type"] in {"function_call", "custom_tool_call"}]
        if attempt.native_fallback is not None:
            await attempt.native_fallback.commit()
        if attempt.native_fallback is None or attempt.native_fallback.kind == "credit":
            await self._persist_calls(request, calls, attempt)
        if record is not None:
            await self._store.commit(record)

    def _ready_model_group_members(
        self,
        groups: list[Json],
        model_group: Json,
        request: Json,
        fidelity: FidelityPolicy | None,
        file_carriers: set[str] | None,
        *,
        native_preservation: bool,
        large_stored_input: bool,
    ) -> list[Json]:
        # Structural admission precedes credentials. A semantically valid
        # but unconfigured member accounts for an unavailable ModelGroup.
        authored = {member["modelId"]: i for i, member in enumerate(model_group["models"])}
        refusal: tuple[int, Exception] | None = None
        # The first refusal from a member this call can dispatch to.
        ready_refusal: tuple[int, Exception] | None = None
        ready_groups: list[Json] = []
        admitted_any = too_large = file_excluded = False
        for group in groups:
            policy = requested_policy(request.get("fidelity"), fidelity)
            ready_ids: list[str] = []
            for member in self._address_members([group]):
                try:
                    self._admit(
                        request,
                        member,
                        group,
                        member_slice(group, member),
                        policy,
                        preserved=native_preservation,
                    )
                except (FidelityError, GatewayError) as error:
                    if not _admission_refusal(error):
                        raise
                    position = authored[group["canonicalModelId"]]
                    if refusal is None or position < refusal[0]:
                        refusal = position, error
                    if self.deployment_ready(member) and (
                        ready_refusal is None or position < ready_refusal[0]
                    ):
                        ready_refusal = position, error
                    continue
                admitted_any = True
                if large_stored_input and group["continuationPolicyId"] == "canonical-history":
                    too_large = True
                    continue
                key = member["deploymentId"]
                if self.deployment_ready(member):
                    if file_carriers is not None and key not in file_carriers:
                        file_excluded = True
                    else:
                        ready_ids.append(key)
            if ready_ids:
                ready_groups.append({**group, "deploymentIds": ready_ids})
        if not ready_groups:
            if too_large:
                raise ResponseContinuationInputTooLargeError()
            if not admitted_any and refusal:
                # Keep the first authored candidate. Within that Group,
                # report the refusal of the first member this call can use.
                if ready_refusal and ready_refusal[0] == refusal[0]:
                    raise ready_refusal[1]
                raise refusal[1]
            # Ranking can leave an otherwise available file owner out.
            if file_excluded:
                refuse_file_route(request)
            # The members this call can dispatch to refused the request, so the
            # first of them answers for it, not the missing keys of the members
            # that admit it.
            if ready_refusal:
                raise ready_refusal[1]
            raise GatewayError(
                "NotFound",
                f"ModelGroup {model_group['modelGroupId']} has no credential-ready candidate "
                "with valid endpoint configuration",
            )
        return ready_groups

    async def _candidates(
        self,
        request: Json,
        dialects: tuple[str, ...],
        resume: StoredContinuation | None,
        accounts: AccountCache,
        fidelity: FidelityPolicy | None = None,
        native_default: str | None = None,
        *,
        attempts: _RouteAttempts,
        native_preservation: bool,
        large_stored_input: bool,
        pin: tuple[str, ...] | None = None,
        order: tuple[str, ...] | None = None,
        follow_up: bool = False,
        stream: bool = False,
        deadline: CallDeadline | None = None,
    ) -> Iterator[tuple[Json, Json]]:
        affinity = resume.deployment_id if resume else None
        initial_affinity = affinity
        groups, model_group = self._plan(
            request["model"],
            dialects,
            pinned=affinity,
            pin=pin,
            order=order,
            request=request,
            fidelity=fidelity,
            preserved=native_preservation,
        )
        lookup = self._lease_lookup(request)
        # A call resuming a continuation lease is a follow-up even when its own items say not.
        follow_up = follow_up or bool(lookup["keys"])
        leases = await self._leases.resolve(lookup)
        held = {
            key["callId"] for lease in leases for key in lease["keys"] if key["type"] == "tool_call"
        }
        if held:
            called = {
                item["callId"]
                for item in items(request)
                if item["type"] in {"function_call", "custom_tool_call"}
            }
            if any(key["callId"] not in held | called for key in lookup["keys"]):
                raise GatewayError(
                    "UnsupportedRequest", "a tool result answers no call in this conversation"
                )
        if request["model"] in self._hosted_model_groups and lookup["keys"]:
            missing = any(key["callId"] not in held for key in lookup["keys"])
            targets = [self._deployments[key] for group in groups for key in group["deploymentIds"]]
            keyless_domains = self.facts["anthropic"]["keylessThinkingDomains"]
            if missing and (
                leases
                or resume is not None
                or _hosted_replay_requires_lease(request, targets, keyless_domains)
            ):
                refuse(
                    "$.input",
                    "no owned continuation lease for the hosted model",
                    "router.continuation.affinity_missing",
                )
        for lease in leases:
            witness = lease.get("nativeWitness", {})
            target = witness.get("dispatchTarget", lease["target"])
            deployment = self._deployments.get(target["originDeploymentId"])
            native = bool(witness.get("blocks"))
            if (
                deployment is None
                or witness.get("authorityDigest")
                != (self.authority["contentDigest"] if native else self.revision)
                or witness.get("accountDigest")
                != (
                    native_account_digest(deployment)
                    if native
                    else (await self._accounts.continuation(deployment, accounts))[1]
                )
            ):
                raise GatewayError(
                    "Conflict",
                    "tool continuation belongs to another configuration or provider account",
                )
            if affinity is not None and affinity != target["originDeploymentId"]:
                raise GatewayError(
                    "Conflict", "tool results name conflicting provider-affinity leases"
                )
            affinity = target["originDeploymentId"]
            materialized = materialize_replay(request, lease.get("replayItems", []))
            request.update(materialized)
        if affinity != initial_affinity:
            groups, model_group = self._plan(
                request["model"],
                dialects,
                pinned=affinity,
                pin=pin,
                order=order,
                request=request,
                fidelity=fidelity,
                preserved=native_preservation,
            )
        groups = [self._capability_group(group, request, model_group, affinity) for group in groups]
        file_carriers = bind_file_references(
            request,
            self._reachable_groups(groups),
            self._deployments,
            affinity,
            self.deployment_ready,
        )
        ranking_request = {
            **request,
            "fidelity": requested_policy(request.get("fidelity"), fidelity),
        }
        groups = self._rank(
            groups,
            model_group,
            request=ranking_request,
            pinned=affinity,
            native_default=native_default,
            preserve_native=native_preservation,
        )
        if model_group and affinity is None:
            groups = self._ready_model_group_members(
                groups,
                model_group,
                request,
                fidelity,
                file_carriers,
                native_preservation=native_preservation,
                large_stored_input=large_stored_input,
            )
        roots = groups
        if affinity is None:
            visits = self._dispatch_groups(roots, attempts.failures)
        else:
            visits = (
                group
                for group in self._reachable_groups(roots)
                if affinity in group["deploymentIds"]
                and (
                    not resume
                    or not resume.serving_group_id
                    or group["groupId"] == resume.serving_group_id
                )
            )

        ceiling = (
            model_group["maxRequestNativeAttempts"]
            if model_group
            else roots[0]
            .get("routing", {})
            .get(
                "maxRequestNativeAttempts",
                roots[0].get("totalNativeAttemptCeiling", 1),
            )
        )
        if affinity is not None:
            ceiling = 1
        eligible = set(model_group["fallbackEligibleFailureClasses"]) if model_group else set[str]()
        if self._passthrough:
            eligible.update(_PASSTHROUGH_FALLBACK)
        attempts.fallback_classes = eligible
        if not model_group and len(roots) > 1:
            for group in self._reachable_groups(roots):
                routing = group.get("routing", {})
                eligible.update(routing.get("withinGroupRetryableFailureClasses", []))
                eligible.update(rule["failureClassId"] for rule in routing.get("fallbackRules", []))

        def candidates() -> Iterator[tuple[Json, Json]]:
            for group in visits:
                path = _route_key(group)
                last = attempts.last_failure
                if attempts.used >= ceiling or (
                    last is not None
                    and path[0] != last[0]
                    and attempts.failures[last] not in eligible
                ):
                    return
                root = self._groups[path[0]]
                candidate_limit = root["routing"].get(
                    "maxRequestNativeAttempts", root["totalNativeAttemptCeiling"]
                )
                if not attempts.permits(group, candidate_limit):
                    continue
                members = [
                    member
                    for member in self._address_members([group])
                    if (file_carriers is None or member["deploymentId"] in file_carriers)
                    and (affinity is None or member["deploymentId"] == affinity)
                    and self.deployment_ready(member)
                ]
                # As in TypeScript, only a resolved lease pins; unleased tool results are fitted.
                if affinity is None and not native_preservation:
                    policy: FidelityPolicy
                    policy = requested_policy(request.get("fidelity"), fidelity)

                    def admits(member: Json) -> bool:
                        try:
                            self._admit(request, member, group, member_slice(group, member), policy)
                            return True
                        except FidelityError:
                            return False

                    prefer_context_fits(request, members, admits)
                    if policy == "best_effort":
                        members = self._honouring_first(request, members, group)
                # A follow-up retries a deployment in place under its strategy's policy.
                retry_policy: Json | None = (
                    group.get("routingStrategy", {}).get("followUpRetry") if follow_up else None
                )
                for member in members:
                    count = min(
                        member["limits"].get("maxNativeAttempts", 1),
                        group.get("routing", {}).get("maxTotalNativeAttempts", 1),
                    )
                    for _ in range(count):
                        if attempts.used >= ceiling:
                            return
                        if not attempts.permits(group, candidate_limit):
                            break
                        if attempts.native_calls >= MAX_NATIVE_CALLS_PER_REQUEST:
                            return
                        tries = 0
                        while True:
                            before = attempts.native_calls
                            yield member, group
                            if attempts.native_calls == before:
                                # Passed over before any native call: nothing to retry.
                                attempts.retrying = False
                                attempts.pending_wait_ms = None
                                break
                            tries += 1
                            wait = (
                                None
                                if retry_policy is None
                                or attempts.last_error is None
                                or not attempts.retry_in_place
                                else follow_up_retry_wait(
                                    operation="stream" if stream else "create",
                                    follow_up=follow_up,
                                    policy=retry_policy,
                                    tries_on_deployment=tries,
                                    native_calls=attempts.native_calls,
                                    committed=False,
                                    remaining_ms=(
                                        None if deadline is None else deadline.remaining_ms()
                                    ),
                                    failure=self._retry_failure(
                                        attempts.last_error, member, request
                                    ),
                                )
                            )
                            if wait is None:
                                break
                            # The retry is the same visit: it is not charged to any budget.
                            attempts.retrying = True
                            attempts.pending_wait_ms = wait
                            attempts.pending_attempt = tries
                        # A member that refused another domain's signature refuses it again.
                        if attempts.signer_refusals.get(path) == member["deploymentId"]:
                            break
            attempts.walk_exhausted = True

        return candidates()

    def _retry_failure(self, error: Exception, deployment: Json, request: Json) -> RetryFailure:
        """What the follow-up retry decision reads from one failed native call."""
        data = getattr(error, "data", None)
        if isinstance(data, AllRoutesFailedErrorData) and data.attempts:
            data = data.attempts[-1].error
        provider = data if isinstance(data, ProviderErrorData) else None
        return RetryFailure(
            failure_class=self._failure(error, deployment, request),
            status_code=provider.status_code if provider else None,
            subkind=getattr(data, "subkind", None),
            credential_fault=bool(provider and provider.credential_fault),
            signed_state_rejected=bool(provider and provider.signed_state_rejected),
            retry_after_ms=provider.retry_after_ms if provider else None,
        )

    def _spans_continuation_domains(self, group: Json) -> bool:
        """Whether a Group's members span continuation domains (Gemini on Google AI Studio
        beside Vertex). Each host refuses the other's signature, and such a Group retries
        that refusal on a member of another domain."""
        approved = self._groups.get(group["groupId"], group)
        natives = [
            deployment_operation(self._deployments[key]) for key in approved["deploymentIds"]
        ]
        return any(
            mixes_continuation_domains(wire["providerDialectId"])
            and len(
                {
                    native.get("continuationDomainId")
                    for native in natives
                    if native["providerDialectId"] == wire["providerDialectId"]
                }
            )
            > 1
            for wire in approved["operations"]
        )

    def _chat_wire_host(self, deployment: Json) -> Json | None:
        if deployment["operation"]["providerDialectId"] != CHAT:
            return None
        # Bedrock Runtime and Mantle share a provider ID. Only Mantle owns the
        # compatible host's instruction role and reasoning replay field.
        if not self._on_compatible_host_origin(deployment, CHAT):
            return {}
        return chat_wire_host(self.facts, deployment["providerId"])

    def _chat_cache_host(self, deployment: Json) -> Json:
        if deployment["operation"]["providerDialectId"] != CHAT or not reviewed_chat_implementation(
            deployment
        ):
            return {}
        hosts: list[Json] = self.facts["openAiCompatibleHosts"]
        for host in hosts:
            if host["providerId"] == deployment["providerId"]:
                return host
        return {}

    def _with_messages_output_default(self, request: Json, deployment: Json) -> Json:
        if (
            not self._passthrough
            or deployment["operation"]["providerDialectId"] != MESSAGES
            or request.get("maxOutputTokens") is not None
        ):
            return request
        return {**request, "maxOutputTokens": 4096}

    def _projection_decision(
        self,
        request: Json,
        deployment: Json,
        decision: FidelityDecision,
        *,
        chat_lane: bool,
        native_messages: bool,
        group: Json,
        native_betas: Sequence[str] = (),
    ) -> FidelityDecision:
        dialect = deployment["operation"]["providerDialectId"]
        if dialect == CONVERSE:
            analysis = converse_codec.analysis(
                {k: v for k, v in request.items() if not k.startswith("_")},
                decision.policy,
                converse_host.converse_wire(deployment.get("native")),
                flat_chat=chat_lane,
            )
            return self._projected(analysis, decision, group)
        identity = (deployment["deploymentId"], dialect)
        analyzer = self._analyses.get(identity)
        if analyzer is None:
            operation = deployment["operation"]
            behaviors = [
                self._behaviors[binding["behaviorContractId"]]
                for binding in operation.get("effectiveBehaviorBindings", [])
            ]
            cache_host = self._chat_cache_host(deployment)
            analyzer = RequestAnalysis(
                name=deployment["providerId"],
                dialect=dialect,
                declared_capabilities=("reasoning", "toolCalling", "vision", "structuredOutput"),
                runtime={
                    "compiled": {
                        "deployments": [deployment],
                        "behaviorContractDefinitions": behaviors,
                    }
                },
                facts=self.facts,
                responses_cache_policy=self._responses_cache_policy(deployment),
                request_contract_id=operation.get("requestContractId"),
                carries_cache_key=bool(
                    cache_host.get("promptCacheKeyHeader") or cache_host.get("promptCacheKeyBody")
                ),
                prompt_cache_placement="caller" if dialect == MESSAGES else None,
                # Analysed with the host wire the dispatched request is encoded with.
                chat_host=self._chat_wire_host(deployment),
                # A beta the host answers with a 400 is unsupported here: a Group routes around it.
                refused_betas=refused_betas(deployment),
            )
            self._analyses[identity] = analyzer
        inline_images = "input.image.inline-only" in self._capabilities(deployment["operation"], {})
        analysis_request = with_fetched_document_placeholders(
            self._with_messages_output_default(request, deployment),
            inline_images=inline_images,
            documents=dialect == CHAT,
            image_url_requires_fetch=lambda url: provider_file_url_owner(url) is None,
        )
        analysis = (
            cohere_codec.analysis(
                {k: v for k, v in request.items() if not k.startswith("_")}, decision.policy
            )
            if dialect == COHERE
            else analyzer.analyze_request(
                CanonicalResponseRequest.model_validate(
                    {
                        **{k: v for k, v in analysis_request.items() if not k.startswith("_")},
                        "model": deployment["upstreamModelId"],
                    }
                ),
                decision.policy,
                flat_chat=chat_lane,
                native_messages=native_messages,
                native_betas=native_betas,
                count_tokens=bool(deployment.get("_countTokens")),
                custom_names=request.get("_customToolNames", ()),
            )
        )
        return self._projected(analysis, decision, group)

    @staticmethod
    def _projected(analysis: Json, decision: FidelityDecision, group: Json) -> FidelityDecision:
        if analysis["decision"] is None:
            raise FidelityError(
                [
                    FidelityIssue.model_validate(issue)
                    for issue in analysis["issues"]
                    if issue["fidelity"] == "unsupported"
                ],
                "request",
            )
        projected = FidelityDecision.model_validate(analysis["decision"])
        for loss in projected.degradations:
            if not any(
                rule["resultContract"]["reportCode"] == loss.code
                and rule["when"]["canonicalPath"] in (loss.path, *(loss.related_paths or []))
                and rule["action"] == loss.action
                for wire in group["operations"]
                for rule in wire["fidelityAdmission"]["degradationDecisions"]
            ):
                refuse(loss.path, loss.feature, loss.code)

        def unique(values: list[Any]) -> list[Any]:
            seen: set[str] = set()
            result: list[Any] = []
            for value in values:
                key = canonical_json(value.model_dump(by_alias=True, exclude_unset=True))
                if key not in seen:
                    seen.add(key)
                    result.append(value)
            return result

        # A group may already have reported the same adjustment that the
        # codec sees. Keep the caller-facing entry for each code and path.
        changes: dict[tuple[str, str], FidelityDegradation] = {}
        for loss in [*decision.degradations, *projected.degradations]:
            changes.setdefault((loss.code, loss.path), loss)
        losses = list(changes.values())
        issues = unique([*(projected.issues or []), *(decision.issues or [])])
        return FidelityDecision(
            policy=decision.policy,
            provider_profile_id=decision.provider_profile_id,
            fidelity="lossy_transform" if losses else projected.fidelity,
            degradations=losses,
            **({"issues": issues} if issues else {}),
        )

    async def _prepare_candidate(
        self,
        value: Any,
        original: Json,
        request: Json,
        deployment: Json,
        group: Json,
        policy: FidelityPolicy,
        options: CallOptions,
        *,
        chat_lane: bool,
        stream: bool,
        fixed_degradations: frozenset[tuple[str, str]] | None = None,
    ) -> _PreparedAttempt:
        if (
            not deployment.get("_countTokens")
            and deployment.get("_providerHosted")
            and not self._passthrough
            and deployment["operation"]["providerDialectId"] == MESSAGES
            and request.get("maxOutputTokens") is None
            and deployment["limits"].get("maxOutputTokens") is None
        ):
            raise GatewayError(
                "BadRequest", "Messages needs max_tokens on this call or a declared output limit"
            )
        wire = member_slice(group, deployment)
        native_messages = admit_native_messages(
            value,
            deployment,
            # A custom model's capabilities are its Group's, as its admission reads them.
            self._capabilities(wire, group)
            if deployment.get("_custom")
            else self._member_capabilities(wire, deployment),
        )
        admitted, decision, chat_echo_omitted = self._admit(
            request,
            deployment,
            group,
            wire,
            policy,
            preserved=native_request_preservation(value) is not None,
            native_messages=native_messages,
            native_controls=native_messages_controls(value),
        )
        # The canonical tool omits the version. Only the original Messages
        # declaration can show that the basic search tool went through unchanged.
        if (
            native_messages
            and deployment.get("_providerHosted")
            and deployment["operation"]["providerDialectId"] == MESSAGES
            and any(tool.get("type") == "web_search" for tool in request.get("tools", []))
            and (snapshot := native_messages_snapshot(value)) is not None
            and any(tool.get("type") == MESSAGES_SEARCH_TOOL for tool in snapshot.get("tools", []))
        ):
            decision.degradations[:] = [
                loss
                for loss in decision.degradations
                if loss.path != "$.tools"
                or loss.code != "provider.degradation.hosted_web_search_translated"
            ]
        rebuilt = translates_search(decision.degradations, include_history=True) or any(
            loss.source == HISTORY_AS_TEXT for loss in decision.degradations
        )
        if rebuilt and deployment["operation"]["providerDialectId"] == MESSAGES:
            admit_messages_rewrite(value)
        native_fallback = await self._native_fallback(value, request, deployment, group)
        if native_fallback is not None and decision.degradations:
            refuse("$.fallbacks", "protected native fallback requires unmodified primary controls")
        selected_effort = group.get("_rankedEffort")
        if selected_effort is not None:
            if native_request_preservation(value) is not None:
                refuse(
                    "$.nativePreservation",
                    "the ranked reasoning effort cannot preserve the native request",
                )
            if any(
                loss.path == "$.reasoning.effort" and loss.target == "none"
                for loss in decision.degradations
            ):
                refuse(
                    "$.reasoning.effort",
                    "the reasoning effort selected by the ModelGroup "
                    "conflicts with its tool admission",
                )
            admitted.setdefault("reasoning", {})["effort"] = selected_effort
            # Recheck the router's effort under the same member approvals
            # as the original request. The Group may include other hosts' pins.
            own = _scoped_group(group, deployment)
            selected_losses = prepare_reasoning(
                admitted,
                own,
                member_slice(own, deployment),
                deployment,
                self._behaviors,
                self._domains,
                decision.policy,
                custom_model=bool(deployment.get("_custom")),
            )
            if admitted.get("reasoning", {}).get("effort") != selected_effort or any(
                loss.path == "$.reasoning.effort" for loss in selected_losses
            ):
                refuse(
                    "$.reasoning.effort",
                    "the reasoning effort selected by the ModelGroup must be served exactly",
                )
        if selected_effort is not None or group.get("_rankedEffortNote"):
            issue = FidelityIssue(
                path="$.reasoning.effort",
                feature="reasoning effort",
                fidelity="native",
                code="router.reasoning_effort.selected"
                if selected_effort
                else "router.reasoning_effort.not_set",
                reason=(
                    f"effort selected by router: the ModelGroup sent {selected_effort}, "
                    "the effort this model ranked at, in place of the request's effort "
                    "or its absence"
                    if selected_effort
                    else "effort not set by router: the ModelGroup ranked this model "
                    "at a score measured "
                    "without the effort it runs at being set by the router"
                ),
            )
            decision = decision.model_copy(update={"issues": [*(decision.issues or []), issue]})

        summary = group.get("defaultReasoningSummary")
        reasoning: Json = admitted.get("reasoning") or Json()
        if (
            summary is not None
            and "summary" not in reasoning
            and native_request_preservation(value) is None
            and _admits_default_summary(deployment["operation"], summary, self._domains)
        ):
            # Outside the Group's ceiling: admission judged the request without it.
            admitted["reasoning"] = {**reasoning, "summary": summary}
        preservation = self._preserve_request(value, original, request, admitted, deployment, group)
        decision = self._projection_decision(
            admitted,
            deployment,
            decision,
            chat_lane=chat_lane,
            native_messages=native_messages,
            group=_scoped_group(group, deployment),
            native_betas=native_messages_betas(value) if refused_betas(deployment) else (),
        )
        # A retry or fallback loses only what the first admitted attempt lost.
        # It is compared on the final projection, before any caller hook sees it.
        if (
            fixed_degradations is not None
            and not _degradation_set(decision.degradations) <= fixed_degradations
        ):
            raise _UnstableDegradationReport
        decision = report_reasoning(
            decision,
            original,
            self._with_messages_output_default(admitted, deployment),
            deployment,
            self.facts,
        )
        # Admission finishes before document reads, sensitive-value access or provider traffic.
        decision = await caller_admitted(
            decision, options.admit_fidelity, options.on_fidelity_decision, options.cancel
        )
        dialect = deployment["operation"]["providerDialectId"]
        inline_images = "input.image.inline-only" in self._capabilities(deployment["operation"], {})
        if dialect == CHAT or inline_images:
            admitted = await prepare_document_parts(
                admitted,
                self._fetch_document,
                cancel=options.cancel,
                inline_images=inline_images,
                documents=dialect == CHAT,
                image_url_requires_fetch=lambda url: provider_file_url_owner(url) is None,
            )
        opened: list[str] = []
        body = self._resolve_secrets(
            encode_request(
                self._with_messages_output_default(admitted, deployment),
                deployment,
                self.facts,
                stream=stream,
                chat_lane=chat_lane,
                fidelity=decision.policy,
                responses_cache_policy=self._responses_cache_policy(deployment),
                prompt_cache_placement="caller" if group["clientDialectId"] == MESSAGES else None,
                chat_host=self._chat_wire_host(deployment),
            ),
            options,
            opened,
        )
        native_body = (
            None
            if rebuilt
            else native_messages_body(
                value,
                admitted,
                deployment,
                body,
                stream=stream,
                stop_emulated=emulates_stop_sequences(deployment["operation"]),
                replay_types=(
                    NATIVE_REPLAY_STATE_TYPES.get(wire["continuationDomainId"], ())
                    if any(
                        loss.target == "provider_history_without_reasoning"
                        and loss.action == "omit"
                        for loss in decision.degradations
                    )
                    else None
                ),
                unsigned_calls=any(
                    loss.target == CALLS_WITHOUT_SIGNATURE for loss in decision.degradations
                ),
            )
        )
        if native_body is not None:
            # The native body may omit the required upstream maximum. Reuse the
            # same admitted ceiling resolved by the canonical encoder.
            if "max_tokens" in body:
                native_body.setdefault("max_tokens", body["max_tokens"])
            body = self._resolve_secrets(native_body, options, opened)
        if dialect == RESPONSES and (
            deployment.get("_custom") or group["clientDialectId"] != RESPONSES
        ):
            # Stored turns belong to the Router; the custom provider gets full history.
            # A Chat or Messages client cannot name a stored response at all.
            body["store"] = False
        cache_host = self._chat_cache_host(deployment)
        cache_headers = scope_prompt_cache(
            body,
            {**admitted, "model": deployment["upstreamModelId"]},
            "operator"
            if deployment.get("_custom") and dialect == RESPONSES
            else deployment["providerId"],
            dialect,
            self._owner,
            header=cache_host.get("promptCacheKeyHeader"),
            chat_body_key=cache_host.get("promptCacheKeyBody", False),
        )
        request_betas = (
            [*native_messages_betas(value), *anthropic_request_betas(admitted)]
            if dialect == MESSAGES
            else []
        )
        # Analysis reported any beta the host answers with a 400; none is ever sent.
        refused = refused_beta_issues(
            request_betas, refused_betas(deployment), deployment["providerId"]
        )
        if refused:
            raise FidelityError(refused, "request")
        envelope = messages_envelope(deployment)
        if envelope is not None:
            body = enveloped_messages_body(body, envelope, request_betas)
            if envelope.get("betas") == "body":
                request_betas = []
        return _PreparedAttempt(
            deployment=deployment,
            admitted=admitted,
            decision=decision,
            chat_echo_omitted=chat_echo_omitted,
            body=body,
            sensitive_values=opened,
            request_betas=request_betas,
            cache_headers=cache_headers,
            preservation=preservation,
            lease_ttl=self._lease_ttl(group),
            native_fallback=native_fallback,
            stop_sequences=stop_sequences(request)
            if emulates_stop_sequences(deployment["operation"])
            else (),
        )

    async def _native_fallback(
        self, value: Any, request: Json, deployment: Json, group: Json
    ) -> NativeFallback | None:
        sent = native_messages_snapshot(value)
        if sent is None:
            return None
        body = asked_messages_body(sent)
        selected = body.get("fallbacks")
        kind = (
            "credit"
            if body.get("fallback_credit_token") is not None
            else ("default" if selected == "default" else "named")
        )
        if kind == "named" and not selected:
            return None
        if deployment.get("_custom") or deployment["operation"]["providerDialectId"] != MESSAGES:
            refuse("$.fallbacks", "provider-managed fallback requires a compiled native target")
        wire = member_slice(group, deployment)
        # The provider applies a stop to whichever model serves, and a model whose host matches
        # one in its reasoning ends the answer there; a delegated reply is published as the
        # provider sent it, so the Router cannot cut it instead. A named chain keeps the stop
        # only when every model in it ends just its answer at one; a default or credited
        # fallback serves a model the request does not name, which no reviewed fact covers.
        stopped = any(body.get("stop_sequences") or ())
        if stopped and (kind != "named" or emulates_stop_sequences(deployment["operation"])):
            refuse("$.stop", _FALLBACK_STOP)
        roots, model_group = self._plan(request["model"], (MESSAGES,))
        filtered = bool(model_group) and any(
            "filter" in step for step in model_group["modelGroupStrategy"]["strategy"]["pipeline"]
        )
        ranked = self._rank(
            roots,
            model_group,
            request=request,
            native_default=self.facts["anthropic"]["adaptiveDefaultEffort"],
        )
        qualifying = {
            self._deployments[key]["modelId"] for root in ranked for key in root["deploymentIds"]
        }
        excluded = bool(model_group) and any(
            member["modelId"] not in qualifying for member in model_group["models"]
        )
        if kind == "default" and "_permittedProviders" in group and model_group is not None:
            raise provider_confined(model_group)
        if kind == "default" and (filtered or excluded):
            refuse("$.fallbacks", "provider-default delegation cannot enforce ModelGroup selection")
        # The Group offers what any member offers; each dispatch is judged by its own member, so
        # a member that does not offer the requested fallback is passed over, and the request is
        # refused only when no member offers it.
        if kind == "default" and any(
            "routing.provider-managed-fallback.default" not in self._capabilities(operation, {})
            for operation in (wire, deployment["operation"])
        ):
            refuse(
                "$.fallbacks", "provider-managed default policy is not reviewed for this dispatch"
            )
        offered = authority_targets(deployment["operation"], self._behaviors, self._domains)
        allowed = authority_targets(wire, self._behaviors, self._domains) & offered
        targets: list[Json] = []
        seen = {deployment["upstreamModelId"]}
        named_targets: list[Json] = selected if is_array(selected) else []
        if named_targets:
            if set(body) - {
                "model",
                "system",
                "messages",
                "temperature",
                "top_p",
                "max_tokens",
                "stream",
                "stop_sequences",
                "tools",
                "tool_choice",
                "thinking",
                "output_config",
                "metadata",
                "context_management",
                "fallbacks",
            }:
                refuse("$.fallbacks", "effective fallback control lacks installed capability")
            if (body.get("context_management") or Json()).get("edits"):
                refuse(
                    "$.fallbacks.context_management",
                    "effective fallback context edits are not installed",
                )

            def cached(block: Json) -> bool:
                return "cache_control" in block or (
                    block.get("type") == "tool_result"
                    and is_array(block.get("content"))
                    and any(cached(child) for child in block["content"])
                )

            blocks: list[Json] = [
                *body.get("tools", []),
                *(body["system"] if is_array(body.get("system")) else []),
            ]
            blocks.extend(
                block
                for message in body["messages"]
                if is_array(message["content"])
                for block in message["content"]
            )
            if any(cached(block) for block in blocks):
                refuse(
                    "$.fallbacks.cache_control",
                    "effective fallback cache controls are not installed",
                )
        for index, entry in enumerate(named_targets):
            path = f"$.fallbacks[{index}]"
            # A member that does not offer this target is passed over before any account match
            # is required of it, so a member on another account never vetoes the request; it is
            # refused only when no member offers the target.
            if not any(
                candidate["modelId"] in offered
                for candidate in self._deployments.values()
                if candidate["enabled"] and candidate["upstreamModelId"] == entry["model"]
            ):
                refuse(path + ".model", "this member does not offer the native fallback target")
            candidates: dict[str, tuple[Json, Json]] = {}
            for candidate_group in self._groups.values():
                if not candidate_group["enabled"] or candidate_group["clientDialectId"] != MESSAGES:
                    continue
                operation = next(
                    (
                        slice
                        for slice in candidate_group["operations"]
                        if slice["providerDialectId"] == wire["providerDialectId"]
                    ),
                    None,
                )
                if operation is None or any(
                    operation.get(key) != wire.get(key)
                    for key in (
                        "nativeOperationId",
                        "requestContractId",
                        "replayContractId",
                    )
                ):
                    continue
                for key in candidate_group["deploymentIds"]:
                    candidate = self._deployments[key]
                    if (
                        not candidate["enabled"]
                        or candidate["upstreamModelId"] != entry["model"]
                        or not same_account(candidate, deployment)
                    ):
                        continue
                    target_operation = next(
                        (
                            item
                            for item in candidate["operations"]
                            if item["operationId"] == operation["operationId"]
                            and item["providerDialectId"] == operation["providerDialectId"]
                        ),
                        None,
                    )
                    if target_operation is not None:
                        candidates[key] = (
                            {**candidate, "operation": target_operation},
                            candidate_group,
                        )
            if not candidates:
                # The target's upstream name is not on this member's own API, origin, tenant and
                # credential (another API may offer the same model under another name): this
                # member is passed over, like one that does not offer the target.
                refuse(path + ".model", "this member has no local native fallback target")
            if len(candidates) != 1 or entry["model"] in seen:
                refuse(
                    path + ".model",
                    "native fallback target is outside admitted authority or capability",
                )
            candidate, candidate_group = next(iter(candidates.values()))
            if stopped and emulates_stop_sequences(candidate["operation"]):
                refuse("$.stop", _FALLBACK_STOP)
            if model_group:
                target_member = next(
                    (
                        entry
                        for entry in model_group["models"]
                        if entry["modelId"] == candidate["modelId"]
                    ),
                    Json(),
                )
                for providers in (
                    group.get("_permittedProviders"),
                    permitted_providers(model_group, target_member),
                ):
                    if providers is not None and candidate["providerId"] not in providers:
                        raise provider_confined(model_group)
            if candidate["modelId"] not in allowed or not self.deployment_ready(candidate):
                refuse(
                    path + ".model",
                    "native fallback target is outside admitted authority or capability",
                )
            if (
                model_group
                and candidate["modelId"] not in qualifying
                and (
                    filtered
                    or any(
                        member["modelId"] == candidate["modelId"]
                        for member in model_group["models"]
                    )
                )
            ):
                refuse(path + ".model", "ModelGroup strategy excludes the native fallback target")
            seen.add(entry["model"])
            if any(
                key in entry and entry[key] is None
                for key in ("max_tokens", "thinking", "output_config", "speed")
            ):
                refuse(path, "null fallback override has no installed effective-control contract")
            for key in ("thinking", "output_config"):
                if (
                    entry.get(key) is not None
                    and body.get(key) is not None
                    and set(body[key]) - set(entry[key])
                ):
                    refuse(path + "." + key, "partial fallback override hides inherited controls")
            effective_body = {**body, **entry}
            effective_body.pop("fallbacks", None)
            effective_body.pop("fallback_credit_token", None)
            if effective_body.pop("speed", "standard") != "standard":
                refuse(path + ".speed", "effective fallback speed lacks installed capability")
            effective = messages_request(effective_body)
            candidate_wire = member_slice(candidate_group, candidate)
            caps = self._member_capabilities(candidate_wire, candidate)
            admit_native_messages(effective, candidate, caps)
            admitted, decision, _ = self._admit(
                request_dict(effective),
                candidate,
                candidate_group,
                candidate_wire,
                "strict",
                preserved=True,
            )
            if decision.degradations:
                refuse(path, "native fallback target requires unmodified effective controls")
            budget = (admitted.get("reasoning") or Json()).get("budgetTokens")
            maximum = admitted.get("maxOutputTokens", candidate["limits"].get("maxOutputTokens"))
            if budget is not None and (maximum is None or budget >= maximum):
                refuse(
                    path + ".thinking.budget_tokens",
                    "fallback thinking budget exceeds its output maximum",
                )
            encode_request(admitted, candidate, self.facts, stream=False, fidelity="strict")
            targets.append(candidate)
        plan = NativeFallback(
            sent,
            deployment,
            targets,
            kind,
            self._leases,
            self._owner,
            request["model"],
            self.authority["contentDigest"],
            self._now,
            self._lease_ttl(group),
            self._continuation_target,
        )
        await plan.admit_history()
        return plan

    async def count_tokens(
        self,
        value: CanonicalResponseRequest | Mapping[str, Any],
        options: CallOptions | None = None,
    ) -> tuple[int, bool, FidelityDecision | None]:
        """Admit a Messages count without generation, retries, or continuation writes."""
        options = _call_options(options, self._default_providers)
        original = inline_data_urls(request_dict(value))
        host = self._request_host(original, MESSAGES, options, count=True)
        return await host._count_tokens(value, options, original)

    async def _count_tokens(
        self,
        value: CanonicalResponseRequest | Mapping[str, Any],
        options: CallOptions,
        original: Json,
    ) -> tuple[int, bool, FidelityDecision | None]:
        from tokedex.core.errors import NetworkError, ProviderError

        deadline = CallDeadline(options.timeout_ms, options.cancel)

        async def count() -> tuple[int, bool, FidelityDecision | None]:
            roots, model_group = self._plan(
                original["model"],
                (MESSAGES,),
                pin=options.providers,
                order=self.provider_order_for(original["model"], options.provider_order),
                request=original,
                fidelity=options.fidelity,
                preserved=native_request_preservation(value) is not None,
            )
            groups = [self._capability_group(root, original, model_group, None) for root in roots]
            if model_group is not None:
                qualifying = {group["groupId"] for group in self._rank(groups, model_group)}
                groups = [group for group in groups if group["groupId"] in qualifying]
            carriers = bind_file_references(
                original,
                self._reachable_groups(groups),
                self._deployments,
                None,
                self.deployment_ready,
            )
            issues: list[FidelityIssue] = []
            accounts: AccountCache = {}
            for group in groups:
                policy = requested_policy(original.get("fidelity"), options.fidelity)
                for key in group["deploymentIds"]:
                    member = self._deployments[key]
                    if (
                        not self.deployment_ready(member)
                        or carriers is not None
                        and key not in carriers
                    ):
                        continue
                    operation = deployment_operation(member)
                    deployment: Json = {**member, "operation": operation, "_countTokens": True}
                    native = native_messages_snapshot(value)
                    if operation["providerDialectId"] == MESSAGES and native is not None:
                        for field in ("fallbacks", "fallback_credit_token"):
                            if native.get(field) is not None:
                                refuse(
                                    "$." + field, "generation-only control on native token counting"
                                )
                    try:
                        attempt = await self._prepare_candidate(
                            value,
                            original,
                            copy.deepcopy(original),
                            deployment,
                            group,
                            policy,
                            options,
                            chat_lane=False,
                            stream=False,
                        )
                    except FidelityError as error:
                        issues.extend(error.issues)
                        continue
                    decision = attempt.decision
                    report = (
                        decision
                        if (
                            policy == "best_effort"
                            or decision.fidelity != "native"
                            or decision.degradations
                            or decision.issues
                        )
                        else None
                    )
                    dialect = operation["providerDialectId"]
                    estimated = estimate_input_tokens(
                        attempt.admitted,
                        drop_cache_breakpoints=native is not None and dialect != MESSAGES,
                    )
                    if (
                        deployment.get("_custom")
                        or deployment.get("nativeTransport") is not None
                        or dialect not in {MESSAGES, GOOGLE}
                    ):
                        return estimated, True, report
                    try:
                        headers = await self._headers(attempt, accounts, options.cancel)
                        endpoint = self._url(attempt, False)
                        if dialect == MESSAGES:
                            endpoint += "/count_tokens"
                            fields = {
                                "model",
                                "messages",
                                "system",
                                "tools",
                                "tool_choice",
                                "thinking",
                                "mcp_servers",
                                "context_management",
                                "output_config",
                                "output_format",
                            }
                            body = {
                                key: child for key, child in attempt.body.items() if key in fields
                            }
                            field = "input_tokens"
                        else:
                            endpoint = endpoint.removesuffix(":generateContent") + ":countTokens"
                            body = {
                                "generateContentRequest": {
                                    "model": "models/"
                                    + deployment.get("wireModelId", deployment["upstreamModelId"]),
                                    **attempt.body,
                                }
                            }
                            field = "totalTokens"
                        deadline.check(deployment["providerId"], deployment["upstreamModelId"])
                        with self._preservation_permit(attempt.preservation) as permit:
                            response = await send_json(
                                self._client,
                                endpoint,
                                headers,
                                body,
                                RequestContext(
                                    cancel=options.cancel or CancelToken(),
                                    timeout_ms=deadline.remaining_ms(),
                                    native_request_preservation_permit=permit,
                                ),
                                sign_request=attempt.signer,
                                isolated=attempt.federated,
                            )
                        try:
                            if not response.is_success:
                                self._http_error(response, attempt)
                            try:
                                result: Any = response.json()
                            except ValueError:
                                raise invalid_response(
                                    deployment["providerId"], deployment["upstreamModelId"]
                                ) from None
                            number = result.get(field) if is_object(result) else None
                            if (
                                not isinstance(number, (int, float))
                                or isinstance(number, bool)
                                or isinstance(number, float)
                                and not number.is_integer()
                                or not 0 <= number <= 2**53 - 1
                            ):
                                raise invalid_response(
                                    deployment["providerId"], deployment["upstreamModelId"]
                                )
                            return int(number), False, report
                        finally:
                            await response.aclose()
                    except NetworkError as error:
                        if error.data.subkind == "Abort":
                            raise
                        return estimated, True, report
                    except ProviderError as error:
                        if error.data.invalid_response or error.data.subkind in {
                            "RateLimit",
                            "ServerError",
                            "ServiceUnavailable",
                        }:
                            return estimated, True, report
                        raise
            if issues:
                raise FidelityError(issues, "request")
            raise GatewayError("NotFound", "no credential-ready count deployment")

        return await deadline.wait(original["model"], count)

    async def create(
        self,
        value: CanonicalResponseRequest | Mapping[str, Any],
        options: CallOptions | None = None,
        *,
        dialects: tuple[str, ...] = (RESPONSES, CHAT, MESSAGES, GOOGLE),
        chat_lane: bool = False,
        deadline: CallDeadline | None = None,
    ) -> CanonicalResponse:
        options = _call_options(options, self._default_providers)
        original = inline_data_urls(request_dict(value))
        self._refuse_background(original)
        if original.get("candidateCount") not in (None, 1):
            refuse("$.candidateCount", "A single-response operation requires one candidate")
        deadline = deadline or CallDeadline(options.timeout_ms, options.cancel)
        host = self._request_host(original, next(iter(dialects), ""), options)

        async def receive() -> CanonicalResponse:
            async with closing_stream(
                host._execute(
                    value, original, options, deadline, dialects, stream=False, chat_lane=chat_lane
                )
            ) as results:
                return cast(CanonicalResponse, await anext(results))

        return await deadline.wait(original.get("model", ""), receive)

    async def stream(
        self,
        value: CanonicalResponseRequest | Mapping[str, Any],
        options: CallOptions | None = None,
        *,
        dialects: tuple[str, ...] = (RESPONSES, CHAT, MESSAGES, GOOGLE),
        commits_public_output: Callable[[Json], bool] | None = None,
        stream_projection: Callable[[str], Callable[[CanonicalStreamEvent], list[Any]]]
        | None = None,
        chat_lane: bool = False,
    ) -> AsyncIterator[CanonicalStreamEvent]:
        options = _call_options(options, self._default_providers)
        source = inline_data_urls(request_dict(value))
        original = {**source, "stream": True}
        self._refuse_background(original)
        if original.get("candidateCount") not in (None, 1):
            refuse("$.candidateCount", "A single-response operation requires one candidate")
        deadline = CallDeadline(options.timeout_ms, options.cancel)
        host = self._request_host(source, next(iter(dialects), ""), options)
        async with closing_stream(
            host._execute(
                value,
                original,
                options,
                deadline,
                dialects,
                stream=True,
                commits_public_output=commits_public_output,
                stream_projection=stream_projection,
                chat_lane=chat_lane,
            )
        ) as events:
            while True:
                try:
                    event = await deadline.wait(source.get("model", ""), lambda: anext(events))
                except StopAsyncIteration:
                    return
                yield cast(CanonicalStreamEvent, event)

    async def invoke(
        self,
        value: Json | CanonicalResponseRequest,
        options: CallOptions,
        dialect: str,
        *,
        projection: Callable[[str], Callable[[ModelStreamEvent], list[Json]]] | None = None,
    ) -> AsyncIterator[ModelInvocationResult | ModelStreamEvent]:
        """Serve an invocation whose results have zero, one, or multiple candidates."""
        options = _call_options(options, self._default_providers)
        original = inline_data_urls(request_dict(value))
        self._refuse_background(original)
        deadline = CallDeadline(options.timeout_ms, options.cancel)
        host = self._request_host(original, dialect, options)
        async with closing_stream(
            host._execute(
                value,
                original,
                options,
                deadline,
                (dialect,),
                stream=projection is not None,
                invocation=True,
                invocation_projection=projection,
            )
        ) as outputs:
            while True:
                try:
                    output = await deadline.wait(original["model"], lambda: anext(outputs))
                except StopAsyncIteration:
                    return
                assert isinstance(output, ModelInvocationResult | ModelStreamEvent)
                yield output

    def _custody_holder(self, request: Json, dialects: tuple[str, ...]) -> bool:
        """Whether custody could hold this request's tool calls. A public tool
        handle needs its lease only there: any other Group, such as a Claude
        Group a client switched to after Gemini made the call, never had its
        state, so the handle is an opaque call id."""
        try:
            groups, _ = self._plan(request["model"], dialects, request=request)
        except (GatewayError, FidelityError):
            # The route's own refusal follows when candidates are planned.
            return True
        for group in groups:
            if supports_tool_custody(group):
                return True
            alternate = self._enabled_transport_alternate(group)
            if alternate is not None and supports_tool_custody(alternate):
                return True
        return False

    async def _open_tool_custody(
        self,
        public_input: list[Json],
        request: Json,
        dialects: tuple[str, ...],
        group: Json,
        restored: StoredContinuation | None,
        token: str,
        options: CallOptions,
    ) -> tuple[ToolCustody | None, ResponseReservation | None, CallOptions]:
        if (
            len(dialects) != 1
            or not supports_tool_custody(group)
            or not (
                request.get("tools")
                or restored is not None
                or has_public_tool_handles(public_input)
            )
        ):
            if restored is not None:
                refuse("$.input", "public tool custody is outside the selected route")
            return None, None, options
        expires = self._now() + self._lease_ttl(group)
        ancestry: list[str] = []
        if restored is not None:
            expires = min(expires, restored.expires_at)
            ancestry = [*(restored.tool_custody or {}).get("ancestry", []), restored.response_id]
        custody = ToolCustody(
            comparable_history(public_input),
            request,
            dialects[0],
            self._owner,
            self.authority["contentDigest"],
            self._store,
            expires,
            ancestry=ancestry,
        )
        custody.check()
        lease_seconds = min(self._ttl, 300)
        await self._store.reserve(
            self._owner, custody.record_id, token, self._now() + lease_seconds
        )
        reservation = ResponseReservation(
            self._store,
            self._owner,
            custody.record_id,
            token,
            lease_seconds,
            self._now,
            options.cancel,
        )
        return custody, reservation, replace(options, cancel=reservation.cancel)

    async def _execute(
        self,
        value: CanonicalResponseRequest | Mapping[str, Any],
        original: Json,
        options: CallOptions,
        deadline: CallDeadline,
        dialects: tuple[str, ...],
        *,
        stream: bool,
        commits_public_output: Callable[[Json], bool] | None = None,
        stream_projection: Callable[[str], Callable[[CanonicalStreamEvent], list[Any]]]
        | None = None,
        chat_lane: bool = False,
        invocation: bool = False,
        invocation_projection: Callable[[str], Callable[[ModelStreamEvent], list[Json]]]
        | None = None,
    ) -> AsyncGenerator[
        CanonicalResponse | CanonicalStreamEvent | ModelInvocationResult | ModelStreamEvent
    ]:
        # Buffered and streamed calls share admission, attempt budgets, fallback
        # and reservation lifetime. Only native delivery differs.
        token = secrets.token_hex(16)
        accounts: AccountCache = {}
        reservation: ResponseReservation | None
        request, resume, reservation = await self._resume(original, token, accounts, options.cancel)
        public_input = items(request)
        tool_resume: StoredContinuation | None = None
        if (
            len(dialects) == 1
            and dialects[0] in {CHAT, MESSAGES}
            and has_public_tool_handles(public_input)
            and self._custody_holder(request, dialects)
        ):
            request, tool_resume = await restore_tool_custody(
                request,
                dialects[0],
                self._owner,
                self.authority["contentDigest"],
                self._store,
                self._now,
                requested_policy(request.get("fidelity"), options.fidelity),
            )
            if tool_resume is not None:
                member = self._deployments.get(tool_resume.deployment_id)
                if (
                    member is None
                    or tool_resume.account_digest
                    != (await self._accounts.continuation(member, accounts))[1]
                ):
                    refuse("$.input", "public tool custody provider account is no longer installed")
                lookup = self._lease_lookup(request)
                leases = await self._leases.resolve(lookup)
                leased = {
                    key["callId"]
                    for lease in leases
                    for key in lease["keys"]
                    if key["type"] == "tool_call"
                }
                if any(key["callId"] not in leased for key in lookup["keys"]):
                    refuse("$.input", "public tool custody native continuation lease is expired")
        if reservation is not None:
            options = replace(options, cancel=reservation.cancel)
        attempts = _RouteAttempts()
        committed = False
        last: Exception | None = None
        refusal: tuple[int, Exception] | None = None
        model_group = self._model_group(request["model"])
        announced = False

        def announce(deployment: Json, group: Json) -> None:
            # Once per call, for the deployment whose answer the call returns.
            nonlocal announced
            if announced or options.on_served is None:
                return
            announced = True
            strategy = (
                model_group["modelGroupStrategy"].get("modelGroupStrategyId")
                if model_group is not None
                else group.get("routingStrategy", {}).get("routingStrategyId")
            )
            alternative = self._api_choices.get((request["model"], deployment["providerId"]))
            options.on_served(
                Served(
                    provider=deployment["providerId"],
                    upstream_model=deployment["upstreamModelId"],
                    deployment=deployment["deploymentId"],
                    strategy=strategy,
                    api_selection=(
                        f"{alternative} because Messages requires an output limit"
                        if alternative and self._without_limit is None
                        else None
                    ),
                )
            )

        authored_order = (
            {member["modelId"]: position for position, member in enumerate(model_group["models"])}
            if model_group is not None
            else {}
        )
        large_stored_input = (
            request.get("store") is not False
            and (len(dialects) != 1 or dialects == (RESPONSES,))
            and not chat_lane
            and isinstance(request.get("input"), str | list)
            and exceeds_response_record(items({"input": request.get("input")}))
        )
        refused_storage = False
        # The first admitted attempt fixes the degradations the caller is told about; a retry or
        # fallback goes only to a member that would lose nothing else.
        degradation_set: frozenset[tuple[str, str]] | None = None
        try:
            candidates = await self._candidates(
                request,
                dialects,
                tool_resume or resume,
                accounts,
                options.fidelity,
                self.facts["anthropic"]["adaptiveDefaultEffort"]
                if native_messages_snapshot(value) is not None
                else None,
                attempts=attempts,
                native_preservation=native_request_preservation_capability(value) is not None,
                large_stored_input=large_stored_input,
                pin=options.providers,
                order=self.provider_order_for(request["model"], options.provider_order),
                follow_up=is_follow_up_turn(
                    original, continuation=resume is not None or tool_resume is not None
                ),
                stream=stream,
                deadline=deadline,
            )
            for deployment, group in candidates:
                route = _route_key(group)
                if attempts.pending_wait_ms is not None:
                    await self._retry_wait(attempts, deployment, group, token, options, deadline)
                policy = requested_policy(request.get("fidelity"), options.fidelity)
                if large_stored_input and group["continuationPolicyId"] == "canonical-history":
                    refused_storage = True
                    continue
                try:
                    attempt = await self._prepare_candidate(
                        value,
                        original,
                        request,
                        deployment,
                        group,
                        policy,
                        options,
                        chat_lane=chat_lane is True,
                        stream=stream,
                        fixed_degradations=degradation_set,
                    )
                except _UnstableDegradationReport:
                    # Passed over silently: the failure that led here stays the one reported.
                    continue
                except (FidelityError, GatewayError) as error:
                    if isinstance(error, GatewayError) and error.kind not in {
                        "BadRequest",
                        "UnsupportedRequest",
                    }:
                        raise
                    position = authored_order.get(group.get("canonicalModelId", ""), 0)
                    if refusal is None or position < refusal[0]:
                        refusal = position, error
                    continue
                admitted = attempt.admitted
                decision: FidelityDecision = attempt.decision
                translate_search = translates_search(decision.degradations)
                search_id = (
                    search_ids(self._search_scope, deployment["deploymentId"], request.get("tools"))
                    if translate_search and deployment["operation"]["providerDialectId"] == MESSAGES
                    else None
                )
                if model_group is None and degradation_set is None:
                    degradation_set = _degradation_set(decision.degradations)
                custody, custody_reservation, execution_options = await self._open_tool_custody(
                    public_input, request, dialects, group, tool_resume, token, options
                )
                contract: Json = (
                    group.get("_rootProjection") or group.get("projectionContract") or {}
                )
                omissions = {
                    rule["kind"]
                    for rule in contract.get("responseOutputOmissions", [])
                    # Custody replays a stream's own events, with the state it keeps taken out.
                    if (custody is None or not stream)
                    and rule["providerDialectId"] == deployment["operation"]["providerDialectId"]
                }
                output_projection = (
                    ResponseProjection(
                        decision, omissions, chat_echo_omitted=attempt.chat_echo_omitted
                    )
                    if not chat_lane and not invocation and (omissions or attempt.chat_echo_omitted)
                    else None
                )
                # A caller on another API than the Messages wire serving this attempt.
                translated = deployment["operation"]["providerDialectId"] == MESSAGES and (
                    group["clientDialectId"] != MESSAGES or chat_lane
                )
                saw_call = False
                # Types of the stream events nobody has named, as the provider wrote them.
                unknown_events: list[str] = []
                holds = stream and holds_completed_calls(
                    group["clientDialectId"],
                    request,
                    deployment["operation"]["providerDialectId"],
                    chat_lane=chat_lane,
                )
                deadline.check(deployment["providerId"], deployment["upstreamModelId"])
                attempts.begin(route)
                key = deployment["deploymentId"]
                decoder: NativeStream | None = None
                projection: CustomToolStreamProjection | None = None
                public_projection = None
                response_id = ""
                if stream and not invocation:
                    decoder = NativeStream(
                        deployment["operation"]["providerDialectId"],
                        deployment["providerId"],
                        deployment["upstreamModelId"],
                        chat_host=self._chat_wire_host(deployment),
                        exact_reasoning_aliases=_exact_reasoning_aliases(deployment),
                        serving_google=stream_projection is not None and not chat_lane,
                        translate_search=translate_search,
                        search_id=search_id,
                        native_observer=attempt.native_fallback.observe_stream
                        if attempt.native_fallback is not None
                        else None,
                    )
                    response_id = "resp_" + secrets.token_hex(16)
                    projection = CustomToolStreamProjection(
                        self._custom_projection(admitted, deployment)
                    )
                    public_projection = (
                        stream_projection(deployment["providerId"])
                        if stream_projection is not None
                        else None
                    )
                final_response: CanonicalResponse | None = None
                refused_turn = False
                completed_invocation: Json | None = None
                attempt_error: Exception | None = None
                provider_boundary = True
                started = self._now()
                try:
                    started = await self._attempt_started(
                        deployment, group, admitted, token, stream=stream
                    )
                    if invocation:
                        hosted_invocation = request["model"] in self._hosted_model_groups
                        dialect = deployment["operation"]["providerDialectId"]
                        provider, model = deployment["providerId"], deployment["upstreamModelId"]
                        host = self._chat_wire_host(deployment)
                        if invocation_projection is not None:
                            model_stream = NativeModelStream(
                                dialect,
                                provider,
                                model,
                                expected_candidates=admitted.get("candidateCount"),
                                chat_host=host,
                                exact_reasoning_aliases=_exact_reasoning_aliases(deployment),
                            )
                            project = invocation_projection(deployment["providerId"])
                            held_packets = CompletedCallHold[ModelStreamEvent]()
                            observed: Json = {
                                "responses": [],
                                "coordinates": [],
                                "fidelity": decision.model_dump(by_alias=True, exclude_unset=True),
                            }
                            native_packets = self._stream_native(
                                attempt, execution_options, deadline, model_stream, accounts
                            )
                            if attempt.stop_sequences:
                                native_packets = stopped_model_stream(
                                    native_packets, attempt.stop_sequences
                                )
                            async with closing_stream(native_packets) as packets:
                                async for packet in packets:
                                    event = packet.model_copy(update={"fidelity": decision})
                                    inner = event.event
                                    if isinstance(inner, CanonicalStreamEvent) and (
                                        inner.type == "opaque"
                                    ):
                                        unknown_events.append(str(inner.native_type))
                                    if isinstance(inner, CanonicalStreamEvent) and inner.item:
                                        saw_call |= inner.item["type"] in {
                                            "function_call",
                                            "custom_tool_call",
                                        }
                                    if (
                                        hosted_invocation
                                        and isinstance(inner, CanonicalStreamEvent)
                                        and inner.type == "response.output_item.done"
                                        and inner.item is not None
                                        and inner.item["type"]
                                        in {"function_call", "custom_tool_call"}
                                    ):
                                        call = dict(inner.item)
                                        arguments = call.get("arguments")
                                        if call["type"] == "function_call" and (
                                            not isinstance(arguments, str)
                                            or not is_object(json.loads(arguments))
                                        ):
                                            raise ValueError(
                                                "provider function arguments must be a JSON object"
                                            )
                                        provider_boundary = False
                                        committed = (
                                            await self._persist_calls(request, [call], attempt)
                                        ) or committed
                                        provider_boundary = True
                                    if isinstance(inner, CanonicalStreamEvent) and inner.type in {
                                        "response.completed",
                                        "response.incomplete",
                                        "response.failed",
                                    }:
                                        response = CanonicalResponse.model_validate(inner.response)
                                        self._validate_terminal(response)
                                        if (
                                            translated
                                            and is_schema_failure(response)
                                            and not saw_call
                                            and not has_call(response)
                                        ):
                                            decision = failed_report(decision)
                                            event = event.model_copy(update={"fidelity": decision})
                                        elif translated and is_schema_failure(response):
                                            await self._lifecycle(
                                                "chunk",
                                                deployment,
                                                group,
                                                token,
                                                event=event.model_dump(
                                                    by_alias=True, exclude_unset=True
                                                ),
                                            )
                                            raise RefusedTurn(response)
                                        if inner.type != "response.failed":
                                            unusual = answer_report(
                                                group["clientDialectId"],
                                                dialect,
                                                [response],
                                                unknown_events=unknown_events,
                                                # The first candidate's ending carries the usage
                                                # of the whole call.
                                                usage_reported=bool(event.response_index)
                                                or response.usage is not None
                                                or (event.invocation or Json()).get("usage")
                                                is not None,
                                            )
                                            if unusual:
                                                decision = unusual.on(decision)
                                                event = event.model_copy(
                                                    update={"fidelity": decision}
                                                )
                                                if options.on_response_projection_report:
                                                    options.on_response_projection_report(decision)
                                        provider_boundary = False
                                        await self._persist(
                                            request, response, attempt, group, chat_lane=True
                                        )
                                        provider_boundary = True
                                        if self._observer is not None:
                                            observed["responses"].append(
                                                response.model_dump(
                                                    by_alias=True, exclude_unset=True
                                                )
                                            )
                                            observed["coordinates"].append(
                                                {
                                                    "inputIndex": event.input_index,
                                                    "responseIndex": event.response_index,
                                                    "candidateIndex": event.candidate_index,
                                                }
                                            )
                                            if event.invocation is not None:
                                                observed["invocation"] = event.invocation
                                    elif not isinstance(inner, CanonicalStreamEvent):
                                        observed.update(
                                            inner.result.model_dump(
                                                by_alias=True, exclude_unset=True
                                            )
                                        )
                                    await self._lifecycle(
                                        "chunk",
                                        deployment,
                                        group,
                                        token,
                                        event=event.model_dump(by_alias=True, exclude_unset=True),
                                    )
                                    public_event = event
                                    if isinstance(inner, CanonicalStreamEvent):
                                        public = self._public_stream_event(inner, deployment, group)
                                        if public is not inner:
                                            public_event = event.model_copy(
                                                update={"event": public}
                                            )
                                    visible = project(public_event)
                                    setattr(event, "_public_events", visible)
                                    provider_boundary = False
                                    ready = held_packets.next(inner.type, event, holds=holds)
                                    provider_boundary = True
                                    if not ready:
                                        continue
                                    committed = committed or bool(visible)
                                    if committed:
                                        announce(deployment, group)
                                    for released in ready:
                                        yield released
                            completed_invocation = observed
                        else:
                            raw = await self._send(attempt, execution_options, deadline, accounts)
                            try:
                                result = decode_invocation(
                                    raw,
                                    dialect,
                                    provider,
                                    model,
                                    chat_host=host,
                                    exact_reasoning_aliases=_exact_reasoning_aliases(deployment),
                                )
                                result = scrubbed_invocation(result, attempt.sensitive_values)
                                if attempt.stop_sequences:
                                    result = stopped_result(result, attempt.stop_sequences)
                                for response in result.responses:
                                    self._validate_terminal(response)
                            except (
                                ValueError,
                                TypeError,
                                KeyError,
                                IndexError,
                                AttributeError,
                            ) as error:
                                raise invalid_response(provider, model, error) from error
                            for response in result.responses:
                                if translated and is_schema_failure(response):
                                    if has_call(response):
                                        raise RefusedTurn(response)
                                    decision = failed_report(decision)
                            unusual = answer_report(
                                group["clientDialectId"],
                                dialect,
                                result.responses,
                                usage_reported=(result.invocation or Json()).get("usage")
                                is not None
                                or any(row.usage is not None for row in result.responses),
                            )
                            if unusual:
                                decision = unusual.on(decision)
                                if options.on_response_projection_report:
                                    options.on_response_projection_report(decision)
                            provider_boundary = False
                            for response in result.responses:
                                await self._persist(
                                    request, response, attempt, group, chat_lane=True
                                )
                            result = result.model_copy(
                                update={
                                    "responses": [
                                        self._public_response(response, deployment, group)
                                        for response in result.responses
                                    ],
                                    "fidelity": decision,
                                }
                            )
                            await self._lifecycle(
                                "completion",
                                deployment,
                                group,
                                token,
                                result=result.model_dump(by_alias=True, exclude_unset=True),
                                durationMs=max(0, (self._now() - started) * 1000),
                            )
                            announce(deployment, group)
                            yield result
                        return
                    if not stream:
                        raw = await self._send(attempt, execution_options, deadline, accounts)
                        deadline.check(deployment["providerId"], deployment["upstreamModelId"])
                        try:
                            if attempt.native_fallback is not None:
                                attempt.native_fallback.observe(raw, streaming=False)
                            response = decode_response(
                                raw,
                                deployment["operation"]["providerDialectId"],
                                deployment["providerId"],
                                deployment["upstreamModelId"],
                                chat_host=self._chat_wire_host(deployment),
                                exact_reasoning_aliases=_exact_reasoning_aliases(deployment),
                                translate_search=translate_search,
                                search_id=search_id,
                            )
                            if attempt.stop_sequences:
                                response = stopped_response(response, attempt.stop_sequences)
                            # The public view below drops the native reason this reads.
                            schema_failed = is_schema_failure(response)
                            unusual = self._answer_report(response, deployment, group, attempt)
                            response = self._public_response(
                                scrubbed_response(response, attempt.sensitive_values),
                                deployment,
                                group,
                            )
                            if _hides_failed_response(group) and failed_without_answer(response):
                                raise reported_failure(
                                    deployment["providerId"],
                                    deployment["upstreamModelId"],
                                    response.error,
                                )
                            if deployment["providerId"] == "xai":
                                response = CanonicalResponse.model_validate(
                                    project_response_include(
                                        response.model_dump(by_alias=True, exclude_unset=True),
                                        deployment["providerId"],
                                        admitted.get("include"),
                                    )
                                )
                            response = restore_custom_calls(
                                response, self._custom_projection(admitted, deployment)
                            )
                            self._validate_terminal(response)
                            if attempt.native_fallback is not None:
                                setattr(
                                    response,
                                    "_native_messages_wire",
                                    {
                                        **copy.deepcopy(attempt.native_fallback.raw),
                                        "id": response.id,
                                        "model": attempt.native_fallback.serving,
                                    },
                                )
                        except (
                            ValueError,
                            TypeError,
                            KeyError,
                            IndexError,
                            AttributeError,
                        ) as error:
                            raise invalid_response(
                                deployment["providerId"], deployment["upstreamModelId"], error
                            ) from error
                        if translated and schema_failed:
                            if has_call(response):
                                raise RefusedTurn(response)
                            decision = failed_report(decision)
                            if output_projection:
                                output_projection.record(SCHEMA_FAILURE)
                        if unusual:
                            decision = unusual.on(decision)
                            if output_projection:
                                output_projection.add(unusual)
                        setattr(response, "_fidelity", decision)
                        provider_boundary = False
                        if isinstance(reservation, ResponseReservation):
                            reservation.check()
                        deadline.check(deployment["providerId"], deployment["upstreamModelId"])
                        await self._persist(
                            request,
                            response,
                            attempt,
                            group,
                            chat_lane=chat_lane
                            or (len(dialects) == 1 and dialects != (RESPONSES,)),
                            retain_tool_leases=custody is not None,
                        )
                        public_response = response
                        if custody is not None:
                            assert attempt.account_digest is not None
                            public_response = await custody.finalize(
                                response, deployment, attempt.account_digest, self.revision
                            )
                        if output_projection is not None:
                            committed = True
                            public_response = output_projection.response(public_response)
                        setattr(
                            public_response, "_messages_origin", messages_origin(deployment, group)
                        )
                        await self._attempt_completed(
                            response, decision, deployment, group, token, started
                        )
                        announce(deployment, group)
                        projected_report = (
                            output_projection.report
                            if output_projection is not None and output_projection.report
                            else decision
                            if reports_answer(decision)
                            else None
                        )
                        if projected_report is not None and options.on_response_projection_report:
                            options.on_response_projection_report(projected_report)
                        yield public_response
                        return
                    assert decoder is not None and projection is not None
                    held_events = CompletedCallHold[CanonicalStreamEvent]()
                    native_events = self._stream_native(
                        attempt, execution_options, deadline, decoder, accounts
                    )
                    if attempt.stop_sequences:
                        native_events = stopped_stream(native_events, attempt.stop_sequences)
                    async with closing_stream(native_events) as active_stream:
                        async for native_event in active_stream:
                            if native_event["type"] == "opaque":
                                unknown_events.append(native_event["nativeType"])
                            if native_event["type"] == "response.output_item.added":
                                saw_call |= native_event["item"]["type"] in {
                                    "function_call",
                                    "custom_tool_call",
                                }
                            event = projection.project(native_event)
                            if event is None:
                                continue
                            event = project_response_include(
                                event, deployment["providerId"], admitted.get("include")
                            )
                            failure = _stream_failure(event, deployment, group)
                            if failure is not None and not committed:
                                # A failure the provider reports before anything reached the
                                # caller is not output, so retry and failover apply to it.
                                raise failure
                            if event["type"] == "response.output_item.done" and event["item"][
                                "type"
                            ] in {"function_call", "custom_tool_call"}:
                                item = event["item"]
                                if item["type"] == "function_call" and not is_object(
                                    json.loads(item["arguments"])
                                ):
                                    raise ValueError(
                                        "provider function arguments must be a JSON object"
                                    )
                                provider_boundary = False
                                committed = (
                                    custody is None
                                    and attempt.native_fallback is None
                                    and (
                                        await self._persist_calls(request, [item], attempt)
                                        or committed
                                    )
                                )
                                provider_boundary = True
                            if failure is None and event["type"] in {
                                "response.completed",
                                "response.incomplete",
                                "response.failed",
                            }:
                                response = CanonicalResponse.model_validate(event["response"])
                                response = restore_custom_calls(
                                    response, self._custom_projection(admitted, deployment)
                                )
                                self._validate_terminal(response)
                                response = response.model_copy(update={"id": response_id})
                                setattr(response, "_fidelity", decision)
                                # Keep explicit nullable provider fields on the terminal event
                                # just as on the opening event and buffered reply.
                                event["response"] = response.model_dump(
                                    by_alias=True, exclude_unset=True
                                )
                                if (
                                    translated
                                    and is_schema_failure(response)
                                    and not saw_call
                                    and not has_call(response)
                                ):
                                    decision = failed_report(decision)
                                    setattr(response, "_fidelity", decision)
                                    if output_projection:
                                        output_projection.record(SCHEMA_FAILURE)
                                elif translated and is_schema_failure(response):
                                    event["responseId"] = response_id
                                    await self._lifecycle(
                                        "chunk",
                                        deployment,
                                        group,
                                        token,
                                        event=_observed_event(
                                            CanonicalStreamEvent.model_validate(event), decision
                                        ),
                                    )
                                    raise RefusedTurn(response)
                                if event["type"] != "response.failed" and (
                                    unusual := self._answer_report(
                                        response, deployment, group, attempt, unknown_events
                                    )
                                ):
                                    decision = unusual.on(decision)
                                    setattr(response, "_fidelity", decision)
                                    if output_projection:
                                        output_projection.add(unusual)
                                if reservation is not None:
                                    reservation.check()
                                deadline.check(
                                    deployment["providerId"], deployment["upstreamModelId"]
                                )
                                provider_boundary = False
                                await self._persist(
                                    request,
                                    response,
                                    attempt,
                                    group,
                                    chat_lane=chat_lane
                                    or (len(dialects) == 1 and dialects != (RESPONSES,)),
                                    retain_tool_leases=custody is not None,
                                )
                                if custody is not None:
                                    assert attempt.account_digest is not None
                                    await custody.finalize(
                                        response, deployment, attempt.account_digest, self.revision
                                    )
                                provider_boundary = True
                                final_response = response
                            event["responseId"] = response_id
                            if "response" in event:
                                event["response"]["id"] = response_id
                            projected = CanonicalStreamEvent.model_validate(event)
                            setattr(projected, "_fidelity", decision)
                            if reports_answer(decision):
                                setattr(projected, "_response_projection_report", decision)
                            if custody is not None:
                                provider_boundary = False
                                await self._lifecycle(
                                    "chunk",
                                    deployment,
                                    group,
                                    token,
                                    event=_observed_event(projected, decision),
                                )
                                custody.buffer(projected)
                                if event["type"] not in {
                                    "response.completed",
                                    "response.incomplete",
                                    "response.failed",
                                }:
                                    provider_boundary = True
                                    continue
                                for public_event in custody.events():
                                    if output_projection and output_projection.report:
                                        setattr(
                                            public_event,
                                            "_response_projection_report",
                                            output_projection.report,
                                        )
                                    if public_projection is not None:
                                        public_events = public_projection(
                                            self._public_stream_event(
                                                public_event, deployment, group
                                            )
                                        )
                                        setattr(public_event, "_public_events", public_events)
                                        committed = committed or bool(public_events)
                                    if custody_reservation is not None:
                                        custody_reservation.check()
                                    if committed:
                                        announce(deployment, group)
                                    yield public_event
                                provider_boundary = True
                                continue
                            provider_boundary = False
                            if public_projection is not None:
                                public_view = (
                                    output_projection.event(projected)
                                    if output_projection
                                    else projected
                                )
                                if failure is not None:
                                    # The exception below is the one error the caller gets.
                                    public_events = []
                                elif attempt.native_fallback is not None:
                                    public_events = attempt.native_fallback.drain(
                                        response_id,
                                        terminal=event["type"]
                                        in {
                                            "response.completed",
                                            "response.incomplete",
                                            "response.failed",
                                        },
                                    )
                                elif public_view is not None:
                                    public_events = public_projection(
                                        self._public_stream_event(public_view, deployment, group)
                                    )
                                else:
                                    public_events = []
                                setattr(projected, "_public_events", public_events)
                                commits = bool(public_events)
                            else:
                                commits = (
                                    committed
                                    or commits_public_output is None
                                    or commits_public_output(event)
                                )
                            ready = held_events.next(projected.type, projected, holds=holds)
                            committed = committed or (commits and bool(ready))
                            await self._lifecycle(
                                "chunk",
                                deployment,
                                group,
                                token,
                                event=_observed_event(projected, decision),
                            )
                            if reservation is not None:
                                reservation.check()
                            if committed:
                                announce(deployment, group)
                            for released in ready:
                                yield released
                            provider_boundary = True
                            if failure is not None:
                                raise failure
                except asyncio.CancelledError:
                    # The budget ended this attempt; any other cancellation is not its failure.
                    if deadline.expired():
                        attempt_error = deadline.error(
                            deployment["providerId"], deployment["upstreamModelId"]
                        )
                        if not stream:
                            await self._attempt_error(
                                attempt_error, deployment, group, token, started
                            )
                    raise
                except RefusedTurn as refusal_of_turn:
                    # The turn was billed and can fail the same way again, so it ends as served,
                    # with its usage observed, and no other attempt follows.
                    final_response, refused_turn = refusal_of_turn.response, True
                except Exception as error:
                    data = getattr(error, "data", None)
                    if (
                        deployment.get("_providerHosted")
                        and not self._passthrough
                        and isinstance(data, ProviderErrorData)
                        and (
                            data.provider_code == "model_not_found"
                            or _matches_missing_model(data, original)
                        )
                    ):
                        api = deployment["operation"]["providerDialectId"]
                        error = materialize_router_error(
                            data.model_copy(
                                update={
                                    "message": (
                                        f"The provider refused this model on {api}. "
                                        "Set protocol on the custom model to choose another API."
                                    )
                                }
                            )
                        )
                    error = admitted_error(error, decision if provider_boundary else None)
                    if (output_projection is not None or holds) and not provider_boundary:
                        # Reprojecting a provider result cannot start another paid attempt.
                        committed = True
                    if output_projection and output_projection.report and committed:
                        setattr(error, "response_projection_report", output_projection.report)
                    attempt_error = error
                    if not stream:
                        await self._attempt_error(error, deployment, group, token, started)
                    last = error
                    attempts.last_error = error
                    attempts.dispatched_failures.append((route, group["publicModelId"], error))
                    # A provider running its own fallback chain is not retried in place.
                    attempts.retry_in_place = attempt.native_fallback is None
                    classification = self._failure(
                        error, deployment if provider_boundary else None, original
                    )
                    attempts.last_failure = route
                    attempts.failures[route] = classification
                    data = getattr(error, "data", None)
                    if (
                        isinstance(data, ProviderErrorData)
                        and data.signed_state_rejected is True
                        and self._spans_continuation_domains(group)
                    ):
                        attempts.signer_refusals[route] = key
                    else:
                        attempts.signer_refusals.pop(route, None)
                    if (
                        isinstance(error, ResponseContinuationBoundsError)
                        or committed
                        or (custody is not None and custody.committed)
                        or (
                            attempt.native_fallback is not None
                            and attempt.native_fallback.commit_started
                        )
                        or deadline.expired()
                    ):
                        raise error
                finally:
                    if custody_reservation is not None:
                        await custody_reservation.release()
                    if stream:
                        await self._lifecycle("stream-end", deployment, group, token)
                        if completed_invocation is not None and self._observer is not None:
                            await self._lifecycle(
                                "completion",
                                deployment,
                                group,
                                token,
                                result=completed_invocation,
                                durationMs=max(0, (self._now() - started) * 1000),
                            )
                        if attempt_error is not None:
                            await self._attempt_error(
                                attempt_error, deployment, group, token, started
                            )
                if attempt_error is None:
                    if final_response is not None:
                        await self._attempt_completed(
                            final_response, decision, deployment, group, token, started
                        )
                    if refused_turn:
                        failure = schema_failure_error()
                        if output_projection is not None:
                            failure.response_projection_report = output_projection.report
                        raise failure
                    return
            if last:
                raise self._with_earlier_failure(last, attempts, original) if model_group else last
            if refused_storage:
                raise ResponseContinuationInputTooLargeError()
            if refusal:
                # The walk already considered the configured members in order.
                # A sibling without credentials cannot explain this refusal.
                raise refusal[1]
            raise GatewayError("NotFound", "no enabled deployment has its required credentials")
        finally:
            if isinstance(reservation, ResponseReservation):
                await reservation.release()

    def _with_earlier_failure(
        self, error: Exception, attempts: _RouteAttempts, request: Json
    ) -> Exception:
        """A later ModelGroup member's own failure, such as a provider 400, still decides
        the answer when it ends the walk; the earlier member's failure is reported beside
        it, not hidden. One of the same kind adds nothing the answer does not say."""
        # The earlier candidate's failure: a retry within the Group that ended the walk is
        # that Group's own, as the answer already says.
        earlier = next(
            (
                (model, cause)
                for route, model, cause in reversed(attempts.dispatched_failures)
                if route != attempts.last_failure
            ),
            None,
        )
        ended = (
            not attempts.walk_exhausted
            or attempts.last_failure is None
            or attempts.failures.get(attempts.last_failure) not in attempts.fallback_classes
        )
        if (
            not ended
            or earlier is None
            or self._failure(earlier[1], request=request) == self._failure(error, request=request)
        ):
            return error
        model, cause = earlier
        error.args = (f"{error}; an earlier model, {model}, failed first: {cause}", *error.args[1:])
        return error

    @staticmethod
    def _refuse_background(request: Json) -> None:
        if (
            request.get("background") is True
            or request.get("extensions", {}).get(RESPONSES, {}).get("background") is True
        ):
            raise GatewayError(
                "BadRequest",
                "background execution is not implemented by this release",
                code="BadRequest",
            )

    def _capability_group(
        self, group: Json, request: Json, model_group: Json | None, affinity: str | None
    ) -> Json:
        if model_group is not None:
            return group
        # Each wire's own missing inputs: one that lacks none can serve the request here.
        missing = [
            {
                "input." + capability
                for part, _ in source_parts(request)
                if not (wire["providerDialectId"] == CHAT and chat_inlined_text_file(part))
                for capability in input_requirements(part)
            }
            - self._capabilities(wire, {})
            for wire in group["operations"]
        ]
        unserved = set[str]().union(*missing) if all(missing) else set[str]()
        for route in group.get("routing", {}).get("capabilityRoutes", []):
            target = self._groups[route.get("targetGroupId") or route["groupId"]]
            if target["enabled"] and (
                affinity is not None
                and affinity in target["deploymentIds"]
                or route.get("capabilityId") in unserved
            ):
                # The routed Group keeps the providers the request was confined to, and a
                # pin that leaves it nothing names the providers that can serve the input.
                pin = group.get("_permittedProviders")
                routed = self._confined_group(target, pin, group.get("_providerOrder"))
                if pin is not None and not routed["deploymentIds"]:
                    raise not_served(
                        tuple(sorted(pin)),
                        [
                            self._deployments[key]["providerId"]
                            for key in target["deploymentIds"]
                            if self.deployment_ready(self._deployments[key])
                        ],
                        "not-serving",
                    )
                return routed
        return group

    @staticmethod
    def _failure(
        error: Exception, deployment: Json | None = None, request: Json | None = None
    ) -> str:
        data = getattr(error, "data", None)
        if isinstance(data, AllRoutesFailedErrorData) and data.attempts:
            data = data.attempts[-1].error
        if getattr(data, "invalid_response", None):
            return "invalid-response"
        subkind = getattr(data, "subkind", None)
        if subkind == "RateLimit":
            return "rate-limited"
        if subkind in {"ServerError", "ServiceUnavailable"}:
            return "provider-unavailable"
        # A refused credential or account is the operator's to fix, and another
        # member's account may still serve.
        if isinstance(data, ProviderErrorData) and (
            is_credential_fault(data)
            or data.status_code in {402, 412}
            or (request is not None and _can_fail_over_404(data, request, deployment))
        ):
            return "provider-unavailable"
        if isinstance(error, httpx2.TimeoutException) or subkind == "Timeout":
            return "timeout"
        if isinstance(error, httpx2.TransportError) or subkind in {
            "ConnectionRefused",
            "DnsFailure",
            "Other",
        }:
            return "transport-error"
        if (
            isinstance(data, ProviderErrorData)
            and deployment is not None
            and data.status_code == 400
            and data.upstream is not None
        ):
            trusted = deployment.get("trustedImplementationId")
            upstream = data.upstream
            if trusted == "openai.direct" and not upstream.get("truncated"):
                try:
                    body = json.loads(upstream.get("body", ""))
                except (ValueError, TypeError, RecursionError):
                    body = None
                if (
                    is_object(body)
                    and is_object(native := body.get("error"))
                    and native.get("code") == "context_length_exceeded"
                ):
                    return "context-length-exceeded"
            message = upstream.get("message", "")
            if (
                trusted == "anthropic.direct"
                and data.provider_type == "invalid_request_error"
                and re.match(r"^prompt is too long\b", message, re.ASCII)
            ):
                return "context-length-exceeded"
            if (
                trusted == "google.direct"
                and data.provider_type == "INVALID_ARGUMENT"
                and re.fullmatch(
                    r"The input token count \([0-9]+\) exceeds the maximum number of tokens "
                    r"allowed \([0-9]+\)\.?",
                    message,
                )
            ):
                return "context-length-exceeded"
        return "invalid-response" if isinstance(error, ValueError) else "request-rejected"

    @staticmethod
    def _public_stream_event(
        event: CanonicalStreamEvent, deployment: Json, group: Json
    ) -> CanonicalStreamEvent:
        setattr(event, "_messages_origin", messages_origin(deployment, group))
        if (
            event.type in {"response.completed", "response.incomplete"}
            and event.response is not None
        ):
            response = CompiledEngine._public_response(event.response, deployment, group)
            if response is not event.response:
                return event.model_copy(update={"response": response})
        return event

    @staticmethod
    def _public_response(
        response: CanonicalResponse, deployment: Json, group: Json
    ) -> CanonicalResponse:
        if (
            deployment["operation"]["providerDialectId"] == group["clientDialectId"]
            or response.termination is None
            or "nativeReason" not in response.termination
        ):
            return response
        return response.model_copy(
            update={
                "termination": {
                    key: value
                    for key, value in response.termination.items()
                    if key != "nativeReason"
                }
            }
        )

    @staticmethod
    def _answer_report(
        response: CanonicalResponse,
        deployment: Json,
        group: Json,
        attempt: _PreparedAttempt,
        unknown_events: Sequence[str] = (),
    ) -> AnswerReport:
        # Claude's own fallback checks its answer whole, so nothing in it is unknown.
        if attempt.native_fallback is not None:
            return AnswerReport()
        return answer_report(
            group["clientDialectId"],
            deployment["operation"]["providerDialectId"],
            [response],
            usage_reported=response.usage is not None,
            unknown_events=unknown_events,
        )

    @staticmethod
    def _custom_projection(request: Json, deployment: Json) -> Json:
        if (
            deployment["providerId"] == "xai"
            and deployment["operation"]["providerDialectId"] == RESPONSES
        ):
            return {
                **request,
                "_customToolNames": (
                    set(request.get("_customToolNames", set())) | custom_tool_names(request)
                ),
            }
        return request

    @staticmethod
    def _validate_terminal(response: CanonicalResponse) -> None:
        for item in response.output:
            if item["type"] == "function_call":
                arguments = json.loads(item["arguments"])
                if not is_object(arguments):
                    raise ValueError("provider tool arguments must be a JSON object")

    @staticmethod
    def _resolve_secrets(value: Any, options: CallOptions, opened: list[str]) -> Any:
        def resolve(reference: SensitiveReference) -> str:
            if options.secrets is None:
                raise GatewayError(
                    "Configuration", "canonical sensitive references require an invocation resolver"
                )
            return options.secrets.resolve(reference)

        return resolve_sensitive_values(value, resolve, opened)

    def _url(self, attempt: _PreparedAttempt, stream: bool) -> str:
        deployment = attempt.deployment
        dialect = deployment["operation"]["providerDialectId"]
        origin = (attempt.endpoint_origin or deployment["providerApiOrigin"]).rstrip("/")
        segments = deployment.get("modelPathSegments") or [
            deployment.get("wireModelId", deployment["upstreamModelId"])
        ]
        model = "/".join(quote(segment, safe="") for segment in segments)
        native = deployment.get("nativeTransport")
        if native:
            path = (
                native.get("streamPath", native["requestPath"]) if stream else native["requestPath"]
            )
            return origin + native["basePath"] + path.replace("{model}", model)
        if dialect == MESSAGES:
            return origin + "/v1/messages"
        if dialect == COHERE:
            return origin + cohere_host.CHAT_PATH
        if dialect == GOOGLE:
            return (
                origin
                + f"/v1beta/models/{model}:"
                + ("streamGenerateContent?alt=sse" if stream else "generateContent")
            )
        host = next(
            (
                row
                for row in self.facts["openAiCompatibleHosts"]
                if row["providerId"] == deployment["providerId"]
            ),
            None,
        )
        prefix = host.get("pathPrefix", "/v1") if host else "/v1"
        return origin + prefix + ("/responses" if dialect == RESPONSES else "/chat/completions")

    async def _headers(
        self, attempt: _PreparedAttempt, accounts: AccountCache, cancel: CancelToken | None = None
    ) -> dict[str, str]:
        deployment = attempt.deployment
        attempt.signer = None
        attempt.federated = False
        origin, _, headers, sensitive, digest = await self.deployment_connection(
            deployment, accounts, cancel, attempt
        )
        if attempt.signer is not None:
            inner = attempt.signer

            def sign(
                method: str, url: str, unsigned: Mapping[str, str], body: bytes
            ) -> dict[str, str]:
                signed = inner(method, url, unsigned, body)
                authorization = signed["authorization"]
                # The full header and the bare signature: an upstream echo of
                # either is scrubbed from errors and raw capture.
                attempt.sensitive_values.append(authorization)
                # A SigV4 signature, or a signed bearer JWT (Snowflake key-pair).
                attempt.sensitive_values.append(
                    authorization.removeprefix("Bearer ")
                    if authorization.startswith("Bearer ")
                    else authorization.rsplit("Signature=", 1)[-1]
                )
                return signed

            attempt.signer = sign
        attempt.endpoint_origin = origin
        attempt.sensitive_values.extend(sensitive)
        attempt.account_digest = digest
        if attempt.request_betas and deployment["operation"]["providerDialectId"] == MESSAGES:
            # A beta the authorization set (a minted token's) stays last, after the request's own.
            own = [beta for beta in headers.pop("anthropic-beta", "").split(",") if beta]
            headers["anthropic-beta"] = ",".join(
                [*(beta for beta in attempt.request_betas if beta not in own), *own]
            )
        return {**attempt.cache_headers, **headers}

    @property
    def http_client(self) -> httpx2.AsyncClient:
        return self._client

    def deployment_origin(self, deployment: Json) -> tuple[str, dict[str, str], list[str]]:
        return resolve_endpoint(
            deployment,
            self.credential,
            self._binding_credentials,
        )

    def principal_used(self, deployment: Json) -> bool:
        """Whether a workload identity principal authorizes this deployment in place of its key."""
        try:
            return self._accounts.principal_used(deployment)
        except Exception:
            raise GatewayError("Configuration", "Request authorization is unavailable") from None

    async def deployment_connection(
        self,
        deployment: Json,
        accounts: AccountCache,
        cancel: CancelToken | None,
        attempt: _PreparedAttempt | None = None,
    ) -> tuple[str, dict[str, str], dict[str, str], list[str], str]:
        """A signing profile installs its signer on the attempt. Other callers cannot sign."""
        if not self._installs_auth_profile(deployment["operation"]) or not self._signing_pinned(
            deployment, deployment["operation"]
        ):
            raise GatewayError(
                "Configuration", "request authorization kind is not installed on this host"
            )
        profile = self._auth_profile(deployment["operation"])
        endpoint, slot_headers, slot_values = self.deployment_origin(deployment)
        if profile["type"] in SIGNING_AUTH_KINDS and attempt is None:
            raise GatewayError("Configuration", "this request path does not sign requests")
        if profile["type"] == "aws-sigv4":
            # Every refusal that needs no credential comes before the read.
            aws_sigv4.precheck(profile, endpoint, deployment["credentialResolverRef"]["reference"])
        snowflake_user = None
        if profile["type"] == snowflake_keypair.KIND:
            # The one URL this row sends to is checked before any read, and the user before the key.
            snowflake_keypair.checked_profile(profile)
            snowflake_keypair.chat_account("POST", _snowflake_chat_url(endpoint))
            snowflake_user = snowflake_keypair.checked_user(
                self.credential(profile["userReference"])
            )
        identity = workload_identity_of(deployment)
        region = (
            aws_sigv4.bedrock_region(endpoint, profile)
            if isinstance(identity, AwsWorkloadIdentityProfile)
            else None
        )
        principal = None
        if identity is not None:
            try:
                principal = self.credential(identity.reference)
            except Exception:
                raise GatewayError(
                    "Configuration", "Request authorization is unavailable"
                ) from None
        # A principal that is set authorizes alone: the key beside it is never read.
        if identity is not None and workload_identity_use(principal_set(principal)).principal:
            reference = deployment["credentialResolverRef"]["reference"]
            sensitive = list(slot_values)
            if attempt is not None:
                attempt.federated = True
            if isinstance(identity, AwsWorkloadIdentityProfile):
                if attempt is None or principal is None or self._workload_identity is None:
                    raise GatewayError("Configuration", "Request authorization is unavailable")
                assert region is not None
                sensitive.append(principal)
                session = await self._workload_identity.aws(
                    identity,
                    region,
                    (self.authority["tenantId"], deployment["providerTenantId"], reference),
                    reference,
                    principal,
                    sensitive,
                    cancel,
                )
                attempt.signer = aws_sigv4.signer_for_key(
                    profile,
                    session.access_key_id,
                    session.secret_access_key,
                    session.session_token,
                    sensitive,
                )
                return (
                    endpoint,
                    slot_headers,
                    {"content-type": "application/json", **slot_headers},
                    sensitive,
                    self._accounts.declared_digest(deployment),
                )
            minted = await workload_identity_authorize(
                {"content-type": "application/json", **slot_headers},
                static_header=profile["header"],
                identity=identity,
                principal=principal,
                minter=self._workload_identity,
                scope=(self.authority["tenantId"], deployment["providerTenantId"], reference),
                candidate_id=reference,
                sensitive=sensitive,
                cancel=cancel,
            )
            if minted is not None:
                if (
                    deployment["operation"]["providerDialectId"] == MESSAGES
                    and messages_envelope(deployment) is None
                ):
                    minted["anthropic-version"] = "2023-06-01"
                return (
                    endpoint,
                    slot_headers,
                    minted,
                    sensitive,
                    self._accounts.declared_digest(deployment),
                )
        credential, digest = await self._accounts.resolve(deployment, accounts)
        # A SigV4 profile's Bedrock API key stands in for an incomplete key pair:
        # its secret is read only once the key id is set, and a read that fails refuses.
        bearer = aws_sigv4.bearer_reference(profile)
        if bearer is not None:
            try:
                credential = aws_sigv4.signing_secret(
                    profile, deployment["credentialResolverRef"]["reference"], self.credential
                )
            except Exception:
                raise GatewayError(
                    "Configuration", "Request authorization is unavailable"
                ) from None
        if (
            not credential
            and (not deployment.get("_custom") or deployment.get("_providerHosted"))
            and bearer is None
        ):
            raise GatewayError("Configuration", "provider credential is unavailable")
        # A JSON document (a workload-identity principal, a service-account key) is never a key.
        if (
            credential
            and profile["type"] in STATIC_AUTH_KINDS
            and (
                any(character in credential for character in "\r\n\0")
                or is_json_object_text(credential)
            )
        ):
            raise GatewayError(
                "Configuration", "provider credential resolver did not return a valid string"
            )
        headers = {"content-type": "application/json"}
        headers.update(slot_headers)
        if snowflake_user is not None:
            if attempt is not None:
                reference = deployment["credentialResolverRef"]["reference"]
                attempt.signer = self._snowflake.signer(
                    profile,
                    (
                        self.authority["tenantId"],
                        deployment["providerTenantId"],
                        reference,
                        deployment["deploymentId"],
                    ),
                    snowflake_user,
                    credential or "",
                )
        elif profile["type"] == "aws-sigv4" and (credential or bearer is not None):
            sensitive = list(slot_values)
            if attempt is not None:
                attempt.signer = aws_sigv4.aws_sigv4_signer(
                    profile,
                    endpoint,
                    deployment["credentialResolverRef"]["reference"],
                    credential or "",
                    self.credential,
                    sensitive,
                )
            slot_values = sensitive
        elif credential:
            if profile["type"] == "oauth2-jwt-bearer":
                reference = deployment["credentialResolverRef"]["reference"]
                credential = await self._oauth.token(
                    profile,
                    (self.authority["tenantId"], deployment["providerTenantId"], reference),
                    credential,
                    cancel,
                )
                slot_values = [*slot_values, credential]
            headers[profile["header"]] = (
                "Bearer " if profile["type"] in {"bearer", "oauth2-jwt-bearer"} else ""
            ) + credential
        # An enveloped Messages host takes its version in the body instead.
        if (
            deployment["operation"]["providerDialectId"] == MESSAGES
            and messages_envelope(deployment) is None
        ):
            headers["anthropic-version"] = "2023-06-01"
        return endpoint, slot_headers, headers, list(slot_values), digest

    async def _send(
        self,
        attempt: _PreparedAttempt,
        options: CallOptions,
        deadline: CallDeadline,
        accounts: AccountCache,
    ) -> Json:
        deployment = attempt.deployment
        with self._preservation_permit(attempt.preservation) as permit:
            headers = await self._headers(attempt, accounts, options.cancel)
            if deployment["operation"]["providerDialectId"] == CONVERSE:
                headers["accept"] = "application/json"
            # The decoded response's diagnostics are scrubbed of every value sent.
            attempt.sensitive_values.extend(request_secrets(headers))
            # A blocking callback can spend the budget without any timer firing.
            deadline.check(deployment["providerId"], deployment["upstreamModelId"])
            context = RequestContext(
                cancel=options.cancel or CancelToken(),
                timeout_ms=deadline.remaining_ms(),
                native_request_preservation_permit=permit,
            )
            # Keep failed responses unread until their status-specific bound is known.
            dialect = deployment["operation"]["providerDialectId"]
            response = await send_json(
                self._client,
                self._url(attempt, False),
                headers,
                attempt.body,
                context,
                stream=True,
                sign_request=attempt.signer,
                isolated=attempt.federated,
            )
            try:
                if dialect == CONVERSE and not response.is_success:
                    await converse_host.raise_http_error(
                        response,
                        deployment["providerId"],
                        deployment["upstreamModelId"],
                        request_secrets(response.request.headers, attempt.sensitive_values),
                    )
                if response.status_code == 404 or (dialect == COHERE and not response.is_success):
                    failed, complete = await bounded_failure(response)
                    self._http_error(failed, attempt, complete=complete)
                await read_response(response, context)
                if not response.is_success:
                    self._http_error(response, attempt)
                try:
                    raw: Any = response.json()
                except ValueError as error:
                    raise invalid_response(
                        deployment["providerId"], deployment["upstreamModelId"], error
                    ) from error
                if not is_object(raw):
                    raise invalid_response(deployment["providerId"], deployment["upstreamModelId"])
                return raw
            finally:
                await response.aclose()

    async def _stream_native(
        self,
        attempt: _PreparedAttempt,
        options: CallOptions,
        deadline: CallDeadline,
        decoder: NativeDecoder[_T],
        accounts: AccountCache,
    ) -> AsyncIterator[_T]:
        deployment = attempt.deployment
        framing = (
            "converse"
            if deployment["operation"]["providerDialectId"] == CONVERSE
            else (messages_envelope(deployment) or {}).get("streamFraming", "sse")
        )
        with self._preservation_permit(attempt.preservation) as permit:
            headers = await self._headers(attempt, accounts, options.cancel)
            if framing in ("aws-event-stream", "converse"):
                # As Bedrock's published raw stream request does.
                headers["accept"] = "application/vnd.amazon.eventstream"
            # A blocking callback can spend the budget without any timer firing.
            deadline.check(deployment["providerId"], deployment["upstreamModelId"])
            async with closing_stream(
                stream_events(
                    self._client,
                    self._url(attempt, True),
                    headers,
                    attempt.body,
                    RequestContext(
                        cancel=options.cancel or CancelToken(),
                        timeout_ms=deadline.remaining_ms(),
                        native_request_preservation_permit=permit,
                    ),
                    decoder,
                    attempt.sensitive_values,
                    sign_request=attempt.signer,
                    isolated=attempt.federated,
                    framing=framing,
                    compatible_http_errors=self._compatible_http_errors(deployment),
                    error_body_normalizer=normalized_xai_error_body
                    if deployment.get("trustedImplementationId") == "xai.responses"
                    else None,
                )
            ) as active_stream:
                async for event in active_stream:
                    yield event

    @staticmethod
    def _compatible_http_errors(deployment: Json) -> bool:
        return deployment.get("trustedImplementationId") == "xai.responses" or (
            deployment["operation"]["providerDialectId"] == "openai.chat-completions"
            and (deployment.get("_custom", False) or reviewed_chat_implementation(deployment))
        )

    @staticmethod
    def _http_error(
        response: httpx2.Response, attempt: _PreparedAttempt, *, complete: bool = True
    ) -> None:
        deployment = attempt.deployment
        http_error(
            response,
            deployment["providerId"],
            deployment["upstreamModelId"],
            attempt.sensitive_values,
            dialect=deployment["operation"]["providerDialectId"],
            compatible_http_errors=CompiledEngine._compatible_http_errors(deployment),
            error_body_normalizer=normalized_xai_error_body
            if deployment.get("trustedImplementationId") == "xai.responses"
            else None,
            complete=complete,
        )


__all__ = [
    "CallOptions",
    "CompiledEngine",
    "ContinuationOptions",
    "CredentialLookup",
    "CustomModel",
    "LifecycleObserver",
]


_EFFORT_ORDER = ("none", "minimal", "low", "medium", "high", "xhigh", "max")


def _effort_rank(effort: str) -> tuple[int, str]:
    # From least to most, so every SDK lists a provider's efforts the same way.
    return (_EFFORT_ORDER.index(effort) if effort in _EFFORT_ORDER else len(_EFFORT_ORDER), effort)
