from types import SimpleNamespace
from typing import Any, cast

import pytest

from tokedex.engine.runtime import CompiledEngine


@pytest.mark.parametrize(
    ("retentions", "expected"),
    [([None], 60), ([90_000], 60), ([None, 30_000], 30), ([30_000, 20_000], 20)],
)
def test_a_lease_lasts_no_longer_than_any_member_api_keeps_the_turn(
    retentions: list[int | None], expected: float
) -> None:
    group = {
        "operations": [
            {} if retention is None else {"replayRetentionMs": retention}
            for retention in retentions
        ]
    }
    engine = cast(Any, SimpleNamespace(_ttl=60))
    assert cast(Any, CompiledEngine)._lease_ttl(engine, group) == expected
