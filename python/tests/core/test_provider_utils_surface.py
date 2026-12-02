"""``tokedex.core.provider_utils`` is the path promised to provider authors."""

from __future__ import annotations

import tokedex.core.ir as core_ir
from tokedex.core import provider_utils

# Every name on this path is promised, so adding or removing one should be a deliberate edit
# to these sets.
_IR_HELPERS = {
    "ProviderUsageAccumulator",
    "analyze_function_input_schemas",
    "analyze_reasoning_effort",
    "apply_provider_degradations",
    "assert_supported",
    "create_canonical_id_generator",
    "encoding_provider_request",
    "evaluate_provider_constraints",
    "evaluate_provider_degradations",
    "fidelity_decision",
    "fidelity_report",
    "lossless_transform",
    "merge_fidelity_reports",
    "normalize_provider_usage",
    "provider_egress_context",
    "unsupported",
    "validate_provider_degradations",
    "validate_provider_profile",
}

_OWN_UTILITIES = {
    "AccumulatedState",
    "AccumulatingToolCall",
    "ChunkExtractor",
    "MethodBearingCapability",
    "ProviderCapability",
    "StreamAccumulator",
    "materialize_tool_call",
    "new_accumulating_tool_call",
    "new_stream_accumulator",
    "snapshot_to_chat_response",
}


def test_provider_utils_exports_exactly_the_promised_names() -> None:
    assert set(provider_utils.__all__) == _IR_HELPERS | _OWN_UTILITIES


def test_each_ir_helper_is_the_core_ir_object() -> None:
    for name in _IR_HELPERS:
        assert getattr(provider_utils, name) is getattr(core_ir, name)
