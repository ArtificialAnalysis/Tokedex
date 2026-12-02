//! Semantic validation of sealed dated price cards, independent of the wall clock.
use crate::{CatalogueError, fail};
use serde_json::{Map, Value};
type Result<T> = std::result::Result<T, CatalogueError>;
const RATE_FIELDS: &[&str] = &[
    "input",
    "output",
    "cachedInput",
    "cacheWrite",
    "cacheWriteLong",
];
const TOOLS: &[&str] = &[
    "web_search",
    "file_search",
    "code_interpreter",
    "image_generation",
];
fn object<'a>(value: &'a Value, fields: &[&str]) -> Result<&'a Map<String, Value>> {
    value
        .as_object()
        .filter(|map| map.keys().all(|key| fields.contains(&key.as_str())))
        .ok_or_else(|| fail("invalid model metadata object"))
}
fn array(value: &Value) -> Result<&Vec<Value>> {
    value
        .as_array()
        .ok_or_else(|| fail("invalid model metadata array"))
}
fn required<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| fail("invalid model metadata string"))
}
fn decimal(value: &Value, max_whole: usize) -> Result<()> {
    let text = value
        .as_str()
        .ok_or_else(|| fail("price must be a canonical decimal"))?;
    let (whole, fraction) = text
        .split_once('.')
        .map_or((text, None), |(a, b)| (a, Some(b)));
    if whole.is_empty()
        || whole.len() > max_whole
        || !whole.bytes().all(|b| b.is_ascii_digit())
        || (whole.len() > 1 && whole.starts_with('0'))
        || fraction.is_some_and(|part| {
            part.is_empty()
                || part.len() > 6
                || part.ends_with('0')
                || !part.bytes().all(|b| b.is_ascii_digit())
        })
    {
        return Err(fail("price must be a canonical decimal"));
    }
    Ok(())
}
fn rates(value: &Value) -> Result<()> {
    for field in RATE_FIELDS {
        let rate = value
            .get(field)
            .ok_or_else(|| fail("price rate is missing"))?;
        if !rate.is_null() || matches!(*field, "input" | "output") {
            decimal(rate, 7)?;
        }
    }
    Ok(())
}
fn prices(value: &Value) -> Result<()> {
    object(
        value,
        &[
            "input",
            "output",
            "cachedInput",
            "cacheWrite",
            "cacheWriteLong",
            "tiers",
            "toolCalls",
        ],
    )?;
    rates(value)?;
    let mut previous = 0;
    for tier in array(&value["tiers"])? {
        object(
            tier,
            &[
                "aboveInputTokens",
                "input",
                "output",
                "cachedInput",
                "cacheWrite",
                "cacheWriteLong",
            ],
        )?;
        rates(tier)?;
        let threshold = tier["aboveInputTokens"]
            .as_u64()
            .filter(|v| *v > previous && *v <= 9_007_199_254_740_991)
            .ok_or_else(|| fail("price tiers must ascend by positive safe thresholds"))?;
        previous = threshold;
    }
    for price in object(&value["toolCalls"], TOOLS)?.values() {
        decimal(price, 4)?;
    }
    Ok(())
}
type Instant = (i32, u32, u32, u32, u32, u32, u32);
fn day(year: i32, month: u32, day: u32) -> bool {
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) {
                29
            } else {
                28
            }
        }
        _ => 0,
    };
    day > 0 && day <= days
}
fn digits(value: &str) -> Option<u32> {
    (!value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()))
        .then(|| value.parse().ok())
        .flatten()
}
fn date(value: &str) -> bool {
    if !value.is_ascii()
        || value.len() != 10
        || value.as_bytes()[4] != b'-'
        || value.as_bytes()[7] != b'-'
    {
        return false;
    }
    let (Some(year), Some(month), Some(date)) = (
        digits(&value[..4]),
        digits(&value[5..7]),
        digits(&value[8..]),
    ) else {
        return false;
    };
    day(year as i32, month, date)
}
fn instant(value: &str) -> Option<Instant> {
    if !value.is_ascii() {
        return None;
    }
    let offset = match value.len() {
        24 => 4,
        27 if matches!(value.as_bytes()[0], b'+' | b'-') => 7,
        _ => return None,
    };
    let year = if offset == 4 {
        digits(&value[..4])? as i32
    } else {
        let absolute = digits(&value[1..7])? as i32;
        match value.as_bytes()[0] {
            b'-' if absolute > 0 => -absolute,
            b'+' if absolute >= 10000 => absolute,
            _ => return None,
        }
    };
    let tail = &value[offset..];
    if tail.as_bytes()[0] != b'-'
        || tail.as_bytes()[3] != b'-'
        || tail.as_bytes()[6] != b'T'
        || tail.as_bytes()[9] != b':'
        || tail.as_bytes()[12] != b':'
        || tail.as_bytes()[15] != b'.'
        || tail.as_bytes()[19] != b'Z'
    {
        return None;
    }
    let (month, date, hour, minute, second, millis) = (
        digits(&tail[1..3])?,
        digits(&tail[4..6])?,
        digits(&tail[7..9])?,
        digits(&tail[10..12])?,
        digits(&tail[13..15])?,
        digits(&tail[16..19])?,
    );
    let result = (year, month, date, hour, minute, second, millis);
    (day(year, month, date)
        && hour < 24
        && minute < 60
        && second < 60
        && ((-271821, 4, 20, 0, 0, 0, 0)..=(275760, 9, 13, 0, 0, 0, 0)).contains(&result))
    .then_some(result)
}
fn https(value: &str) -> bool {
    url::Url::parse(value).is_ok_and(|url| url.scheme() == "https")
}
fn source(value: &Value, reviewed: bool, zone: bool) -> Result<&str> {
    object(
        value,
        if zone {
            &["kind", "documentation", "retrievedAt", "publishedZone"]
        } else if reviewed {
            &["kind", "documentation", "retrievedAt"]
        } else {
            &["kind", "capturedAt"]
        },
    )?;
    if value["kind"] != if reviewed { "reviewed" } else { "capture" } {
        return Err(fail("incorrect price source kind"));
    }
    if reviewed && !https(required(value, "documentation")?) {
        return Err(fail("price documentation must use HTTPS"));
    }
    if zone && required(value, "publishedZone")?.trim().is_empty() {
        return Err(fail("price zone is empty"));
    }
    let day = required(
        value,
        if reviewed {
            "retrievedAt"
        } else {
            "capturedAt"
        },
    )?;
    if !date(day) {
        return Err(fail("price source date is invalid"));
    }
    Ok(day)
}
fn card(value: &Value) -> Result<String> {
    prices(&value["prices"])?;
    let sources = object(
        &value["sources"],
        &["rates", "tiers", "cacheWriteLong", "toolCalls", "free"],
    )?;
    let rates = &value["sources"]["rates"];
    let mut latest = source(rates, rates["kind"] == "reviewed", false)?.to_owned();
    for (key, value) in sources {
        // Rates and tiers come from a capture or a cited page; the other groups only from a page.
        let reviewed = !matches!(key.as_str(), "rates" | "tiers") || value["kind"] == "reviewed";
        latest = latest.max(source(value, reviewed, false)?.to_owned());
    }
    let prices = &value["prices"];
    let claims = [
        ("tiers", !array(&prices["tiers"])?.is_empty()),
        (
            "cacheWriteLong",
            !prices["cacheWriteLong"].is_null()
                || array(&prices["tiers"])?
                    .iter()
                    .any(|v| !v["cacheWriteLong"].is_null()),
        ),
        (
            "toolCalls",
            !object(&prices["toolCalls"], TOOLS)?.is_empty(),
        ),
    ];
    for (name, present) in claims {
        if present != sources.contains_key(name) {
            return Err(fail("price groups must have exactly their own sources"));
        }
    }
    if sources.contains_key("free") && (prices["input"] != "0" || prices["output"] != "0") {
        return Err(fail(
            "only zero input and output rates can be confirmed free",
        ));
    }
    Ok(latest)
}
fn off_peak(value: &Value, base: &Value) -> Result<String> {
    object(value, &["prices", "windows", "dates", "source"])?;
    prices(&value["prices"])?;
    if !array(&value["prices"]["tiers"])?.is_empty() || !array(&base["tiers"])?.is_empty() {
        return Err(fail("tiered offPeak prices are unsupported"));
    }
    if value["prices"]["toolCalls"] != base["toolCalls"] {
        return Err(fail("offPeak must inherit base tool prices"));
    }
    let mut previous = None;
    for window in array(&value["windows"])? {
        object(window, &["day", "fromMinute", "toMinute"])?;
        let (Some(day), Some(from), Some(to)) = (
            window["day"].as_u64(),
            window["fromMinute"].as_u64(),
            window["toMinute"].as_u64(),
        ) else {
            return Err(fail("invalid offPeak window"));
        };
        if !(1..=7).contains(&day)
            || from >= to
            || to > 1440
            || previous.is_some_and(|(d, end)| d > day || (d == day && end >= from))
        {
            return Err(fail(
                "offPeak windows must be sorted, disjoint and adjacency merged",
            ));
        }
        previous = Some((day, to));
    }
    let mut previous = "";
    for day in array(&value["dates"])? {
        let day = day
            .as_str()
            .filter(|day| date(day))
            .ok_or_else(|| fail("invalid offPeak date"))?;
        if day <= previous {
            return Err(fail("offPeak dates must be sorted and unique"));
        }
        previous = day;
    }
    Ok(source(&value["source"], true, true)?.to_owned())
}
/// Validate dated cards before they can supply ranking prices.
pub fn validate_model_metadata(value: &Value) -> Result<()> {
    let endpoints = array(&value["endpoints"])?;
    if value["revisionInputs"]["metadataSnapshotDigest"].is_null()
        && (!endpoints.is_empty() || !array(&value["models"])?.is_empty())
    {
        return Err(fail("model metadata without a snapshot must be empty"));
    }
    let mut latest = String::new();
    let mut previous_id = "";
    for endpoint in endpoints {
        object(endpoint, &["endpointId", "prices", "sources", "schedule"])?;
        let id = required(endpoint, "endpointId")?;
        if id.encode_utf16().count() > 256
            || id.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
            || id.encode_utf16().cmp(previous_id.encode_utf16()).is_le()
        {
            return Err(fail("price endpoints must be sorted and unique"));
        }
        previous_id = id;
        card(endpoint)?;
        let schedule = array(&endpoint["schedule"])?;
        if schedule.is_empty() {
            return Err(fail("price schedule is empty"));
        }
        let mut previous_start = None;
        for (index, entry) in schedule.iter().enumerate() {
            object(entry, &["start", "prices", "sources", "offPeak"])?;
            let mut day = card(entry)?;
            if let Some(alternate) = entry.get("offPeak") {
                day = day.max(off_peak(alternate, &entry["prices"])?);
            }
            latest = latest.max(day.clone());
            let start = &entry["start"];
            match start["kind"].as_str() {
                Some("unknown") => {
                    object(start, &["kind"])?;
                    if index != 0 {
                        return Err(fail("only the first schedule entry may have unknown start"));
                    }
                }
                Some(kind @ ("first-observed" | "documented")) => {
                    object(
                        start,
                        if kind == "documented" {
                            &["kind", "at", "documentation"]
                        } else {
                            &["kind", "at"]
                        },
                    )?;
                    if kind == "documented" && !https(required(start, "documentation")?) {
                        return Err(fail("price start documentation must use HTTPS"));
                    }
                    let at = required(start, "at")?;
                    let at = instant(at)
                        .ok_or_else(|| fail("price start must be a canonical UTC instant"))?;
                    if previous_start.is_some_and(|previous| previous >= at) {
                        return Err(fail("price schedule must ascend strictly by start"));
                    }
                    if Some(at) > instant(&format!("{day}T23:59:59.999Z")) {
                        return Err(fail(
                            "price cannot start after the latest day its sources are dated",
                        ));
                    }
                    previous_start = Some(at);
                }
                _ => return Err(fail("invalid price start kind")),
            }
        }
    }
    let expected = if latest.is_empty() {
        Value::Null
    } else {
        Value::String(format!("{latest}T23:59:59.999Z"))
    };
    if value["rankingAsOf"] != expected {
        return Err(fail("rankingAsOf must be the end of the latest source day"));
    }
    for endpoint in endpoints {
        let entry = array(&endpoint["schedule"])?
            .iter()
            .rev()
            .find(|entry| {
                entry["start"]["kind"] == "unknown"
                    || entry["start"]["at"]
                        .as_str()
                        .and_then(instant)
                        .is_some_and(|at| Some(at) <= expected.as_str().and_then(instant))
            })
            .ok_or_else(|| fail("no price card at rankingAsOf"))?;
        if endpoint["prices"] != entry["prices"] || endpoint["sources"] != entry["sources"] {
            return Err(fail("flat price card must match schedule at rankingAsOf"));
        }
    }
    Ok(())
}
