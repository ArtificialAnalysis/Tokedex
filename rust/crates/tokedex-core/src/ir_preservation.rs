//! Invocation-local native request capabilities. They never enter JSON replay.
use super::*;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeRequestAssociation {
    pub client_dialect_id: String,
    pub request_contract_id: String,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeRequestPreservationMarker {
    pub association: NativeRequestAssociation,
    pub public_model: String,
    identity: uuid::Uuid,
    fingerprint: Option<String>,
}
#[derive(Clone, Debug)]
pub struct NativeRequestPreservationCapability(Arc<NativeRequestPreservationMarker>);
pub struct NativeRequestPreservationPermit<'a> {
    request: &'a CanonicalResponseRequest,
    capability: Arc<NativeRequestPreservationMarker>,
    association: NativeRequestAssociation,
    upstream_model: String,
    revoked: AtomicBool,
}
pub fn issue_native_request_preservation_marker(
    request: &mut CanonicalResponseRequest,
    association: NativeRequestAssociation,
    public_model: impl Into<String>,
) -> NativeRequestPreservationCapability {
    let marker = Arc::new(NativeRequestPreservationMarker {
        association,
        public_model: public_model.into(),
        identity: uuid::Uuid::new_v4(),
        fingerprint: native_fingerprint(request).ok(),
    });
    request.native_preservation = Some(marker.clone());
    NativeRequestPreservationCapability(marker)
}
fn native_fingerprint(request: &CanonicalResponseRequest) -> Result<String, RouterError> {
    let mut value = serde_json::to_value(request)
        .map_err(|_| invalid("$.nativePreservation", "request cannot be fingerprinted"))?;
    let fields = value.as_object_mut().expect("canonical request object");
    fields.remove("model");
    fields.remove("fidelity");
    canonical_stringify(&value)
}
pub fn native_request_preservation_capability(
    request: &CanonicalResponseRequest,
) -> Option<NativeRequestPreservationCapability> {
    request
        .native_preservation
        .clone()
        .map(NativeRequestPreservationCapability)
}
/// Carry an issued invocation capability across an internal typed request copy.
/// Fingerprint admission still refuses changes to the request controls.
pub fn carry_native_request_preservation(
    target: &mut CanonicalResponseRequest,
    capability: &NativeRequestPreservationCapability,
) {
    target.native_preservation = Some(capability.0.clone());
}
pub fn native_request_preservation(
    request: &CanonicalResponseRequest,
) -> Option<&NativeRequestPreservationMarker> {
    request.native_preservation.as_deref()
}
pub fn assert_native_request_preservation(
    request: &CanonicalResponseRequest,
    association: &NativeRequestAssociation,
    public_model: Option<&str>,
) -> Result<(), RouterError> {
    let marker = native_request_preservation(request)
        .ok_or_else(|| invalid("$.nativePreservation", "missing invocation capability"))?;
    if &marker.association != association
        || public_model.is_some_and(|model| model != marker.public_model)
        || marker.fingerprint.is_none()
        || marker.fingerprint.as_ref() != native_fingerprint(request).ok().as_ref()
    {
        return Err(invalid(
            "$.nativePreservation",
            "capability belongs to another compiled operation",
        ));
    }
    Ok(())
}
pub fn issue_native_request_preservation_permit<'a>(
    request: &'a CanonicalResponseRequest,
    association: &NativeRequestAssociation,
) -> Result<NativeRequestPreservationPermit<'a>, RouterError> {
    assert_native_request_preservation(request, association, None)?;
    Ok(NativeRequestPreservationPermit {
        request,
        capability: request
            .native_preservation
            .clone()
            .ok_or_else(|| invalid("$.nativePreservation", "missing capability"))?,
        association: association.clone(),
        upstream_model: request.model.clone(),
        revoked: AtomicBool::new(false),
    })
}
pub fn revoke_native_request_preservation_permit(permit: &NativeRequestPreservationPermit<'_>) {
    permit.revoked.store(true, Ordering::Release);
}
pub fn assert_native_request_preservation_permit(
    request: &CanonicalResponseRequest,
    permit: &NativeRequestPreservationPermit<'_>,
    association: &NativeRequestAssociation,
) -> Result<(), RouterError> {
    if permit.revoked.load(Ordering::Acquire)
        || !std::ptr::eq(request, permit.request)
        || request.model != permit.upstream_model
        || &permit.association != association
        || !request
            .native_preservation
            .as_ref()
            .is_some_and(|capability| Arc::ptr_eq(capability, &permit.capability))
    {
        return Err(invalid(
            "$.nativePreservation",
            "native preservation requires an active admitted permit",
        ));
    }
    Ok(())
}
impl NativeRequestPreservationCapability {
    pub fn same_invocation(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

#[derive(Clone, Debug)]
pub struct ValidatedProviderTarget {
    pub profile_id: String,
    pub origin: String,
    pub endpoint: String,
}
pub struct ProviderEgressContext<'a> {
    pub profile: &'a Value,
    pub target: ValidatedProviderTarget,
    pub sensitive_values: Option<&'a dyn SensitiveValueResolver>,
    pub fidelity: &'a FidelityDecision,
    pub max_output_tokens: Option<u64>,
}
impl ProviderEgressContext<'_> {
    pub fn resolve(&self, reference: &SensitiveReference) -> Result<String, RouterError> {
        self.sensitive_values
            .ok_or_else(|| invalid("$.secrets", "this request has no sensitive-value registry"))?
            .resolve(reference)
    }
}
pub fn provider_egress_context<'a>(
    profile: &'a Value,
    target_url: &str,
    sensitive_values: Option<&'a dyn SensitiveValueResolver>,
    fidelity: &'a FidelityDecision,
    max_output_tokens: Option<u64>,
) -> Result<ProviderEgressContext<'a>, RouterError> {
    let url = url::Url::parse(target_url)
        .map_err(|_| invalid("$.target", "provider target must be a valid HTTP(S) URL"))?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(invalid(
            "$.target",
            "provider target must use HTTP(S) without URL credentials",
        ));
    }
    let id = profile["id"]
        .as_str()
        .ok_or_else(|| invalid("$.profile.id", "profile identity is required"))?;
    if fidelity.provider_profile_id != id {
        return Err(invalid(
            "$.fidelity",
            "fidelity decision belongs to another provider profile",
        ));
    }
    Ok(ProviderEgressContext {
        profile,
        target: ValidatedProviderTarget {
            profile_id: id.into(),
            origin: url.origin().ascii_serialization(),
            endpoint: format!(
                "{}{}",
                url.path(),
                url.query()
                    .map(|query| format!("?{query}"))
                    .unwrap_or_default()
            ),
        },
        sensitive_values,
        fidelity,
        max_output_tokens,
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn capability_is_not_serializable_and_permit_cannot_move_to_a_clone() {
        let association = NativeRequestAssociation {
            client_dialect_id: "fixture".into(),
            request_contract_id: "fixture.v1".into(),
        };
        let mut request = CanonicalResponseRequest::new("fixture", "hello");
        issue_native_request_preservation_marker(&mut request, association.clone(), "public");
        let permit = issue_native_request_preservation_permit(&request, &association).unwrap();
        assert!(assert_native_request_preservation_permit(&request, &permit, &association).is_ok());
        assert!(
            assert_native_request_preservation_permit(&request.clone(), &permit, &association)
                .is_err()
        );
        let replay =
            CanonicalResponseRequest::from_value(serde_json::to_value(&request).unwrap()).unwrap();
        assert!(native_request_preservation(&replay).is_none());
        revoke_native_request_preservation_permit(&permit);
        assert!(
            assert_native_request_preservation_permit(&request, &permit, &association).is_err()
        );
    }
}
