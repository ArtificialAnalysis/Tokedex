//! Regional STS Query API responses. The transport limits successful bodies
//! to 64 KiB and refused ones to 4 KiB. No DTD or custom entity expansion.
use crate::aws_sigv4::AwsCredentials;
use crate::oauth::Failure;
use quick_xml::{NsReader, events::Event, name::ResolveResult};
use regex::Regex;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::LazyLock;

pub(crate) fn public_region(region: &str) -> bool {
    static PUBLIC: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"^(?:af|ap|ca|eu|il|me|mx|sa|us)-(?:central|east|north|northeast|northwest|south|southeast|southwest|west)-[0-9]{1,2}$"
    ).unwrap()
    });
    PUBLIC.is_match(region)
}

// Both readiness and signing check the complete row before reading the principal or keys.
pub(crate) fn reviewed(deployment: &serde_json::Value, profile: &serde_json::Value) -> bool {
    let implementation = deployment["trustedImplementationId"].as_str().unwrap_or("");
    if deployment["providerId"] != "amazon-bedrock" && !implementation.starts_with("amazon-bedrock")
    {
        return true;
    }
    let Some(binding) = crate::workload_identity::binding_of(deployment) else {
        return false;
    };
    let service = if binding.origin.starts_with("https://bedrock-mantle.") {
        "bedrock-mantle"
    } else {
        "bedrock"
    };
    binding.federation == crate::workload_identity::Federation::AwsWebIdentity
        && profile["type"] == "aws-sigv4"
        && profile["service"] == service
        && profile["accessKeyIdReference"] == "AWS_BEDROCK_ACCESS_KEY_ID"
        && profile["sessionTokenReference"] == "AWS_BEDROCK_SESSION_TOKEN"
        && profile["bearerTokenReference"] == "AWS_BEDROCK_API_KEY"
        && deployment["credentialResolverRef"]["reference"] == "AWS_BEDROCK_SECRET_ACCESS_KEY"
}

pub(crate) fn region(binding: &crate::workload_identity::Binding, origin: &str) -> Option<String> {
    let region = crate::aws_sigv4::region_of(origin)?;
    (binding.origin.replace("{region}", &region) == origin).then_some(region)
}

pub(crate) fn valid_id(field: &str, value: &str) -> bool {
    static ARN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^arn:aws:iam::[0-9]{12}:role/[a-zA-Z0-9_+=,.@/-]{1,512}$").unwrap()
    });
    static SESSION: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_+=,.@-]{2,64}$").unwrap());
    match field {
        "roleArn" => ARN.is_match(value),
        "roleSessionName" => SESSION.is_match(value),
        _ => false,
    }
}

fn fields(bytes: &[u8], parent: &[&str], names: &[&str]) -> Option<BTreeMap<String, String>> {
    let mut reader = NsReader::from_str(std::str::from_utf8(bytes).ok()?);
    reader.config_mut().expand_empty_elements = true;
    reader.config_mut().check_comments = true;
    let mut path = Vec::<String>::new();
    let mut seen = BTreeSet::new();
    let mut values = BTreeMap::<String, String>::new();
    let mut field: Option<String> = None;
    let mut root = false;
    loop {
        let (ns, event) = reader.read_resolved_event().ok()?;
        match event {
            Event::Start(tag) => {
                match ns {
                    ResolveResult::Unbound => {}
                    ResolveResult::Bound(uri)
                        if uri.as_ref() == b"https://sts.amazonaws.com/doc/2011-06-15/" => {}
                    _ => return None,
                }
                for attr in tag.attributes() {
                    attr.ok()?
                        .decode_and_unescape_value(reader.decoder())
                        .ok()?;
                }
                if path.len() >= 16 || field.is_some() || (path.is_empty() && root) {
                    return None;
                }
                root = true;
                let local = tag.local_name();
                let name = std::str::from_utf8(local.as_ref()).ok()?;
                if path == parent && names.contains(&name) {
                    if values.insert(name.into(), String::new()).is_some() {
                        return None;
                    }
                    field = Some(name.to_owned());
                }
                path.push(name.to_owned());
                if path.len() <= parent.len()
                    && path == parent[..path.len()]
                    && !seen.insert(path.len())
                {
                    return None;
                }
            }
            Event::End(_) => {
                path.pop()?;
                field = None;
            }
            Event::Eof => break,
            Event::Comment(_) | Event::PI(_) => (),
            Event::Decl(_) if !root => (),
            Event::DocType(_) | Event::Decl(_) | Event::Empty(_) => return None,
            event => {
                let text = match event {
                    Event::Text(t) => t.decode().ok()?,
                    Event::CData(t) if !path.is_empty() => t.decode().ok()?,
                    Event::GeneralRef(r) if !path.is_empty() => {
                        let entity = format!("&{};", r.decode().ok()?);
                        quick_xml::escape::unescape(&entity)
                            .ok()?
                            .into_owned()
                            .into()
                    }
                    _ => return None,
                };
                if path.is_empty() && !text.trim().is_empty() {
                    return None;
                }
                if let Some(name) = &field {
                    values.get_mut(name)?.push_str(&text);
                }
            }
        }
    }
    (path.is_empty() && values.len() == names.len()).then_some(values)
}

pub(crate) fn credentials(bytes: &[u8]) -> Option<(AwsCredentials, i128)> {
    let mut values = fields(
        bytes,
        &[
            "AssumeRoleWithWebIdentityResponse",
            "AssumeRoleWithWebIdentityResult",
            "Credentials",
        ],
        &[
            "AccessKeyId",
            "SecretAccessKey",
            "SessionToken",
            "Expiration",
        ],
    )?;
    let expiry = crate::workload_identity::utc_expiry_ms(values.get("Expiration")?)?;
    let access_key_id = values.remove("AccessKeyId")?;
    let secret_access_key = values.remove("SecretAccessKey")?;
    let token = values.remove("SessionToken")?;
    if !(4..=128).contains(&access_key_id.len())
        || !access_key_id
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        || !(1..=4096).contains(&secret_access_key.len())
        || !(1..=8192).contains(&token.len())
        || !secret_access_key
            .bytes()
            .chain(token.bytes())
            .all(|b| b.is_ascii_graphic())
    {
        return None;
    }
    Some((
        AwsCredentials {
            access_key_id,
            secret_access_key,
            session_token: Some(token),
        },
        expiry,
    ))
}

pub(crate) fn error(status: u16, bytes: &[u8]) -> Failure {
    let values = fields(bytes, &["ErrorResponse", "Error"], &["Code"]);
    match values
        .as_ref()
        .and_then(|v| v.get("Code"))
        .map(String::as_str)
    {
        Some(
            "Throttling"
            | "ThrottlingException"
            | "ThrottledException"
            | "RequestThrottledException"
            | "RequestThrottled"
            | "TooManyRequestsException"
            | "RequestLimitExceeded"
            | "SlowDown"
            | "ProvisionedThroughputExceededException"
            | "BandwidthLimitExceeded"
            | "LimitExceededException"
            | "PriorRequestNotComplete"
            | "EC2ThrottledException",
        ) => Failure::Throttled(status),
        Some("IDPCommunicationError" | "InvalidIdentityToken") => {
            Failure::TemporarilyUnavailable(status)
        }
        _ => Failure::Status(status),
    }
}
