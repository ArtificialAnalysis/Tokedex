//! Admission and default routing for SDK custom model declarations.
use crate::config::{CustomModel, CustomModelPrice, CustomProtocol};
use crate::engine::public_model_ids;
use crate::error::{EngineError, config};
use crate::routing::{check_provider_hosted, custom_client_dialects};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use tokedex_catalogue::Catalogue;

pub(super) struct CustomGroup {
    pub members: Vec<CustomModel>,
    pub routing: Option<HostedRouting>,
}

impl CustomGroup {
    pub fn is_hosted(&self) -> bool {
        self.members[0].provider.is_some()
    }

    pub fn dialects(&self) -> Vec<&'static str> {
        let mut seen = BTreeSet::new();
        self.members
            .iter()
            .flat_map(custom_client_dialects)
            .filter(|dialect| seen.insert(*dialect))
            .collect()
    }
}

#[derive(Clone)]
pub(super) struct HostedRouting {
    pub maximum_attempts: usize,
    pub fallback_classes: Vec<Value>,
}

type CustomGroups = BTreeMap<String, CustomGroup>;
type Rates = (u64, u64);

pub(super) fn admit(
    catalogue: &Catalogue,
    models: Vec<CustomModel>,
    mut prices: BTreeMap<(String, String), CustomModelPrice>,
) -> Result<(CustomGroups, Vec<String>), EngineError> {
    let catalogue_models: BTreeSet<_> = public_model_ids(catalogue).collect();
    let mut groups: BTreeMap<String, Vec<(CustomModel, Option<Rates>)>> = BTreeMap::new();
    let mut order = Vec::new();
    for mut model in models {
        if let Some(CustomProtocol::Messages {
            api_version,
            max_output_tokens,
        }) = &model.protocol
            && (api_version != "2023-06-01" || !(1..=1_000_000).contains(max_output_tokens))
        {
            return Err(config(
                "custom Messages requires the installed version and an explicit output maximum",
            ));
        }
        if model.model.trim().is_empty()
            || model.model.starts_with("aa/")
            || catalogue_models.contains(model.model.as_str())
        {
            return Err(config(
                "custom model id is empty, reserved or already served",
            ));
        }
        let members = groups.entry(model.model.clone()).or_insert_with(|| {
            order.push(model.model.clone());
            Vec::new()
        });
        if let Some((first, _)) = members.first() {
            if model.provider.is_none()
                || first.provider.is_none()
                || members
                    .iter()
                    .any(|(member, _)| member.provider == model.provider)
            {
                return Err(config(
                    "custom model id is already served by this provider or a server URL",
                ));
            }
            if first.listed != model.listed {
                return Err(config(
                    "providers of a custom model must agree on whether it is listed",
                ));
            }
        }
        let rates = if let Some(provider) = &model.provider {
            let protocol = check_provider_hosted(catalogue, provider, &model)?;
            let rates = prices
                .remove(&(model.model.clone(), provider.clone()))
                .map(parse_rates)
                .transpose()?;
            model.protocol = Some(protocol);
            rates
        } else {
            validate_server(&model)?;
            None
        };
        members.push((model, rates));
    }
    if !prices.is_empty() {
        return Err(config(
            "a custom model price must name a provider-hosted member",
        ));
    }
    let policy = groups
        .values()
        .any(|members| members.len() > 1)
        .then(|| hosted_routing(catalogue))
        .transpose()?;
    let groups = groups
        .into_iter()
        .map(|(id, mut members)| {
            let routing = policy.as_ref().filter(|_| members.len() > 1).map(
                |(routing, (input_weight, output_weight))| {
                    let blend = |rates: Option<Rates>| {
                        rates.map(|(input, output)| input_weight * input + output_weight * output)
                    };
                    members.sort_by(|(left, left_rates), (right, right_rates)| {
                        let left_blend = blend(*left_rates);
                        let right_blend = blend(*right_rates);
                        (left_blend.is_none(), left_blend, &left.provider).cmp(&(
                            right_blend.is_none(),
                            right_blend,
                            &right.provider,
                        ))
                    });
                    routing.clone()
                },
            );
            let members = members.into_iter().map(|(member, _)| member).collect();
            (id, CustomGroup { members, routing })
        })
        .collect();
    Ok((groups, order))
}

fn validate_server(model: &CustomModel) -> Result<(), EngineError> {
    if !model.inputs.is_empty() {
        return Err(config(
            "only a provider-hosted custom model declares inputs",
        ));
    }
    if model.native_protocol().hosted_only() {
        return Err(config("this native protocol requires a reviewed provider"));
    }
    let url = reqwest::Url::parse(&model.base_url)
        .map_err(|_| config("custom model base URL is invalid"))?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(config(
            "custom model base URL must be an HTTP origin without credentials",
        ));
    }
    Ok(())
}

fn hosted_routing(catalogue: &Catalogue) -> Result<(HostedRouting, Rates), EngineError> {
    let strategies = &catalogue.registries()["modelGroupStrategy"]["strategies"];
    let find = |id| {
        strategies
            .as_array()
            .into_iter()
            .flatten()
            .find(|strategy| strategy["id"] == id)
    };
    let invalid = || config("installed custom model group routing policy is unavailable");
    let ordered = find("model-group.ordered.v1").ok_or_else(invalid)?;
    let maximum_attempts = ordered["maximumNativeAttempts"]
        .as_u64()
        .and_then(|value| usize::try_from(value).ok())
        .filter(|attempts| *attempts > 0)
        .ok_or_else(invalid)?;
    let fallback_classes = ordered["fallbackEligibleFailureClasses"]
        .as_array()
        .cloned()
        .ok_or_else(invalid)?;
    let cost = find("model-group.cost.v1").ok_or_else(invalid)?;
    let blend = &cost["facts"]["price"]["priceBlend"];
    let weight = |key: &str| {
        blend[key]
            .as_u64()
            .filter(|value| (1..=100).contains(value))
            .ok_or_else(invalid)
    };
    Ok((
        HostedRouting {
            maximum_attempts,
            fallback_classes,
        },
        (weight("inputWeight")?, weight("outputWeight")?),
    ))
}

fn parse_rates(price: CustomModelPrice) -> Result<Rates, EngineError> {
    match price {
        CustomModelPrice::Free => Ok((0, 0)),
        CustomModelPrice::Tokens { input, output } => {
            let invalid = || {
                config(
                    "custom model prices must be non-negative decimals with up to seven whole digits and six decimal places",
                )
            };
            let rates = (
                token_rate(&input).ok_or_else(invalid)?,
                token_rate(&output).ok_or_else(invalid)?,
            );
            if rates == (0, 0) {
                return Err(config("zero input and output rates require explicit free"));
            }
            Ok(rates)
        }
    }
}

/// USD per million tokens as exact pico-USD per token, as in the gateway.
fn token_rate(value: &str) -> Option<u64> {
    let (whole, fraction) = value.split_once('.').unwrap_or((value, ""));
    if !(1..=7).contains(&whole.len())
        || (whole.len() > 1 && whole.starts_with('0'))
        || !whole.bytes().all(|digit| digit.is_ascii_digit())
        || (value.contains('.') && !(1..=6).contains(&fraction.len()))
        || !fraction.bytes().all(|digit| digit.is_ascii_digit())
    {
        return None;
    }
    let whole = whole.parse::<u64>().ok()?;
    let fraction_value = if fraction.is_empty() {
        0
    } else {
        fraction.parse::<u64>().ok()?
    };
    Some(whole * 1_000_000 + fraction_value * 10_u64.pow(6 - fraction.len() as u32))
}
