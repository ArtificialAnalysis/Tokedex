//! Small JSON-value helpers shared by the dialect `decode_request` / parse
//! modules. Behaviour is intentionally tiny and pure so dialects can keep their
//! own error types while reusing the same type-name / finite-number rules.

use serde_json::Value;

/// `true` when `v` is a JSON number that deserializes to a finite `f64`.
/// Used by every dialect's sampling-param decode (`temperature` / `top_p` / …).
#[must_use]
pub fn is_finite_number(v: &Value) -> bool {
    v.as_f64().is_some_and(f64::is_finite)
}

/// JS-ish type name for a JSON value, matching the codec parse error messages
/// (`"undefined"` for missing/null, `"object"` for arrays and objects).
#[must_use]
pub fn type_name(v: Option<&Value>) -> &'static str {
    match v {
        None | Some(Value::Null) => "undefined",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_) | Value::Object(_)) => "object",
    }
}

/// Read a required string field from a JSON object.
///
/// On failure returns the message body (without any dialect prefix) so callers
/// can wrap it in their own `ParseError` / `WireParseError`.
pub fn read_string(obj: &serde_json::Map<String, Value>, key: &str) -> Result<String, String> {
    match obj.get(key) {
        Some(Value::String(s)) => Ok(s.clone()),
        other => Err(format!(
            "expected string at \"{key}\", got {}",
            type_name(other)
        )),
    }
}

/// `JSON.stringify(value)` as ECMAScript writes it: integer-like keys first in
/// ascending order, then the other keys in insertion order, and every number
/// as its shortest double spelling (`1.0` is `1`, `1e21` is `1e+21`).
#[must_use]
pub fn js_json_stringify(value: &Value) -> String {
    let mut out = String::new();
    write_js_json(value, &mut out);
    out
}

fn write_js_json(value: &Value, out: &mut String) {
    match value {
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_js_json(item, out);
            }
            out.push(']');
        }
        Value::Object(members) => {
            let mut keys: Vec<&String> = members.keys().collect();
            // A stable sort keeps insertion order among the non-index keys.
            keys.sort_by_key(|key| array_index(key).map_or((1, 0), |index| (0, index)));
            out.push('{');
            for (position, key) in keys.into_iter().enumerate() {
                if position > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String(key.clone()).to_string());
                out.push(':');
                write_js_json(&members[key], out);
            }
            out.push('}');
        }
        Value::Number(number) => out.push_str(&js_number(number.as_f64().unwrap_or(f64::NAN))),
        _ => out.push_str(&value.to_string()),
    }
}

/// A key ECMAScript orders as an array index: a canonical integer below 2^32 - 1.
fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || (key.len() > 1 && key.starts_with('0')) {
        return None;
    }
    if !key.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    key.parse::<u32>().ok().filter(|index| *index != u32::MAX)
}

/// `Number.prototype.toString()` for a finite double; anything else is `null`, as JSON writes it.
fn js_number(value: f64) -> String {
    if !value.is_finite() {
        return "null".into();
    }
    if value == 0.0 {
        return "0".into();
    }
    // Rust's `{:e}` is the shortest round-trip digits, as ECMAScript chooses them.
    let scientific = format!("{:e}", value.abs());
    let (mantissa, exponent) = scientific
        .split_once('e')
        .expect("scientific notation has an exponent");
    let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let k = digits.len() as i32;
    let n = exponent.parse::<i32>().expect("integer exponent") + 1;
    let sign = if value < 0.0 { "-" } else { "" };
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let exponent = n - 1;
        let rest = if k > 1 {
            format!(".{}", &digits[1..])
        } else {
            String::new()
        };
        format!(
            "{}{rest}e{}{}",
            &digits[..1],
            if exponent >= 0 { "+" } else { "-" },
            exponent.abs()
        )
    };
    format!("{sign}{body}")
}
