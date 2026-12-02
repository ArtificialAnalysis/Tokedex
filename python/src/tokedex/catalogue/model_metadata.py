"""Validate dated price cards before a sealed catalogue becomes runtime authority."""

from __future__ import annotations

import re
from typing import Any, cast
from urllib.parse import urlsplit

Json = dict[str, Any]
_RATES = {"input", "output", "cachedInput", "cacheWrite", "cacheWriteLong"}
_TOOLS = {"web_search", "file_search", "code_interpreter", "image_generation"}


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError("invalid model metadata: " + message)


def _object(value: Any, required: set[str], optional: set[str] | None = None) -> Json:
    _require(isinstance(value, dict), "expected an object")
    _require(required <= value.keys() <= required | (optional or set()), "unexpected card fields")
    return value


def _array(value: Any) -> list[Any]:
    _require(isinstance(value, list), "expected an array")
    return value


def _integer(value: Any, low: int, high: int) -> None:
    _require(type(value) is int and low <= value <= high, "invalid bounded integer")


def _decimal(value: Any, digits: int) -> None:
    _require(
        isinstance(value, str)
        and re.fullmatch(rf"(?:0|[1-9][0-9]{{0,{digits - 1}}})(?:\.[0-9]{{1,6}})?", value)
        is not None
        and not ("." in value and value.endswith("0")),
        "prices must be canonical decimal strings",
    )


def _date(value: Any) -> str:
    _require(
        isinstance(value, str) and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value) is not None,
        "invalid source date",
    )
    year, month, day = map(int, value.split("-"))
    _calendar_day(year, month, day)
    return value


def _calendar_day(year: int, month: int, day: int) -> None:
    leap = year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)
    days = (31, 29 if leap else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
    _require(1 <= month <= 12 and 1 <= day <= days[month - 1], "invalid calendar day")


def _instant(value: Any) -> tuple[int, ...]:
    match = (
        re.fullmatch(
            r"([0-9]{4}|[+-][0-9]{6})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})\.([0-9]{3})Z",
            value,
        )
        if isinstance(value, str)
        else None
    )
    _require(match is not None, "invalid UTC instant")
    assert match is not None
    parts = tuple(map(int, match.groups()))
    year, month, day, hour, minute, second, _ = parts
    _require(not match[1].startswith("+") or year > 9999, "noncanonical expanded year")
    _require(not match[1].startswith("-") or year < 0, "noncanonical expanded year")
    _calendar_day(year, month, day)
    _require(hour < 24 and minute < 60 and second < 60, "invalid UTC time")
    _require(
        (-271821, 4, 20, 0, 0, 0, 0) <= parts <= (275760, 9, 13, 0, 0, 0, 0),
        "instant outside JavaScript Date range",
    )
    return parts


def _https(value: Any) -> None:
    try:
        parsed = urlsplit(value) if isinstance(value, str) else None
        if parsed is not None:
            _ = parsed.port
        _require(
            parsed is not None and parsed.scheme == "https" and bool(parsed.netloc),
            "documentation must use HTTPS",
        )
    except ValueError:
        raise ValueError("invalid model metadata: invalid documentation URL") from None


def _prices(value: Any) -> Json:
    value = _object(value, _RATES | {"tiers", "toolCalls"})
    _rates(value)
    previous = 0
    for tier in _array(value["tiers"]):
        _object(tier, _RATES | {"aboveInputTokens"})
        _rates(tier)
        _integer(tier["aboveInputTokens"], 1, 2**53 - 1)
        _require(previous < tier["aboveInputTokens"], "tiers must ascend strictly")
        previous = tier["aboveInputTokens"]
    for price in _object(value["toolCalls"], set(), _TOOLS).values():
        _decimal(price, 4)
    return value


def _rates(value: Json) -> None:
    for field in _RATES:
        if field in {"input", "output"} or value[field] is not None:
            _decimal(value[field], 7)


def _source(value: Any, kind: str, *, zone: bool = False) -> str:
    field = "capturedAt" if kind == "capture" else "retrievedAt"
    keys: set[str] = {"kind", field}
    if kind == "reviewed":
        keys.add("documentation")
    _object(value, keys | ({"publishedZone"} if zone else set()))
    _require(value["kind"] == kind, "unexpected source kind")
    if kind == "reviewed":
        _https(value["documentation"])
    if zone:
        _require(
            isinstance(value["publishedZone"], str) and bool(value["publishedZone"].strip()),
            "missing published zone",
        )
    return _date(value[field])


def _sources(value: Any, prices: Json) -> str:
    value = _object(value, {"rates"}, {"tiers", "cacheWriteLong", "toolCalls", "free"})
    dates: list[str] = []
    for key, source in value.items():
        # Rates and tiers come from a capture or a cited page; the other groups only from a page.
        captured = (
            key in ("rates", "tiers")
            and isinstance(source, dict)
            and cast(dict[object, object], source).get("kind") == "capture"
        )
        kind = "capture" if captured else "reviewed"
        dates.append(_source(source, kind))
    for group, present in {
        "tiers": bool(prices["tiers"]),
        "cacheWriteLong": prices["cacheWriteLong"] is not None
        or any(tier["cacheWriteLong"] is not None for tier in prices["tiers"]),
        "toolCalls": bool(prices["toolCalls"]),
    }.items():
        _require(present == (group in value), "price source does not match its group")
    _require(
        "free" not in value or prices["input"] == prices["output"] == "0",
        "free source needs zero input and output",
    )
    return max(dates)


def _off_peak(value: Any, base: Json) -> str:
    _object(value, {"prices", "windows", "dates", "source"})
    prices = _prices(value["prices"])
    _require(not prices["tiers"] and not base["tiers"], "offPeak cannot contain tiers")
    _require(prices["toolCalls"] == base["toolCalls"], "offPeak must inherit tool prices")
    previous = (0, 0)
    for window in _array(value["windows"]):
        _object(window, {"day", "fromMinute", "toMinute"})
        _integer(window["day"], 1, 7)
        _integer(window["fromMinute"], 0, 1439)
        _integer(window["toMinute"], 1, 1440)
        _require(window["fromMinute"] < window["toMinute"], "empty offPeak window")
        _require(
            previous[0] < window["day"]
            or (previous[0] == window["day"] and previous[1] < window["fromMinute"]),
            "offPeak windows must be sorted, disjoint and adjacency merged",
        )
        previous = (window["day"], window["toMinute"])
    dates = [_date(item) for item in _array(value["dates"])]
    _require(
        all(left < right for left, right in zip(dates, dates[1:])),
        "offPeak dates must be sorted and unique",
    )
    return _source(value["source"], "reviewed", zone=True)


def validate_prices(metadata: Json) -> None:
    """Check structural and cross-field dated-price invariants from the shared contract."""
    source_dates: list[str] = []
    endpoints = _array(metadata["endpoints"])
    previous_id: str | None = None
    for endpoint in endpoints:
        _object(endpoint, {"endpointId", "prices", "sources", "schedule"})
        identifier = endpoint["endpointId"]
        _require(
            isinstance(identifier, str)
            and 0 < len(identifier.encode("utf-16-le", "surrogatepass")) // 2 <= 256
            and re.search(r"[\x00-\x1f\x7f]", identifier) is None,
            "invalid endpoint id",
        )
        _require(
            previous_id is None
            or previous_id.encode("utf-16-be", "surrogatepass")
            < identifier.encode("utf-16-be", "surrogatepass"),
            "endpoints must be sorted and unique",
        )
        previous_id = identifier
        _sources(endpoint["sources"], _prices(endpoint["prices"]))
        schedule = _array(endpoint["schedule"])
        _require(bool(schedule), "schedule must not be empty")
        previous_start: tuple[int, ...] | None = None
        for index, entry in enumerate(schedule):
            _object(entry, {"start", "prices", "sources"}, {"offPeak"})
            prices = _prices(entry["prices"])
            source_day = _sources(entry["sources"], prices)
            if "offPeak" in entry:
                source_day = max(source_day, _off_peak(entry["offPeak"], prices))
            source_dates.append(source_day)
            start = entry["start"]
            _require(isinstance(start, dict), "invalid schedule start")
            kind = start.get("kind")
            if kind == "unknown":
                _object(start, {"kind"})
                _require(index == 0, "only the first start may be unknown")
                continue
            _require(kind in {"first-observed", "documented"}, "unknown start kind")
            _object(start, {"kind", "at"} | ({"documentation"} if kind == "documented" else set()))
            if kind == "documented":
                _https(start["documentation"])
            at = _instant(start["at"])
            _require(previous_start is None or previous_start < at, "starts must ascend strictly")
            _require(
                at <= _instant(source_day + "T23:59:59.999Z"), "start exceeds latest source day"
            )
            previous_start = at
    expected = max(source_dates) + "T23:59:59.999Z" if source_dates else None
    _require(metadata.get("rankingAsOf") == expected, "rankingAsOf differs from latest source day")
    for endpoint in endpoints:
        ranked = next(
            (
                entry
                for entry in reversed(endpoint["schedule"])
                if entry["start"]["kind"] == "unknown"
                or _instant(entry["start"]["at"]) <= _instant(expected)
            ),
            None,
        )
        _require(
            ranked is not None
            and all(endpoint[key] == ranked[key] for key in ("prices", "sources")),
            "ranked card differs from active schedule entry",
        )
