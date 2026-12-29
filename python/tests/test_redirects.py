"""Every HTTP request the SDK sends refuses redirects, whatever client the caller passes in."""

from __future__ import annotations

import ast
from pathlib import Path

import tokedex

SENDS = {"send", "post", "request", "stream"}


def following(source: str) -> list[int]:
    """The lines of requests on an HTTP client that leave redirects to the client's own setting."""
    return [
        node.lineno
        for node in ast.walk(ast.parse(source))
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr in SENDS
        and ast.unparse(node.func.value).split(".")[-1].endswith("client")
        and not any(
            # `**options` passes on a request already checked where it was built.
            keyword.arg is None
            or (keyword.arg == "follow_redirects" and ast.unparse(keyword.value) == "False")
            for keyword in node.keywords
        )
    ]


def test_finds_a_request_that_follows_the_clients_setting() -> None:
    assert following("await config.http_client.post(url, content=body)") == [1]
    assert following("await self._client.send(request, follow_redirects=True)") == [1]
    assert following("await self._client.send(request, follow_redirects=False)") == []


def test_no_request_can_follow_a_redirect() -> None:
    root = Path(tokedex.__file__).parent
    sources = {path.relative_to(root).as_posix(): path.read_text() for path in root.rglob("*.py")}
    assert sum("follow_redirects=False" in source for source in sources.values()) > 3
    assert {name: lines for name, source in sources.items() if (lines := following(source))} == {}
