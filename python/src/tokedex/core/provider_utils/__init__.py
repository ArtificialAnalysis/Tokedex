"""Provider-author surface: capabilities, chunk extractor, stream accumulator, IR helpers.

A breaking change to a name here is called out in release notes. :mod:`tokedex.core.ir`
makes no such promise for the router's own helpers, so a helper reaches provider authors by
being listed here.
"""

from __future__ import annotations

from tokedex.core.capabilities import (
    MethodBearingCapability,
    ProviderCapability,
)
from tokedex.core.ir import (
    ProviderUsageAccumulator,
    analyze_function_input_schemas,
    analyze_reasoning_effort,
    apply_provider_degradations,
    assert_supported,
    create_canonical_id_generator,
    encoding_provider_request,
    evaluate_provider_constraints,
    evaluate_provider_degradations,
    fidelity_decision,
    fidelity_report,
    lossless_transform,
    merge_fidelity_reports,
    normalize_provider_usage,
    provider_egress_context,
    unsupported,
    validate_provider_degradations,
    validate_provider_profile,
)
from tokedex.core.provider_utils.chunk_extractor import (
    AccumulatingToolCall,
    ChunkExtractor,
    materialize_tool_call,
    new_accumulating_tool_call,
)
from tokedex.core.provider_utils.stream_accumulator import (
    AccumulatedState,
    StreamAccumulator,
    new_stream_accumulator,
    snapshot_to_chat_response,
)

__all__ = [
    "AccumulatedState",
    "AccumulatingToolCall",
    "ChunkExtractor",
    "MethodBearingCapability",
    "ProviderCapability",
    "ProviderUsageAccumulator",
    "StreamAccumulator",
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
    "materialize_tool_call",
    "merge_fidelity_reports",
    "new_accumulating_tool_call",
    "new_stream_accumulator",
    "normalize_provider_usage",
    "provider_egress_context",
    "snapshot_to_chat_response",
    "unsupported",
    "validate_provider_degradations",
    "validate_provider_profile",
]
