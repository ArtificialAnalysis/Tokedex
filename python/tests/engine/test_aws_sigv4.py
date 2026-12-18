"""The SigV4 port reproduces the shared vectors and keeps the TypeScript refusals."""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping
from datetime import datetime
from typing import Any

import pytest

from tokedex.conformance import vectors_root
from tokedex.engine.aws_sigv4 import (
    AMBIENT_AWS_CREDENTIAL_NAMES,
    authorization_ready,
    aws_sigv4_signer,
    companion_references,
    precheck,
    sign_aws_request,
    signing_secret,
)
from tokedex.engine.errors import GatewayError

SUITE: dict[str, Any] = json.loads(
    (vectors_root() / "aws-sigv4" / "aws-suite.json").read_text(encoding="utf-8")
)
CREDENTIALS = SUITE["credentials"]
PROFILE = {
    "type": "aws-sigv4",
    "service": "bedrock-mantle",
    "accessKeyIdReference": "FIXTURE_AWS_KEY_ID",
    "sessionTokenReference": "FIXTURE_AWS_TOKEN",
}
MANTLE = next(
    case
    for case in SUITE["cases"]
    if case["service"] == "bedrock-mantle" and "sessionToken" in case
)


def _sign(case: dict[str, Any]) -> tuple[dict[str, str], str]:
    return sign_aws_request(
        access_key_id=CREDENTIALS["accessKeyId"],
        secret_access_key=CREDENTIALS["secretAccessKey"],
        session_token=case.get("sessionToken"),
        region=case["region"],
        service=case["service"],
        method=case["method"],
        url=case["url"],
        headers=case["headers"],
        body=case["body"].encode(),
        now=datetime.fromisoformat(case["signingTime"]),
    )


def test_the_shared_vectors_cover_the_suite_and_both_bedrock_shapes() -> None:
    assert len(SUITE["cases"]) == 12
    assert any("%3A" in case["url"] for case in SUITE["cases"])


@pytest.mark.parametrize("case", SUITE["cases"], ids=lambda case: case["name"])
def test_reproduces_each_shared_vector(case: dict[str, Any]) -> None:
    headers, _ = _sign(case)
    assert headers["authorization"] == case["authorization"]
    assert headers.get("x-amz-security-token") == case.get("sessionToken")
    assert "host" not in headers


def _companions(values: Mapping[str, str | None]) -> Callable[[str], str | None]:
    return lambda name: values.get(name)


def test_the_signer_signs_with_the_companion_key_id_and_registers_secrets() -> None:
    sensitive: list[str] = []
    sign = aws_sigv4_signer(
        PROFILE,
        "https://bedrock-mantle.us-west-2.api.aws",
        "FIXTURE_AWS_SECRET",
        CREDENTIALS["secretAccessKey"],
        _companions(
            {
                "FIXTURE_AWS_KEY_ID": CREDENTIALS["accessKeyId"],
                "FIXTURE_AWS_TOKEN": MANTLE["sessionToken"],
            }
        ),
        sensitive,
        now=lambda: datetime.fromisoformat(MANTLE["signingTime"]),
    )
    headers = sign(MANTLE["method"], MANTLE["url"], MANTLE["headers"], MANTLE["body"].encode())
    assert headers["authorization"] == MANTLE["authorization"]
    assert CREDENTIALS["secretAccessKey"] in sensitive
    assert MANTLE["sessionToken"] in sensitive
    assert len(sensitive) == 3  # and the signature


def test_an_unset_session_token_signs_without_one() -> None:
    sign = aws_sigv4_signer(
        PROFILE,
        "https://bedrock-mantle.us-west-2.api.aws",
        "FIXTURE_AWS_SECRET",
        "fixture-secret",
        _companions({"FIXTURE_AWS_KEY_ID": "AKIDEXAMPLE", "FIXTURE_AWS_TOKEN": ""}),
        [],
    )
    headers = sign("POST", MANTLE["url"], {}, b"{}")
    assert "x-amz-security-token" not in headers


@pytest.mark.parametrize(
    "change",
    [
        {"service": "Bedrock"},
        {"accessKeyIdReference": "lowercase"},
        {"accessKeyIdReference": "TOKEDEX_KEY_ID"},
        {"sessionTokenReference": "FIXTURE_AWS_KEY_ID"},
        {"header": "authorization"},
        *({"accessKeyIdReference": name} for name in AMBIENT_AWS_CREDENTIAL_NAMES),
        *({"sessionTokenReference": name} for name in AMBIENT_AWS_CREDENTIAL_NAMES),
    ],
)
def test_an_invalid_profile_is_refused_before_any_read(change: dict[str, str]) -> None:
    with pytest.raises(GatewayError):
        precheck(
            {**PROFILE, **change}, "https://bedrock-mantle.us-west-2.api.aws", "FIXTURE_AWS_SECRET"
        )


@pytest.mark.parametrize(
    "reference",
    [
        *AMBIENT_AWS_CREDENTIAL_NAMES,
        "TOKEDEX_AWS_SECRET",
        "lower",
        "FIXTURE_AWS_KEY_ID",
        "FIXTURE_AWS_TOKEN",
    ],
)
def test_the_secret_reference_follows_the_companion_rule(reference: str) -> None:
    with pytest.raises(GatewayError):
        precheck(PROFILE, "https://bedrock-mantle.us-west-2.api.aws", reference)


@pytest.mark.parametrize(
    "origin",
    [
        "https://bedrock-mantle.api.aws",
        "https://example.invalid",
        "https://bedrock-mantle.notaregion.api.aws",
    ],
)
def test_a_host_without_a_region_is_refused(origin: str) -> None:
    with pytest.raises(GatewayError):
        precheck(PROFILE, origin, "FIXTURE_AWS_SECRET")


@pytest.mark.parametrize(
    "values",
    [
        {},
        {"FIXTURE_AWS_KEY_ID": ""},
        {"FIXTURE_AWS_KEY_ID": "akid-lowercase"},
        {"FIXTURE_AWS_KEY_ID": "AKIDEXAMPLE", "FIXTURE_AWS_TOKEN": "line\nbreak"},
    ],
)
def test_a_missing_or_malformed_credential_is_refused(values: dict[str, str | None]) -> None:
    with pytest.raises(GatewayError):
        aws_sigv4_signer(
            PROFILE,
            "https://bedrock-mantle.us-west-2.api.aws",
            "FIXTURE_AWS_SECRET",
            "secret",
            _companions(values),
            [],
        )


def test_companion_references_list_what_a_profile_reads() -> None:
    assert companion_references(PROFILE) == (["FIXTURE_AWS_KEY_ID"], ["FIXTURE_AWS_TOKEN"])
    assert companion_references({"type": "bearer"}) == ([], [])


# A profile that also names a Bedrock API key; every value is invented.
DUAL = {**PROFILE, "bearerTokenReference": "FIXTURE_BEDROCK_API_KEY"}
ORIGIN = "https://bedrock-mantle.us-west-2.api.aws"


@pytest.mark.parametrize(
    ("secret", "values"),
    [
        ("", {"FIXTURE_BEDROCK_API_KEY": "fixture-bedrock-api-key"}),
        (
            "",
            {"FIXTURE_BEDROCK_API_KEY": "fixture-bedrock-api-key", "FIXTURE_AWS_KEY_ID": " "},
        ),
        # The key id set and the secret not set: an incomplete pair, so the API key.
        (
            "",
            {
                "FIXTURE_BEDROCK_API_KEY": "fixture-bedrock-api-key",
                "FIXTURE_AWS_KEY_ID": "AKIDEXAMPLE",
            },
        ),
        (
            "fixture-secret",
            {
                "FIXTURE_BEDROCK_API_KEY": "fixture-bedrock-api-key",
                "FIXTURE_AWS_TOKEN": "fixture-session-token",
            },
        ),
    ],
)
def test_a_bedrock_api_key_is_sent_as_a_bearer_token_without_the_key_pair(
    secret: str, values: dict[str, str | None]
) -> None:
    sensitive: list[str] = []
    reads: list[str] = []

    def companion(name: str) -> str | None:
        reads.append(name)
        return values.get(name)

    sign = aws_sigv4_signer(DUAL, ORIGIN, "FIXTURE_AWS_SECRET", secret, companion, sensitive)
    # The session token is never read on the API key's lane.
    assert reads == ["FIXTURE_AWS_KEY_ID", "FIXTURE_BEDROCK_API_KEY"]
    headers = sign(
        "POST",
        MANTLE["url"],
        {"content-type": "application/json", "x-amz-date": "20260101T000000Z"},
        b"{}",
    )
    assert headers["authorization"] == "Bearer fixture-bedrock-api-key"
    assert [name for name in headers if name.lower().startswith("x-amz-")] == []
    assert headers["content-type"] == "application/json"
    assert "fixture-bedrock-api-key" in sensitive


def test_the_key_pair_signs_as_before_when_a_bedrock_api_key_is_set_too() -> None:
    sensitive: list[str] = []
    sign = aws_sigv4_signer(
        DUAL,
        ORIGIN,
        "FIXTURE_AWS_SECRET",
        CREDENTIALS["secretAccessKey"],
        _companions(
            {
                "FIXTURE_AWS_KEY_ID": CREDENTIALS["accessKeyId"],
                "FIXTURE_AWS_TOKEN": MANTLE["sessionToken"],
                "FIXTURE_BEDROCK_API_KEY": "fixture-bedrock-api-key",
            }
        ),
        sensitive,
        now=lambda: datetime.fromisoformat(MANTLE["signingTime"]),
    )
    headers = sign(MANTLE["method"], MANTLE["url"], MANTLE["headers"], MANTLE["body"].encode())
    assert headers["authorization"] == MANTLE["authorization"]
    assert "fixture-bedrock-api-key" not in sensitive


@pytest.mark.parametrize(
    "values",
    [
        {},
        {"FIXTURE_BEDROCK_API_KEY": ""},
        {"FIXTURE_BEDROCK_API_KEY": "two words"},
        {"FIXTURE_BEDROCK_API_KEY": "line\nbreak"},
        {"FIXTURE_BEDROCK_API_KEY": '{"identityProviderId":"idp","source":"pod"}'},
    ],
)
def test_neither_the_key_pair_nor_a_usable_bedrock_api_key_is_refused(
    values: dict[str, str | None],
) -> None:
    with pytest.raises(GatewayError):
        aws_sigv4_signer(DUAL, ORIGIN, "FIXTURE_AWS_SECRET", "", _companions(values), [])


def test_the_signing_secret_is_read_only_once_its_key_id_is_set_and_a_fault_is_raised() -> None:
    def reader(
        values: dict[str, str | None], faults: set[str], reads: list[str]
    ) -> Callable[[str], str | None]:
        def read(name: str) -> str | None:
            reads.append(name)
            if name in faults:
                raise RuntimeError("custody fault")
            return values.get(name)

        return read

    # The key id unset: the secret is unused, so its custody fault is never met.
    reads: list[str] = []
    unused = reader({}, {"FIXTURE_AWS_SECRET"}, reads)
    assert signing_secret(DUAL, "FIXTURE_AWS_SECRET", unused) is None
    assert reads == ["FIXTURE_AWS_KEY_ID"]
    # The key id set: the secret is read, unset is None, and a fault raises.
    values: dict[str, str | None] = {"FIXTURE_AWS_KEY_ID": "AKIDEXAMPLE"}
    assert signing_secret(DUAL, "FIXTURE_AWS_SECRET", reader(values, set(), [])) is None
    for fault in ("FIXTURE_AWS_KEY_ID", "FIXTURE_AWS_SECRET"):
        with pytest.raises(RuntimeError):
            signing_secret(DUAL, "FIXTURE_AWS_SECRET", reader(values, {fault}, []))


@pytest.mark.parametrize(
    "bearer",
    [
        "AWS_BEARER_TOKEN_BEDROCK",
        "FIXTURE_AWS_KEY_ID",
        "FIXTURE_AWS_TOKEN",
        "lower",
        *AMBIENT_AWS_CREDENTIAL_NAMES,
    ],
)
def test_a_bedrock_api_key_reference_follows_the_companion_rule(bearer: str) -> None:
    with pytest.raises(GatewayError):
        precheck({**DUAL, "bearerTokenReference": bearer}, ORIGIN, "FIXTURE_AWS_SECRET")
    with pytest.raises(GatewayError):
        precheck(DUAL, ORIGIN, "FIXTURE_BEDROCK_API_KEY")


def test_a_profile_is_ready_with_its_key_pair_or_with_its_bedrock_api_key_alone() -> None:
    assert companion_references(DUAL) == (
        ["FIXTURE_AWS_KEY_ID"],
        ["FIXTURE_AWS_TOKEN", "FIXTURE_BEDROCK_API_KEY"],
    )

    def set_(*names: str) -> Callable[[str], bool]:
        return lambda name: name in names

    assert authorization_ready(DUAL, True, set_("FIXTURE_AWS_KEY_ID"))
    assert authorization_ready(DUAL, False, set_("FIXTURE_BEDROCK_API_KEY"))
    assert not authorization_ready(DUAL, True, set_())
    assert not authorization_ready(DUAL, False, set_("FIXTURE_AWS_KEY_ID"))
    # An incomplete pair is covered by the API key.
    assert authorization_ready(DUAL, False, set_("FIXTURE_AWS_KEY_ID", "FIXTURE_BEDROCK_API_KEY"))
    assert not authorization_ready(
        PROFILE, False, set_("FIXTURE_AWS_KEY_ID", "FIXTURE_BEDROCK_API_KEY")
    )
    assert authorization_ready({"type": "bearer"}, True, set_())


def test_a_signing_host_row_pins_only_deployments_on_its_own_origin() -> None:
    """Bedrock's shape: Mantle's row signs for bedrock-mantle; Runtime's OpenAI APIs share
    the provider and the wires but sign for bedrock, at their own origin."""
    from types import SimpleNamespace

    from tokedex.engine.runtime import CompiledEngine
    from tokedex.providers.bedrock_converse import CREDENTIAL_REF, PROFILE

    mantle = {**PROFILE, "service": "bedrock-mantle"}
    runtime_profile = dict(PROFILE)

    def auth_profile(operation: dict[str, Any]) -> Any:
        return operation["profile"]

    engine = SimpleNamespace(
        facts={
            "openAiCompatibleHosts": [
                {
                    "providerId": "amazon-bedrock",
                    "origin": "https://bedrock-mantle.{region}.api.aws",
                    "pathPrefix": "/v1",
                    "authProfile": mantle,
                }
            ]
        },
        _auth_profile=auth_profile,
    )

    def pinned(origin: str, profile: dict[str, str]) -> bool:
        deployment = {
            "providerId": "amazon-bedrock",
            "providerApiOrigin": origin,
            "trustedImplementationId": "amazon-bedrock.openai-compatible"
            if "mantle" in origin
            else "amazon-bedrock-runtime.chat-completions",
            "credentialResolverRef": CREDENTIAL_REF,
        }
        operation = {"providerDialectId": "openai.chat-completions", "profile": profile}
        return CompiledEngine._signing_pinned(engine, deployment, operation)  # type: ignore[arg-type]

    # Runtime's deployment is not Mantle's row's to pin, so its own 'bedrock' profile installs.
    assert pinned("https://bedrock-runtime.{region}.amazonaws.com/openai", runtime_profile)
    # A Mantle-origin deployment is still pinned: the wrong service is refused, its own is not.
    assert not pinned("https://bedrock-mantle.{region}.api.aws", runtime_profile)
    assert pinned("https://bedrock-mantle.{region}.api.aws", mantle)
