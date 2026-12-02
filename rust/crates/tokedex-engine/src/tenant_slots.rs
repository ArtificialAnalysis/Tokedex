//! Reviewed endpoint templates resolve before credential access or dispatch.
//! Resolved values are not part of portable authority.
use regex::Regex;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

pub(super) struct Endpoint {
    pub origin: String,
    pub headers: BTreeMap<String, String>,
    pub sensitive_values: Vec<String>,
}

/// Render only the installed transport, preserving the independently resolved origin.
pub(super) fn native_url(deployment: &Value, origin: &str, streaming: bool) -> Option<String> {
    let configured = deployment.get("nativeTransport")?;
    let native = tokedex_core::transport::NativeTransport {
        base_path: configured["basePath"].as_str()?.into(),
        request_path: configured["requestPath"].as_str()?.into(),
        stream_path: match configured.get("streamPath") {
            Some(value) => Some(value.as_str()?.into()),
            None => None,
        },
    };
    let segments = if let Some(values) = deployment.get("modelPathSegments") {
        values
            .as_array()?
            .iter()
            .map(|value| value.as_str().map(str::to_owned))
            .collect::<Option<Vec<_>>>()?
    } else {
        vec![
            deployment
                .get("wireModelId")
                .unwrap_or(&deployment["upstreamModelId"])
                .as_str()?
                .into(),
        ]
    };
    if (native.request_path.contains("{model}")
        || native
            .stream_path
            .as_ref()
            .is_some_and(|path| path.contains("{model}")))
        && (segments.is_empty() || segments.iter().any(|segment| !valid_model_segment(segment)))
    {
        return None;
    }
    let url = tokedex_core::transport::native_request_url(origin, &native, &segments, streaming);
    tokedex_core::transport::assert_final_provider_request_url(&url, origin).ok()?;
    Some(url)
}

pub(super) fn valid_model_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment.encode_utf16().count() <= 512
        && !matches!(segment, "." | "..")
        && !segment.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
}

struct Grammar {
    token: Regex,
    name: Regex,
    reference: Regex,
    forbidden_header: Regex,
    host_label: Regex,
    path_segment: Regex,
    header: Regex,
}

fn grammar() -> &'static Grammar {
    static GRAMMAR: OnceLock<Grammar> = OnceLock::new();
    GRAMMAR.get_or_init(|| Grammar {
        token: Regex::new(r"\{([a-z][a-z0-9-]*)\}").unwrap(),
        name: Regex::new(r"\A[a-z][a-z0-9-]*\z").unwrap(),
        reference: Regex::new(r"\A[A-Z][A-Z0-9_]{2,127}\z").unwrap(),
        forbidden_header: Regex::new(r"(?i)\A(?:authorization|proxy-.*|sec-.*|host|connection|content-.*|transfer-encoding|trailer|te|upgrade|expect|cookie|set-cookie|accept-encoding|api-key|x-api-key|x-goog-api-key|ocp-apim-subscription-key|user-agent|x-forwarded-host|anthropic-version|anthropic-beta)\z").unwrap(),
        host_label: Regex::new(r"\A[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\z").unwrap(),
        path_segment: Regex::new(r"\A[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\z").unwrap(),
        header: Regex::new(r"\A[\x21-\x7e]+(?: [\x21-\x7e]+)*\z").unwrap(),
    })
}

fn leads_first_label(label: &str, marker: &str) -> bool {
    static SUFFIX: OnceLock<Regex> = OnceLock::new();
    let suffix =
        SUFFIX.get_or_init(|| Regex::new(r"\A-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\z").unwrap());
    label
        .strip_prefix(marker)
        .is_some_and(|rest| suffix.is_match(rest))
}

pub(super) fn valid_environment_reference(reference: &Value) -> bool {
    reference["kind"] == "environment"
        && reference["reference"]
            .as_str()
            .is_some_and(|name| grammar().reference.is_match(name) && !name.starts_with("TOKEDEX_"))
}

// An installed template permits operator-owned references, not inconsistent
// ownership or a reference that reads another bound credential as a slot.
pub(super) fn bindings_consistent(deployments: &[Value]) -> bool {
    let mut api_ids = BTreeSet::new();
    let mut account_ids = BTreeSet::new();
    let credential_names: BTreeSet<_> = deployments
        .iter()
        .filter_map(|d| d["credentialResolverRef"]["reference"].as_str())
        .collect();
    for deployment in deployments.iter().filter(|d| d.get("slots").is_some()) {
        let (Some(api), Some(account)) = (
            deployment["providerApiId"].as_str(),
            deployment["providerTenantId"].as_str(),
        ) else {
            return false;
        };
        api_ids.insert(api);
        account_ids.insert(account);
    }
    let mut apis = BTreeMap::new();
    let mut accounts = BTreeMap::new();
    let empty = serde_json::Map::new();
    for deployment in deployments {
        let api = deployment["providerApiId"].as_str().unwrap_or("");
        let account = deployment["providerTenantId"].as_str().unwrap_or("");
        if !api_ids.contains(api) && !account_ids.contains(account) {
            continue;
        }
        let binding = serde_json::json!({
            "origin":deployment["providerApiOrigin"], "slots":deployment["slots"],
            "adapter":deployment["adapterManifestRef"], "provider":deployment["providerId"]
        });
        if apis
            .insert(api, binding.clone())
            .is_some_and(|known| known != binding)
        {
            return false;
        }
        let (provider, credential, references) = accounts.entry(account).or_insert_with(|| {
            (
                &deployment["providerId"],
                &deployment["credentialResolverRef"],
                BTreeMap::new(),
            )
        });
        if *provider != &deployment["providerId"]
            || *credential != &deployment["credentialResolverRef"]
        {
            return false;
        }
        let slots = match deployment.get("slots") {
            None => &empty,
            Some(value) => match value.as_object() {
                Some(slots) => slots,
                None => return false,
            },
        };
        let refs = match deployment.get("slotResolverRefs") {
            None => &empty,
            Some(value) => match value.as_object() {
                Some(refs) => refs,
                None => return false,
            },
        };
        if slots.len() != refs.len() {
            return false;
        }
        for (name, reference) in refs {
            if !slots.contains_key(name)
                || !valid_environment_reference(reference)
                || credential_names.contains(reference["reference"].as_str().unwrap_or(""))
                || references
                    .insert(name, reference)
                    .is_some_and(|known| known != reference)
            {
                return false;
            }
        }
    }
    true
}

pub(super) fn resolve(
    deployment: &Value,
    lookup: &dyn Fn(&str) -> Option<String>,
    credential_names: &BTreeSet<&str>,
) -> Option<Endpoint> {
    let origin = deployment["providerApiOrigin"].as_str()?;
    let empty = serde_json::Map::new();
    let slots = match deployment.get("slots") {
        None => &empty,
        Some(value) => value.as_object()?,
    };
    let references = match deployment.get("slotResolverRefs") {
        None => &empty,
        Some(value) => value.as_object()?,
    };
    if slots.len() != references.len() {
        return None;
    }
    let mut endpoint = Endpoint {
        origin: origin.into(),
        headers: BTreeMap::new(),
        sensitive_values: Vec::new(),
    };
    // Static origins are already checked against installed authority. A marker
    // without a declaration must still fail closed, including a lone closing one.
    if slots.is_empty() {
        return (!origin.contains(['{', '}'])).then_some(endpoint);
    }
    let grammar = grammar();
    let rendered = grammar.token.replace_all(origin, "slot");
    if rendered.contains(['{', '}']) {
        return None;
    }
    let url = reqwest::Url::parse(&rendered).ok()?;
    let canonical = if url.path() == "/" {
        url.as_str().strip_suffix('/').unwrap_or(url.as_str())
    } else {
        url.as_str()
    };
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path().contains("//")
        || rendered != canonical
    {
        return None;
    }
    let authority_start = origin.find("://")? + 3;
    let authority_end = origin[authority_start..]
        .find('/')
        .map(|i| i + authority_start)
        .unwrap_or(origin.len());
    let authority = &origin[authority_start..authority_end];
    let path = &origin[authority_end..];
    let occurrences: Vec<_> = grammar.token.captures_iter(origin).collect();
    if occurrences
        .iter()
        .any(|entry| !slots.contains_key(&entry[1]))
    {
        return None;
    }
    let mut header_names = BTreeSet::new();
    let mut patterns = BTreeMap::new();
    // Validate the entire binding before invoking the resolver, especially refs
    // that would otherwise read a provider credential as a slot value.
    for (name, slot) in slots {
        let pattern = slot["pattern"].as_str()?;
        if !grammar.name.is_match(name)
            || !pattern.starts_with('^')
            || !pattern.ends_with('$')
            || pattern.len() > 512
        {
            return None;
        }
        patterns.insert(name, Regex::new(&format!(r"\A(?:{pattern})\z")).ok()?);
        let reference = references.get(name)?;
        let reference_name = reference["reference"].as_str()?;
        if !valid_environment_reference(reference) || credential_names.contains(reference_name) {
            return None;
        }
        let count = occurrences.iter().filter(|entry| &entry[1] == name).count();
        let marker = format!("{{{name}}}");
        match slot["kind"].as_str()? {
            "header" => {
                let header = slot["headerName"].as_str()?;
                if count != 0
                    || !grammar.name.is_match(header)
                    || grammar.forbidden_header.is_match(header)
                    || !header_names.insert(header)
                {
                    return None;
                }
            }
            kind @ ("host-label" | "path-segment") => {
                if slot.get("headerName").is_some() || count == 0 {
                    return None;
                }
                let segments = path.split('/').filter(|part| *part == marker).count();
                if kind == "host-label" {
                    // Whole labels, or leading the first label before a literal
                    // suffix; whole path segments may repeat the same value.
                    let mut labels = authority.split('.');
                    let first = labels.next().unwrap_or("");
                    let placed = usize::from(first == marker || leads_first_label(first, &marker))
                        + labels.filter(|part| *part == marker).count();
                    if placed == 0 || placed + segments != count {
                        return None;
                    }
                } else if segments != count {
                    return None;
                }
                if kind == "host-label" {
                    let hostname = url.host_str()?;
                    let suffix = hostname
                        .rsplit('.')
                        .take(2)
                        .collect::<Vec<_>>()
                        .into_iter()
                        .rev()
                        .collect::<Vec<_>>()
                        .join(".");
                    if !authority.ends_with(&format!(".{suffix}"))
                        || authority.rsplit('.').take(2).any(|part| part.contains('{'))
                    {
                        return None;
                    }
                }
            }
            _ => return None,
        }
    }
    let mut values = BTreeMap::new();
    for (name, slot) in slots {
        let mut value = lookup(references[name]["reference"].as_str()?)?;
        // Bounded before any work on it; then folded, then checked.
        if value.is_empty() || value.len() > 1024 {
            return None;
        }
        // Hostnames are case-insensitive, so a host label value renders in
        // lowercase (an account pasted as ABCDEFG-XY12345 reaches
        // abcdefg-xy12345). Only ASCII letters are folded, as in every SDK.
        if slot["kind"] == "host-label" {
            value.make_ascii_lowercase();
        }
        let safe = match slot["kind"].as_str()? {
            "host-label" => &grammar.host_label,
            "path-segment" => &grammar.path_segment,
            "header" => &grammar.header,
            _ => return None,
        };
        if !patterns[name].is_match(&value) || !safe.is_match(&value) {
            return None;
        }
        if slot["kind"] == "header" {
            endpoint
                .headers
                .insert(slot["headerName"].as_str()?.into(), value.clone());
        }
        endpoint.sensitive_values.push(value.clone());
        values.insert(name.as_str(), value);
    }
    endpoint.origin = grammar
        .token
        .replace_all(origin, |captures: &regex::Captures<'_>| {
            values[&captures[1]].clone()
        })
        .into_owned();
    // A label a slot renders stays within 63 octets. A whole label a slot fills
    // keeps the forms it always took, so an 'xn--' label must be a structurally
    // valid A-label (punycode_label.rs; not an IDNA profile). A label a slot
    // only leads never takes a reserved form ('--' third and fourth).
    for label in authority.split('.').filter(|label| label.contains('{')) {
        let rendered = grammar
            .token
            .replace_all(label, |captures: &regex::Captures<'_>| {
                values[&captures[1]].clone()
            });
        let whole = grammar
            .token
            .find(label)
            .is_some_and(|found| found.as_str() == label);
        if rendered.len() > 63
            || (!whole && rendered.get(2..4) == Some("--"))
            || (whole
                && rendered.starts_with("xn--")
                && !crate::punycode_label::structural_a_label(&rendered))
        {
            return None;
        }
    }
    Some(endpoint)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn shared_tenant_slot_cases_render_or_refuse() {
        let file: Value = tokedex_test_suite::vectors::load_json("tenant-slots/grammar.json");
        let cases = file["cases"].as_array().expect("cases");
        assert!(!cases.is_empty());
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let deployment = json!({
                "providerApiOrigin": case["origin"],
                "slots": case["slots"],
                "slotResolverRefs": case["slotResolverRefs"],
            });
            let reads = std::cell::RefCell::new(Vec::<String>::new());
            let lookup = |reference: &str| {
                reads.borrow_mut().push(reference.to_owned());
                case["environment"][reference].as_str().map(str::to_owned)
            };
            let resolved = resolve(&deployment, &lookup, &BTreeSet::new());
            match case["expected"]["origin"].as_str() {
                None => assert!(resolved.is_none(), "{name}: should be refused"),
                Some(origin) => {
                    let resolved = resolved.expect(name);
                    assert_eq!(resolved.origin, origin, "{name}");
                    let headers: BTreeMap<String, String> =
                        serde_json::from_value(case["expected"]["headers"].clone())
                            .unwrap_or_default();
                    assert_eq!(resolved.headers, headers, "{name}");
                    // A slot repeated across the host and the path is read once.
                    let mut expected: Vec<String> = case["slotResolverRefs"]
                        .as_object()
                        .unwrap()
                        .values()
                        .map(|reference| reference["reference"].as_str().unwrap().to_owned())
                        .collect();
                    expected.sort();
                    let mut read = reads.borrow().clone();
                    read.sort();
                    assert_eq!(read, expected, "{name}");
                }
            }
        }
    }

    fn binding(origin: &str) -> Value {
        json!({
            "providerApiOrigin": origin,
            "slots": {"tenant": {"kind": "host-label", "pattern": "^.*$"}},
            "slotResolverRefs": {"tenant": {"kind": "environment", "reference": "FIXTURE_TENANT_NAME"}},
        })
    }

    #[test]
    fn malformed_templates_fail_before_resolving_any_value() {
        for origin in [
            "http://{tenant}.fixed.example",
            "https://{Tenant}.fixed.example",
            "https://{tenant.fixed.example",
            "https://tenant}.fixed.example",
            "https://prefix-{tenant}.fixed.example",
            "https://{tenant}.example",
            "https://fixed.{tenant}.example",
            "https://fixed.example/{tenant}",
            "https://{tenant}@fixed.example",
            "https://fixed.example:{tenant}",
            "https://{tenant}.fixed.example?query=value",
            "https://{tenant}.fixed.example#fragment",
            "https://{tenant}.fixed.example//path",
            "https://{tenant}.fixed.example/",
            "https://{tenant}.fixed.example/{unknown}",
            "https://fixed.example",
        ] {
            assert!(
                resolve(
                    &binding(origin),
                    &|_| panic!("malformed template read a value"),
                    &BTreeSet::new()
                )
                .is_none(),
                "{origin}"
            );
        }
    }

    #[test]
    fn slot_references_cannot_read_credentials_or_router_configuration() {
        for name in ["FIXTURE_KEY", "TOKEDEX_CONFIG", "lowercase", "AB"] {
            let mut deployment = binding("https://{tenant}.fixed.example");
            deployment["slotResolverRefs"]["tenant"]["reference"] = json!(name);
            assert!(
                resolve(
                    &deployment,
                    &|_| panic!("forbidden reference read"),
                    &BTreeSet::from(["FIXTURE_KEY"])
                )
                .is_none()
            );
        }
        let mut deployment = binding("https://{tenant}.fixed.example");
        deployment["slotResolverRefs"] =
            json!({"other":{"kind":"environment","reference":"FIXTURE_OTHER"}});
        assert!(
            resolve(
                &deployment,
                &|_| panic!("mismatched reference read"),
                &BTreeSet::new()
            )
            .is_none()
        );
    }

    #[test]
    fn declared_patterns_do_not_replace_host_label_safety() {
        let deployment = binding("https://{tenant}.fixed.example");
        for value in [
            "bad.example",
            "bad/path",
            "bad@host",
            "bad:443",
            "upper\u{212a}ase",
            "-bad",
            "bad-",
            "",
            "a\n",
        ] {
            assert!(
                resolve(&deployment, &|_| Some(value.into()), &BTreeSet::new()).is_none(),
                "{value:?}"
            );
        }
        for value in ["a".repeat(64), "a".repeat(1025)] {
            assert!(resolve(&deployment, &|_| Some(value.clone()), &BTreeSet::new()).is_none());
        }
        for value in ["a", "fixture-tenant", &"a".repeat(63)] {
            assert!(resolve(&deployment, &|_| Some(value.into()), &BTreeSet::new()).is_some());
        }
        // A host label is case-insensitive: its ASCII letters render in lowercase.
        let folded = resolve(
            &deployment,
            &|_| Some("Fixture-Tenant".into()),
            &BTreeSet::new(),
        );
        assert_eq!(
            folded.map(|endpoint| endpoint.origin).as_deref(),
            Some("https://fixture-tenant.fixed.example")
        );
        let mut restrictive = deployment.clone();
        restrictive["slots"]["tenant"]["pattern"] = json!("^fixture-tenant$");
        assert!(
            resolve(
                &restrictive,
                &|_| Some("synthetic-resource".into()),
                &BTreeSet::new()
            )
            .is_none()
        );
        assert!(
            resolve(
                &restrictive,
                &|_| Some("fixture-tenant".into()),
                &BTreeSet::new()
            )
            .is_some()
        );
    }

    #[test]
    fn operator_owned_references_keep_api_and_account_ownership() {
        let mut deployment = binding("https://{tenant}.fixed.example");
        deployment["providerApiId"] = json!("fixture-api");
        deployment["providerTenantId"] = json!("fixture-account");
        deployment["providerId"] = json!("fixture-provider");
        deployment["credentialResolverRef"] =
            json!({"kind":"environment","reference":"FIXTURE_KEY"});
        let original = vec![deployment.clone(), deployment];
        assert!(bindings_consistent(&original));
        for pointer in [
            "/providerId",
            "/providerApiOrigin",
            "/credentialResolverRef/reference",
            "/slotResolverRefs/tenant/reference",
        ] {
            let mut changed = original.clone();
            *changed[1].pointer_mut(pointer).unwrap() = json!("FIXTURE_OTHER");
            assert!(!bindings_consistent(&changed), "{pointer}");
        }
        for reference in ["FIXTURE_KEY", "TOKEDEX_CONFIG", "lowercase"] {
            let mut changed = original.clone();
            for deployment in &mut changed {
                deployment["slotResolverRefs"]["tenant"]["reference"] = json!(reference);
            }
            assert!(!bindings_consistent(&changed), "{reference}");
        }
        let mut remapped = original;
        for deployment in &mut remapped {
            deployment["providerTenantId"] = json!("fixture-new-account");
            deployment["credentialResolverRef"]["reference"] = json!("FIXTURE_NEW_KEY");
            deployment["slotResolverRefs"]["tenant"]["reference"] = json!("FIXTURE_NEW_TENANT");
        }
        assert!(bindings_consistent(&remapped));
    }

    #[test]
    fn path_and_header_slots_follow_their_placement_and_safety_contracts() {
        let mut deployment = binding("https://fixed.example/{tenant}/{tenant}");
        deployment["slots"]["tenant"]["kind"] = json!("path-segment");
        let endpoint = resolve(
            &deployment,
            &|_| Some("fixture.v1".into()),
            &BTreeSet::new(),
        )
        .unwrap();
        assert_eq!(
            endpoint.origin,
            "https://fixed.example/fixture.v1/fixture.v1"
        );
        assert_eq!(endpoint.sensitive_values, ["fixture.v1"]);
        for value in ["..", "a/b", "a%2fb", "a?b", "a#b"] {
            assert!(resolve(&deployment, &|_| Some(value.into()), &BTreeSet::new()).is_none());
        }
        deployment["providerApiOrigin"] = json!("https://fixed.example");
        deployment["slots"]["tenant"] =
            json!({"kind":"header","headerName":"x-fixture-tenant","pattern":"^.*$"});
        let endpoint = resolve(
            &deployment,
            &|_| Some("fixture tenant".into()),
            &BTreeSet::new(),
        )
        .unwrap();
        assert_eq!(endpoint.headers["x-fixture-tenant"], "fixture tenant");
        for value in [
            " fixture",
            "fixture ",
            "fixture\r\ninjected: true",
            "fixture\tvalue",
        ] {
            assert!(resolve(&deployment, &|_| Some(value.into()), &BTreeSet::new()).is_none());
        }
        for header in [
            "authorization",
            "x-api-key",
            "host",
            "content-type",
            "anthropic-version",
            "proxy-authorization",
        ] {
            deployment["slots"]["tenant"]["headerName"] = json!(header);
            assert!(
                resolve(
                    &deployment,
                    &|_| panic!("forbidden header slot read"),
                    &BTreeSet::new()
                )
                .is_none()
            );
        }
    }
}

#[cfg(test)]
mod native_transport_tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn reviewed_native_paths_escape_model_segments_and_preserve_origin() {
        let mut deployment = json!({"upstreamModelId":"fixture-model","modelPathSegments":["fixture publisher","nested/model"],"nativeTransport":{"basePath":"/v1","requestPath":"/publishers/{model}:predict","streamPath":"/publishers/{model}:stream?alt=sse"}});
        assert_eq!(
            native_url(&deployment, "https://fixture.invalid/project", false).unwrap(),
            "https://fixture.invalid/project/v1/publishers/fixture%20publisher/nested%2Fmodel:predict"
        );
        assert_eq!(
            native_url(&deployment, "https://fixture.invalid/project", true).unwrap(),
            "https://fixture.invalid/project/v1/publishers/fixture%20publisher/nested%2Fmodel:stream?alt=sse"
        );
        for segments in [
            json!([]),
            json!([".."]),
            json!([""]),
            json!(["bad\nsegment"]),
        ] {
            deployment["modelPathSegments"] = segments;
            assert!(native_url(&deployment, "https://fixture.invalid", false).is_none());
        }
    }
}
