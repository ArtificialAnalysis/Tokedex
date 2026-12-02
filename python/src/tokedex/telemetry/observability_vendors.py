"""Vendor-specific OTLP/HTTP drain builders and environment discovery.

The builders keep vendor credentials in request headers and expose only
non-secret project metadata as OTLP resource attributes. Environment discovery
is opt-in through ``TOKEDEX_OTEL_DRAINS`` and intentionally excludes console
and generic OTLP configuration, which remain separate concerns.
"""

from __future__ import annotations

import base64
import copy
import logging
import re
from collections.abc import Mapping
from typing import Any, Literal, TypeGuard, TypeVar, cast

import httpx2

from tokedex.telemetry.observability import OtelAttributeValue, OtelExportPayload
from tokedex.telemetry.observability_http import OtelHttpDrain, create_otel_http_drain

__all__ = [
    "HoneycombRegion",
    "NewRelicRegion",
    "SignozRegion",
    "create_arize_otel_drain",
    "create_braintrust_otel_drain",
    "create_datadog_otel_drain",
    "create_galileo_otel_drain",
    "create_honeycomb_otel_drain",
    "create_langfuse_otel_drain",
    "create_langsmith_otel_drain",
    "create_new_relic_otel_drain",
    "create_signoz_otel_drain",
    "create_weave_otel_drain",
    "vendor_otel_drains_from_env",
]

HoneycombRegion = Literal["us", "eu"]
NewRelicRegion = Literal["us", "eu", "fedramp"]
SignozRegion = Literal["us", "eu", "in"]
_SIGNOZ_REGIONS = frozenset({"us", "eu", "in"})
_SIGNOZ_CONTENT_ATTRIBUTE_KEYS = frozenset(
    {
        "tokedex.event.data_json",
        "error.message",
        "gen_ai.input.messages",
        "gen_ai.output.messages",
    }
)
_T = TypeVar("_T")
_LOGGER = logging.getLogger("tokedex")

_BRAINTRUST_OTLP_TRACES_URL = "https://api.braintrust.dev/otel/v1/traces"
_ARIZE_OTLP_TRACES_URL = "https://otlp.arize.com/v1/traces"
_LANGSMITH_OTLP_TRACES_URL = "https://api.smith.langchain.com/otel/v1/traces"
_LANGFUSE_OTLP_TRACES_URL = "https://cloud.langfuse.com/api/public/otel/v1/traces"
_WEAVE_OTLP_TRACES_URL = "https://trace.wandb.ai/otel/v1/traces"
_GALILEO_OTLP_TRACES_URL = "https://api.galileo.ai/otel/traces"
_DATADOG_OTLP_TRACES_URL = "https://otlp.datadoghq.com/v1/traces"
_HONEYCOMB_US_OTLP_TRACES_URL = "https://api.honeycomb.io/v1/traces"
_HONEYCOMB_EU_OTLP_TRACES_URL = "https://api.eu1.honeycomb.io/v1/traces"
_NEW_RELIC_US_OTLP_TRACES_URL = "https://otlp.nr-data.net/v1/traces"
_NEW_RELIC_EU_OTLP_TRACES_URL = "https://otlp.eu01.nr-data.net/v1/traces"
_NEW_RELIC_FEDRAMP_OTLP_TRACES_URL = "https://gov-otlp.nr-data.net/v1/traces"
_SIGNOZ_US_OTLP_TRACES_URL = "https://ingest.us.signoz.cloud:443/v1/traces"
_SIGNOZ_EU_OTLP_TRACES_URL = "https://ingest.eu.signoz.cloud:443/v1/traces"
_SIGNOZ_IN_OTLP_TRACES_URL = "https://ingest.in.signoz.cloud:443/v1/traces"


def create_braintrust_otel_drain(
    *,
    api_key: str,
    project_name: str,
    url: str | None = None,
    parent: str | None = None,
    headers: Mapping[str, str] | None = None,
    resource_attributes: Mapping[str, OtelAttributeValue] | None = None,
    http_client: httpx2.AsyncClient | None = None,
) -> OtelHttpDrain:
    """Create a Braintrust OTLP drain."""
    return create_otel_http_drain(
        name="braintrust",
        url=url if url is not None else _BRAINTRUST_OTLP_TRACES_URL,
        headers=_merge(
            {
                "Authorization": f"Bearer {api_key}",
                "x-bt-parent": parent if parent is not None else f"project_name:{project_name}",
            },
            headers,
        ),
        resource_attributes=_merge(
            {"braintrust.project.name": project_name},
            resource_attributes,
        ),
        http_client=http_client,
    )


def create_arize_otel_drain(
    *,
    api_key: str,
    space_id: str,
    project_name: str,
    url: str | None = None,
    headers: Mapping[str, str] | None = None,
    resource_attributes: Mapping[str, OtelAttributeValue] | None = None,
    http_client: httpx2.AsyncClient | None = None,
) -> OtelHttpDrain:
    """Create an Arize OTLP drain with its required span-level project name."""
    return _ArizeOtelHttpDrain(
        project_name=project_name,
        name="arize",
        url=url if url is not None else _ARIZE_OTLP_TRACES_URL,
        headers=_merge(
            {
                "api_key": api_key,
                "space_id": space_id,
            },
            headers,
        ),
        resource_attributes=_merge(
            {
                "project.name": project_name,
                "arize.project.name": project_name,
                "arize.space_id": space_id,
            },
            resource_attributes,
        ),
        http_client=http_client,
    )


def create_langsmith_otel_drain(
    *,
    api_key: str,
    project_name: str | None = None,
    url: str | None = None,
    headers: Mapping[str, str] | None = None,
    resource_attributes: Mapping[str, OtelAttributeValue] | None = None,
    http_client: httpx2.AsyncClient | None = None,
) -> OtelHttpDrain:
    """Create a LangSmith OTLP drain."""
    vendor_headers = {"x-api-key": api_key}
    vendor_attributes: dict[str, OtelAttributeValue] = {}
    if project_name is not None:
        vendor_headers["Langsmith-Project"] = project_name
        vendor_attributes["langsmith.project.name"] = project_name
    return create_otel_http_drain(
        name="langsmith",
        url=url if url is not None else _LANGSMITH_OTLP_TRACES_URL,
        headers=_merge(vendor_headers, headers),
        resource_attributes=_merge(vendor_attributes, resource_attributes),
        http_client=http_client,
    )


def create_langfuse_otel_drain(
    *,
    public_key: str,
    secret_key: str,
    url: str | None = None,
    base_url: str | None = None,
    ingestion_version: str | None = None,
    headers: Mapping[str, str] | None = None,
    resource_attributes: Mapping[str, OtelAttributeValue] | None = None,
    http_client: httpx2.AsyncClient | None = None,
) -> OtelHttpDrain:
    """Create a Langfuse OTLP drain using HTTP Basic authentication."""
    encoded_credentials = base64.b64encode(f"{public_key}:{secret_key}".encode()).decode("ascii")
    return create_otel_http_drain(
        name="langfuse",
        url=url if url is not None else _langfuse_trace_endpoint(base_url),
        headers=_merge(
            {
                "Authorization": f"Basic {encoded_credentials}",
                "x-langfuse-ingestion-version": (
                    ingestion_version if ingestion_version is not None else "4"
                ),
            },
            headers,
        ),
        resource_attributes=_merge({}, resource_attributes),
        http_client=http_client,
    )


def create_weave_otel_drain(
    *,
    api_key: str,
    entity: str,
    project: str,
    url: str | None = None,
    base_url: str | None = None,
    headers: Mapping[str, str] | None = None,
    resource_attributes: Mapping[str, OtelAttributeValue] | None = None,
    http_client: httpx2.AsyncClient | None = None,
) -> OtelHttpDrain:
    """Create a Weave/W&B OTLP drain."""
    return create_otel_http_drain(
        name="weave",
        url=url if url is not None else _weave_trace_endpoint(base_url),
        headers=_merge(
            {
                "wandb-api-key": api_key,
                "project_id": f"{entity}/{project}",
            },
            headers,
        ),
        resource_attributes=_merge(
            {
                "wandb.entity": entity,
                "wandb.project": project,
            },
            resource_attributes,
        ),
        http_client=http_client,
    )


def create_galileo_otel_drain(
    *,
    api_key: str,
    project_name: str,
    log_stream: str | None = None,
    url: str | None = None,
    headers: Mapping[str, str] | None = None,
    resource_attributes: Mapping[str, OtelAttributeValue] | None = None,
    http_client: httpx2.AsyncClient | None = None,
) -> OtelHttpDrain:
    """Create a Galileo OTLP drain."""
    vendor_headers = {
        "Galileo-API-Key": api_key,
        "project": project_name,
    }
    vendor_attributes: dict[str, OtelAttributeValue] = {
        "galileo.project.name": project_name,
    }
    if log_stream is not None:
        vendor_headers["logstream"] = log_stream
        vendor_attributes["galileo.log_stream"] = log_stream
    return create_otel_http_drain(
        name="galileo",
        url=url if url is not None else _GALILEO_OTLP_TRACES_URL,
        headers=_merge(vendor_headers, headers),
        resource_attributes=_merge(vendor_attributes, resource_attributes),
        http_client=http_client,
    )


def create_datadog_otel_drain(
    *,
    api_key: str,
    site: str | None = None,
    url: str | None = None,
    headers: Mapping[str, str] | None = None,
    resource_attributes: Mapping[str, OtelAttributeValue] | None = None,
    http_client: httpx2.AsyncClient | None = None,
) -> OtelHttpDrain:
    """Create a Datadog LLM Observability OTLP drain."""
    return create_otel_http_drain(
        name="datadog",
        url=url if url is not None else _datadog_trace_endpoint(site),
        headers=_merge(
            {
                "dd-api-key": api_key,
                "dd-otlp-source": "llmobs",
            },
            headers,
        ),
        resource_attributes=_merge({}, resource_attributes),
        http_client=http_client,
    )


def create_honeycomb_otel_drain(
    *,
    api_key: str,
    dataset: str | None = None,
    region: HoneycombRegion = "us",
    url: str | None = None,
    headers: Mapping[str, str] | None = None,
    resource_attributes: Mapping[str, OtelAttributeValue] | None = None,
    http_client: httpx2.AsyncClient | None = None,
) -> OtelHttpDrain:
    """Create a Honeycomb OTLP drain for the US or EU collector."""
    vendor_headers = {"x-honeycomb-team": api_key}
    if dataset is not None:
        vendor_headers["x-honeycomb-dataset"] = dataset
    default_url = _HONEYCOMB_EU_OTLP_TRACES_URL if region == "eu" else _HONEYCOMB_US_OTLP_TRACES_URL
    return create_otel_http_drain(
        name="honeycomb",
        url=url if url is not None else default_url,
        headers=_merge(vendor_headers, headers),
        resource_attributes=_merge({}, resource_attributes),
        http_client=http_client,
    )


def create_new_relic_otel_drain(
    *,
    license_key: str,
    region: NewRelicRegion = "us",
    url: str | None = None,
    headers: Mapping[str, str] | None = None,
    resource_attributes: Mapping[str, OtelAttributeValue] | None = None,
    http_client: httpx2.AsyncClient | None = None,
) -> OtelHttpDrain:
    """Create a New Relic OTLP drain for US, EU, or FedRAMP."""
    return create_otel_http_drain(
        name="new-relic",
        url=url if url is not None else _new_relic_trace_endpoint(region),
        headers=_merge({"api-key": license_key}, headers),
        resource_attributes=_merge({}, resource_attributes),
        http_client=http_client,
    )


def create_signoz_otel_drain(
    *,
    ingestion_key: str | None = None,
    region: SignozRegion = "us",
    url: str | None = None,
    headers: Mapping[str, str] | None = None,
    resource_attributes: Mapping[str, OtelAttributeValue] | None = None,
    http_client: httpx2.AsyncClient | None = None,
) -> OtelHttpDrain:
    """Create a SigNoz Cloud or self-hosted OTLP/HTTP trace drain."""
    trimmed_key = _stripped(ingestion_key)
    trimmed_url = _stripped(url)
    if not _present(trimmed_key) and not _present(trimmed_url):
        raise ValueError(
            "create_signoz_otel_drain requires ingestion_key (SigNoz Cloud) "
            "or url (a self-hosted collector)."
        )
    return create_otel_http_drain(
        name="signoz",
        url=trimmed_url if _present(trimmed_url) else _signoz_cloud_trace_endpoint(region),
        headers=_merge(
            {"signoz-ingestion-key": trimmed_key} if _present(trimmed_key) else {},
            headers,
        ),
        resource_attributes=_merge({}, resource_attributes),
        payload_transform=_metadata_only_signoz_payload,
        http_client=http_client,
    )


def vendor_otel_drains_from_env(
    env: Mapping[str, str | None],
    *,
    http_client: httpx2.AsyncClient | None = None,
) -> tuple[OtelHttpDrain, ...]:
    """Build opt-in vendor drains in the canonical cross-vendor order.

    The caller owns an injected ``http_client``. Without one, each returned
    drain owns its client and closes it through the recorder lifecycle.
    """
    enabled = {
        item.strip().lower()
        for item in (env.get("TOKEDEX_OTEL_DRAINS") or "").split(",")
        if item.strip() != ""
    }
    drains: list[OtelHttpDrain] = []

    if "braintrust" in enabled:
        api_key = env.get("BRAINTRUST_API_KEY")
        if _present(api_key):
            project_name = _first_defined(
                env,
                "TOKEDEX_BRAINTRUST_PROJECT_NAME",
                "BRAINTRUST_PROJECT_NAME",
            )
            drains.append(
                create_braintrust_otel_drain(
                    api_key=api_key,
                    project_name=project_name if project_name is not None else "tokedex",
                    http_client=http_client,
                )
            )

    if "arize" in enabled:
        api_key = env.get("ARIZE_API_KEY")
        space_id = _first_defined(env, "TOKEDEX_ARIZE_SPACE_ID", "ARIZE_SPACE_ID")
        if _present(api_key) and _present(space_id):
            project_name = _first_defined(
                env,
                "TOKEDEX_ARIZE_PROJECT_NAME",
                "ARIZE_PROJECT_NAME",
            )
            drains.append(
                create_arize_otel_drain(
                    api_key=api_key,
                    space_id=space_id,
                    project_name=project_name if project_name is not None else "tokedex",
                    http_client=http_client,
                )
            )

    if "langsmith" in enabled:
        api_key = env.get("LANGSMITH_API_KEY")
        if _present(api_key):
            project_name = _first_defined(
                env,
                "TOKEDEX_LANGSMITH_PROJECT_NAME",
                "LANGSMITH_PROJECT_NAME",
                "LANGSMITH_PROJECT",
            )
            drains.append(
                create_langsmith_otel_drain(
                    api_key=api_key,
                    project_name=project_name if _present(project_name) else None,
                    url=env.get("TOKEDEX_LANGSMITH_OTLP_ENDPOINT"),
                    http_client=http_client,
                )
            )

    if "langfuse" in enabled:
        public_key = env.get("LANGFUSE_PUBLIC_KEY")
        secret_key = env.get("LANGFUSE_SECRET_KEY")
        if _present(public_key) and _present(secret_key):
            drains.append(
                create_langfuse_otel_drain(
                    public_key=public_key,
                    secret_key=secret_key,
                    url=env.get("TOKEDEX_LANGFUSE_OTLP_ENDPOINT"),
                    base_url=env.get("LANGFUSE_BASE_URL"),
                    http_client=http_client,
                )
            )

    if "weave" in enabled or "wandb" in enabled:
        api_key = _first_defined(env, "WANDB_API_KEY", "WEAVE_API_KEY")
        entity = _first_defined(env, "TOKEDEX_WEAVE_ENTITY", "WANDB_ENTITY")
        project = _first_defined(env, "TOKEDEX_WEAVE_PROJECT", "WANDB_PROJECT")
        if _present(api_key) and _present(entity) and _present(project):
            drains.append(
                create_weave_otel_drain(
                    api_key=api_key,
                    entity=entity,
                    project=project,
                    url=env.get("TOKEDEX_WEAVE_OTLP_ENDPOINT"),
                    base_url=env.get("WEAVE_BASE_URL"),
                    http_client=http_client,
                )
            )

    if "galileo" in enabled:
        api_key = env.get("GALILEO_API_KEY")
        project_name = _first_defined(
            env,
            "TOKEDEX_GALILEO_PROJECT_NAME",
            "GALILEO_PROJECT_NAME",
            "GALILEO_PROJECT",
        )
        if _present(api_key) and _present(project_name):
            log_stream = _first_defined(
                env,
                "TOKEDEX_GALILEO_LOG_STREAM",
                "GALILEO_LOG_STREAM",
            )
            drains.append(
                create_galileo_otel_drain(
                    api_key=api_key,
                    project_name=project_name,
                    log_stream=log_stream if log_stream is not None else "default",
                    url=env.get("TOKEDEX_GALILEO_OTLP_ENDPOINT"),
                    http_client=http_client,
                )
            )

    if "datadog" in enabled:
        api_key = _first_defined(env, "DD_API_KEY", "DATADOG_API_KEY")
        if _present(api_key):
            drains.append(
                create_datadog_otel_drain(
                    api_key=api_key,
                    site=env.get("DD_SITE"),
                    url=env.get("TOKEDEX_DATADOG_OTLP_ENDPOINT"),
                    http_client=http_client,
                )
            )

    if "honeycomb" in enabled:
        api_key = env.get("HONEYCOMB_API_KEY")
        if _present(api_key):
            honeycomb_region = _first_defined(
                env,
                "TOKEDEX_HONEYCOMB_REGION",
                "HONEYCOMB_REGION",
            )
            drains.append(
                create_honeycomb_otel_drain(
                    api_key=api_key,
                    dataset=env.get("HONEYCOMB_DATASET"),
                    region="eu" if honeycomb_region == "eu" else "us",
                    url=env.get("TOKEDEX_HONEYCOMB_OTLP_ENDPOINT"),
                    http_client=http_client,
                )
            )

    if enabled.intersection({"newrelic", "new-relic", "new_relic"}):
        license_key = _first_defined(env, "NEW_RELIC_LICENSE_KEY", "NEW_RELIC_API_KEY")
        if _present(license_key):
            configured_region = _first_defined(
                env,
                "TOKEDEX_NEW_RELIC_REGION",
                "NEW_RELIC_REGION",
            )
            new_relic_region: NewRelicRegion = "us"
            if configured_region == "eu":
                new_relic_region = "eu"
            elif configured_region == "fedramp":
                new_relic_region = "fedramp"
            drains.append(
                create_new_relic_otel_drain(
                    license_key=license_key,
                    region=new_relic_region,
                    url=env.get("TOKEDEX_NEW_RELIC_OTLP_ENDPOINT"),
                    http_client=http_client,
                )
            )

    if "signoz" in enabled:
        ingestion_key = _stripped(env.get("SIGNOZ_INGESTION_KEY"))
        endpoint = _stripped(env.get("TOKEDEX_SIGNOZ_OTLP_ENDPOINT"))
        configured_region = _stripped(_first_defined(env, "TOKEDEX_SIGNOZ_REGION", "SIGNOZ_REGION"))
        if _present(configured_region) and configured_region not in _SIGNOZ_REGIONS:
            _LOGGER.warning(
                'ignoring unrecognized SigNoz region "%s" — expected us, eu, or in; '
                "set TOKEDEX_SIGNOZ_OTLP_ENDPOINT to reach another region",
                configured_region,
            )
        if _present(ingestion_key) or _present(endpoint):
            signoz_region: SignozRegion = (
                cast("SignozRegion", configured_region)
                if configured_region in _SIGNOZ_REGIONS
                else "us"
            )
            drains.append(
                create_signoz_otel_drain(
                    ingestion_key=ingestion_key,
                    region=signoz_region,
                    url=endpoint,
                    http_client=http_client,
                )
            )

    return tuple(drains)


class _ArizeOtelHttpDrain(OtelHttpDrain):
    def __init__(
        self,
        *,
        project_name: str,
        name: str,
        url: str,
        headers: Mapping[str, str],
        resource_attributes: Mapping[str, OtelAttributeValue],
        http_client: httpx2.AsyncClient | None,
    ) -> None:
        self._project_name = project_name
        super().__init__(
            name=name,
            url=url,
            headers=headers,
            resource_attributes=resource_attributes,
            http_client=http_client,
        )

    async def export(self, payload: OtelExportPayload) -> None:
        await super().export(
            _with_span_string_attribute(payload, "arize.project.name", self._project_name)
        )


def _with_span_string_attribute(
    payload: OtelExportPayload,
    key: str,
    value: str,
) -> OtelExportPayload:
    if value == "":
        return payload
    transformed = copy.deepcopy(payload)
    resource_spans = cast("list[dict[str, Any]]", transformed.get("resourceSpans", []))
    for resource_span in resource_spans:
        scope_spans = cast("list[dict[str, Any]]", resource_span.get("scopeSpans", []))
        for scope_span in scope_spans:
            spans = cast("list[dict[str, Any]]", scope_span.get("spans", []))
            for span in spans:
                attributes = cast("list[dict[str, Any]]", span.get("attributes", []))
                if not any(attribute.get("key") == key for attribute in attributes):
                    attributes.append({"key": key, "value": {"stringValue": value}})
    return transformed


def _metadata_only_signoz_payload(payload: OtelExportPayload) -> OtelExportPayload:
    transformed = copy.deepcopy(payload)
    resource_spans = _otlp_record_list(transformed.get("resourceSpans"))
    for resource_span in resource_spans:
        for scope_span in _otlp_record_list(resource_span.get("scopeSpans")):
            for span in _otlp_record_list(scope_span.get("spans")):
                span["attributes"] = _metadata_only_attributes(span.get("attributes"))
                for event in _otlp_record_list(span.get("events")):
                    event["attributes"] = _metadata_only_attributes(event.get("attributes"))
                status = span.get("status")
                if isinstance(status, dict) and "message" in status:
                    status_record = cast("dict[str, Any]", status)
                    span["status"] = {"code": status_record.get("code")}
    return transformed


def _metadata_only_attributes(value: object) -> list[dict[str, Any]]:
    return [
        attribute
        for attribute in _otlp_record_list(value)
        if attribute.get("key") not in _SIGNOZ_CONTENT_ATTRIBUTE_KEYS
    ]


def _otlp_record_list(value: object) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        return []
    records = cast("list[object]", value)
    return [cast("dict[str, Any]", item) for item in records if isinstance(item, dict)]


def _langfuse_trace_endpoint(base_url: str | None) -> str:
    if base_url is None or base_url == "":
        return _LANGFUSE_OTLP_TRACES_URL
    trimmed = base_url.rstrip("/")
    if trimmed.endswith("/v1/traces"):
        return trimmed
    if trimmed.endswith("/api/public/otel"):
        return f"{trimmed}/v1/traces"
    return f"{trimmed}/api/public/otel/v1/traces"


def _weave_trace_endpoint(base_url: str | None) -> str:
    if base_url is None or base_url == "":
        return _WEAVE_OTLP_TRACES_URL
    trimmed = base_url.rstrip("/")
    if trimmed.endswith("/v1/traces"):
        return trimmed
    if trimmed.endswith("/otel"):
        return f"{trimmed}/v1/traces"
    return f"{trimmed}/otel/v1/traces"


def _datadog_trace_endpoint(site: str | None) -> str:
    normalized = None if site is None else re.sub(r"^https?://", "", site).rstrip("/")
    if normalized is None or normalized == "" or normalized == "datadoghq.com":
        return _DATADOG_OTLP_TRACES_URL
    return f"https://otlp.{normalized}/v1/traces"


def _new_relic_trace_endpoint(region: NewRelicRegion) -> str:
    if region == "eu":
        return _NEW_RELIC_EU_OTLP_TRACES_URL
    if region == "fedramp":
        return _NEW_RELIC_FEDRAMP_OTLP_TRACES_URL
    return _NEW_RELIC_US_OTLP_TRACES_URL


def _signoz_cloud_trace_endpoint(region: SignozRegion) -> str:
    if region == "eu":
        return _SIGNOZ_EU_OTLP_TRACES_URL
    if region == "in":
        return _SIGNOZ_IN_OTLP_TRACES_URL
    return _SIGNOZ_US_OTLP_TRACES_URL


def _merge(
    defaults: Mapping[str, _T],
    overrides: Mapping[str, _T] | None,
) -> dict[str, _T]:
    merged = dict(defaults)
    if overrides is not None:
        merged.update(overrides)
    return merged


def _first_defined(env: Mapping[str, str | None], *names: str) -> str | None:
    for name in names:
        value = env.get(name)
        if value is not None:
            return value
    return None


def _stripped(value: str | None) -> str | None:
    return value.strip() if value is not None else None


def _present(value: str | None) -> TypeGuard[str]:
    return value is not None and value != ""
