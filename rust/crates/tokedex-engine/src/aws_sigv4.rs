//! AWS Signature Version 4 for provider requests, the port of TypeScript's
//! `core/src/provider-utils/aws-sigv4.ts` and `aws-sigv4-auth.ts`.
//!
//! It covers what a JSON API call needs: header signing of a buffered body.
//! Every SDK reproduces `conformance/vectors/aws-sigv4/aws-suite.json`.
use regex::Regex;
use ring::hmac;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::LazyLock;

const ALGORITHM: &str = "AWS4-HMAC-SHA256";

/// The names AWS SDKs and a host's KMS custody read. A provider's signer never
/// reads them, so a host's own AWS identity is never a provider credential.
pub(crate) const AMBIENT_AWS_CREDENTIAL_NAMES: [&str; 3] = [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
];

// Headers a transport may add, drop or rewrite after signing: sent, never signed.
const UNSIGNED: [&str; 12] = [
    "authorization",
    "connection",
    "content-length",
    "expect",
    "keep-alive",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "user-agent",
    "x-amzn-trace-id",
];
const OWNED: [&str; 4] = [
    "host",
    "x-amz-date",
    "x-amz-security-token",
    "authorization",
];

static REFERENCE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Z][A-Z0-9_]{2,127}$").expect("reference pattern"));
static SERVICE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z][a-z0-9-]{0,62}$").expect("service pattern"));
static REGION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z]{2}(?:-[a-z]+){1,2}-\d{1,2}$").expect("region pattern"));
static ACCESS_KEY_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Z0-9]{4,128}$").expect("key id pattern"));

/// An AWS access key, and the session token of temporary credentials.
#[derive(Clone)]
pub(crate) struct AwsCredentials {
    pub(crate) access_key_id: String,
    pub(crate) secret_access_key: String,
    pub(crate) session_token: Option<String>,
}

/// RFC 3986: unreserved characters stay, everything else is percent-encoded.
fn encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && index + 2 < bytes.len()
            && let Some(digits) = value.get(index + 1..index + 3)
            && let Ok(byte) = u8::from_str_radix(digits, 16)
        {
            out.push(byte);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| value.to_owned())
}

// Every service but S3 normalizes the path and encodes each segment of the
// path as sent once more, so an encoded `%3A` is signed as `%253A`.
fn canonical_uri(path: &str) -> String {
    let mut segments: Vec<&str> = Vec::new();
    for segment in path.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            other => segments.push(other),
        }
    }
    let trailing = if !segments.is_empty() && path.ends_with('/') {
        "/"
    } else {
        ""
    };
    let joined: Vec<String> = segments.iter().map(|segment| encode(segment)).collect();
    format!("/{}{trailing}", joined.join("/"))
}

fn canonical_query(query: &str) -> String {
    let mut pairs: Vec<(String, String)> = query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            (encode(&decode(name)), encode(&decode(value)))
        })
        .collect();
    pairs.sort();
    pairs
        .iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("&")
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn mac(key: &[u8], message: &str) -> Vec<u8> {
    hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, key), message.as_bytes())
        .as_ref()
        .to_vec()
}

/// `YYYYMMDDTHHMMSSZ` for milliseconds since the epoch (proleptic Gregorian, UTC).
fn amz_date(epoch_ms: u64) -> String {
    let seconds = epoch_ms / 1000;
    let (days, rest) = ((seconds / 86_400) as i64, seconds % 86_400);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}{month:02}{day:02}T{:02}{:02}{:02}Z",
        rest / 3600,
        rest / 60 % 60,
        rest % 60
    )
}

/// Signs a request; returns the headers to send (without `host`) and the signature.
#[allow(clippy::too_many_arguments)]
pub(crate) fn sign_aws_request(
    credentials: &AwsCredentials,
    region: &str,
    service: &str,
    method: &str,
    url: &str,
    headers: &BTreeMap<String, String>,
    body: &[u8],
    epoch_ms: u64,
) -> Option<(BTreeMap<String, String>, String)> {
    let parsed = url::Url::parse(url).ok()?;
    let date = amz_date(epoch_ms);
    let stamp = date[..8].to_owned();
    let host = match parsed.port() {
        Some(port) => format!("{}:{port}", parsed.host_str()?),
        None => parsed.host_str()?.to_owned(),
    };
    let mut sent: BTreeMap<String, String> = headers
        .iter()
        .map(|(name, value)| (name.to_ascii_lowercase(), value.clone()))
        .filter(|(name, _)| !OWNED.contains(&name.as_str()))
        .collect();
    sent.insert("x-amz-date".into(), date.clone());
    if let Some(token) = &credentials.session_token {
        sent.insert("x-amz-security-token".into(), token.clone());
    }
    let mut signed: BTreeMap<String, String> = sent
        .iter()
        .filter(|(name, _)| !UNSIGNED.contains(&name.as_str()))
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect();
    signed.insert("host".into(), host);
    let canonical_headers: String = signed
        .iter()
        .map(|(name, value)| {
            format!(
                "{name}:{}\n",
                value.split_whitespace().collect::<Vec<_>>().join(" ")
            )
        })
        .collect();
    let signed_headers = signed.keys().cloned().collect::<Vec<_>>().join(";");
    // `url` keeps the path as sent: parsed.path() is already percent-encoded.
    let canonical_request = [
        method.to_ascii_uppercase(),
        canonical_uri(parsed.path()),
        canonical_query(parsed.query().unwrap_or("")),
        canonical_headers,
        signed_headers.clone(),
        hex(&Sha256::digest(body)),
    ]
    .join("\n");
    let scope = format!("{stamp}/{region}/{service}/aws4_request");
    let string_to_sign = [
        ALGORITHM.to_owned(),
        date,
        scope.clone(),
        hex(&Sha256::digest(canonical_request.as_bytes())),
    ]
    .join("\n");
    let mut key = mac(
        format!("AWS4{}", credentials.secret_access_key).as_bytes(),
        &stamp,
    );
    for part in [region, service, "aws4_request"] {
        key = mac(&key, part);
    }
    let signature = hex(&mac(&key, &string_to_sign));
    sent.insert(
        "authorization".into(),
        format!(
            "{ALGORITHM} Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
            credentials.access_key_id
        ),
    );
    Some((sent, signature))
}

fn reference(value: &Value) -> bool {
    value.as_str().is_some_and(|name| {
        REFERENCE.is_match(name)
            && !name.starts_with("AA_ROUTER_")
            && !name.starts_with("TOKEDEX_")
            && !AMBIENT_AWS_CREDENTIAL_NAMES.contains(&name)
            // The name AWS SDKs read a Bedrock API key from: a profile names its own.
            && name != "AWS_BEARER_TOKEN_BEDROCK"
    })
}

/// Whether a profile is a well-formed `aws-sigv4` profile.
pub(crate) fn valid_profile(profile: &Value) -> bool {
    let Some(object) = profile.as_object() else {
        return false;
    };
    let token = object.get("sessionTokenReference");
    let bearer = object.get("bearerTokenReference");
    profile["type"] == "aws-sigv4"
        && profile["service"]
            .as_str()
            .is_some_and(|service| SERVICE.is_match(service))
        && reference(&profile["accessKeyIdReference"])
        && token.is_none_or(|token| reference(token) && *token != profile["accessKeyIdReference"])
        && bearer.is_none_or(|bearer| {
            reference(bearer)
                && *bearer != profile["accessKeyIdReference"]
                && token.is_none_or(|token| bearer != token)
        })
        && object.keys().all(|key| {
            matches!(
                key.as_str(),
                "type"
                    | "service"
                    | "accessKeyIdReference"
                    | "sessionTokenReference"
                    | "bearerTokenReference"
            )
        })
}

/// The companion names a profile reads beside its credential: required, then optional.
pub(crate) fn companion_references(profile: &Value) -> (Vec<String>, Vec<String>) {
    if profile["type"] != "aws-sigv4" {
        return (Vec::new(), Vec::new());
    }
    let required = profile["accessKeyIdReference"]
        .as_str()
        .map(str::to_owned)
        .into_iter()
        .collect();
    let optional = [
        &profile["sessionTokenReference"],
        &profile["bearerTokenReference"],
    ]
    .into_iter()
    .filter_map(|name| name.as_str().map(str::to_owned))
    .collect();
    (required, optional)
}

/// The Bedrock API key a SigV4 profile accepts instead of its key pair, if it names one.
pub(crate) fn bearer_reference(profile: &Value) -> Option<&str> {
    (profile["type"] == "aws-sigv4")
        .then(|| profile["bearerTokenReference"].as_str())
        .flatten()
}

/// A Bedrock API key as sent: usable, and a single token.
pub(crate) fn bearer_token(value: Option<String>) -> Option<String> {
    value.filter(|token| {
        usable(token) && !token.chars().any(char::is_whitespace) && !json_document(token)
    })
}

/// A JSON document (a workload-identity principal, a service-account key) is never sent as a key.
pub(crate) fn json_document(value: &str) -> bool {
    value
        .trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
        .starts_with('{')
}

/// The region is the second DNS label of every reviewed AWS endpoint.
pub(crate) fn region_of(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url).ok()?;
    let region = parsed.host_str()?.split('.').nth(1)?;
    REGION.is_match(region).then(|| region.to_owned())
}

/// Every refusal that needs no credential: run before any read.
pub(crate) fn precheck(profile: &Value, origin: &str, credential_reference: &str) -> bool {
    valid_profile(profile)
        && region_of(origin).is_some()
        && reference(&Value::from(credential_reference))
        && profile["accessKeyIdReference"] != credential_reference
        && profile["sessionTokenReference"] != credential_reference
        && profile["bearerTokenReference"] != credential_reference
}

fn usable(value: &str) -> bool {
    !value.trim().is_empty() && value.len() <= 4096 && !value.chars().any(char::is_control)
}

/// The key, checked: a usable secret, an access key id of AWS's shape, and a usable token if set.
pub(crate) fn credentials(
    secret_access_key: String,
    access_key_id: Option<String>,
    session_token: Option<String>,
) -> Option<AwsCredentials> {
    let access_key_id = access_key_id.filter(|id| usable(id) && ACCESS_KEY_ID.is_match(id))?;
    let session_token = session_token.filter(|token| !token.is_empty());
    if !usable(&secret_access_key) || session_token.as_deref().is_some_and(|token| !usable(token)) {
        return None;
    }
    Some(AwsCredentials {
        access_key_id,
        secret_access_key,
        session_token,
    })
}

#[cfg(test)]
#[path = "aws_sigv4_tests.rs"]
mod tests;
