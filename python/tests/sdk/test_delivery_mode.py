"""Native methods select delivery, with explicit stream=True and no extra_body override."""

from typing import Any

import pytest

from tokedex import AsyncRouter, Router


@pytest.mark.parametrize("resource", ["responses", "messages", "chat.completions"])
@pytest.mark.parametrize("stream", [False, True])
async def test_native_extra_body_cannot_override_delivery(resource: str, stream: bool) -> None:
    async with AsyncRouter(credentials={}) as asynchronous:
        with Router(credentials={}) as synchronous:
            for router in (asynchronous, synchronous):
                api: Any = (
                    router.chat.completions
                    if resource == "chat.completions"
                    else getattr(router, resource)
                )
                keywords: dict[str, Any] = (
                    {"input": "hello"}
                    if resource == "responses"
                    else {"messages": [{"role": "user", "content": "hello"}]}
                )
                if resource == "messages":
                    keywords["max_tokens"] = 32
                with pytest.raises(TypeError, match="stream"):
                    if stream:
                        api.stream(model="uninstalled", extra_body={"stream": False}, **keywords)
                    elif isinstance(router, AsyncRouter):
                        await api.create(
                            model="uninstalled", extra_body={"stream": True}, **keywords
                        )
                    else:
                        api.create(model="uninstalled", extra_body={"stream": True}, **keywords)
