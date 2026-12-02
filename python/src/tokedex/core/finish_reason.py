"""Canonical finish-reason vocabulary.

`FinishReason` is the closed set of canonical stop reasons the SDK normalises
every provider's native stop signal into. It is the Python analog of the TS
`FinishReason` union (declared in `types.ts`); we give it a dedicated module so
the canonical vocabulary has one home and `types`/codecs can both import it
without a cycle.

The provider-stop -> canonical *mapping* (`mapFinishReason` in
`codecs/shared/finish-reason.ts`) deliberately does NOT live here: it is wire
direction (server-side) and belongs to `tokedex.codecs.shared`. Core only owns
the vocabulary.
"""

from __future__ import annotations

from typing import Literal, get_args

FinishReason = Literal["stop", "length", "tool_calls", "content_filter", "error"]
"""Canonical stop reason. Wire-stable strings; matches the conformance vectors
byte-for-byte (a `Literal`, never an `enum`, to avoid `.value` friction)."""

FINISH_REASONS: tuple[FinishReason, ...] = get_args(FinishReason)
"""All canonical finish reasons, in declaration order (handy for validation /
iteration / parametrised tests)."""
