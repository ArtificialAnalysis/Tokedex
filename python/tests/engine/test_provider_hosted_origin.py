"""A custom model on a provider's OpenAI wires is hosted only at its compatible host origin."""

from __future__ import annotations

from tests.engine.support import ManagedEngine

OPENAI_WIRES = {"openai.chat-completions", "openai.responses"}


async def test_a_custom_model_on_an_openai_wire_is_hosted_only_at_the_compatible_host_origin() -> (
    None
):
    async with ManagedEngine(credentials=lambda _name: None) as engine:
        rows = {row["providerId"]: row for row in engine.facts["openAiCompatibleHosts"]}
        # Another reviewed OpenAI API of a provider with such a row (Bedrock Runtime
        # beside Mantle) serves its own reviewed models: it must exist for the rule to bite.
        elsewhere = [
            deployment
            for deployment in engine.authority["deployments"]
            if deployment["providerId"] in rows
            and deployment["providerApiOrigin"] != rows[deployment["providerId"]]["origin"]
            and any(
                operation["providerDialectId"] in OPENAI_WIRES
                for operation in deployment["operations"]
            )
        ]
        assert elsewhere
        hosted = 0
        for provider, row in rows.items():
            templates_of = engine._provider_hosted_templates  # pyright: ignore[reportPrivateUsage]
            for dialect, templates in templates_of(provider).items():
                if dialect not in OPENAI_WIRES:
                    continue
                for deployment, _operation in templates:
                    assert deployment["providerApiOrigin"] == row["origin"]
                    hosted += 1
        assert hosted
