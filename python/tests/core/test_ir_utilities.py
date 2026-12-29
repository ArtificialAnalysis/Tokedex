from __future__ import annotations

import copy
from typing import Any

import pytest

from tokedex.core import ir
from tokedex.core._ir_preservation import (
    issue_native_request_preservation_marker,
    issue_native_request_preservation_permit,
    revoke_native_request_preservation_permit,
)
from tokedex.core.ir import (
    CanonicalResponseRequest,
    FidelityIssue,
    analyze_function_input_schemas,
    analyze_reasoning_effort,
    apply_provider_degradations,
    assert_native_request_preservation,
    assert_native_request_preservation_permit,
    canonical_stringify,
    create_in_memory_continuation_lease_store,
    declared_tool_argument_defaults,
    echoes_tool_call,
    native_request_preservation,
    parse_continuation_native_witness,
    provider_egress_context,
    same_tool_arguments,
    validate_provider_degradations,
    without_echoed_argument_defaults,
)

Json = dict[str, Any]


@pytest.mark.parametrize(
    "count",
    [
        "inputTokens",
        "outputTokens",
        "totalTokens",
        "cachedTokens",
        "cacheWriteTokens",
        "reasoningTokens",
        "answerTokens",
        "acceptedPredictionTokens",
        "rejectedPredictionTokens",
        "toolUseTokens",
    ],
)
@pytest.mark.parametrize("invalid", [-1, True, 0.5, float("inf")])
def test_usage_accumulator_rejects_malformed_deltas_without_changing_usage(
    count: str,
    invalid: int | float,
) -> None:
    accumulator = ir.ProviderUsageAccumulator(
        {
            "usage": {
                "inputTokens": "cache_inclusive",
                "outputTokens": "reasoning_inclusive",
                "streaming": "delta",
            }
        }
    )
    baseline = accumulator.apply(
        {
            "inputTokens": 10,
            "outputTokens": 10,
            "cachedTokens": 1,
            "cacheWriteTokens": 1,
            "reasoningTokens": 1,
            "answerTokens": 1,
            "acceptedPredictionTokens": 1,
            "rejectedPredictionTokens": 1,
            "toolUseTokens": 1,
        }
    )
    with pytest.raises(ir.CanonicalValidationError, match="finite non-negative integer") as error:
        accumulator.apply({"inputTokens": 1, count: invalid})
    assert error.value.path == "$.usage." + count
    assert accumulator.apply({}) == baseline
    result = accumulator.apply({"outputTokens": 1})
    assert result["inputTokens"] == 10
    assert result["outputTokens"] == 11
    assert result["totalTokens"] == 21


def test_public_readers_validate_and_reconstruct_ordered_candidate_output() -> None:
    message: Json = {
        "id": "msg_fixture",
        "assistantMessageId": "assistant_fixture",
        "type": "message",
        "role": "assistant",
        "content": [
            {"type": "output_text", "text": "answer", "annotations": []},
            {"type": "refusal", "refusal": "declined"},
        ],
    }
    thought: Json = {
        "id": "rs_fixture",
        "assistantMessageId": "assistant_fixture",
        "type": "reasoning",
        "content": [{"type": "reasoning_text", "text": "private thought"}],
        "summary": [{"type": "summary_text", "text": "summary"}],
    }
    call: Json = {
        "type": "function_call",
        "id": "fc_fixture",
        "assistantMessageId": "assistant_fixture",
        "callId": "call_fixture",
        "callIdSource": "provider",
        "name": "lookup",
        "arguments": "{}",
    }
    response: Json = {
        "id": "resp_fixture",
        "object": "response",
        "status": "completed",
        "provider": "fixture",
        "model": "invented",
        "createdAt": 0,
        "output": [thought, call, message],
    }
    ir.assert_canonical_response(response)
    ir.assert_output_item(message, "$.fixture")
    assert ir.OutputItemSchema.parse(thought) == thought
    assert ir.output_text(response) == "answer"
    assert ir.refusal_text(response) == "declined"
    assert ir.reasoning_text(response) == "private thought"
    assert ir.reasoning_summary_text(response) == "summary"
    assert ir.function_calls(response) == [call]
    generator = ir.create_canonical_id_generator(lambda: "fixture-uuid")
    assert generator.next(ir.canonical_item_id_kind("function_call")) == "call_fixtureuuid"
    assert generator.next("reasoning") == "rs_tokedex_fixtureuuid"
    event: Json = {
        "type": "response.completed",
        "sequenceNumber": 0,
        "responseId": response["id"],
        "response": response,
    }
    ir.assert_canonical_stream_event(event)
    wrapped: Json = {"event": event, "responseIndex": 0, "inputIndex": 0, "candidateIndex": 0}
    ir.assert_model_stream_event(wrapped)
    assert ir.ModelStreamEventSchema.parse(wrapped).response_index == 0
    assert ir.is_candidate_model_stream_event(wrapped)
    reconstructed = ir.accumulate_canonical_stream([wrapped])
    assert ir.output_text(reconstructed[0]) == "answer"
    result: Json = {
        "responses": [response],
        "coordinates": [{"responseIndex": 0, "inputIndex": 0, "candidateIndex": 0}],
    }
    ir.assert_model_invocation_result(result)
    assert ir.continuable_terminal_response(response)
    assert ir.continuable_terminal_result(result)
    with pytest.raises(ir.CanonicalValidationError):
        ir.assert_output_item({**call, "arguments": 1}, "$.fixture")


def test_a_turn_that_failed_its_schema_is_not_continuable() -> None:
    call: Json = {
        "type": "function_call",
        "id": "item",
        "assistantMessageId": "turn",
        "callId": "call",
        "name": "lookup",
        "arguments": "{}",
    }

    def result(native: str) -> Json:
        response: Json = {
            "id": "response",
            "object": "response",
            "status": "incomplete",
            "model": "invented",
            "createdAt": 0,
            "output": [call],
            "termination": {"reason": "length", "nativeReason": native},
        }
        return {
            "responses": [response],
            "coordinates": [{"responseIndex": 0, "inputIndex": 0, "candidateIndex": 0}],
        }

    assert ir.continuable_terminal_response(result("max_tokens")["responses"][0])
    assert ir.open_continuation_from_result(result("max_tokens"), "invented") is not None
    failed = result("schema_enforcement_failed")
    assert not ir.continuable_terminal_response(failed["responses"][0])
    assert ir.open_continuation_from_result(failed, "invented") is None


def test_public_invocation_validation_keeps_bounds_paths_and_sensitive_custody() -> None:
    request: Json = {"model": "invented", "input": "hello"}
    ir.assert_canonical_response_request(request)
    ir.assert_canonical_invocation_request(
        {"request": request, "ingress": {"dialect": "openai.responses"}}
    )
    with pytest.raises(ir.CanonicalValidationError, match="legacy Completion controls"):
        ir.assert_canonical_invocation_request(
            {"request": {**request, "echo": True}, "ingress": {"dialect": "openai.responses"}}
        )
    ir.assert_canonical_input(request["input"], "$.request.input")
    assert ir.CanonicalInputSchema.parse(request["input"]) == "hello"
    ir.assert_input_item({"type": "message", "role": "user", "content": "hello"})
    assert ir.JsonValueSchema.parse([None, 1, "text"]) == [None, 1, "text"]
    assert ir.JsonObjectSchema.parse({"x": 1}) == {"x": 1}
    assert ir.DialectSchema.parse("openai.responses") == "openai.responses"
    assert not ir.StateHandleSchema.safe_parse({"type": "unknown"}).success
    value: Any = None
    for _ in range(ir.REQUEST_MAX_DEPTH + 1):
        value = {"nested": value}
    with pytest.raises(ir.RequestBoundsError) as depth:
        ir.assert_json_structure_bounds(value, "$.fixture")
    assert depth.value.reason == "depth" and depth.value.path.startswith("$.fixture")
    assert ir.request_bounds_message("depth", ir.REQUEST_MAX_DEPTH) in str(depth.value)
    with pytest.raises(ir.RequestBoundsError) as keys:
        ir.assert_canonical_request_bounds(
            {**request, "metadata": {str(i): 0 for i in range(ir.REQUEST_OBJECT_MAX_KEYS + 1)}}
        )
    assert keys.value.reason == "keys"
    with pytest.raises(ir.RequestBoundsError) as tokens:
        ir.assert_canonical_request_bounds(
            {
                **request,
                "input": {
                    "type": "token_ids",
                    "tokenIds": [0] * (ir.REQUEST_TOKEN_IDS_MAX_LENGTH + 1),
                },
            }
        )
    assert tokens.value.reason == "items"
    with pytest.raises(ir.RequestBoundsError) as total:
        ir.assert_canonical_request_bounds(
            {
                **request,
                "input": [{"type": "message", "role": "user", "content": "x"}]
                * (ir.REQUEST_LIST_TOTAL_MAX_ITEMS + 1),
            }
        )
    assert total.value.reason == "total"
    registry = ir.create_invocation_secret_registry()
    reference = registry.store("obvious-fixture-secret")
    assert ir.is_sensitive_reference(reference)
    assert not ir.is_sensitive_reference(dict(reference))
    with pytest.raises(ir.SensitiveValueError):
        ir.canonical_stringify(reference)


def test_fidelity_constraints_retain_provider_diagnostics_and_encoding_phase() -> None:
    profile: Json = {
        "id": "profile_fixture",
        "capabilities": {},
        "constraints": [
            {
                "code": "provider.fixture.conflict",
                "when": {"all": ["audio", "tools"]},
                "fidelity": "unsupported",
                "diagnostic": {"path": "$.tools", "feature": "tools with audio"},
            }
        ],
    }
    ir.validate_provider_profile(profile)
    report = ir.evaluate_provider_constraints(profile, {"audio", "tools"})
    assert report["issues"][0].provider_profile_id == "profile_fixture"
    with pytest.raises(ir.FidelityError):
        ir.assert_supported(report)
    transformed = ir.fidelity_report([ir.lossless_transform("$.input", "message projection")])
    merged = ir.merge_fidelity_reports(transformed, ir.fidelity_report())
    decision = ir.fidelity_decision(profile, merged)
    assert decision.fidelity == "lossless_transform"
    assert ir.fidelity_decision_schema.parse(decision).provider_profile_id == "profile_fixture"
    failure = ir.FidelityError([ir.unsupported("$.input", "replay")], "response")

    def encode() -> None:
        raise failure

    with pytest.raises(ir.FidelityError) as raised:
        ir.encoding_provider_request(encode)
    assert raised.value.phase == "request" and raised.value.issues == failure.issues
    assert ir.is_candidate_local_refusal(ir.mark_candidate_local_refusal(raised.value))
    assert not ir.is_candidate_local_refusal(ValueError("unbranded"))
    defaults = ir.declared_tool_argument_defaults(
        {"type": "object", "properties": {"x": {"default": 1}}}
    )
    assert ir.is_tool_argument_defaults(defaults)
    assert ir.tool_arguments_key('{"a":1,"b":2}') == ir.tool_arguments_key('{"b":2,"a":1}')


def test_continuation_helpers_preserve_signed_calls_and_prune_native_witnesses() -> None:
    call: Json = {
        "type": "function_call",
        "name": "lookup",
        "callId": "call_fixture",
        "arguments": "{}",
        "providerState": [
            {"type": "google.thought_signature", "signature": "opaque", "encoding": "base64"}
        ],
    }
    ir.ProviderReplayStateSchema.parse(call["providerState"][0])
    opened = ir.open_continuation_from_output_item(call)
    assert opened is not None and opened["replayItems"][0]["providerState"] == call["providerState"]
    response: Json = {"status": "completed", "output": [call]}
    assert ir.open_continuation_from_response(response, "fixture") == opened
    assert (
        ir.open_continuation_from_result({"responses": [response, response]}, "fixture") == opened
    )
    output: Json = {"type": "function_call_output", "callId": "call_fixture", "output": "result"}
    references = ir.continuation_lookup_references({"input": [call, output]})
    assert references[0]["path"] == "$.input[1]"
    assert ir.continuation_lookup("owner", "group", references)["keys"] == opened["keys"]
    unsigned = {key: value for key, value in call.items() if key != "providerState"}
    assert ir.continuation_history_references({"input": [unsigned]})[0]["key"] == opened["keys"][0]
    assert ir.continuation_history_references({"input": [call]}) == []
    handle = "native-witness:sha256:" + "a" * 64
    key: Json = {"type": "provider_handle", "provider": "fixture", "handle": handle}
    block: Json = {
        "lookupHandle": handle,
        "segmentTarget": target(),
        "blockDigest": "sha256:" + "b" * 64,
        "echoPrefixDigest": "sha256:" + "c" * 64,
    }
    lease: Json = {
        "leaseId": "lease_fixture",
        "keys": [key],
        "nativeWitness": {
            "version": 1,
            "dispatchTarget": target(),
            "authorityDigest": "sha256:" + "d" * 64,
            "accountDigest": "sha256:" + "e" * 64,
            "blocks": [block],
        },
    }
    ir.assert_continuation_native_witness_lease(lease)
    cloned = ir.clone_provider_continuation_lease(lease)
    cloned["nativeWitness"]["dispatchTarget"]["model"] = "mutated"
    assert lease["nativeWitness"]["dispatchTarget"]["model"] == "invented"
    assert (
        ir.prune_continuation_native_witness({**lease, "keys": []})["nativeWitness"]["blocks"] == []
    )
    assert ir.continuation_key_id(key) != ir.continuation_key_id({**key, "provider": "other"})


def target() -> Json:
    return {
        "originDeploymentId": "deployment_fixture",
        "providerProfileId": "profile_fixture",
        "provider": "fixture",
        "continuationDomain": "conversation_fixture",
        "model": "invented",
    }


@pytest.mark.asyncio
async def test_lease_store_isolates_owners_clones_and_consumes_only_selected_calls() -> None:
    clock = [10.0]
    store = create_in_memory_continuation_lease_store(now=lambda: clock[0])
    keys = [{"type": "tool_call", "callId": name} for name in ("call_a", "call_b")]
    lease: Json = {
        "schemaVersion": 1,
        "leaseId": "lease_fixture",
        "ownerKey": "owner_fixture",
        "publicModelGroup": "group_fixture",
        "target": target(),
        "reason": "client_tool_calls",
        "keys": keys,
        "createdAt": 0,
        "expiresAt": 20,
        "replayItems": [
            {
                "type": "function_call",
                "callId": name,
                "name": "lookup",
                "arguments": "{}",
                "providerState": [
                    {
                        "type": "google.thought_signature",
                        "signature": "opaque",
                        "encoding": "base64",
                    }
                ],
            }
            for name in ("call_a", "call_b")
        ],
    }
    lookup: Json = {"ownerKey": "owner_fixture", "publicModelGroup": "group_fixture", "keys": keys}
    await store.put(lease)
    lease["target"]["model"] = "mutated"
    assert await store.resolve({**lookup, "ownerKey": "other"}) == []
    resolved = await store.resolve(lookup)
    assert resolved[0]["target"]["model"] == "invented"
    resolved[0]["target"]["model"] = "mutated_again"
    await store.consume({**lookup, "keys": keys[:1]})
    remaining = await store.resolve(lookup)
    assert remaining[0]["keys"] == keys[1:]
    assert [item["callId"] for item in remaining[0]["replayItems"]] == ["call_b"]
    assert remaining[0]["target"]["model"] == "invented"
    clock[0] = 20
    assert await store.resolve(lookup) == []


@pytest.mark.asyncio
async def test_lease_store_prunes_expiry_on_insert_and_bounds_resident_leases() -> None:
    now = [0.0]
    store = create_in_memory_continuation_lease_store(now=lambda: now[0], max_entries=2)

    async def put(name: str, expires: float) -> Json:
        key = {"type": "tool_call", "callId": name}
        lookup: Json = {"ownerKey": "owner", "publicModelGroup": "group", "keys": [key]}
        await store.put(
            {
                "schemaVersion": 1,
                "leaseId": name,
                **lookup,
                "target": target(),
                "reason": "client_tool_calls",
                "createdAt": 0,
                "expiresAt": expires,
            }
        )
        return lookup

    oldest = await put("oldest", 100)
    expiring = await put("expiring", 1)
    now[0] = 2
    await put("newest", 100)
    assert await store.resolve(expiring) == []
    assert await store.resolve(oldest)
    await put("overflow", 100)
    assert await store.resolve(oldest) == []


def test_native_witness_is_bounded_and_rejects_ambiguous_lookup_handles() -> None:
    block = {
        "lookupHandle": "native-witness:sha256:" + "a" * 64,
        "segmentTarget": target(),
        "blockDigest": "sha256:" + "b" * 64,
        "echoPrefixDigest": "sha256:" + "c" * 64,
    }
    witness: Json = {
        "version": 1,
        "dispatchTarget": target(),
        "authorityDigest": "sha256:" + "d" * 64,
        "accountDigest": "sha256:" + "e" * 64,
        "blocks": [block],
    }
    parsed = parse_continuation_native_witness(witness)
    witness["dispatchTarget"]["model"] = "mutated"
    assert parsed["dispatchTarget"]["model"] == "invented"
    with pytest.raises(TypeError, match="lookup handles"):
        parse_continuation_native_witness({**witness, "blocks": [block, block]})
    with pytest.raises(TypeError):
        parse_continuation_native_witness({**witness, "extra": "forbidden"})


def test_degradation_requires_explicit_code_path_and_preserves_mandatory_semantics() -> None:
    rule: Json = {
        "code": "provider.degradation.reasoning_mode",
        "when": {"all": ["reasoning_mode"]},
        "semantic": "advisory",
        "path": "$.reasoning.mode",
        "feature": "reasoning mode",
        "action": "provider_default",
        "source": "profile",
        "reason": "provider selects its mode",
    }
    profile: Json = {"id": "profile_fixture", "degradations": [rule]}
    issues = [FidelityIssue(code=rule["code"], path=rule["path"], feature="reasoning mode")]
    assert (
        apply_provider_degradations(profile, {"reasoning_mode"}, issues)["fidelity"]
        == "unsupported"
    )
    best = apply_provider_degradations(profile, {"reasoning_mode"}, issues, "best_effort")
    assert best["fidelity"] == "lossy_transform" and best["issues"] == []
    mismatched = [issues[0].model_copy(update={"path": "$.reasoning.effort"})]
    assert (
        apply_provider_degradations(profile, {"reasoning_mode"}, mismatched, "best_effort")[
            "fidelity"
        ]
        == "unsupported"
    )
    invalid = copy.deepcopy(profile)
    invalid["degradations"][0]["path"] = '$["tools"][0]["arguments"]'
    with pytest.raises(TypeError, match="mandatory"):
        validate_provider_degradations(invalid)


@pytest.mark.parametrize("named", [["$.input[*].first", "$.input[*].second"], None])
@pytest.mark.parametrize("names", [True, False])
def test_a_rule_that_names_what_was_given_up_takes_the_paths_from_the_request(
    names: bool, named: list[str] | None
) -> None:
    rule: Json = {
        "code": "provider.degradation.fixture_omitted",
        "when": {"all": ["fixture"]},
        "semantic": "advisory",
        "path": "$.input",
        "feature": "fixture",
        "action": "omit",
        "source": "profile",
        "reason": "the target has no place for it",
        **({"namesRelatedPaths": True} if names else {}),
    }
    profile: Json = {"id": "profile_fixture", "degradations": [rule]}
    validate_provider_degradations(profile)
    issue = FidelityIssue(code=rule["code"], path="$.input", feature="fixture", related_paths=named)
    report = apply_provider_degradations(profile, {"fixture"}, [issue], "best_effort")
    (loss,) = report["degradations"]
    assert loss.related_paths == (named if names else None)
    assert "namesRelatedPaths" not in loss.model_dump(by_alias=True)


def test_profile_analysis_distinguishes_absent_null_and_numeric_effort() -> None:
    profile: Json = {
        "id": "profile_fixture",
        "capabilities": {"function_tools": "native"},
        "functionInputSchema": {
            "presence": "required",
            "nullability": "non_null",
            "topLevel": "object",
        },
        "reasoningEffort": {
            "named": ["low"],
            "numeric": {"minimum": 0, "maximum": 10, "integer": True},
        },
    }
    targets: list[Json] = [
        {"tool": {"type": "function", "name": "lookup"}, "path": "$.tools[0].parameters"}
    ]
    assert (
        analyze_function_input_schemas(profile, targets)["issues"][0].code
        == "provider.tool_schema.input_schema_required"
    )
    targets[0]["tool"]["parameters"] = None
    assert (
        analyze_function_input_schemas(profile, targets)["issues"][0].code
        == "provider.tool_schema.input_schema_non_null_required"
    )
    targets[0]["tool"]["parameters"] = {"type": "object"}
    assert analyze_function_input_schemas(profile, targets)["fidelity"] == "native"
    assert analyze_reasoning_effort({"reasoning": {"effort": 3}}, profile)["fidelity"] == "native"
    assert (
        analyze_reasoning_effort({"reasoning": {"effort": 3.5}}, profile)["fidelity"]
        == "unsupported"
    )


def test_echo_tolerance_only_strips_recorded_optional_defaults() -> None:
    defaults = declared_tool_argument_defaults(
        {
            "type": "object",
            "required": ["required"],
            "properties": {
                "required": {"default": 1},
                "optional": {"default": 2},
                "rows": {"type": "array", "items": {"properties": {"added": {"default": True}}}},
            },
        }
    )
    assert defaults == {"/optional": 2, "/rows/~2/added": True}
    assert same_tool_arguments('{"b":-0,"a":1e0}', '{"a":1,"b":0}')
    echoed = '{"required":1,"optional":2,"rows":[{"x":3,"added":true}]}'
    stripped = without_echoed_argument_defaults(echoed, '{"rows":[{"x":3}]}', defaults)
    assert same_tool_arguments(stripped, '{"required":1,"rows":[{"x":3}]}')
    assert '"optional":3' in without_echoed_argument_defaults('{"optional":3}', "{}", defaults)
    assert canonical_stringify({"b": 1e-7, "1": 1e21, "a": -0.0}) == '{"1":1e+21,"b":1e-7,"a":0}'


def test_a_call_with_declared_defaults_filled_in_is_the_signed_call() -> None:
    parameters = {
        "type": "object",
        "properties": {"key": {"type": "string"}, "all": {"type": "boolean", "default": False}},
        "required": ["key"],
    }
    tools = [
        {"type": "custom", "name": "lookup"},
        {"type": "function", "name": "lookup", "parameters": parameters},
    ]
    signed = {"name": "lookup", "arguments": '{"key":"a"}'}

    def echoed(arguments: str, name: str = "lookup", tools: Any = tools) -> bool:
        return echoes_tool_call({"name": name, "arguments": arguments}, signed, tools)

    assert echoed('{"all":false,"key":"a"}')
    assert echoed('{ "key": "a" }', tools=None)
    # Another value, another key's default, another name, and a default nobody declares.
    assert not echoed('{"all":true,"key":"a"}')
    assert not echoed('{"key":false}')
    assert not echoed('{"key":"a"}', name="other")
    assert not echoed('{"all":false,"key":"a"}', tools=None)


def test_preservation_permits_are_request_bound_revocable_and_egress_scoped() -> None:
    request = CanonicalResponseRequest(model="invented", input="hi")
    association = {"deploymentId": "deployment_fixture", "operationId": "operation_fixture"}
    with pytest.raises(ValueError):
        assert_native_request_preservation(request, association)
    issue_native_request_preservation_marker(
        request, {"association": association, "publicModel": "public_fixture"}
    )
    assert_native_request_preservation(request, association, "public_fixture")
    marker = native_request_preservation(request)
    assert marker is not None
    marker["publicModel"] = "mutated"
    preserved = native_request_preservation(request)
    assert preserved is not None and preserved["publicModel"] == "public_fixture"
    permit = issue_native_request_preservation_permit(request, association)
    assert_native_request_preservation_permit(request, permit, association)
    with pytest.raises(ValueError):
        assert_native_request_preservation_permit(request.model_copy(), permit, association)
    revoke_native_request_preservation_permit(permit)
    with pytest.raises(ValueError):
        assert_native_request_preservation_permit(request, permit, association)
    context = provider_egress_context(
        {"id": "profile_fixture"},
        "https://example.invalid:443/v1?q=1",
        None,
        {"providerProfileId": "profile_fixture"},
    )
    assert context["target"] == {
        "profileId": "profile_fixture",
        "origin": "https://example.invalid",
        "endpoint": "/v1?q=1",
    }
    with pytest.raises(TypeError):
        provider_egress_context(
            {"id": "profile_fixture"},
            "https://user:password@example.invalid",
            None,
            {"providerProfileId": "profile_fixture"},
        )
