"""The shared Snowflake key-pair JWT vector, and the signer's cache, refusals and clock."""

from __future__ import annotations

import base64
import json
import math
from typing import Any

import pytest

from tokedex.conformance.vectors import vectors_root
from tokedex.engine import snowflake_keypair as sf
from tokedex.engine.errors import GatewayError

_VECTOR: dict[str, Any] = json.loads(
    (vectors_root() / "snowflake-keypair-jwt" / "claims.json").read_text()
)
_DER = (vectors_root().parent / _VECTOR["key"]).read_bytes()
_PROFILE: dict[str, Any] = _VECTOR["profile"]
_SCOPE = ("production", "snowflake-default", "SNOWFLAKE_PRIVATE_KEY", "fixture")
_URL = _VECTOR["cases"][0]["url"]
_DASHES = "-" * 5


def _pem(der: bytes) -> str:
    body = base64.b64encode(der).decode()
    lines = "\n".join(body[index : index + 64] for index in range(0, len(body), 64))
    return f"{_DASHES}BEGIN PRIVATE KEY{_DASHES}\n{lines}\n{_DASHES}END PRIVATE KEY{_DASHES}\n"


_KEY = _pem(_DER)


def _b64(value: dict[str, Any]) -> str:
    return (
        base64.urlsafe_b64encode(json.dumps(value, separators=(",", ":")).encode())
        .decode()
        .rstrip("=")
    )


class _Clock:
    def __init__(self, seconds: float) -> None:
        self.seconds = seconds

    def __call__(self) -> float:
        return self.seconds


def _sign(
    case: dict[str, Any], key: str, reads: dict[str, int], clock: _Clock | None = None
) -> dict[str, str]:
    """The order a host reads in: the request is checked, then the user, then the key."""
    jwts = sf.SnowflakeJwts(clock or _Clock(case["nowMs"] / 1000))
    account = sf.chat_account(case["method"], case["url"])
    reads["user"] += 1
    user = sf.checked_user(case["user"])
    reads["key"] += 1
    signer = jwts.signer(_PROFILE, _SCOPE, user, key)
    headers = signer(case["method"], case["url"], {"content-type": "application/json"}, b"{}")
    assert account
    return headers


@pytest.mark.parametrize("case", _VECTOR["cases"], ids=lambda case: case["name"])
def test_snowflake_keypair_vector(case: dict[str, Any]) -> None:
    key = _KEY if "keyAppendHex" not in case else _pem(_DER + bytes.fromhex(case["keyAppendHex"]))
    reads = {"user": 0, "key": 0}
    expected = case["expected"]
    if "refused" in expected:
        with pytest.raises(GatewayError) as caught:
            _sign(case, key, reads)
        refused = expected["refused"]
        assert str(caught.value) == sf.MESSAGES[refused]
        # A refused request reads nothing; a refused user reads only the user.
        assert (
            reads
            == {
                "request": {"user": 0, "key": 0},
                "user": {"user": 1, "key": 0},
                "keyFormat": {"user": 1, "key": 1},
            }[refused]
        )
        return
    headers = _sign(case, key, reads)
    token = f"{_b64(expected['header'])}.{_b64(expected['claims'])}.{expected['signature']}"
    assert headers == {
        "content-type": "application/json",
        "authorization": f"Bearer {token}",
        sf.TOKEN_TYPE_HEADER: expected["tokenType"],
    }
    assert expected["claims"]["iss"].endswith(_VECTOR["fingerprint"])


def test_a_snowflake_jwt_is_reused_until_its_skew_and_never_crosses_a_key_or_user() -> None:
    clock = _Clock(1_700_000_000)
    jwts = sf.SnowflakeJwts(clock)
    first = jwts.jwt(_PROFILE, _SCOPE, "FIXTURE-ACCOUNT", "FIXTURE_USER", _KEY)
    clock.seconds += _PROFILE["tokenLifetimeSeconds"] - _PROFILE["refreshSkewSeconds"] - 1
    assert jwts.jwt(_PROFILE, _SCOPE, "FIXTURE-ACCOUNT", "FIXTURE_USER", _KEY) == first
    assert jwts.jwt(_PROFILE, _SCOPE, "FIXTURE-ACCOUNT", "OTHER_USER", _KEY) != first
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa

    rotated = rsa.generate_private_key(public_exponent=65537, key_size=2048).private_bytes(
        serialization.Encoding.DER, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    )
    assert jwts.jwt(_PROFILE, _SCOPE, "FIXTURE-ACCOUNT", "FIXTURE_USER", _pem(rotated)) != first
    clock.seconds += 1
    assert jwts.jwt(_PROFILE, _SCOPE, "FIXTURE-ACCOUNT", "FIXTURE_USER", _KEY) != first


def test_each_snowflake_key_refusal_has_its_own_message_and_echoes_no_key_text() -> None:
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ec, rsa

    short = rsa.generate_private_key(public_exponent=65537, key_size=1024).private_bytes(
        serialization.Encoding.DER, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    )
    curve = ec.generate_private_key(ec.SECP256R1()).private_bytes(
        serialization.Encoding.DER, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    )
    for material, message in [
        ("", "keyUnavailable"),
        (_KEY.replace("PRIVATE KEY", "ENCRYPTED PRIVATE KEY"), "keyEncrypted"),
        (_KEY.replace("PRIVATE KEY", "RSA PRIVATE KEY"), "keyFormat"),
        (_pem(curve), "keyFormat"),
        (_pem(short), "keySize"),
        (_KEY + " " * (16 * 1024), "keyFormat"),
    ]:
        with pytest.raises(GatewayError) as caught:
            sf.SnowflakeJwts(_Clock(1_700_000_000)).jwt(
                _PROFILE, _SCOPE, "FIXTURE-ACCOUNT", "FIXTURE_USER", material
            )
        assert str(caught.value) == sf.MESSAGES[message], message
        assert _KEY.splitlines()[1][:32] not in str(caught.value)


def test_a_snowflake_profile_outside_its_reviewed_shape_is_refused() -> None:
    for change in [
        {"type": "bearer"},
        {"header": "x-api-key"},
        {"credentialFormat": "pkcs1-pem.v1"},
        {"userReference": "lower"},
        {"userReference": "TOKEDEX_USER"},
        {"tokenLifetimeSeconds": 59},
        {"tokenLifetimeSeconds": 3601},
        {"refreshSkewSeconds": 3600},
        {"extra": True},
    ]:
        with pytest.raises(GatewayError, match="profile is invalid"):
            sf.checked_profile({**_PROFILE, **change})
    assert sf.companion_references(_PROFILE) == ["SNOWFLAKE_USER"]


@pytest.mark.parametrize("seconds", [math.nan, -1, math.inf, 253_402_300_800])
def test_an_invalid_snowflake_clock_is_refused_on_signing_and_on_a_cache_hit(
    seconds: float,
) -> None:
    with pytest.raises(GatewayError, match="clock is invalid"):
        sf.SnowflakeJwts(_Clock(seconds)).jwt(
            _PROFILE, _SCOPE, "FIXTURE-ACCOUNT", "FIXTURE_USER", _KEY
        )
    clock = _Clock(1_700_000_000)
    jwts = sf.SnowflakeJwts(clock)
    jwts.jwt(_PROFILE, _SCOPE, "FIXTURE-ACCOUNT", "FIXTURE_USER", _KEY)
    clock.seconds = seconds
    with pytest.raises(GatewayError, match="clock is invalid"):
        jwts.jwt(_PROFILE, _SCOPE, "FIXTURE-ACCOUNT", "FIXTURE_USER", _KEY)


def test_a_snowflake_signer_refuses_any_other_final_request() -> None:
    signer = sf.SnowflakeJwts(_Clock(1_700_000_000)).signer(_PROFILE, _SCOPE, "FIXTURE_USER", _KEY)
    for method, url in [
        ("GET", _URL),
        ("POST", _URL + "?"),
        ("POST", _URL.replace("/chat/completions", "/responses")),
    ]:
        with pytest.raises(GatewayError, match="signed only for a POST"):
            signer(method, url, {}, b"{}")


def test_pkcs1_der_under_pkcs8_armor_is_refused_as_ts_and_rust_refuse_it() -> None:
    from cryptography.hazmat.primitives import serialization

    key = serialization.load_der_private_key(_DER, password=None)
    pkcs1 = key.private_bytes(
        serialization.Encoding.DER,
        serialization.PrivateFormat.TraditionalOpenSSL,
        serialization.NoEncryption(),
    )
    with pytest.raises(GatewayError) as caught:
        sf.SnowflakeJwts(_Clock(1_700_000_000)).jwt(
            _PROFILE, _SCOPE, "FIXTURE-ACCOUNT", "FIXTURE_USER", _pem(pkcs1)
        )
    assert str(caught.value) == sf.MESSAGES["keyFormat"]


def test_non_ascii_key_material_is_refused_without_carrying_the_material() -> None:
    marker = "fixture-marker-\ud800-in-key"
    with pytest.raises(GatewayError) as caught:
        sf.SnowflakeJwts(_Clock(1_700_000_000)).jwt(
            _PROFILE, _SCOPE, "FIXTURE-ACCOUNT", "FIXTURE_USER", _KEY + marker
        )
    assert str(caught.value) == sf.MESSAGES["keyFormat"]
    chain: list[BaseException] = []
    error: BaseException | None = caught.value
    while error is not None:
        chain.append(error)
        error = error.__cause__ or error.__context__
    assert not any("fixture-marker" in repr(vars(item)) + repr(item.args) for item in chain)


@pytest.mark.parametrize("entry", _VECTOR["keys"], ids=lambda entry: entry["name"])
def test_snowflake_keypair_key_contract(entry: dict[str, Any]) -> None:
    """Each disposable key signs the first case's request, or is refused by its own check."""
    case = _VECTOR["cases"][0]
    key = _pem((vectors_root().parent / entry["key"]).read_bytes())
    reads = {"user": 0, "key": 0}
    expected = entry["expected"]
    if "refused" in expected:
        with pytest.raises(GatewayError) as caught:
            _sign(case, key, reads)
        assert str(caught.value) == sf.MESSAGES[expected["refused"]]
        assert reads == {"user": 1, "key": 1}
        return
    headers = _sign(case, key, reads)
    token = f"{_b64(expected['header'])}.{_b64(expected['claims'])}.{expected['signature']}"
    assert headers["authorization"] == f"Bearer {token}"
    assert headers[sf.TOKEN_TYPE_HEADER] == expected["tokenType"]
