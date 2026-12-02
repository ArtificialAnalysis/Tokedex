"""Resolve reviewed tenant endpoint slots without exposing values in errors."""

from __future__ import annotations

import re
import string
from collections.abc import Callable, Mapping, Set
from typing import Any
from urllib.parse import urlsplit

from tokedex.engine.errors import GatewayError
from tokedex.engine.punycode_label import structural_a_label

_TOKEN = re.compile(r"\{([a-z][a-z0-9-]*)\}")
_FORBIDDEN_HEADER = re.compile(
    r"^(?:authorization|proxy-.*|sec-.*|host|connection|content-.*|transfer-encoding|"
    r"trailer|te|upgrade|expect|cookie|set-cookie|accept-encoding|api-key|x-api-key|"
    r"x-goog-api-key|ocp-apim-subscription-key|user-agent|x-forwarded-host|"
    r"anthropic-version|anthropic-beta)$",
    re.IGNORECASE,
)
_VALUES = {
    "host-label": re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"),
    "path-segment": re.compile(r"[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*"),
    "header": re.compile(r"[\x21-\x7e]+(?: [\x21-\x7e]+)*"),
}


# Hostnames are case-insensitive, so a host label value renders in lowercase
# (an account pasted as ABCDEFG-XY12345 reaches abcdefg-xy12345). Only ASCII
# letters are folded: str.lower would turn the Kelvin sign into k.
_ASCII_LOWER = str.maketrans(string.ascii_uppercase, string.ascii_lowercase)

_LABEL_SUFFIX = re.compile(r"-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?")


def _leads_first_label(label: str, marker: str) -> bool:
    return label.startswith(marker) and _LABEL_SUFFIX.fullmatch(label[len(marker) :]) is not None


def resolve_endpoint(
    deployment: Mapping[str, Any],
    resolve: Callable[[str], str | None],
    credential_names: Set[str],
) -> tuple[str, dict[str, str], list[str]]:
    origin: str = deployment["providerApiOrigin"]
    slots: dict[str, Any] = deployment.get("slots", {})
    references: dict[str, Any] = deployment.get("slotResolverRefs", {})
    if not slots and not references:
        return origin, {}, []

    def invalid() -> GatewayError:
        return GatewayError("Configuration", "invalid reviewed tenant endpoint binding")

    rendered = _TOKEN.sub("slot", origin)
    url = urlsplit(rendered)
    canonical = f"{url.scheme}://{url.netloc}{'' if url.path == '/' else url.path}"
    if (
        set(slots) != set(references)
        or url.scheme != "https"
        or rendered != canonical
        or not url.hostname
        or url.username is not None
        or url.password is not None
        or url.query
        or url.fragment
        or "//" in url.path
        or "{" in rendered
        or "}" in rendered
    ):
        raise invalid()
    authority = origin.split("://", 1)[1].split("/", 1)[0]
    path = origin[len(origin.split("://", 1)[0]) + 3 + len(authority) :]
    occurrences = _TOKEN.findall(origin)
    values: dict[str, str] = {}
    headers: dict[str, str] = {}
    if any(name not in slots for name in occurrences):
        raise invalid()
    for name, slot in slots.items():
        kind, pattern = slot["kind"], slot["pattern"]
        reference = references[name]
        if (
            re.fullmatch(r"[a-z][a-z0-9-]*", name) is None
            or kind not in _VALUES
            or not pattern.startswith("^")
            or not pattern.endswith("$")
            or len(pattern) > 512
            or reference.get("kind") != "environment"
            or re.fullmatch(r"[A-Z][A-Z0-9_]{2,127}", reference.get("reference", "")) is None
            or reference["reference"].startswith("TOKEDEX_")
            or reference["reference"] in credential_names
        ):
            raise invalid()
        count = occurrences.count(name)
        if kind == "header":
            header = slot.get("headerName", "")
            if (
                count
                or re.fullmatch(r"[a-z][a-z0-9-]*", header) is None
                or _FORBIDDEN_HEADER.fullmatch(header)
                or header in headers
            ):
                raise invalid()
        else:
            marker = "{" + name + "}"
            segments = path.split("/").count(marker)
            if kind == "host-label":
                # Whole labels, or leading the first label before a literal
                # suffix; whole path segments may repeat the same value.
                labels = authority.split(".")
                placed = labels.count(marker) + (1 if _leads_first_label(labels[0], marker) else 0)
            else:
                placed = 0
            if (
                "headerName" in slot
                or count == 0
                or (kind == "host-label" and (placed == 0 or placed + segments != count))
                or (kind != "host-label" and segments != count)
                or kind == "host-label"
                and (
                    "{" in ".".join(authority.split(".")[-2:])
                    or not authority.endswith("." + ".".join(url.hostname.split(".")[-2:]))
                )
            ):
                raise invalid()
        try:
            value = resolve(reference["reference"])
            # Bounded before any work on it; then folded, then checked.
            if not isinstance(value, str) or not 1 <= len(value) <= 1024:
                raise invalid()
            if kind == "host-label":
                value = value.translate(_ASCII_LOWER)
            if re.fullmatch(pattern, value) is None or _VALUES[kind].fullmatch(value) is None:
                raise invalid()
        except Exception:
            raise invalid() from None
        values[name] = value
        if kind == "header":
            headers[slot["headerName"]] = value
    # A label a slot renders stays within 63 octets. A whole label a slot fills
    # keeps the forms it always took, so an 'xn--' label must be a structurally
    # valid A-label (punycode_label.py; not an IDNA profile). A label a slot
    # only leads never takes a reserved form ('--' third and fourth).
    for label in authority.split("."):
        if "{" in label:
            rendered_label = _TOKEN.sub(lambda match: values[match[1]], label)
            whole = _TOKEN.fullmatch(label) is not None
            a_label = rendered_label.startswith("xn--")
            if (
                len(rendered_label) > 63
                or (not whole and rendered_label[2:4] == "--")
                or (whole and a_label and not structural_a_label(rendered_label))
            ):
                raise invalid()
    return _TOKEN.sub(lambda match: values[match[1]], origin), headers, list(values.values())
