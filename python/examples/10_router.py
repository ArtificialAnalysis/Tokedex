"""Router — serve the catalogue in process, with fidelity control and stored turns.

Needs a provider key for the model. To use a local OpenAI-compatible server
(Ollama, LM Studio) instead of the catalogue, set TOKEDEX_LOCAL_URL, and set
TOKEDEX_MODEL to the name of a model that server has.
"""

from __future__ import annotations

import os

from pydantic import BaseModel

from tokedex import run_tools
from tokedex.core import tool
from tokedex.core.ir import FidelityDecision
from tokedex.sdk import Router, RouterCustomModel


class Greeting(BaseModel):
    greeting: str


class CityArgs(BaseModel):
    city: str


def get_weather(args: CityArgs) -> str:
    return f"It is sunny in {args.city}."


def report_fidelity(decision: FidelityDecision) -> None:
    print(f"fidelity: {decision.fidelity}")


def main() -> None:
    local_url = os.environ.get("TOKEDEX_LOCAL_URL")
    # "local" is the name this Router serves; upstream_model is the server's own name for it.
    upstream = os.environ.get("TOKEDEX_MODEL")
    custom = [RouterCustomModel("local", local_url, upstream_model=upstream)] if local_url else []
    model = "local" if local_url else os.environ.get("TOKEDEX_MODEL", "openai/gpt-6-luna")

    with Router(custom_models=custom) as router:
        print("models:", router.models.list())

        chat = router.chat.completions.create(
            model=model, messages=[{"role": "user", "content": "Say hello."}]
        )
        print("chat:", chat.choices[0].message.content)

        if not local_url:
            # A Responses turn is stored unless the request says store: False.
            first = router.responses.create(
                model=model,
                input="My name is Ada.",
                on_fidelity_decision=report_fidelity,
            )
            second = router.responses.create(
                model=model, input="What is my name?", previous_response_id=first.id
            )
            print("responses:", second.output_text)

        # Custom models serve text and function tools, so this needs a catalogue model.
        if not local_url:
            result = router.responses.parse(
                input="Return a JSON greeting.", model=model, text_format=Greeting
            )
            if result.output_parsed is not None:
                print("structured:", result.output_parsed.greeting)

        weather = tool(
            "get_weather",
            "Get the weather for a city.",
            parameters=CityArgs,
            execute=get_weather,
        )
        run = run_tools(router, "What is the weather in Tokyo?", model=model, tools=[weather])
        print("run:", run.final_response.text)


if __name__ == "__main__":
    main()
