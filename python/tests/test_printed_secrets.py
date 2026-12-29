"""Printing one of Tokedex's own values never prints a secret in it.

A dataclass or model prints every field unless told not to, and options and errors end up in logs.
"""

from __future__ import annotations

import dataclasses
import importlib
import pkgutil
import re
from collections.abc import Iterator
from typing import Any, cast

import tokedex
from tokedex.providers.openai.client import OpenAiOptions

SECRET = re.compile(
    r"(^|_)(api_key|private_key|plaintext_key|secret|secret_access_key|password|credential"
    r"|collector_token|session_token|access_token|bearer_token)$"
)
# What prints as it is. Pydantic's SecretStr hides itself, and a function has nothing to show.
PLAIN = re.compile(r"\b(str|bytes|bytearray|Any)\b")


def _printed_fields() -> Iterator[tuple[str, str, str]]:
    for module in pkgutil.walk_packages(tokedex.__path__, "tokedex."):
        for found in vars(importlib.import_module(module.name)).values():
            if not isinstance(found, type) or found.__module__ != module.name:
                continue
            value = cast("type[object]", found)
            if dataclasses.is_dataclass(value):
                fields = [(f.name, f.repr, str(f.type)) for f in dataclasses.fields(value)]
                printed = "__repr__" in vars(value)
            else:
                members: dict[str, Any] = getattr(value, "model_fields", {})
                fields = [(name, m.repr, str(m.annotation)) for name, m in members.items()]
                printed = bool(members)
            for name, shown, annotation in fields:
                if printed and shown:
                    yield f"{module.name}.{value.__qualname__}", name, annotation


def test_no_type_prints_a_field_that_holds_a_secret() -> None:
    printed = list(_printed_fields())
    assert len(printed) > 1000, "the walk must reach every module"
    leaks = [
        f"{owner}.{name}"
        for owner, name, annotation in printed
        if SECRET.search(name) and PLAIN.search(annotation)
    ]
    assert leaks == [], "declare these with field(repr=False), or give them a SecretStr"


def test_a_provider_key_stays_out_of_its_printed_options() -> None:
    assert "obvious-fixture-secret" not in repr(OpenAiOptions(api_key="obvious-fixture-secret"))
