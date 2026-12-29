//! Engine construction, shared state, discovery, and credential readiness.
use crate::catalogue::trusted_native_bindings;
use crate::config::{Clock, CredentialLookup, CustomModelPrice, EngineOptions, LifecycleObserver};
use crate::continuation::{
    DEFAULT_CONTINUATION_TTL_MS, ResponseContinuationStore,
    create_in_memory_response_continuation_store,
};
use crate::custom_models::{self, CustomGroup};
use crate::error::{EngineError, config};
use crate::{catalogue_cache, tenant_slots};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokedex_catalogue::Catalogue;
use tokedex_core::continuation::{ContinuationLeaseStore, InMemoryContinuationLeaseStore};
use tokedex_core::transport::{HttpTransport, ReqwestTransport};

/// Invalid environment text is present, so a principal must fail validation
/// before any static credentials can be consulted. Discard the original bytes.
pub(super) fn environment_credential(
    name: &str,
    value: Result<String, std::env::VarError>,
) -> Option<String> {
    match value {
        Ok(text) => Some(text),
        Err(std::env::VarError::NotUnicode(_))
            if crate::workload_identity::BINDINGS
                .iter()
                .any(|(_, binding)| binding.reference == name) =>
        {
            Some(char::REPLACEMENT_CHARACTER.to_string())
        }
        Err(_) => None,
    }
}

pub(super) struct EngineInner {
    pub(super) catalogue: Arc<Catalogue>,
    pub(super) claimed_models: BTreeSet<String>,
    pub(super) credentials: CredentialLookup,
    pub(super) custom: BTreeMap<String, CustomGroup>,
    pub(super) custom_order: Vec<String>,
    pub(super) fireworks_account_id: Option<String>,
    pub(super) xiaomi_batch_origin: Option<String>,
    pub(super) transport: Arc<dyn HttpTransport>,
    pub(super) document_transport: Arc<dyn HttpTransport>,
    pub(super) store: Arc<dyn ResponseContinuationStore>,
    pub(super) owner: String,
    pub(super) ttl: u64,
    pub(super) now: Clock,
    pub(super) observer: Option<LifecycleObserver>,
    pub(super) lease_store: Arc<dyn ContinuationLeaseStore>,
    pub(super) provider_order: BTreeMap<String, Vec<String>>,
    pub(super) sleep: crate::config::Sleep,
    pub(super) tokens: crate::oauth::TokenCache,
    pub(super) jwts: crate::snowflake_keypair::Jwts,
    pub(super) identity: Option<crate::workload_identity::Minter>,
}
#[derive(Clone)]
pub struct CompiledEngine {
    pub(super) inner: Arc<EngineInner>,
}

pub(super) fn public_model_ids(catalogue: &Catalogue) -> impl Iterator<Item = &str> {
    catalogue.compiled()["deploymentGroups"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(catalogue.model_groups())
        .filter_map(|group| group["publicModelId"].as_str())
}

const AUTH_KINDS: [&str; 5] = [
    "bearer",
    "api-key",
    "oauth2-jwt-bearer",
    "aws-sigv4",
    crate::snowflake_keypair::KIND,
];
static UNINSTALLED: std::sync::LazyLock<Value> =
    std::sync::LazyLock::new(|| serde_json::json!({"type": "uninstalled"}));

/// A host row that signs names its profile `<id>.<type>`; its `<id>.bearer` is
/// never installed, so a signing secret is never sent as a bearer key.
/// An operation's reviewed authorization profile: its own, its host row's, or the installed static one.
pub(super) fn catalogue_auth_profile<'a>(
    catalogue: &'a Catalogue,
    operation: &'a Value,
) -> &'a Value {
    let facts = catalogue.facts();
    let identifier = operation["authProfileId"].as_str().unwrap_or("");
    operation
        .get("authProfile")
        .filter(|profile| !profile.is_null())
        .or_else(|| derived_auth_profile(&facts["openAiCompatibleHosts"], identifier))
        .unwrap_or_else(|| &facts["staticAuthProfiles"][identifier])
}

pub(crate) fn derived_auth_profile<'a>(hosts: &'a Value, identifier: &str) -> Option<&'a Value> {
    // Snowflake's profile is its reviewed row's, whether or not delivered facts carry the row yet.
    if identifier == crate::snowflake_hosts::AUTH_PROFILE_ID {
        return Some(&crate::snowflake_hosts::AUTH_PROFILE);
    }
    for row in hosts.as_array().into_iter().flatten() {
        let (Some(signing), Some(provider)) = (row.get("authProfile"), row["providerId"].as_str())
        else {
            continue;
        };
        if signing["type"]
            .as_str()
            .is_some_and(|kind| identifier == format!("{provider}.{kind}"))
        {
            return Some(signing);
        }
        if identifier == format!("{provider}.bearer") {
            return Some(&UNINSTALLED);
        }
    }
    None
}

/// The profile a signing host row pins a deployment to, if the row signs and the
/// deployment is on that row's own origin: another surface of the same provider on the
/// same wires (Bedrock Runtime's OpenAI APIs beside Mantle's) is not that row's.
pub(crate) fn signing_row_profile<'a>(hosts: &'a Value, deployment: &Value) -> Option<&'a Value> {
    hosts
        .as_array()
        .into_iter()
        .flatten()
        .find(|row| {
            row["providerId"] == deployment["providerId"]
                && row["origin"] == deployment["providerApiOrigin"]
        })
        .and_then(|row| row.get("authProfile"))
}
impl CompiledEngine {
    pub fn new(options: EngineOptions) -> Result<Self, EngineError> {
        Self::with_custom_model_prices(options, BTreeMap::new())
    }

    /// Construct an engine with routing prices for specific provider-hosted members.
    pub fn with_custom_model_prices(
        options: EngineOptions,
        prices: BTreeMap<(String, String), CustomModelPrice>,
    ) -> Result<Self, EngineError> {
        let catalogue = catalogue_cache::admit(options.authority)?;
        if options.continuation.store.is_some() != options.continuation.lease_store.is_some() {
            return Err(config("response and lease stores must be shared together"));
        }
        if options.continuation.store.is_some()
            && options
                .continuation
                .owner_key
                .as_deref()
                .is_none_or(str::is_empty)
        {
            return Err(config("shared continuation stores require an owner key"));
        }
        let (custom, custom_order) =
            custom_models::admit(&catalogue, options.custom_models, prices)?;
        // A scoped authority must not let fallback revive an address from the
        // installed catalogue, including one dormant or on another dialect.
        let installed = Catalogue::bundled().map_err(|error| config(&error.to_string()))?;
        let claimed_models = public_model_ids(&catalogue)
            .chain(public_model_ids(installed))
            .map(str::to_owned)
            .chain(custom.keys().cloned())
            .collect();
        let mut provider_order = BTreeMap::new();
        for (model, ids) in options.provider_order {
            if model.trim().is_empty() {
                return Err(config("provider_order names an empty model id"));
            }
            let order = crate::provider_pin::provider_order(ids).map_err(|error| {
                config(&format!(
                    "provider_order for {model}: {}",
                    error.into_router()
                ))
            })?;
            provider_order.insert(model, order);
        }
        let now = options.now.unwrap_or_else(|| {
            Arc::new(|| {
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as u64
            })
        });
        let leases = options
            .continuation
            .lease_store
            .unwrap_or_else(|| Arc::new(InMemoryContinuationLeaseStore::new(now.clone())));
        let transport = options
            .transport
            .unwrap_or_else(|| Arc::new(ReqwestTransport::default()));
        let identity = options.identity_sources.map(|sources| {
            crate::workload_identity::Minter::new(sources, transport.clone(), now.clone())
        });
        Ok(Self {
            inner: Arc::new(EngineInner {
                catalogue,
                claimed_models,
                credentials: options.credentials.unwrap_or_else(|| {
                    Arc::new(|name| environment_credential(name, std::env::var(name)))
                }),
                custom,
                custom_order,
                fireworks_account_id: options.fireworks_account_id,
                xiaomi_batch_origin: options.xiaomi_batch_origin,
                transport,
                document_transport: options
                    .document_transport
                    .unwrap_or_else(|| Arc::new(ReqwestTransport::default())),
                store: options
                    .continuation
                    .store
                    .unwrap_or_else(create_in_memory_response_continuation_store),
                owner: options
                    .continuation
                    .owner_key
                    .unwrap_or_else(|| format!("sdk_{}", uuid::Uuid::new_v4())),
                ttl: options
                    .continuation
                    .ttl_ms
                    .unwrap_or(DEFAULT_CONTINUATION_TTL_MS),
                now,
                observer: options.observer,
                provider_order,
                sleep: options.sleep.unwrap_or_else(|| {
                    Arc::new(|ms| {
                        Box::pin(tokio::time::sleep(std::time::Duration::from_millis(ms)))
                    })
                }),
                tokens: crate::oauth::TokenCache::default(),
                jwts: crate::snowflake_keypair::Jwts::default(),
                identity,
                lease_store: leases,
            }),
        })
    }

    pub fn models(&self) -> Vec<String> {
        let mut seen = BTreeSet::new();
        self.model_rows()
            .into_iter()
            .filter_map(|row| row["id"].as_str().map(str::to_owned))
            .filter(|id| seen.insert(id.clone()))
            .collect()
    }

    pub fn catalogue(&self) -> &Catalogue {
        &self.inner.catalogue
    }
    pub(super) fn endpoint(&self, deployment: &Value) -> Option<tenant_slots::Endpoint> {
        let credential_names = self.inner.catalogue.compiled()["deployments"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|d| d["credentialResolverRef"]["reference"].as_str())
            .chain(deployment["credentialResolverRef"]["reference"].as_str())
            // Supplied closures may omit installed credential owners. Facts are
            // immutable even when their deployments are not retained.
            .chain(
                trusted_native_bindings(&self.inner.catalogue)
                    .filter_map(|binding| binding["credential"].as_str()),
            )
            .collect();
        let endpoint = tenant_slots::resolve(
            deployment,
            self.inner.credentials.as_ref(),
            &credential_names,
        )?;
        if deployment.get("nativeTransport").is_some() {
            for streaming in [false, true] {
                tenant_slots::native_url(deployment, &endpoint.origin, streaming)?;
            }
        }
        Some(endpoint)
    }
    pub(super) fn auth_profile<'a>(&'a self, operation: &'a Value) -> &'a Value {
        catalogue_auth_profile(&self.inner.catalogue, operation)
    }
    /// A signing host row's deployment is served only with that row's own profile.
    pub(super) fn signing_pinned(&self, deployment: &Value, operation: &Value) -> bool {
        if !crate::aws_sts::reviewed(deployment, self.auth_profile(operation)) {
            return false;
        }
        // A Cohere deployment is its reviewed binding, sent Cohere's bearer only.
        if crate::cohere_direct::is_cohere(deployment) {
            return crate::cohere_direct::within_binding(
                deployment,
                &[self.auth_profile(operation)],
            );
        }
        // An OpenAI-compatible row pins only its own wires: a Messages deployment
        // of the same provider (Bedrock InvokeModel beside Mantle) has its own pin.
        let own_wire = matches!(
            operation["providerDialectId"].as_str(),
            Some("openai.chat-completions" | "openai.responses")
        );
        if own_wire
            && let Some(signing) = signing_row_profile(
                &self.inner.catalogue.facts()["openAiCompatibleHosts"],
                deployment,
            )
            && self.auth_profile(operation) != signing
        {
            return false;
        }
        // An AWS event-stream Messages host is an AWS endpoint: it is served only
        // signed, so its secret is never sent as an API key.
        // Converse is an AWS endpoint too: served only within its row, signed.
        if operation["providerDialectId"] == tokedex_codecs::bedrock_converse::BEDROCK_CONVERSE {
            return crate::bedrock_converse::route(deployment, &[self.auth_profile(operation)])
                .is_ok();
        }
        let event_stream = operation["providerDialectId"] == "anthropic.messages"
            && crate::native_request::messages_envelope(deployment)
                .is_some_and(|envelope| envelope["streamFraming"] == "aws-event-stream");
        !event_stream || self.auth_profile(operation)["type"] == "aws-sigv4"
    }
    /// Uninstalled authorization kinds refuse before a credential read.
    pub(super) fn auth_kind_installed(&self, operation: &Value) -> bool {
        self.auth_profile(operation)["type"]
            .as_str()
            .is_some_and(|kind| {
                AUTH_KINDS.contains(&kind)
                    && (kind != "oauth2-jwt-bearer"
                        || crate::oauth::valid_profile(self.auth_profile(operation)))
                    && (kind != "aws-sigv4"
                        || crate::aws_sigv4::valid_profile(self.auth_profile(operation)))
                    && (kind != crate::snowflake_keypair::KIND
                        || crate::snowflake_keypair::valid_profile(self.auth_profile(operation)))
            })
    }
    /// Whether the deployment can authorize with what is set.
    pub(super) fn credential_ready(&self, deployment: &Value) -> bool {
        #[cfg(feature = "parity-fixtures")]
        if crate::PARITY_READY
            .try_with(|ready| {
                !ready.contains(deployment["deploymentId"].as_str().unwrap_or_default())
            })
            .unwrap_or(false)
        {
            return false;
        }
        self.credential(deployment).is_some()
    }
    fn credential(&self, deployment: &Value) -> Option<()> {
        if !deployment["operations"]
            .as_array()
            .into_iter()
            .flatten()
            .all(|operation| {
                self.auth_kind_installed(operation) && self.signing_pinned(deployment, operation)
            })
        {
            return None;
        }
        let endpoint = self.endpoint(deployment)?;
        let reference = deployment["credentialResolverRef"]["reference"].as_str()?;
        let set =
            |name: &str| (self.inner.credentials)(name).filter(|value| !value.trim().is_empty());
        // A principal that is set decides alone: ready where this host mints for it.
        if let Some(binding) = crate::workload_identity::binding_of(deployment)
            && deployment["operations"]
                .as_array()
                .is_some_and(|operations| !operations.is_empty())
        {
            let aws_region =
                if binding.federation == crate::workload_identity::Federation::AwsWebIdentity {
                    Some(crate::aws_sts::region(binding, &endpoint.origin)?)
                } else {
                    None
                };
            // The key beside a principal is not read: the principal decides alone.
            let principal = (self.inner.credentials)(binding.reference);
            if crate::workload_identity::workload_identity_use(
                crate::workload_identity::principal_set(principal.as_deref()),
                false,
            )
            .principal
            {
                if aws_region.is_some_and(|region| !crate::aws_sts::public_region(&region)) {
                    return None;
                }
                let admitted = principal.is_some_and(|principal| {
                    self.inner
                        .identity
                        .as_ref()
                        .is_some_and(|minter| minter.admits(binding, &principal))
                });
                return admitted.then_some(());
            }
        }
        // A Bedrock API key stands in for an unset key pair: it alone makes a SigV4 deployment ready.
        let mut bearer_only = None;
        // A signing deployment is ready only with a checked profile, a
        // non-ambient secret reference and every required companion set.
        for operation in deployment["operations"].as_array().into_iter().flatten() {
            let profile = self.auth_profile(operation);
            if profile["type"] == crate::snowflake_keypair::KIND {
                // The one Chat URL, then a valid user, before the key is consulted.
                let url = format!(
                    "{}{}/chat/completions",
                    endpoint.origin.trim_end_matches('/'),
                    crate::snowflake_hosts::PATH_PREFIX
                );
                if crate::snowflake_keypair::chat_account("POST", &url).is_err()
                    || crate::snowflake_keypair::companion_references(profile)
                        .iter()
                        .any(|name| {
                            crate::snowflake_keypair::checked_user(
                                (self.inner.credentials)(name).as_deref(),
                            )
                            .is_err()
                        })
                {
                    return None;
                }
                continue;
            }
            if profile["type"] != "aws-sigv4" {
                continue;
            }
            if !crate::aws_sigv4::precheck(profile, &endpoint.origin, reference) {
                return None;
            }
            let (required, _) = crate::aws_sigv4::companion_references(profile);
            let pair = set(reference).is_some() && required.iter().all(|name| set(name).is_some());
            if !pair {
                let bearer = crate::aws_sigv4::bearer_reference(profile).and_then(|name| {
                    crate::aws_sigv4::bearer_token((self.inner.credentials)(name))
                });
                bearer.as_ref()?;
                bearer_only = bearer;
            }
        }
        set(reference).or(bearer_only).map(drop)
    }
    pub(super) fn group_ready(&self, group: &Value) -> bool {
        group["deploymentIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter_map(|id| self.inner.catalogue.deployment(id))
            .any(|d| d["enabled"] == true && self.credential_ready(d))
    }
}
