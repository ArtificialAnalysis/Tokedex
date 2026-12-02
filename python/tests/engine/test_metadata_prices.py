"""Shared independent dated-price validation cases."""

import copy
import json
from pathlib import Path
from typing import Any

import pytest

from tokedex.catalogue.model_metadata import validate_prices

_FIXTURE = json.loads(
    (Path(__file__).parents[3] / "conformance/model-metadata-validation.v1.json").read_text()
)


@pytest.mark.parametrize("case", _FIXTURE["cases"], ids=lambda case: case["id"])
def test_shared_dated_price_validation(case: dict[str, Any]) -> None:
    document = copy.deepcopy(_FIXTURE["baseline"])
    for patch in case["patches"]:
        target = document
        for key in patch["path"][:-1]:
            target = target[key]
        target[patch["path"][-1]] = copy.deepcopy(patch["value"])
    if case["valid"]:
        validate_prices(document)
    else:
        with pytest.raises(ValueError, match="invalid model metadata"):
            validate_prices(document)
