"""First-party workload identity federation: the reviewed bindings, principals and the minter."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import inspect
import json
import math
import re
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from datetime import datetime
from types import MappingProxyType
from typing import Any, Literal, cast
from urllib.parse import quote, quote_plus

import httpx2

from tokedex.core.errors import NetworkError, NetworkErrorData
from tokedex.core.provider import CancelToken
from tokedex.engine import aws_sts, vertex_hosts
from tokedex.engine.errors import GatewayError
from tokedex.engine.oauth import (
    CredentialExchangeError,
    exchange_failure,
    oauth_error_code,
    post_token_request,
)

# Only a deployment of one of these trusted implementations, of that Provider, at that origin,
# ever exchanges a principal for a token; a host that shares a key profile does not.
# OpenAI: RFC 8693 token exchange,
# https://developers.openai.com/api/reference/workload-identity-federation
# Anthropic: RFC 7523 JWT bearer, https://platform.claude.com/docs/en/manage-claude/wif-reference
# Anthropic accepts each identity token with a `jti` once per issuer, and a minted token
# needs the oauth beta on API calls.
# Azure: Microsoft Entra client credentials with a federated client assertion. The v1 API and
# Claude in Microsoft Foundry both take an Entra token for https://ai.azure.com/.default as a
# Bearer token, so one token serves the Foundry resource's Chat, Responses and Messages routes:
# https://learn.microsoft.com/en-us/azure/ai-foundry/openai/api-version-lifecycle,
# https://platform.claude.com/docs/en/build-with-claude/claude-in-microsoft-foundry
_ENTRA = {
    "providerId": "azure",
    "exchange": "entra-client-assertion",
    "tokenEndpoint": "https://login.microsoftonline.com/{tenantId}/oauth2/v2.0/token",
    "scope": "https://ai.azure.com/.default",
    "reference": "AZURE_WORKLOAD_IDENTITY",
}
_BEDROCK = {
    "providerId": "amazon-bedrock",
    "exchange": "aws-web-identity",
    "tokenEndpoint": "https://sts.{region}.amazonaws.com/",
    "reference": "AWS_BEDROCK_WORKLOAD_IDENTITY",
}
_RUNTIME = "https://bedrock-runtime.{region}.amazonaws.com"
_FOUNDRY = "https://{resource}.services.ai.azure.com"
_VERTEX = MappingProxyType(
    {
        "providerId": "vertex",
        "origin": vertex_hosts.ROWS[0]["templates"][0]["origin"],
        "globalOrigin": vertex_hosts.ROWS[0]["templates"][1]["origin"],
        "exchange": "google-sts",
        "tokenEndpoint": "https://sts.googleapis.com/v1/token",
        "scope": vertex_hosts.AUTH_PROFILE["scope"],
        "reference": "VERTEX_WORKLOAD_IDENTITY",
    }
)
WORKLOAD_IDENTITY_BINDINGS: Mapping[str, Mapping[str, str]] = MappingProxyType(
    {
        "openai.direct": MappingProxyType(
            {
                "providerId": "openai",
                "origin": "https://api.openai.com",
                "exchange": "openai-token-exchange",
                "tokenEndpoint": "https://auth.openai.com/oauth/token",
                "reference": "OPENAI_WORKLOAD_IDENTITY",
            }
        ),
        "anthropic.direct": MappingProxyType(
            {
                "providerId": "anthropic",
                "origin": "https://api.anthropic.com",
                "exchange": "anthropic-jwt-bearer",
                "tokenEndpoint": "https://api.anthropic.com/v1/oauth/token",
                "reference": "ANTHROPIC_WORKLOAD_IDENTITY",
                "anthropicBeta": "oauth-2025-04-20",
            }
        ),
        "azure.openai-compatible": MappingProxyType({**_ENTRA, "origin": f"{_FOUNDRY}/openai"}),
        "azure.responses": MappingProxyType({**_ENTRA, "origin": f"{_FOUNDRY}/openai"}),
        "amazon-bedrock.converse": MappingProxyType({**_BEDROCK, "origin": _RUNTIME}),
        "amazon-bedrock.messages": MappingProxyType({**_BEDROCK, "origin": _RUNTIME}),
        "amazon-bedrock-runtime.responses": MappingProxyType(
            {**_BEDROCK, "origin": _RUNTIME + "/openai"}
        ),
        "amazon-bedrock-runtime.chat-completions": MappingProxyType(
            {**_BEDROCK, "origin": _RUNTIME + "/openai"}
        ),
        "amazon-bedrock.openai-compatible": MappingProxyType(
            {**_BEDROCK, "origin": "https://bedrock-mantle.{region}.api.aws"}
        ),
        "azure.messages": MappingProxyType({**_ENTRA, "origin": f"{_FOUNDRY}/anthropic"}),
        **{row["implementationId"]: _VERTEX for row in vertex_hosts.ROWS},
    }
)


@dataclass(frozen=True)
class OpenAiWorkloadIdentityProfile:
    """OpenAI's RFC 8693 token exchange: its reviewed token endpoint and principal binding."""

    token_endpoint: str
    reference: str
    exchange: Literal["openai-token-exchange"] = field(default="openai-token-exchange", init=False)


@dataclass(frozen=True)
class AnthropicWorkloadIdentityProfile:
    """Anthropic's RFC 7523 JWT bearer grant: its reviewed token endpoint, principal binding
    and the beta its minted tokens need on API calls."""

    token_endpoint: str
    reference: str
    anthropic_beta: str
    exchange: Literal["anthropic-jwt-bearer"] = field(default="anthropic-jwt-bearer", init=False)


@dataclass(frozen=True)
class EntraWorkloadIdentityProfile:
    """Microsoft Entra's client credentials with the identity token as a federated
    ``client_assertion``. The token endpoint holds ``{tenantId}``, which the principal's tenant
    id fills; deployments with one ``scope`` share a token."""

    token_endpoint: str
    scope: str
    reference: str
    exchange: Literal["entra-client-assertion"] = field(
        default="entra-client-assertion", init=False
    )


@dataclass(frozen=True)
class AwsWorkloadIdentityProfile:
    token_endpoint: str
    reference: str
    exchange: Literal["aws-web-identity"] = field(default="aws-web-identity", init=False)


@dataclass(frozen=True)
class GoogleWorkloadIdentityProfile:
    """Google STS with optional IAM service account impersonation."""

    token_endpoint: str
    scope: str
    reference: str
    exchange: Literal["google-sts"] = field(default="google-sts", init=False)


WorkloadIdentityProfile = (
    AwsWorkloadIdentityProfile
    | OpenAiWorkloadIdentityProfile
    | AnthropicWorkloadIdentityProfile
    | EntraWorkloadIdentityProfile
    | GoogleWorkloadIdentityProfile
)
"""A first-party Provider's exchange, reviewed token endpoint and principal binding."""


def workload_identity_profile(binding: Mapping[str, str]) -> WorkloadIdentityProfile:
    """The profile a reviewed binding describes; an exchange it does not know is refused."""
    exchange = binding["exchange"]
    if exchange == "aws-web-identity":
        return AwsWorkloadIdentityProfile(binding["tokenEndpoint"], binding["reference"])
    if exchange == "openai-token-exchange":
        return OpenAiWorkloadIdentityProfile(binding["tokenEndpoint"], binding["reference"])
    if exchange == "anthropic-jwt-bearer":
        return AnthropicWorkloadIdentityProfile(
            binding["tokenEndpoint"], binding["reference"], binding["anthropicBeta"]
        )
    if exchange == "google-sts":
        return GoogleWorkloadIdentityProfile(
            binding["tokenEndpoint"], binding["scope"], binding["reference"]
        )
    if exchange == "entra-client-assertion":
        return EntraWorkloadIdentityProfile(
            binding["tokenEndpoint"], binding["scope"], binding["reference"]
        )
    raise ValueError(f"unknown workload identity exchange {exchange!r}")


def workload_identity_of(deployment: Mapping[str, Any]) -> WorkloadIdentityProfile | None:
    """Only a first-party trusted implementation's own Provider at its reviewed origin mints."""
    binding = WORKLOAD_IDENTITY_BINDINGS.get(deployment.get("trustedImplementationId", ""))
    if (
        binding is None
        or binding["providerId"] != deployment.get("providerId")
        or deployment.get("providerApiOrigin")
        not in (binding["origin"], binding.get("globalOrigin", binding["origin"]))
    ):
        return None
    return workload_identity_profile(binding)


@dataclass(frozen=True)
class IdentitySource:
    """An identity token source a deployer makes available, bound to one principal binding.

    ``binding`` names the credential whose principal may name this source, such as
    ``OPENAI_WORKLOAD_IDENTITY``; ``read`` returns the current identity token (a
    projected Kubernetes token, a CI OIDC token), synchronously or as an awaitable.
    """

    binding: str
    read: Callable[[], str | Awaitable[str]]


@dataclass(frozen=True)
class WorkloadIdentityPrincipal:
    """The provider-side ids an exchange reads, and the source its identity token comes from."""

    exchange: str
    source: str
    ids: Mapping[str, str]


@dataclass(frozen=True)
class PrincipalRefusal:
    """Why a principal is refused; it names only the schema's own fields."""

    reason: str


# Each exchange's required and optional ids beside `source`, and the token request field of each.
_FIELDS: Mapping[str, tuple[Mapping[str, str], Mapping[str, str]]] = {
    "aws-web-identity": ({"roleArn": "RoleArn"}, {"roleSessionName": "RoleSessionName"}),
    # openai-node sends client_id where the identity provider requires one.
    "openai-token-exchange": (
        {"identityProviderId": "identity_provider_id", "serviceAccountId": "service_account_id"},
        {"clientId": "client_id"},
    ),
    "anthropic-jwt-bearer": (
        {"organizationId": "organization_id", "federationRuleId": "federation_rule_id"},
        {"serviceAccountId": "service_account_id", "workspaceId": "workspace_id"},
    ),
    "google-sts": (
        {"projectNumber": "projectNumber", "poolId": "poolId", "providerId": "providerId"},
        {"serviceAccountEmail": "serviceAccountEmail"},
    ),
    # https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow;
    # the tenant id goes in the token endpoint's path.
    "entra-client-assertion": ({"tenantId": "tenant", "clientId": "client_id"}, {}),
}
_ID = re.compile(r"[\x21-\x7e]{1,256}")
_GUID = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
_POOL_OR_PROVIDER = re.compile(r"(?!gcp-)[a-z0-9-]{4,32}")
# User-managed, Compute Engine default and App Engine default service accounts.
_SERVICE_ACCOUNT = re.compile(
    r"(?:[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam"
    r"|[0-9]{1,20}-compute@developer|[a-z][a-z0-9-]{4,28}[a-z0-9]@appspot)\.gserviceaccount\.com"
)
# A field that goes into a URL has its own, narrower pattern.
_FIELD_PATTERNS: Mapping[str, Mapping[str, re.Pattern[str]]] = {
    "aws-web-identity": {
        "roleArn": re.compile(r"arn:aws:iam::\d{12}:role/[\w+=,.@/-]{1,512}", re.ASCII),
        "roleSessionName": re.compile(r"[\w+=,.@-]{2,64}", re.ASCII),
    },
    "google-sts": {
        "projectNumber": re.compile("[0-9]{1,20}"),
        "poolId": _POOL_OR_PROVIDER,
        "providerId": _POOL_OR_PROVIDER,
        "serviceAccountEmail": _SERVICE_ACCOUNT,
    },
    "entra-client-assertion": {"tenantId": _GUID, "clientId": _GUID},
}
_SOURCE = re.compile(r"[a-z0-9][a-z0-9._-]{0,62}")
_NOT_AN_OBJECT = "the workload identity principal is not one JSON object"


def _no_constant(_: str) -> Any:
    raise ValueError


def parse_workload_identity_principal(
    exchange: str, text: str
) -> WorkloadIdentityPrincipal | PrincipalRefusal:
    """Read a principal, or why it is refused."""
    try:
        value: Any = json.loads(text, parse_constant=_no_constant)
    except (ValueError, RecursionError):
        return PrincipalRefusal(_NOT_AN_OBJECT)
    if not isinstance(value, dict):
        return PrincipalRefusal(_NOT_AN_OBJECT)
    record = cast(dict[str, Any], value)
    required, optional = _FIELDS[exchange]
    names = ["source", *required, *optional]
    if any(key not in names for key in record):
        return PrincipalRefusal(
            "the workload identity principal has a field it does not read; it reads "
            + ", ".join(names)
        )
    for name in ("source", *required):
        if name not in record:
            return PrincipalRefusal(f"the workload identity principal needs {name}")
    ids: dict[str, str] = {}
    for name in names:
        if name not in record:
            continue
        field = record[name]
        pattern = _SOURCE if name == "source" else _FIELD_PATTERNS.get(exchange, {}).get(name, _ID)
        if not isinstance(field, str) or pattern.fullmatch(field) is None:
            return PrincipalRefusal(f"the workload identity principal's {name} is not valid")
        if name != "source":
            ids[name] = field
    return WorkloadIdentityPrincipal(exchange, record["source"], ids)


# The whole mint, the source read and the exchange together.
_MINT_TIMEOUT_MS = 30_000
# Refresh skew before the hard deadline, at most half the token's lifetime: OpenAI's own SDK
# refreshes 1200 s early, and Entra takes the same. Anthropic refreshes at half its token's life,
# so a failed refresh still meets the next rotation of a single-use identity token.
_REFRESH_SKEW_MS = {
    "aws-web-identity": 1_200_000.0,
    "openai-token-exchange": 1_200_000.0,
    "anthropic-jwt-bearer": math.inf,
    "entra-client-assertion": 1_200_000.0,
    "google-sts": 1_200_000.0,
}
# OpenAI documents at most an hour; Entra 60 to 90 minutes, so 24 h only bounds a bad answer.
_MAX_LIFETIME_MS = {
    "aws-web-identity": 12 * 3_600_000,
    "openai-token-exchange": 3_600_000,
    "anthropic-jwt-bearer": 24 * 3_600_000,
    "entra-client-assertion": 24 * 3_600_000,
    "google-sts": 12 * 3_600_000,
}
# Anthropic accepts an identity token carrying a `jti` once per issuer.
_SINGLE_USE = {
    "aws-web-identity": False,
    "openai-token-exchange": False,
    "anthropic-jwt-bearer": True,
    "entra-client-assertion": False,
    "google-sts": False,
}
# Unexpired identity tokens a single-use source may have exchanged; past this it fails closed.
_MAX_SPENT_PER_SOURCE = 64
# A spent identity token is remembered this long past its `exp`, for the issuer's clock skew.
_SPENT_SKEW_MS = 300_000
# The hard deadline is this long before the provider's own expiry.
_EXPIRY_MARGIN_MS = 30_000
# A failed exchange or source read is not tried again sooner than this, and a valid token's
# source is checked no more often.
_RETRY_INTERVAL_MS = 10_000
_MAX_ENTRIES = 256
_MAX_ASSERTION_BYTES = 16 * 1024
_SAFE_INTEGER = 2**53 - 1
# As TypeScript's `trim()` and `\s`, which also cover the byte order mark.
_EDGE_SPACE = re.compile(r"^[\s\ufeff]+|[\s\ufeff]+$")
_UNSENDABLE = re.compile(r"[\s\ufeff\x00-\x1f\x7f]")
# The betas Anthropic's SDK sends on the exchange.
_ANTHROPIC_OAUTH_BETA = "oauth-2025-04-20"
_ANTHROPIC_FEDERATION_BETA = "oidc-federation-2026-04-01"


def _configuration(message: str) -> GatewayError:
    return GatewayError("Configuration", message)


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", "surrogatepass")).hexdigest()


def _form(fields: list[tuple[str, str]]) -> bytes:
    # As URLSearchParams serializes: `*` is kept and `~` is escaped.
    def encoded(value: str) -> str:
        return quote_plus(value, safe="*").replace("~", "%7E")

    return "&".join(f"{encoded(name)}={encoded(value)}" for name, value in fields).encode()


def _request(
    profile: WorkloadIdentityProfile, principal: WorkloadIdentityPrincipal, assertion: str
) -> tuple[str, dict[str, str], bytes]:
    if isinstance(profile, AwsWorkloadIdentityProfile):
        form = [
            ("Action", "AssumeRoleWithWebIdentity"),
            ("Version", "2011-06-15"),
            ("RoleArn", principal.ids["roleArn"]),
            ("RoleSessionName", principal.ids.get("roleSessionName", "tokedex")),
            ("WebIdentityToken", assertion),
        ]
        return (
            profile.token_endpoint,
            {"content-type": "application/x-www-form-urlencoded", "accept": "application/xml"},
            _form(form),
        )
    if isinstance(profile, GoogleWorkloadIdentityProfile):
        ids = principal.ids
        audience = (
            f"//iam.googleapis.com/projects/{ids['projectNumber']}/locations/global/"
            f"workloadIdentityPools/{ids['poolId']}/providers/{ids['providerId']}"
        )
        form = [
            ("grant_type", "urn:ietf:params:oauth:grant-type:token-exchange"),
            ("audience", audience),
            ("scope", profile.scope),
            ("requested_token_type", "urn:ietf:params:oauth:token-type:access_token"),
            ("subject_token", assertion),
            ("subject_token_type", "urn:ietf:params:oauth:token-type:jwt"),
        ]
        headers = {
            "content-type": "application/x-www-form-urlencoded",
            "accept": "application/json",
        }
        return profile.token_endpoint, headers, _form(form)
    if isinstance(profile, EntraWorkloadIdentityProfile):
        url = profile.token_endpoint.replace(
            "{tenantId}", quote(principal.ids["tenantId"], safe=""), 1
        )
        form = [
            ("client_id", principal.ids["clientId"]),
            ("scope", profile.scope),
            ("grant_type", "client_credentials"),
            ("client_assertion_type", "urn:ietf:params:oauth:client-assertion-type:jwt-bearer"),
            ("client_assertion", assertion),
        ]
        headers = {
            "content-type": "application/x-www-form-urlencoded",
            "accept": "application/json",
        }
        return url, headers, _form(form)
    required, optional = _FIELDS[principal.exchange]
    wire = {**required, **optional}
    ids = {wire[name]: value for name, value in principal.ids.items()}
    if principal.exchange == "anthropic-jwt-bearer":
        headers = {
            "content-type": "application/json",
            "accept": "application/json",
            "anthropic-beta": ",".join([_ANTHROPIC_OAUTH_BETA, _ANTHROPIC_FEDERATION_BETA]),
        }
        body: dict[str, str] = {
            "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
            "assertion": assertion,
            **ids,
        }
    else:
        headers = {"content-type": "application/json", "accept": "application/json"}
        body = {
            "grant_type": "urn:ietf:params:oauth:grant-type:token-exchange",
            "subject_token": assertion,
            "subject_token_type": "urn:ietf:params:oauth:token-type:jwt",
            **ids,
        }
    encoded = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode()
    return profile.token_endpoint, headers, encoded


def _spent_until(assertion: str) -> float:
    """Until its unverified `exp` and the issuer's skew, or for good when it has none."""
    try:
        segment = assertion.split(".")[1]
        payload: Any = json.loads(base64.urlsafe_b64decode(segment + "=" * (-len(segment) % 4)))
        expiry: Any = cast(dict[str, Any], payload).get("exp")
        if (
            isinstance(expiry, (int, float))
            and not isinstance(expiry, bool)
            and math.isfinite(expiry)
        ):
            return expiry * 1000 + _SPENT_SKEW_MS
    except (ValueError, IndexError, AttributeError):
        pass
    return math.inf


def _safe_integer(value: Any) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and abs(value) <= _SAFE_INTEGER
        and float(value).is_integer()
    )


@dataclass(frozen=True)
class _Minted:
    credential: str | aws_sts.Session = field(repr=False)
    soft_at: float
    hard_at: float
    # The digest of the identity token this one was minted from.
    source_digest: str


def _minted(
    content: bytes,
    exchange: str,
    digest: str,
    sent_at: float,
    now: float,
    *,
    impersonated: bool = False,
) -> _Minted:
    if exchange == "aws-web-identity":
        session = aws_sts.credentials(content)
        return _issued(session, session.expiry_ms, exchange, digest, sent_at, now)
    malformed = CredentialExchangeError("malformed response")
    try:
        body: Any = json.loads(content.decode("utf-8"), parse_constant=_no_constant)
    except (ValueError, RecursionError):
        raise malformed from None
    if not isinstance(body, dict):
        raise malformed
    record = cast(dict[str, Any], body)
    token = record.get("accessToken" if impersonated else "access_token")
    sts = exchange == "google-sts" and not impersonated
    if sts and (
        "token_type" not in record
        or not _safe_integer(record.get("expires_in"))
        or (
            "issued_token_type" in record
            and record["issued_token_type"] != "urn:ietf:params:oauth:token-type:access_token"
        )
    ):
        raise malformed
    kind = record.get("token_type")
    if (
        not isinstance(token, str)
        or len(token) > (12 * 1024 if sts else 8192)
        or re.fullmatch(r"[\x21-\x7e]+", token) is None
        or ("token_type" in record and (not isinstance(kind, str) or kind.lower() != "bearer"))
    ):
        raise malformed
    # The provider's expiry: the earlier of `expires_at` (epoch seconds) and `expires_in`.
    expiries: list[float] = []
    if _safe_integer(record.get("expires_at")):
        expiries.append(record["expires_at"] * 1000)
    if _safe_integer(record.get("expires_in")):
        expiries.append(sent_at + record["expires_in"] * 1000)
    if impersonated:
        expiry = record.get("expireTime")
        if not isinstance(expiry, str) or not re.fullmatch(
            r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?Z", expiry
        ):
            raise malformed
        try:
            instant = datetime.fromisoformat(expiry)
            expiries = [
                int(instant.replace(microsecond=0).timestamp()) * 1000 + instant.microsecond // 1000
            ]
        except (ValueError, OverflowError, OSError):
            raise malformed from None
    if not expiries:
        raise malformed
    return _issued(token, min(expiries), exchange, digest, sent_at, now)


def _issued(
    token: str | aws_sts.Session,
    expiry: float,
    exchange: str,
    digest: str,
    sent_at: float,
    now: float,
) -> _Minted:
    hard_at = min(expiry, sent_at + _MAX_LIFETIME_MS[exchange]) - _EXPIRY_MARGIN_MS
    # A token whose cut-off passed while it was being issued is never served.
    if hard_at <= now:
        raise CredentialExchangeError("malformed response")
    soft_at = hard_at - min(_REFRESH_SKEW_MS[exchange], (hard_at - sent_at) / 2)
    return _Minted(token, soft_at, hard_at, digest)


@dataclass(frozen=True)
class _Failure:
    """Only the classification survives a retry. An exception would pin the exchange frame."""

    kind: Literal["exchange", "configuration"]
    reason: str
    code: str | None = None

    def error(self) -> Exception:
        if self.kind == "configuration":
            return _configuration(self.reason)
        return CredentialExchangeError(self.reason, self.code)


@dataclass
class _Entry:
    token: _Minted | None = None
    pending: asyncio.Task[_Minted] | None = None
    # While a valid token is held past its soft deadline: when its source is next checked.
    next_check_at: float = 0
    # After a failure: when the next attempt may start (ten seconds after the exchange was
    # sent, or after the source failed), and the failure answered until then.
    retry_at: float = 0
    failure: _Failure | None = None


class WorkloadIdentityMinter:
    """Mint and cache provider tokens for principals; one per Router.

    A token is served until its soft deadline; then the source is read again and its token
    exchanged, behind the request while the held token is still valid, even when the identity
    token is unchanged. Only a single-use exchange keeps the held token while its identity
    token is unchanged, since that identity token cannot be sent again. Without a valid token,
    every attempt exchanges, no sooner than ten seconds after the last, and until then the
    last attempt's failure is answered again. Concurrent requests share one exchange. An
    upstream refusal of a minted token never evicts it.
    """

    def __init__(
        self,
        client: httpx2.AsyncClient,
        sources: Mapping[str, IdentitySource],
        now: Callable[[], float],
        report: Callable[[str], None] | None = None,
    ) -> None:
        """``now`` returns seconds since the epoch, as the engine's clock does.

        ``report`` is told each time a binding's minting changes state: why it fails, or that
        it minted again. Messages name only the binding, the source and a closed reason.
        """
        self._client = client
        self._sources = dict(sources)
        self._now = now
        self._report = report
        self._entries: dict[str, _Entry] = {}
        self._pending: set[asyncio.Task[_Minted]] = set()
        # For a single-use exchange: each source's identity tokens that were accepted, or whose
        # exchange had no answer, by digest, until they expire.
        self._spent: dict[str, dict[str, float]] = {}
        # The last state reported per binding, so a state is reported once.
        self._reported: dict[str, str] = {}

    def _now_ms(self) -> float:
        return self._now() * 1000

    def _state(self, binding: str, state: str) -> None:
        if self._reported.get(binding) == state:
            return
        self._reported[binding] = state
        if self._report is not None:
            try:
                self._report(f"workload identity for {binding}: {state}")
            except Exception:
                pass

    def _bound(self, source: str, binding: str) -> bool:
        declared = self._sources.get(source)
        return declared is not None and declared.binding == binding

    def admits(self, profile: WorkloadIdentityProfile, text: str) -> bool:
        """Whether the principal parses and names a source bound to its binding. Reads no token."""
        principal = parse_workload_identity_principal(profile.exchange, text)
        return isinstance(principal, WorkloadIdentityPrincipal) and self._bound(
            principal.source, profile.reference
        )

    async def settled(self) -> None:
        """Return once every refresh now in flight, including one behind a request, has ended."""
        # A finished task leaves the set only once its callbacks run.
        while running := [task for task in self._pending if not task.done()]:
            await asyncio.gather(*running, return_exceptions=True)

    async def close(self) -> None:
        """Stop exchanges in flight and release every minted token."""
        pending = tuple(self._pending)
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
        self._entries.clear()

    async def token(
        self,
        profile: WorkloadIdentityProfile,
        scope: tuple[str, ...],
        candidate_id: str,
        text: str,
        sensitive: list[str],
        cancel: CancelToken | None = None,
    ) -> str:
        """A minted token for the principal, from the cache while it is fresh.

        The identity token read and the token minted are added to ``sensitive``.
        """
        if isinstance(profile, AwsWorkloadIdentityProfile):
            raise _configuration("a signing credential is not a bearer token")
        result = await self._issue(profile, scope, candidate_id, text, sensitive, cancel)
        if not isinstance(result, str):
            raise _configuration("invalid bearer credential")
        sensitive.append(result)
        return result

    async def aws(
        self,
        profile: AwsWorkloadIdentityProfile,
        region: str,
        scope: tuple[str, ...],
        candidate_id: str,
        text: str,
        sensitive: list[str],
        cancel: CancelToken | None = None,
    ) -> aws_sts.Session:
        if profile.token_endpoint != _BEDROCK["tokenEndpoint"] or not aws_sts.public_region(region):
            raise _configuration("invalid STS endpoint")
        regional = AwsWorkloadIdentityProfile(
            profile.token_endpoint.replace("{region}", region), profile.reference
        )
        result = await self._issue(regional, scope, candidate_id, text, sensitive, cancel)
        if not isinstance(result, aws_sts.Session):
            raise _configuration("invalid STS credential")
        sensitive.extend((result.access_key_id, result.secret_access_key, result.session_token))
        return result

    async def _issue(
        self,
        profile: WorkloadIdentityProfile,
        scope: tuple[str, ...],
        candidate_id: str,
        text: str,
        sensitive: list[str],
        cancel: CancelToken | None,
    ) -> str | aws_sts.Session:
        principal = self._parsed(profile, text)
        # The parsed principal, so one principal written compact or formatted is one entry.
        key = json.dumps(
            [
                *scope,
                candidate_id,
                profile.exchange,
                profile.token_endpoint,
                profile.scope
                if isinstance(
                    profile, (EntraWorkloadIdentityProfile, GoogleWorkloadIdentityProfile)
                )
                else None,
                profile.reference,
                _digest(json.dumps([principal.exchange, principal.source, dict(principal.ids)])),
            ]
        )
        if cancel is not None and cancel.aborted:
            raise _cancelled()
        work = asyncio.ensure_future(self._token(profile, key, principal, sensitive))
        waiter = None if cancel is None else asyncio.ensure_future(cancel.wait())
        tasks: list[asyncio.Future[Any]] = [work] if waiter is None else [work, waiter]
        try:
            if waiter is not None:
                await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                if not work.done():
                    raise _cancelled()
            issued = await work
        except CredentialExchangeError as error:
            raise exchange_failure(error.reason, error.code) from None
        finally:
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        if issued.hard_at <= self._now_ms():
            raise exchange_failure("malformed response")
        return issued.credential

    def _parsed(self, profile: WorkloadIdentityProfile, text: str) -> WorkloadIdentityPrincipal:
        principal = parse_workload_identity_principal(profile.exchange, text)
        if isinstance(principal, PrincipalRefusal):
            self._state(profile.reference, principal.reason)
            raise _configuration(principal.reason)
        if not self._bound(principal.source, profile.reference):
            message = (
                f"workload identity source {principal.source} is not bound to {profile.reference}"
            )
            self._state(profile.reference, message)
            raise _configuration(message)
        return principal

    async def _token(
        self,
        profile: WorkloadIdentityProfile,
        key: str,
        principal: WorkloadIdentityPrincipal,
        sensitive: list[str],
    ) -> _Minted:
        entry = self._entries.get(key)
        if entry is None:
            entry = _Entry()
            self._admit(key, entry)
        at = self._now_ms()
        current = entry.token if entry.token is not None and at < entry.token.hard_at else None
        if current is not None and at < current.soft_at:
            return current
        if entry.pending is not None:
            return current if current is not None else await asyncio.shield(entry.pending)
        if current is not None:
            # The refresh runs behind this request; the held token answers it.
            if at >= entry.next_check_at and at >= entry.retry_at:
                entry.next_check_at = at + _RETRY_INTERVAL_MS
                self._refresh(profile, principal, entry, sensitive)
            return current
        # No valid token: the last failure answers until its retry is due, so a Group fails
        # over on its class.
        if entry.failure is not None and at < entry.retry_at:
            raise entry.failure.error()
        return await asyncio.shield(self._refresh(profile, principal, entry, sensitive))

    def _admit(self, key: str, entry: _Entry) -> None:
        if len(self._entries) >= _MAX_ENTRIES:
            at = self._now_ms()
            # Only an expired, idle entry is ever evicted.
            for existing_key, existing in tuple(self._entries.items()):
                if existing.pending is None and (
                    existing.token is None or existing.token.hard_at <= at
                ):
                    del self._entries[existing_key]
            if len(self._entries) >= _MAX_ENTRIES:
                raise _configuration("workload identity token cache is full")
        self._entries[key] = entry

    def _spent_of(self, source: str) -> dict[str, float]:
        used = self._spent.setdefault(source, {})
        at = self._now_ms()
        for digest, until in tuple(used.items()):
            if until <= at:
                del used[digest]
        return used

    def _refresh(
        self,
        profile: WorkloadIdentityProfile,
        principal: WorkloadIdentityPrincipal,
        entry: _Entry,
        sensitive: list[str],
    ) -> asyncio.Task[_Minted]:
        task = asyncio.create_task(self._settle(profile, principal, entry, sensitive))
        entry.pending = task
        self._pending.add(task)

        def done(finished: asyncio.Task[_Minted]) -> None:
            self._pending.discard(finished)
            if entry.pending is finished:
                entry.pending = None
            if not finished.cancelled():
                finished.exception()

        task.add_done_callback(done)
        return task

    async def _settle(
        self,
        profile: WorkloadIdentityProfile,
        principal: WorkloadIdentityPrincipal,
        entry: _Entry,
        sensitive: list[str],
    ) -> _Minted:
        sent_at: list[float] = []
        try:
            token = await self._exchange(profile, principal, entry, sensitive, sent_at)
        except CredentialExchangeError as error:
            failure = _Failure("exchange", error.reason, error.code)
        except GatewayError as error:
            # The local limit on single-use tokens names only the configured source.
            failure = _Failure("configuration", str(error))
        except Exception:
            failure = _Failure("exchange", "malformed response")
        else:
            entry.failure = None
            entry.retry_at = 0
            if token is not entry.token:
                self._state(profile.reference, "minted")
            entry.token = token
            return token
        entry.failure = failure
        entry.retry_at = (sent_at[0] if sent_at else self._now_ms()) + _RETRY_INTERVAL_MS
        refusal = failure.error()
        self._state(profile.reference, f"source {principal.source}: {refusal}")
        raise refusal

    async def _exchange(
        self,
        profile: WorkloadIdentityProfile,
        principal: WorkloadIdentityPrincipal,
        entry: _Entry,
        sensitive: list[str],
        sent_at: list[float],
    ) -> _Minted:
        deadline = self._now_ms() + _MINT_TIMEOUT_MS
        unavailable = CredentialExchangeError("identity source unavailable")
        bound = asyncio.timeout(max(0.0, (deadline - self._now_ms()) / 1000))
        try:
            async with bound:
                read = self._sources[principal.source].read()
                value = cast(object, await read if inspect.isawaitable(read) else read)
        except TimeoutError:
            if bound.expired():
                raise CredentialExchangeError("timeout") from None
            raise unavailable from None
        except Exception:
            raise unavailable from None
        if not isinstance(value, str):
            raise unavailable
        assertion = _EDGE_SPACE.sub("", value)
        if (
            not assertion
            or len(assertion.encode("utf-8", "surrogatepass")) > _MAX_ASSERTION_BYTES
            or _UNSENDABLE.search(assertion)
        ):
            raise unavailable
        sensitive.append(assertion)
        digest = _digest(assertion)
        held = entry.token
        # A single-use exchange cannot send this identity token again, so the token it minted
        # is kept.
        if (
            _SINGLE_USE[profile.exchange]
            and held is not None
            and held.source_digest == digest
            and self._now_ms() < held.hard_at
        ):
            return held
        now = self._now_ms()
        sent_at.append(now)
        if now >= deadline:
            raise CredentialExchangeError("timeout")
        used = self._spent_of(principal.source) if _SINGLE_USE[profile.exchange] else None
        if used is not None:
            if digest in used:
                raise CredentialExchangeError("identity token already exchanged")
            if len(used) >= _MAX_SPENT_PER_SOURCE:
                raise _configuration(
                    f"workload identity source {principal.source} has too many unexpired "
                    "exchanged tokens"
                )
            # Reserved before it is sent, so no other principal on this source sends it meanwhile.
            used[digest] = _spent_until(assertion)
        url, headers, body = _request(profile, principal, assertion)
        try:
            content = await post_token_request(
                self._client,
                url,
                headers=headers,
                content=body,
                timeout=(deadline - now) / 1000,
                read_error=(
                    oauth_error_code
                    if isinstance(profile, EntraWorkloadIdentityProfile)
                    else aws_sts.error_code
                    if isinstance(profile, AwsWorkloadIdentityProfile)
                    else None
                ),
            )
            received = self._now_ms()
            if received >= deadline:
                raise CredentialExchangeError("timeout")
            token = _minted(content, profile.exchange, digest, now, received)
            email = principal.ids.get("serviceAccountEmail")
            if not isinstance(profile, GoogleWorkloadIdentityProfile) or email is None:
                return token
            # Only IAM sees this bearer. A failed impersonation never returns it.
            if not isinstance(token.credential, str):
                raise CredentialExchangeError("malformed response")
            sensitive.append(token.credential)
            endpoint = (
                "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/"
                f"{quote(email, safe='')}:generateAccessToken"
            )
            sent_at[0] = self._now_ms()
            if sent_at[0] >= deadline:
                raise CredentialExchangeError("timeout")
            answer = await post_token_request(
                self._client,
                endpoint,
                headers={
                    "content-type": "application/json",
                    "accept": "application/json",
                    "authorization": f"Bearer {token.credential}",
                },
                content=json.dumps({"scope": [profile.scope]}).encode(),
                timeout=(deadline - sent_at[0]) / 1000,
            )
            finished = self._now_ms()
            if finished >= deadline:
                raise CredentialExchangeError("timeout")
            return _minted(
                answer, profile.exchange, digest, sent_at[0], finished, impersonated=True
            )
        except CredentialExchangeError as error:
            # Only an answer that refused it leaves the identity token unused; a lost or
            # accepted exchange used it up.
            if used is not None and error.answered:
                used.pop(digest, None)
            raise


def _cancelled() -> NetworkError:
    return NetworkError(
        NetworkErrorData(subkind="Abort", provider="tokedex", model="", message="request cancelled")
    )


def principal_set(value: str | None) -> bool:
    """Whether a principal is set: any non-empty value.

    A value of only whitespace is set, and is refused as an invalid principal, so it
    never makes way for the key.
    """
    return value is not None and value != ""


@dataclass(frozen=True)
class WorkloadIdentityUse:
    """Which credential a Provider with a first-party workload identity authorizes with."""

    principal: bool
    """The principal authorizes, and nothing else does. Otherwise the key does."""
    key_ignored: bool
    """A key is set but ignored, because a principal is set."""


def workload_identity_use(principal_set: bool, key_set: bool = False) -> WorkloadIdentityUse:
    """The one rule readiness and request authorization share.

    A principal that is set is used, even where this host cannot mint for it, and the
    key beside it is ignored, never a fallback. Without one, the key is used.
    """
    return WorkloadIdentityUse(principal=principal_set, key_ignored=principal_set and key_set)


async def authorize(
    headers: Mapping[str, str],
    *,
    static_header: str,
    identity: WorkloadIdentityProfile,
    principal: str | None,
    minter: WorkloadIdentityMinter | None,
    scope: tuple[str, ...],
    candidate_id: str,
    sensitive: list[str],
    cancel: CancelToken | None = None,
) -> dict[str, str] | None:
    """The headers a principal authorizes, or ``None`` when none is set and the key is used.

    A principal set in the binding mints a token, sent as ``Authorization: Bearer`` in place
    of the profile's key header. A key set beside a principal is ignored: a principal that
    fails never falls back to it. The principal, the identity token and the minted token are
    added to ``sensitive``.
    """
    if principal is None or not workload_identity_use(principal_set(principal)).principal:
        return None
    if minter is None:
        raise _configuration(
            "request authorization kind workload-identity is not installed on this host"
        )
    sensitive.append(principal)
    token = await minter.token(identity, scope, candidate_id, principal, sensitive, cancel)
    sent = {
        name: value
        for name, value in headers.items()
        if name.lower() not in {"authorization", static_header.lower()}
    }
    sent["authorization"] = f"Bearer {token}"
    if identity.exchange == "anthropic-jwt-bearer":
        name = next((name for name in sent if name.lower() == "anthropic-beta"), None)
        betas = [] if name is None else [beta.strip() for beta in sent.pop(name).split(",")]
        sent["anthropic-beta"] = ",".join(
            [*(beta for beta in betas if beta and beta != identity.anthropic_beta)]
            + [identity.anthropic_beta]
        )
    return sent
