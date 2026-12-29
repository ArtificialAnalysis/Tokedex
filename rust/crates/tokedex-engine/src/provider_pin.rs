//! A request's own provider pin and provider order.
//!
//! The pin is the providers allowed to serve one call. Its wire form is the
//! `x-tokedex-provider` request header, which shares its name with the response
//! header naming the provider that served. The SDK also takes a typed
//! `providers` option; given both, a call allows only the providers both name.
//!
//! The order is the providers a call prefers, most preferred first: the
//! `x-tokedex-provider-order` header, or the SDK's `provider_order` option. It
//! ranks the members of each Group a call reaches and never widens what the
//! pin or policy allows (`spec/failover.md`).
use crate::engine::CompiledEngine;
use crate::error::{EngineError, GatewayError, GatewayErrorKind};
use crate::routing::Target;
use std::collections::BTreeSet;
use std::sync::Arc;
use tokedex_core::errors::RouterError;

/// The request header that names the providers allowed to serve one request.
pub const PROVIDER_PIN_HEADER: &str = "x-tokedex-provider";
/// The request header that names the providers a request prefers, most preferred first.
pub const PROVIDER_ORDER_HEADER: &str = "x-tokedex-provider-order";
const MAX_PROVIDER_ID_LENGTH: usize = 128;
// More ids than any model has providers is a malformed pin, not a wide one.
const MAX_PINNED_PROVIDERS: usize = 64;

/// The provider that served a call, as the `x-tokedex-provider` headers name it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Served {
    /// The provider ID, such as `fireworks`: a value the `providers` option can name.
    pub provider: String,
    /// The provider's own model ID.
    pub upstream_model: String,
    /// The catalogue deployment that served.
    pub deployment: Option<String>,
    /// The routing strategy that chose it, such as `routing.ordered.v1`.
    pub strategy: Option<String>,
    /// Why the call used a different provider API from the preferred one.
    pub api_selection: Option<String>,
}

/// Hears which provider served a call, once, before its result or first event.
pub type ServedObserver = Arc<dyn Fn(&Served) + Send + Sync>;

/// The call named providers to serve it, and none of them can.
///
/// The provider does not serve the model on this API, has no key, or does not
/// hold the conversation a follow-up continues. Raised the same way by an
/// embedded Router and through a gateway; nothing was sent to a provider.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct ProviderNotServed {
    /// The refusal, as every host words it.
    pub message: String,
    /// The providers the call named.
    pub requested: Vec<String>,
    /// The providers that can serve this call as sent, each with a key here:
    /// pin one of them, or drop the pin. Empty when none can; the message then
    /// says what the providers that have keys refuse.
    pub providers: Vec<String>,
}

impl ProviderNotServed {
    /// The HTTP status a gateway answers with.
    pub const STATUS: u16 = 422;
    /// The public error code.
    pub const CODE: &'static str = "provider_not_served";
}

/// Why a pin left nothing that can serve.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum NotServedReason {
    NotServing,
    NotReady,
    Continuation,
    /// The pin leaves out every provider able to serve this request, as a Batch.
    Unservable,
}

/// Whether a string is shaped like a catalogue provider id.
pub fn is_provider_id(value: &str) -> bool {
    if value.is_empty() || value.len() > MAX_PROVIDER_ID_LENGTH {
        return false;
    }
    let bytes = value.as_bytes();
    if !bytes[0].is_ascii_lowercase() || bytes[bytes.len() - 1] == b'-' {
        return false;
    }
    let mut previous_dash = false;
    for &byte in bytes {
        let dash = byte == b'-';
        if !(byte.is_ascii_lowercase() || byte.is_ascii_digit() || dash) || (dash && previous_dash)
        {
            return false;
        }
        previous_dash = dash;
    }
    true
}

fn pin_error(message: String) -> EngineError {
    GatewayError {
        kind: GatewayErrorKind::BadRequest,
        message,
        code: Some("invalid_request".into()),
    }
    .into()
}

/// Provider ids as `header` names them, deduplicated in first-seen order.
fn provider_ids<I, S>(ids: I, header: &str) -> Result<Vec<String>, EngineError>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let mut named: Vec<String> = Vec::new();
    let mut count = 0usize;
    for id in ids {
        let id = id.into();
        count += 1;
        if !is_provider_id(&id) {
            return Err(pin_error(format!(
                "{header} must be provider ids separated by commas, such as fireworks or fireworks, deepinfra"
            )));
        }
        if !named.contains(&id) {
            named.push(id);
        }
    }
    if count == 0 {
        return Err(pin_error(format!(
            "{header} must name at least one provider"
        )));
    }
    if count > MAX_PINNED_PROVIDERS {
        return Err(pin_error(format!(
            "{header} names more than {MAX_PINNED_PROVIDERS} providers"
        )));
    }
    Ok(named)
}

/// The provider ids a pin names, deduplicated in first-seen order.
pub fn provider_pin<I, S>(ids: I) -> Result<Vec<String>, EngineError>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    provider_ids(ids, PROVIDER_PIN_HEADER)
}

/// Parse the header; a present header that is blank or malformed is refused, never ignored.
pub fn provider_pin_from_header(value: &str) -> Result<Vec<String>, EngineError> {
    provider_pin(value.split(',').map(|id| id.trim().to_owned()))
}

/// The header value for a pin.
pub fn format_provider_pin(pin: &[String]) -> String {
    pin.join(", ")
}

/// The provider ids an order names, most preferred first, deduplicated in first-seen order.
///
/// The ids are taken as given: an id with spaces around it, or holding two ids, is refused.
pub fn provider_order<I, S>(ids: I) -> Result<Vec<String>, EngineError>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    provider_ids(ids, PROVIDER_ORDER_HEADER)
}

/// Parse the order header: ids separated by commas, each trimmed of spaces and tabs
/// only. A present header that is blank or malformed is refused, never ignored.
pub fn provider_order_from_header(value: &str) -> Result<Vec<String>, EngineError> {
    provider_order(
        value
            .split(',')
            .map(|id| id.trim_matches([' ', '\t']).to_owned()),
    )
}

/// The header value for an order.
pub fn format_provider_order(order: &[String]) -> String {
    order.join(", ")
}

/// Stable-sort one Group's members by their provider's position in `order`.
///
/// Every member of a named provider takes that provider's rank and keeps its
/// place among them; members of providers the order leaves out follow, in the
/// order they came.
pub fn order_by_providers<T>(
    items: Vec<T>,
    order: &[String],
    provider_of: impl Fn(&T) -> &str,
) -> Vec<T> {
    let mut ranked: Vec<(usize, T)> = items
        .into_iter()
        .map(|item| {
            let rank = order
                .iter()
                .position(|id| id == provider_of(&item))
                .unwrap_or(usize::MAX);
            (rank, item)
        })
        .collect();
    ranked.sort_by_key(|(rank, _)| *rank);
    ranked.into_iter().map(|(_, item)| item).collect()
}

/// Refuse ids that are no provider here, naming the header that carried them.
fn refuse_unknown_ids<'a>(
    known: impl Fn(&str) -> bool,
    ids: &'a [String],
    header: &str,
) -> Result<(), EngineError> {
    let unknown: Vec<&'a str> = ids
        .iter()
        .map(String::as_str)
        .filter(|id| !known(id))
        .collect();
    if unknown.is_empty() {
        return Ok(());
    }
    Err(pin_error(format!(
        "{header} names {}, which {} here",
        unknown.join(", "),
        if unknown.len() == 1 {
            "is not a provider"
        } else {
            "are not providers"
        }
    )))
}

/// What a pin refusal may recommend in place of the pin.
struct PinAlternatives {
    /// The providers that would serve the call as sent, each with a key here.
    providers: Vec<String>,
    /// When none would, the refusal a member with a key here answers the
    /// call with: the setting to change.
    refusal: Option<EngineError>,
}

/// Keep the members a pin allows, refusing when it leaves nothing ready to serve.
///
/// `continuation` says a continuation already narrowed the members to the
/// deployment it is bound to. `alternatives` reads, from every member, what
/// the refusal recommends.
fn pinned_members<T>(
    members: Vec<T>,
    pin: &[String],
    continuation: bool,
    provider_of: impl Fn(&T) -> &str,
    ready: impl Fn(&T) -> bool,
    alternatives: impl FnOnce(&[T]) -> PinAlternatives,
) -> Result<Vec<T>, EngineError> {
    let pinned = |member: &T| pin.iter().any(|id| id == provider_of(member));
    if continuation && !members.is_empty() && !members.iter().any(pinned) {
        return Err(not_served(
            pin,
            members.iter().map(|member| provider_of(member).to_owned()),
            NotServedReason::Continuation,
        ));
    }
    if !members.iter().any(|member| pinned(member) && ready(member)) {
        let named = members.iter().any(pinned);
        let PinAlternatives { providers, refusal } = alternatives(&members);
        return Err(refused_as_sent(
            not_served(
                pin,
                providers,
                if named {
                    NotServedReason::NotReady
                } else {
                    NotServedReason::NotServing
                },
            ),
            refusal,
        ));
    }
    Ok(members
        .into_iter()
        .filter(|member| pinned(member))
        .collect())
}

/// The deployments one call tries in one DeploymentGroup whose members are all
/// ready, as `spec/failover.md` defines them.
///
/// `members` are `(deployment, provider)` pairs in base order and `known` the
/// providers of the host's configuration. It runs the steps the engine runs on
/// a call's targets, with the same functions: an order naming an id outside
/// `known` is refused as `invalid_request` naming its header, as
/// `CompiledEngine::call_provider_order` refuses it before anything else; a
/// continuation bound to one deployment keeps that one alone; `order_targets`
/// ranks the members; the pin step of `CompiledEngine::pin_targets` refuses a
/// pin naming an unknown id, then keeps only the pin's providers, refusing as
/// [`ProviderNotServed`] when none is left. The shared conformance vectors
/// drive it.
pub fn effective_provider_order(
    members: &[(String, String)],
    known: &[String],
    order: Option<&[String]>,
    pin: Option<&[String]>,
    continuation: Option<&str>,
) -> Result<Vec<String>, EngineError> {
    let known = |id: &str| known.iter().any(|provider| provider == id);
    if let Some(order) = order {
        refuse_unknown_ids(known, order, PROVIDER_ORDER_HEADER)?;
    }
    // The engine narrows to a continuation's deployment as it collects targets.
    let targets: Vec<Target> = members
        .iter()
        .filter(|(deployment, _)| continuation.is_none_or(|bound| bound == deployment))
        .map(|(deployment, provider)| Target {
            deployment: serde_json::json!({"deploymentId": deployment, "providerId": provider}),
            group: serde_json::json!({"groupId": "group"}),
            custom: None,
            fallback_path: Vec::new(),
            ranked_effort: Default::default(),
        })
        .collect();
    let targets = order_targets(targets, order, 0);
    // Every member here is ready and admits the call.
    let targets = match pin {
        Some(pin) => pin_members(
            targets,
            pin,
            continuation.is_some(),
            known,
            |_| true,
            |targets| PinAlternatives {
                providers: targets
                    .iter()
                    .map(|target| provider(target).to_owned())
                    .collect(),
                refusal: None,
            },
        )?,
        None => targets,
    };
    Ok(targets
        .iter()
        .map(|target| {
            target.deployment["deploymentId"]
                .as_str()
                .unwrap_or_default()
                .to_owned()
        })
        .collect())
}

/// Narrow pins named in two places to their intersection, in the first one's order.
pub fn intersect_provider_pins(
    first: Option<&[String]>,
    second: Option<&[String]>,
) -> Option<Vec<String>> {
    match (first, second) {
        (None, None) => None,
        (Some(pin), None) | (None, Some(pin)) => Some(pin.to_vec()),
        (Some(first), Some(second)) => Some(
            first
                .iter()
                .filter(|id| second.contains(id))
                .cloned()
                .collect(),
        ),
    }
}

/// The refusal, worded as every host words it.
pub(crate) fn not_served(
    requested: &[String],
    providers: impl IntoIterator<Item = String>,
    reason: NotServedReason,
) -> EngineError {
    let providers: Vec<String> = providers
        .into_iter()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let named = requested.join(", ");
    let plural = requested.len() > 1;
    let can = format!(
        "Providers that can serve it here: {}.",
        if providers.is_empty() {
            "none".to_owned()
        } else {
            providers.join(", ")
        }
    );
    let message = match reason {
        NotServedReason::NotServing => format!(
            "{named} {} not serve this model on this API. {can}",
            if plural { "do" } else { "does" }
        ),
        NotServedReason::NotReady => format!(
            "{named} {} not configured here: no ready provider key. {can}",
            if plural { "are" } else { "is" }
        ),
        NotServedReason::Continuation => format!(
            "This conversation continues on {}, which the request's provider pin ({named}) leaves out.",
            providers.join(", ")
        ),
        NotServedReason::Unservable => {
            format!("None of the requested providers ({named}) can serve this request. {can}")
        }
    };
    EngineError::ProviderNotServed(ProviderNotServed {
        message,
        requested: requested.to_vec(),
        providers,
    })
}

/// A pin refusal that recommends no provider says what the providers with
/// keys here refuse, so the caller changes that setting rather than trying
/// another provider.
fn refused_as_sent(error: EngineError, refusal: Option<EngineError>) -> EngineError {
    match (error, refusal) {
        (EngineError::ProviderNotServed(mut refused), Some(refusal))
            if refused.providers.is_empty() =>
        {
            refused.message = format!(
                "{} The providers configured here refuse it as sent: {refusal}",
                refused.message
            );
            EngineError::ProviderNotServed(refused)
        }
        (error, _) => error,
    }
}

fn provider(target: &Target) -> &str {
    target.deployment["providerId"].as_str().unwrap_or("")
}

pub(super) fn ordered(group: &serde_json::Value) -> bool {
    group["routingStrategy"]["routingStrategyId"] == "routing.ordered.v1"
}

pub(super) fn retiring_last<T>(
    items: &mut [T],
    now: u64,
    deployment: impl Fn(&T) -> &serde_json::Value,
) {
    if items.len() < 2 {
        return;
    }
    let cutoff = i128::from(now) + 14 * 86_400_000;
    items.sort_by_key(|item| {
        deployment(item)["deprecatedAt"]
            .as_str()
            .and_then(|day| crate::workload_identity::utc_expiry_ms(&format!("{day}T00:00:00Z")))
            .is_some_and(|date| date <= cutoff)
    });
}

/// Rank the targets of each Group by `order`, never moving a target out of
/// its Group: a run of targets sharing a Group and fallback path is one Group.
pub(crate) fn order_targets(
    targets: Vec<Target>,
    order: Option<&[String]>,
    now: u64,
) -> Vec<Target> {
    if order.is_none()
        && !targets
            .iter()
            .any(|target| target.deployment.get("deprecatedAt").is_some())
    {
        return targets;
    }
    // A hosted custom model's per-provider Groups share one public route.
    if targets.first().is_some_and(|target| {
        target
            .custom
            .as_ref()
            .is_some_and(|model| model.provider.is_some())
    }) {
        return order_by_providers(targets, order.unwrap_or_default(), provider);
    }
    let mut runs: Vec<Vec<Target>> = Vec::new();
    for target in targets {
        match runs.last_mut() {
            Some(run)
                if run[0].group["groupId"] == target.group["groupId"]
                    && run[0].fallback_path == target.fallback_path =>
            {
                run.push(target);
            }
            _ => runs.push(vec![target]),
        }
    }
    runs.into_iter()
        .flat_map(|mut run| {
            if ordered(&run[0].group) {
                retiring_last(&mut run, now, |target| &target.deployment);
            }
            match order {
                Some(order) => order_by_providers(run, order, provider),
                None => run,
            }
        })
        .collect()
}

/// The pin step of routing: refuse a pin naming an id outside `known`, then keep
/// the targets of its providers, refusing when none of them is ready to serve.
fn pin_members(
    targets: Vec<Target>,
    pin: &[String],
    continuation: bool,
    known: impl Fn(&str) -> bool,
    ready: impl Fn(&Target) -> bool,
    alternatives: impl FnOnce(&[Target]) -> PinAlternatives,
) -> Result<Vec<Target>, EngineError> {
    refuse_unknown_ids(known, pin, PROVIDER_PIN_HEADER)?;
    pinned_members(targets, pin, continuation, provider, ready, alternatives)
}

impl CompiledEngine {
    /// The providers of the catalogue's deployments.
    fn known_providers(&self) -> BTreeSet<&str> {
        self.inner.catalogue.compiled()["deployments"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|deployment| deployment["providerId"].as_str())
            .collect()
    }

    /// Refuse ids that are no catalogue provider: a malformed pin or order, not an unserved one.
    pub(crate) fn refuse_unknown_providers(
        &self,
        ids: &[String],
        header: &str,
    ) -> Result<(), EngineError> {
        let known = self.known_providers();
        refuse_unknown_ids(|id| known.contains(id), ids, header)
    }

    /// The order a call on `model` follows: its own, else the Router's for that
    /// model. A custom model on a server URL has no catalogue providers;
    /// other orders naming ids outside the provider catalogue are refused.
    pub(crate) fn call_provider_order(
        &self,
        model: &str,
        call: Option<&[String]>,
    ) -> Result<Option<Vec<String>>, EngineError> {
        if self
            .inner
            .custom
            .get(model)
            .is_some_and(|group| !group.is_hosted())
        {
            return Ok(None);
        }
        let Some(order) = call
            .map(<[String]>::to_vec)
            .or_else(|| self.inner.provider_order.get(model).cloned())
        else {
            return Ok(None);
        };
        self.refuse_unknown_providers(&order, PROVIDER_ORDER_HEADER)?;
        Ok(Some(order))
    }

    /// Keep only the targets a request's own pin allows, refusing before routing
    /// when it leaves nothing that can serve and naming the providers that could.
    ///
    /// `targets` are every target the request could reach, ready or not, after
    /// any continuation narrowed them; `continuation` says one did. `admits` is
    /// the member admission the walk applies to the request as sent: a refusal
    /// recommends only a provider with a key here that admits it.
    pub(crate) fn pin_targets(
        &self,
        model: &str,
        targets: Vec<Target>,
        pin: Option<&[String]>,
        continuation: bool,
        admits: impl Fn(&Target) -> Result<(), EngineError>,
    ) -> Result<Vec<Target>, EngineError> {
        let Some(pin) = pin else {
            return Ok(targets);
        };
        // A custom model on a server URL has no reviewed provider a pin could name;
        // a provider-hosted one is pinned like any model of its provider.
        if let Some(custom) = self.inner.custom.get(model) {
            if !custom.is_hosted() {
                return Err(not_served(pin, [], NotServedReason::NotServing));
            }
            if !continuation
                && !targets
                    .iter()
                    .any(|target| pin.iter().any(|id| id == provider(target)))
            {
                // Shared routes validate provider IDs against the catalogue.
                if custom.members.len() > 1 {
                    self.refuse_unknown_providers(pin, PROVIDER_PIN_HEADER)?;
                }
                let PinAlternatives { providers, refusal } =
                    self.pin_alternatives(model, &targets, &admits);
                return Err(refused_as_sent(
                    not_served(pin, providers, NotServedReason::NotServing),
                    refusal,
                ));
            }
        }
        let known = self.known_providers();
        pin_members(
            targets,
            pin,
            continuation,
            |id| known.contains(id),
            |target| self.target_ready(target),
            |targets| self.pin_alternatives(model, targets, &admits),
        )
    }

    fn target_ready(&self, target: &Target) -> bool {
        crate::routing::custom_server(target) || self.credential_ready(&target.deployment)
    }

    /// What a pin refusal over `targets` may recommend: each provider that,
    /// pinned alone, leaves the walk a ready member admitting the request.
    /// With none, the refusal of the first ready member, by authored order
    /// then target order as the walk reports refusals, names what to change.
    fn pin_alternatives(
        &self,
        model: &str,
        targets: &[Target],
        admits: impl Fn(&Target) -> Result<(), EngineError>,
    ) -> PinAlternatives {
        let verdicts: Vec<_> = targets.iter().map(&admits).collect();
        // The walk visits a fallback member only once a root member it
        // reaches it from admitted the request, and a pin keeps only the
        // pinned provider's roots.
        let admitted_roots: BTreeSet<(&str, &str)> = targets
            .iter()
            .zip(&verdicts)
            .filter(|(target, verdict)| target.fallback_path.is_empty() && verdict.is_ok())
            .map(|(target, _)| (provider(target), target.candidate_id()))
            .collect();
        let providers: Vec<String> = targets
            .iter()
            .zip(&verdicts)
            .filter(|(target, verdict)| {
                verdict.is_ok()
                    && self.target_ready(target)
                    && (target.fallback_path.is_empty()
                        || admitted_roots.contains(&(provider(target), target.candidate_id())))
            })
            .map(|(target, _)| provider(target).to_owned())
            .collect();
        if !providers.is_empty() {
            return PinAlternatives {
                providers,
                refusal: None,
            };
        }
        let authored = self
            .model_group(model)
            .and_then(|group| group["models"].as_array());
        let rank = |target: &Target| {
            authored
                .and_then(|members| {
                    members
                        .iter()
                        .position(|member| member["modelId"] == target.group["canonicalModelId"])
                })
                .unwrap_or(usize::MAX)
        };
        let refusal = targets
            .iter()
            .zip(verdicts)
            .enumerate()
            .filter(|(_, (target, verdict))| {
                target.fallback_path.is_empty()
                    && self.target_ready(target)
                    && matches!(verdict, Err(EngineError::Router(error)) if matches!(error.as_ref(), RouterError::FidelityError(_)))
            })
            .min_by_key(|(index, (target, _))| (rank(target), *index))
            .and_then(|(_, (_, verdict))| verdict.err());
        PinAlternatives { providers, refusal }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_pin_reads_provider_ids_and_refuses_anything_else() {
        assert_eq!(
            provider_pin_from_header(" alpha ,beta-two, alpha").unwrap(),
            ["alpha", "beta-two"]
        );
        for value in [
            "",
            "alpha,",
            "Alpha",
            "alpha beta",
            "alpha--beta",
            "9alpha",
            "alpha-",
        ] {
            assert!(provider_pin_from_header(value).is_err(), "{value}");
        }
        assert_eq!(
            intersect_provider_pins(
                Some(&["alpha".into(), "beta".into()]),
                Some(&["beta".into(), "gamma".into()])
            ),
            Some(vec!["beta".to_owned()])
        );
        assert_eq!(intersect_provider_pins(None, None), None);
        assert_eq!(
            format_provider_pin(&["alpha".into(), "beta".into()]),
            "alpha, beta"
        );
    }

    #[test]
    fn provider_order_reads_provider_ids_and_refuses_anything_else() {
        assert_eq!(
            provider_order_from_header(" gamma ,\talpha, gamma").unwrap(),
            ["gamma", "alpha"]
        );
        for value in ["", "alpha,", "Alpha", "alpha beta", "\u{a0}alpha"] {
            let refused = provider_order_from_header(value).unwrap_err();
            assert!(
                matches!(&refused, EngineError::Gateway(error) if error.message.starts_with(PROVIDER_ORDER_HEADER)),
                "{value:?}: {refused:?}"
            );
        }
        // The pin keeps its wider trim; the order trims spaces and tabs only.
        assert_eq!(provider_pin_from_header("\u{a0}alpha").unwrap(), ["alpha"]);
        assert!(provider_order([" alpha"]).is_err());
        assert_eq!(
            format_provider_order(&["gamma".into(), "alpha".into()]),
            "gamma, alpha"
        );
    }

    fn target(deployment: &str, provider: &str, group: &str, fallback: bool) -> Target {
        Target {
            deployment: serde_json::json!({"deploymentId": deployment, "providerId": provider}),
            group: serde_json::json!({"groupId": group}),
            custom: None,
            fallback_path: if fallback {
                vec![("root".into(), "provider-unavailable".into())]
            } else {
                Vec::new()
            },
            ranked_effort: Default::default(),
        }
    }

    #[test]
    fn only_ordered_groups_demote_a_retiring_member_at_the_cutoff() {
        let targets = || {
            let mut first = target("a", "alpha", "root", false);
            first.deployment["deprecatedAt"] = serde_json::json!("1970-01-16");
            first.group["routingStrategy"] =
                serde_json::json!({"routingStrategyId": "routing.ordered.v1"});
            let mut fallback = target("c", "gamma", "helper", true);
            fallback.deployment["deprecatedAt"] = serde_json::json!("1970-01-15");
            vec![
                first,
                target("b", "beta", "root", false),
                fallback,
                target("d", "delta", "helper", true),
            ]
        };
        let before = order_targets(targets(), None, 86_399_999);
        assert_eq!(provider(&before[0]), "alpha");
        let after = order_targets(targets(), None, 86_400_000);
        assert_eq!(
            after.iter().map(provider).collect::<Vec<_>>(),
            ["beta", "alpha", "gamma", "delta"]
        );
    }

    #[test]
    fn order_targets_stable_sorts_within_each_group() {
        let targets = vec![
            target("alpha-1", "alpha", "root", false),
            target("beta-1", "beta", "root", false),
            target("alpha-2", "alpha", "root", false),
            target("alpha-3", "alpha", "helper", true),
            target("beta-2", "beta", "helper", true),
            target("alpha-4", "alpha", "second", false),
            target("gamma-1", "gamma", "second", false),
        ];
        let ordered = order_targets(targets, Some(&["gamma".into(), "beta".into()]), 0);
        let deployments: Vec<_> = ordered
            .iter()
            .map(|target| target.deployment["deploymentId"].as_str().unwrap())
            .collect();
        assert_eq!(
            deployments,
            [
                "beta-1", "alpha-1", "alpha-2", "beta-2", "alpha-3", "gamma-1", "alpha-4"
            ]
        );
    }
}
