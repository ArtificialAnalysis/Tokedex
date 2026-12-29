//! Evaluation of the sealed strategy tree against independently sealed metadata.
use crate::catalogue::member_slice;
use crate::error::{EngineError, GatewayError, GatewayErrorKind, config};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use tokedex_catalogue::Catalogue;

fn referenced(
    predicate: &Value,
    fields: &mut BTreeSet<String>,
    depth: usize,
) -> Result<(), EngineError> {
    if depth > 8 {
        return Err(config("strategy predicate exceeds depth bound"));
    }
    let object = predicate
        .as_object()
        .filter(|o| o.len() == 1)
        .ok_or_else(|| config("strategy node requires one key"))?;
    let (key, value) = object.iter().next().expect("one key");
    if key == "and" {
        for child in value
            .as_array()
            .filter(|children| !children.is_empty() && children.len() <= 16)
            .ok_or_else(|| config("invalid strategy conjunction"))?
        {
            referenced(child, fields, depth + 1)?;
        }
    } else if key == "provider" {
        if value.as_object().is_none_or(|object| object.len() != 1)
            || value["in"]
                .as_array()
                .is_none_or(|ids| ids.iter().any(|id| id.as_str().is_none_or(str::is_empty)))
        {
            return Err(config("invalid strategy provider selection"));
        }
    } else if matches!(
        key.as_str(),
        "price" | "intelligence" | "cost-per-task" | "time-per-task"
    ) {
        fields.insert(key.clone());
        let threshold = value
            .as_object()
            .filter(|o| o.len() == 1)
            .ok_or_else(|| config("invalid strategy threshold"))?;
        let (operator, number) = threshold.iter().next().expect("threshold");
        if !matches!(operator.as_str(), ">=" | "<=" | ">" | "<") || !number.is_number() {
            return Err(config("unsupported strategy threshold"));
        }
    } else {
        return Err(config("unsupported strategy filter fact"));
    }
    Ok(())
}

fn matches(predicate: &Value, facts: &BTreeMap<String, f64>) -> bool {
    if let Some(children) = predicate["and"].as_array() {
        return children.iter().all(|child| matches(child, facts));
    }
    let Some((field, threshold)) = predicate
        .as_object()
        .and_then(|object| object.iter().next())
    else {
        return false;
    };
    if field == "provider" {
        // Provider predicates have already narrowed the deployment inventory.
        return true;
    }
    let Some(actual) = facts.get(field) else {
        return false;
    };
    let Some((comparison, expected)) = threshold
        .as_object()
        .and_then(|object| object.iter().next())
    else {
        return false;
    };
    let Some(expected) = expected.as_f64() else {
        return false;
    };
    match comparison.as_str() {
        ">=" => actual >= &expected,
        "<=" => actual <= &expected,
        ">" => actual > &expected,
        "<" => actual < &expected,
        _ => false,
    }
}

/// Evaluate token prices with the compiler's binary64 operations in the same order.
fn blended_price(input: f64, output: f64, input_weight: f64, output_weight: f64) -> f64 {
    (input * input_weight + output * output_weight) / (input_weight + output_weight)
}

fn facts(
    catalogue: &Catalogue,
    model_group: &Value,
    group: &Value,
    basis: &Basis,
    pipeline: &Pipeline,
    ready: Option<&dyn Fn(&Value) -> bool>,
) -> (BTreeMap<String, f64>, RankedEffort) {
    let mut facts = BTreeMap::new();
    let strategy = &model_group["modelGroupStrategy"];
    let member = model_group["models"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|member| member["modelId"] == group["canonicalModelId"]);
    if strategy["facts"]["price"]["source"] == "token-blend"
        && let Some(member) = member
    {
        // A price describes the member's whole authored endpoint inventory, across dialects.
        let layers = crate::routing::provider_layers(model_group, &member["modelId"]);
        let prices: Option<Vec<_>> = member["deploymentGroups"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|reference| catalogue.deployment_group(reference["groupId"].as_str()?))
            .flat_map(|group| group["deploymentIds"].as_array().into_iter().flatten())
            .filter_map(|id| catalogue.deployment(id.as_str()?))
            .filter(|d| crate::routing::provider_allowed(&layers, d))
            .map(|deployment| {
                let endpoint = catalogue.runtime()["modelMetadata"]["endpoints"]
                    .as_array()?
                    .iter()
                    .find(|endpoint| endpoint["endpointId"] == deployment["endpointId"])?;
                Some((
                    endpoint["prices"]["input"].as_str()?,
                    endpoint["prices"]["output"].as_str()?,
                ))
            })
            .collect();
        if let Some(prices) = prices
            .filter(|prices| !prices.is_empty() && prices.iter().all(|price| price == &prices[0]))
        {
            let (input, output) = prices[0];
            let blend = &strategy["facts"]["price"]["priceBlend"];
            if let (Some(input), Some(output), Some(i), Some(o)) = (
                input.parse::<f64>().ok(),
                output.parse::<f64>().ok(),
                blend["inputWeight"].as_f64(),
                blend["outputWeight"].as_f64(),
            ) && i > 0.0
                && o > 0.0
            {
                // Match the gateway's binary64 arithmetic, including threshold rounding.
                let price = blended_price(input, output, i, o);
                if price.is_finite() {
                    facts.insert("price".into(), price);
                }
            }
        }
    }
    if let Some(member) = member {
        let metadata = &catalogue.runtime()["modelMetadata"];
        let variants = metadata["models"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|model| model["modelId"] == member["modelId"])
            .and_then(|model| model["variants"].as_array());
        let variants = variants.map(Vec::as_slice).unwrap_or(&[]);
        let publishes = |fact: &str| {
            strategy["facts"][fact]["metric"].is_string()
                && strategy["facts"][fact]["metric"] == metadata["qualityMetric"]
        };
        if let Some(variant) = member
            .get("rankingVariantId")
            .and_then(|id| variants.iter().find(|v| &v["variantId"] == id))
        {
            let measured = measured_slot(variant);
            let tasks = Slot {
                value: None,
                ..measured
            };
            facts = at_slot(&facts, &tasks, publishes);
        }
        // A strategy that reads any measured fact ranks unpinned members per effort.
        if !METRIC_FACTS.iter().any(|fact| publishes(fact)) {
            return (facts, RankedEffort::default());
        }
        let at = |slot: &Slot| at_slot(&facts, slot, publishes);
        let first = |slots: &[Slot]| pipeline.first(&slots.iter().map(at).collect::<Vec<_>>());
        let task_ranked = ["cost-per-task", "time-per-task"]
            .iter()
            .any(|fact| !strategy["facts"][fact].is_null());
        let placement = placement(
            member,
            variants,
            model_group["strategySource"] == "reviewed",
            &accepted_efforts(catalogue, group, ready),
            basis,
            task_ranked.then_some(&first as FirstSlot),
        );
        return (at(&placement.slot), placement.effort);
    }
    (facts, RankedEffort::default())
}

/// A member's facts placed at one measured slot: its score and the task
/// metrics the strategy reads, all measured at that slot's variant.
fn at_slot(
    base: &BTreeMap<String, f64>,
    slot: &Slot,
    publishes: impl Fn(&str) -> bool,
) -> BTreeMap<String, f64> {
    let mut facts = base.clone();
    for (fact, value) in [
        ("intelligence", slot.value),
        ("cost-per-task", slot.cost),
        ("time-per-task", slot.time),
    ] {
        if publishes(fact)
            && let Some(value) = value
        {
            facts.insert(fact.into(), value);
        }
    }
    facts
}

const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

#[derive(Clone, Debug, Default)]
pub(super) struct RankedEffort {
    pub send: Option<&'static str>,
    pub note: bool,
}

pub(super) struct RankedGroup {
    pub group: Value,
    pub effort: RankedEffort,
}

#[derive(Clone)]
enum Basis {
    Best,
    Effort(Option<String>),
    Disabled,
    Default,
    NativeDefault(String),
}

/// What one variant measured: its Intelligence Index and its task metrics.
#[derive(Clone, Copy, Debug, Default)]
struct Slot {
    value: Option<f64>,
    cost: Option<f64>,
    time: Option<f64>,
}

fn measured_slot(variant: &Value) -> Slot {
    let finite = |value: Option<f64>| value.filter(|number| number.is_finite());
    Slot {
        value: measured(&variant["intelligenceIndex"]),
        cost: finite(
            variant["costPerTask"]["usd"]
                .as_str()
                .and_then(|usd| usd.parse::<f64>().ok()),
        ),
        time: finite(variant["timePerTask"]["seconds"].as_f64()),
    }
}

#[derive(Default)]
struct Placement {
    slot: Slot,
    effort: RankedEffort,
}

/// Only a single measured variant can supply one reasoning slot. Ambiguous,
/// missing, or estimated scores never quietly select a different variant.
fn slot(variants: &[Value], predicate: impl Fn(&Value) -> bool) -> Option<Slot> {
    let selected: Vec<_> = variants.iter().filter(|entry| predicate(entry)).collect();
    (!selected.is_empty()).then(|| match selected[..] {
        [variant] => measured_slot(variant),
        _ => Slot::default(),
    })
}

/// Names the slot a strategy ranks first among one member's own slots.
type FirstSlot<'a> = &'a dyn Fn(&[Slot]) -> Option<usize>;

/// `first`, given only for a strategy that ranks by a task metric, names the
/// slot that strategy ranks first among one member's own slots.
fn placement(
    member: &Value,
    variants: &[Value],
    reviewed: bool,
    accepted: &[String],
    basis: &Basis,
    first: Option<FirstSlot>,
) -> Placement {
    if let Some(id) = member.get("rankingVariantId") {
        // A pinned member's task metrics are read at its variant before placement.
        return Placement {
            slot: Slot {
                value: variants
                    .iter()
                    .find(|entry| entry["variantId"] == *id)
                    .and_then(|entry| measured(&entry["intelligenceIndex"])),
                ..Default::default()
            },
            ..Default::default()
        };
    }
    if !reviewed {
        return Placement::default();
    }
    let labelled: Vec<_> = EFFORTS
        .into_iter()
        .filter_map(|effort| {
            slot(variants, |entry| {
                entry["reasoning"] == true && entry["effort"] == effort
            })
            .map(|value| (effort, value))
        })
        .collect();
    let single = labelled
        .is_empty()
        .then(|| {
            slot(variants, |entry| {
                entry["reasoning"] == true && entry["effort"].is_null()
            })
        })
        .flatten();
    let disabled = slot(variants, |entry| entry["reasoning"] == false).unwrap_or_default();
    let plain = |slot| Placement {
        slot,
        ..Default::default()
    };
    let noted = |slot| Placement {
        slot,
        effort: RankedEffort {
            send: None,
            note: true,
        },
    };
    if labelled.is_empty() && single.is_none() {
        return plain(disabled);
    }
    match basis {
        Basis::Disabled => plain(disabled),
        Basis::Default => noted(single.unwrap_or_default()),
        Basis::NativeDefault(effort) => noted(
            single
                .or_else(|| {
                    labelled
                        .iter()
                        .find(|(name, _)| *name == effort)
                        .map(|(_, slot)| *slot)
                })
                .unwrap_or_default(),
        ),
        Basis::Effort(requested) => {
            if let Some(single) = single {
                return if accepted.is_empty() {
                    noted(single)
                } else {
                    plain(Slot::default())
                };
            }
            plain(
                labelled
                    .into_iter()
                    .find(|(effort, _)| {
                        requested.as_deref() == Some(*effort)
                            && accepted.iter().any(|value| value == effort)
                    })
                    .map(|(_, slot)| slot)
                    .unwrap_or_default(),
            )
        }
        Basis::Best => {
            if let Some(single) = single {
                return noted(single);
            }
            let accepted: Vec<_> = labelled
                .into_iter()
                .filter(|(effort, _)| accepted.iter().any(|value| value == effort))
                .collect();
            // Scores decide, never the effort's level; a tie keeps the lower effort.
            let mut top: Option<(&'static str, Slot, f64)> = None;
            for &(effort, slot) in &accepted {
                if let Some(value) = slot.value
                    && top.is_none_or(|(_, _, previous)| value > previous)
                {
                    top = Some((effort, slot, value));
                }
            }
            let top = top.map(|(effort, slot, _)| (effort, slot));
            // A task-metric strategy chooses the effort as it ranks members, so a threshold
            // then a cost sort takes the cheapest effort that meets the threshold. One that
            // ranks none of them leaves the highest-scoring effort to name the exclusion.
            let chosen = match first {
                None => top,
                Some(first) => first(&accepted.iter().map(|(_, slot)| *slot).collect::<Vec<_>>())
                    .map(|index| accepted[index]),
            };
            if let Some((effort, slot)) = chosen {
                return Placement {
                    slot,
                    effort: RankedEffort {
                        send: Some(effort),
                        note: false,
                    },
                };
            }
            plain(
                top.or(accepted.first().copied())
                    .map(|(_, slot)| slot)
                    .unwrap_or_default(),
            )
        }
    }
}

/// A measured effort needs one eligible deployment within the Group's operation ceiling.
fn accepted_efforts(
    catalogue: &Catalogue,
    group: &Value,
    ready: Option<&dyn Fn(&Value) -> bool>,
) -> Vec<String> {
    let ids = group["deploymentIds"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    if let Some(ready) = ready {
        let selected: Vec<_> = ids
            .iter()
            .filter(|id| {
                id.as_str()
                    .and_then(|id| catalogue.deployment(id))
                    .is_some_and(ready)
            })
            .cloned()
            .collect();
        if !selected.is_empty() {
            return group_efforts(catalogue, group, &selected);
        }
    }
    group_efforts(catalogue, group, ids)
}

fn group_efforts(catalogue: &Catalogue, group: &Value, ids: &[Value]) -> Vec<String> {
    let mut efforts = Vec::new();
    for slice in group["operations"].as_array().into_iter().flatten() {
        let members: Vec<_> = ids
            .iter()
            .filter(|id| {
                id.as_str()
                    .and_then(|id| catalogue.deployment(id))
                    .and_then(|deployment| member_slice(group, deployment).ok())
                    .is_some_and(|own| own["providerDialectId"] == slice["providerDialectId"])
            })
            .cloned()
            .collect();
        for effort in deployment_efforts(catalogue, slice, &members) {
            if !efforts.contains(&effort) {
                efforts.push(effort);
            }
        }
    }
    efforts
}

fn serves_messages(group: &Value) -> bool {
    group["operations"].as_array().is_some_and(|slices| {
        slices
            .iter()
            .any(|slice| slice["providerDialectId"] == "anthropic.messages")
    })
}

fn deployment_efforts(catalogue: &Catalogue, slice: &Value, ids: &[Value]) -> Vec<String> {
    let values = |operation: &Value| {
        let bindings = operation["effectiveBehaviorBindings"]
            .as_array()
            .map_or(&[][..], Vec::as_slice);
        crate::reasoning_admission::effort_domain(catalogue, bindings)
    };
    let mut ceiling = values(slice);
    let mut supported = BTreeSet::new();
    for id in ids.iter().filter_map(Value::as_str) {
        let member = catalogue
            .deployment(id)
            .and_then(|deployment| deployment["operations"].as_array())
            .and_then(|operations| {
                operations
                    .iter()
                    .find(|operation| operation["operationId"] == slice["operationId"])
            })
            .map(values)
            .unwrap_or_default();
        if !ceiling.is_empty()
            && !member.is_empty()
            && catalogue
                .deployment(id)
                .is_some_and(crate::reasoning_admission::accepts_disabled_thinking)
        {
            if !ceiling.contains(&"none") {
                ceiling.insert(0, "none");
            }
            supported.insert("none");
        }
        supported.extend(member);
    }
    ceiling
        .into_iter()
        .filter(|value| supported.contains(value))
        .map(str::to_owned)
        .collect()
}

const METRIC_FACTS: [&str; 3] = ["intelligence", "cost-per-task", "time-per-task"];

fn effort_aware(model_group: &Value) -> bool {
    model_group["strategySource"] == "reviewed"
        && METRIC_FACTS
            .iter()
            .any(|fact| model_group["modelGroupStrategy"]["facts"][fact]["metric"].is_string())
        && model_group["models"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|member| member.get("rankingVariantId").is_none())
}

fn basis(request: Option<&Value>) -> Basis {
    let Some(request) = request else {
        return Basis::Best;
    };
    match request
        .pointer("/reasoning/effort")
        .filter(|value| !value.is_null())
    {
        Some(value) if value == "none" => Basis::Disabled,
        Some(value) => Basis::Effort(value.as_str().map(str::to_owned)),
        None if request
            .pointer("/reasoning/mode")
            .is_some_and(|value| !value.is_null())
            || request
                .pointer("/reasoning/budgetTokens")
                .is_some_and(|value| !value.is_null())
            || request
                .pointer("/providerOptions/anthropic/outputConfig/effort")
                .is_some() =>
        {
            Basis::Default
        }
        None => Basis::Best,
    }
}

pub(super) fn omits_reasoning_control(request: &Value) -> bool {
    matches!(basis(Some(request)), Basis::Best)
}

/// A published, non-estimated Intelligence Index value.
fn measured(index: &Value) -> Option<f64> {
    if index["estimated"] != false {
        return None;
    }
    index["value"].as_f64()
}

/// A parsed strategy pipeline: the facts it reads, its filters, then its sort.
#[derive(Default)]
struct Pipeline<'a> {
    fields: BTreeSet<String>,
    filters: Vec<&'a Value>,
    sort: Vec<(String, bool)>,
}

impl<'a> Pipeline<'a> {
    fn parse(strategy: &'a Value) -> Result<Self, EngineError> {
        if strategy["language"] != "strategy-tree.v1" {
            return Err(config("unsupported strategy language"));
        }
        let pipeline = strategy["strategy"]["pipeline"]
            .as_array()
            .filter(|steps| steps.len() <= 8)
            .ok_or_else(|| config("invalid strategy pipeline"))?;
        let mut fields = BTreeSet::new();
        let mut sort = Vec::new();
        let mut filters = Vec::new();
        for stage in pipeline {
            let stage = stage
                .as_object()
                .filter(|stage| stage.len() == 1)
                .ok_or_else(|| config("strategy stage requires one operator"))?;
            if let Some(filter) = stage.get("filter") {
                if !sort.is_empty() {
                    return Err(config("strategy filters must precede sort"));
                }
                referenced(filter, &mut fields, 0)?;
                filters.push(filter);
            } else if let Some(keys) = stage.get("sort").and_then(Value::as_array) {
                if !sort.is_empty() || keys.is_empty() || keys.len() > 4 {
                    return Err(config("invalid strategy sort"));
                }
                for key in keys {
                    let object = key
                        .as_object()
                        .filter(|key| key.len() == 1)
                        .ok_or_else(|| config("sort key requires one fact"))?;
                    let (field, direction) = object.iter().next().expect("sort fact");
                    if !matches!(
                        field.as_str(),
                        "price" | "intelligence" | "cost-per-task" | "time-per-task"
                    ) || !matches!(direction.as_str(), Some("asc" | "desc"))
                    {
                        return Err(config("unsupported strategy sort key"));
                    }
                    fields.insert(field.clone());
                    sort.push((field.clone(), direction == "desc"));
                }
            } else {
                return Err(config("unsupported strategy operator"));
            }
        }
        Ok(Self {
            fields,
            filters,
            sort,
        })
    }

    /// Filter, then stably sort, entries by their facts.
    fn evaluate<T>(
        &self,
        entries: Vec<(T, BTreeMap<String, f64>)>,
    ) -> Vec<(T, BTreeMap<String, f64>)> {
        let mut ranked: Vec<_> = entries
            .into_iter()
            .filter(|(_, facts)| {
                self.fields.iter().all(|field| facts.contains_key(field))
                    && self.filters.iter().all(|filter| matches(filter, facts))
            })
            .collect();
        ranked.sort_by(|(_, af), (_, bf)| {
            for (field, descending) in &self.sort {
                let order = af[field]
                    .partial_cmp(&bf[field])
                    .expect("finite strategy facts");
                let order = if *descending { order.reverse() } else { order };
                if !order.is_eq() {
                    return order;
                }
            }
            std::cmp::Ordering::Equal
        });
        ranked
    }

    /// The index of the entry this pipeline ranks first, as if each were a member.
    fn first(&self, entries: &[BTreeMap<String, f64>]) -> Option<usize> {
        let entries = entries.iter().cloned().enumerate().collect();
        self.evaluate(entries).first().map(|(index, _)| *index)
    }
}

fn rank_at(
    catalogue: &Catalogue,
    model_group: &Value,
    groups: &[Value],
    ready: Option<&dyn Fn(&Value) -> bool>,
    basis_of: &impl Fn(&Value) -> Basis,
) -> Result<Vec<RankedGroup>, EngineError> {
    let pipeline = Pipeline::parse(&model_group["modelGroupStrategy"])?;
    let entries = groups
        .iter()
        .map(|group| {
            let (facts, effort) = facts(
                catalogue,
                model_group,
                group,
                &basis_of(group),
                &pipeline,
                ready,
            );
            ((group, effort), facts)
        })
        .collect();
    Ok(pipeline
        .evaluate(entries)
        .into_iter()
        .map(|((group, effort), _)| RankedGroup {
            group: group.clone(),
            effort,
        })
        .collect())
}

/// When the normal ranking has no ready member, try the off slot only if no
/// other measured slot qualifies and the ready deployment accepts the switch.
fn only_ready_off(
    catalogue: &Catalogue,
    model_group: &Value,
    groups: &[Value],
    ranked: &[RankedGroup],
    ready: &dyn Fn(&Value) -> bool,
    native_default: Option<&str>,
) -> Result<Vec<RankedGroup>, EngineError> {
    let ready_id = |id: &Value| {
        id.as_str()
            .and_then(|id| catalogue.deployment(id))
            .is_some_and(ready)
    };
    if ranked.iter().any(|entry| {
        entry.group["deploymentIds"]
            .as_array()
            .is_some_and(|ids| ids.iter().any(ready_id))
    }) {
        return Ok(vec![]);
    }
    let candidates: Vec<_> = groups
        .iter()
        .filter(|group| {
            group["deploymentIds"]
                .as_array()
                .is_some_and(|ids| ids.iter().any(ready_id))
        })
        .cloned()
        .collect();
    let mut off = rank_at(catalogue, model_group, &candidates, Some(ready), &|_| {
        Basis::Disabled
    })?;
    off.retain_mut(|entry| {
        if native_default.is_some() && serves_messages(&entry.group) {
            return false;
        }
        let ids: Vec<_> = entry.group["deploymentIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|id| {
                ready_id(id)
                    && group_efforts(catalogue, &entry.group, std::slice::from_ref(*id))
                        .iter()
                        .any(|effort| effort == "none")
            })
            .cloned()
            .collect();
        if ids.is_empty() {
            return false;
        }
        entry.group["deploymentIds"] = Value::Array(ids);
        entry.effort = RankedEffort {
            send: Some("none"),
            note: false,
        };
        true
    });
    if !off.is_empty() {
        for effort in [None].into_iter().chain(EFFORTS.map(Some)) {
            if !rank_at(catalogue, model_group, &candidates, Some(ready), &|_| {
                Basis::Effort(effort.map(str::to_owned))
            })?
            .is_empty()
            {
                return Ok(vec![]);
            }
        }
    }
    Ok(off)
}

#[derive(Clone, Copy, Default)]
struct RankingAdmission {
    dropped_budget: bool,
    dropped_effort: bool,
    effort_refused: bool,
}

pub(super) fn rank(
    catalogue: &Catalogue,
    model_group: &Value,
    groups: Vec<Value>,
    request: Option<&Value>,
    context: (Option<Option<&str>>, Option<&str>),
    ready: Option<&dyn Fn(&Value) -> bool>,
    prepare: impl Fn(&Value, &Value) -> Result<Value, EngineError>,
) -> Result<Vec<RankedGroup>, EngineError> {
    // `Some` marks a continuation, carrying its pinned deployment once known.
    let (continued, native_default) = context;
    let pinned = continued.is_some();
    let aware = effort_aware(model_group);
    let requested_basis = basis(request);
    // The first ranking needs to know about dropped budgets. A dropped
    // effort matters only if every member in the requested slot refuses the
    // effort itself. Defer those pure admission checks until then.
    let mut checked = BTreeMap::new();
    let mut check = |group: &Value| {
        *checked
            .entry(group["groupId"].as_str().unwrap_or("").to_owned())
            .or_insert_with(|| {
                let Some(request) = request.filter(|_| aware) else {
                    return RankingAdmission::default();
                };
                match prepare(group, request) {
                    Ok(prepared) if prepared["fidelity"] == "best_effort" => RankingAdmission {
                        dropped_budget: !request["reasoning"]["budgetTokens"].is_null()
                            && prepared["reasoning"]["budgetTokens"].is_null(),
                        dropped_effort: !request["reasoning"]["effort"].is_null()
                            && request["reasoning"]["effort"] != "none"
                            && prepared["reasoning"]["effort"].is_null(),
                        effort_refused: false,
                    },
                    Err(error) => RankingAdmission {
                        effort_refused: crate::reasoning_admission::effort_slot_refusal(&error),
                        ..Default::default()
                    },
                    _ => RankingAdmission::default(),
                }
            })
    };
    let mut dropped_budget = BTreeSet::new();
    if matches!(requested_basis, Basis::Default)
        && request.is_some_and(|r| !r["reasoning"]["budgetTokens"].is_null())
    {
        for group in &groups {
            if check(group).dropped_budget {
                dropped_budget.insert(group["groupId"].as_str().unwrap_or(""));
            }
        }
    }
    let basis_of = |group: &Value| {
        if let Some(effort) = native_default
            && !matches!(requested_basis, Basis::Effort(_) | Basis::Disabled)
            && serves_messages(group)
        {
            return Basis::NativeDefault(effort.into());
        }
        if matches!(requested_basis, Basis::Default)
            && dropped_budget.contains(group["groupId"].as_str().unwrap_or(""))
        {
            Basis::Best
        } else {
            requested_basis.clone()
        }
    };
    let mut ranked = rank_at(catalogue, model_group, &groups, ready, &basis_of)?;
    if aware
        && matches!(requested_basis, Basis::Best)
        && let Some(request) = request
        && request["reasoning"]["summary"].is_null()
        && let Some(ready) = ready
    {
        let off = only_ready_off(
            catalogue,
            model_group,
            &groups,
            &ranked,
            ready,
            native_default,
        )?;
        if !off.is_empty() {
            ranked = off;
        }
    }
    // A stated effort is only dropped and re-ranked after every member in that
    // slot refused the effort itself. Other admission errors retain precedence.
    let slot_servable = !matches!(requested_basis, Basis::Effort(_) | Basis::Disabled)
        || ranked
            .iter()
            .any(|entry| !check(&entry.group).effort_refused);
    let mut dropped_effort = BTreeSet::new();
    if !slot_servable && matches!(requested_basis, Basis::Effort(_)) {
        for group in &groups {
            if check(group).dropped_effort {
                dropped_effort.insert(group["groupId"].as_str().unwrap_or(""));
            }
        }
    }
    if !slot_servable && !dropped_effort.is_empty() {
        ranked = rank_at(catalogue, model_group, &groups, ready, &|group| {
            if dropped_effort.contains(group["groupId"].as_str().unwrap_or("")) {
                Basis::Best
            } else {
                basis_of(group)
            }
        })?;
    }
    // A continuation stays on its pinned member even outside the request's
    // slot unless the strategy filters it out or the caller requires an off score.
    if aware
        && request.is_some()
        && let Some(Some(deployment)) = continued
        && (matches!(requested_basis, Basis::Disabled)
            || model_group["modelGroupStrategy"]["strategy"]["pipeline"]
                .as_array()
                .is_some_and(|pipeline| pipeline.iter().any(|step| step.get("filter").is_some())))
        && let Some(member) = groups.iter().find(|group| {
            group["deploymentIds"]
                .as_array()
                .is_some_and(|ids| ids.iter().any(|id| id == deployment))
        })
        && !ranked
            .iter()
            .any(|entry| entry.group["groupId"] == member["groupId"])
    {
        let why = format!(
            "the continued member {} fails the strategy filter there",
            member["canonicalModelId"].as_str().unwrap_or("")
        );
        return refusal(catalogue, model_group, groups, ready, Some(&why));
    }
    if aware
        && !slot_servable
        && dropped_effort.is_empty()
        && !pinned
        && matches!(requested_basis, Basis::Effort(_) | Basis::Disabled)
    {
        return refusal(catalogue, model_group, groups, ready, None);
    }
    // Discovery and continuation lookup include members qualified at any slot;
    // a member admitted only with reasoning off must actually accept `none`.
    if request.is_none() && aware {
        for effort in ["none"].into_iter().chain(EFFORTS) {
            let basis = if effort == "none" {
                Basis::Disabled
            } else {
                Basis::Effort(Some(effort.into()))
            };
            for entry in rank_at(catalogue, model_group, &groups, ready, &|_| basis.clone())? {
                if (effort != "none"
                    || accepted_efforts(catalogue, &entry.group, ready)
                        .iter()
                        .any(|value| value == "none"))
                    && !ranked
                        .iter()
                        .any(|present| present.group["groupId"] == entry.group["groupId"])
                {
                    ranked.push(entry);
                }
            }
        }
    }
    if pinned {
        for group in &groups {
            if !ranked
                .iter()
                .any(|entry| entry.group["groupId"] == group["groupId"])
            {
                ranked.push(RankedGroup {
                    group: group.clone(),
                    effort: Default::default(),
                });
            }
        }
    }
    if !ranked.is_empty() {
        return Ok(ranked);
    }
    if !aware || request.is_none() {
        return Err(crate::error::gateway(
            GatewayErrorKind::NotFound,
            &format!(
                "ModelGroup {} has no qualifying member",
                model_group["modelGroupId"].as_str().unwrap_or("")
            ),
        ));
    }
    refusal(catalogue, model_group, groups, ready, None)
}

fn refusal(
    catalogue: &Catalogue,
    model_group: &Value,
    groups: Vec<Value>,
    ready: Option<&dyn Fn(&Value) -> bool>,
    why: Option<&str>,
) -> Result<Vec<RankedGroup>, EngineError> {
    let mut offered = Vec::new();
    let mut qualified = false;
    for effort in ["none"].into_iter().chain(EFFORTS) {
        let basis = if effort == "none" {
            Basis::Disabled
        } else {
            Basis::Effort(Some(effort.into()))
        };
        let ranking = rank_at(catalogue, model_group, &groups, ready, &|_| basis.clone())?;
        qualified |= !ranking.is_empty();
        if ranking.iter().any(|entry| {
            if effort == "none" {
                return accepted_efforts(catalogue, &entry.group, ready)
                    .iter()
                    .any(|value| value == effort);
            }
            if model_group["models"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|member| member["modelId"] == entry.group["canonicalModelId"])
                .is_some_and(|member| member.get("rankingVariantId").is_some())
            {
                return false;
            }
            catalogue.runtime()["modelMetadata"]["models"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|model| model["modelId"] == entry.group["canonicalModelId"])
                .and_then(|model| model["variants"].as_array())
                .into_iter()
                .flatten()
                .any(|variant| {
                    variant["reasoning"] == true
                        && EFFORTS.iter().any(|effort| variant["effort"] == *effort)
                })
        }) {
            offered.push(effort);
        }
    }
    for basis in [Basis::Best, Basis::Default] {
        if qualified {
            break;
        }
        qualified =
            !rank_at(catalogue, model_group, &groups, ready, &|_| basis.clone())?.is_empty();
    }
    if !qualified {
        return Err(crate::error::gateway(
            GatewayErrorKind::NotFound,
            &format!(
                "ModelGroup {} has no qualifying member",
                model_group["modelGroupId"].as_str().unwrap_or("")
            ),
        ));
    }
    Err(GatewayError {
        kind: GatewayErrorKind::UnsupportedRequest,
        code: Some("reasoning-effort-value-unadmitted".into()),
        message: format!(
            "ModelGroup ranks no member for the request's reasoning{}; offered efforts: {}",
            why.map(|why| format!(": {why}")).unwrap_or_default(),
            offered.join(", ")
        ),
    }
    .into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn task_metrics_preserve_pinned_values_direction_ties_and_missing_public_routes() {
        use crate::{CallOptions, CompiledEngine, EngineOptions};
        use async_trait::async_trait;
        use std::sync::{Arc, Mutex};
        use tokedex_core::{
            errors::RouterError,
            ir::CanonicalResponseRequest,
            provider::RequestContext,
            transport::{HttpRequest, HttpResponse, HttpTransport},
        };
        #[derive(Default)]
        struct Replay(Mutex<Vec<String>>);
        #[async_trait]
        impl HttpTransport for Replay {
            async fn send(
                &self,
                request: HttpRequest,
                _: RequestContext,
            ) -> Result<HttpResponse, RouterError> {
                self.0.lock().unwrap().push(request.model);
                Ok(HttpResponse::bytes(200, json!({"id":"fixture-response","choices":[{"index":0,"message":{"role":"assistant","content":"ready"},"finish_reason":"stop"}]}).to_string()))
            }
        }
        fn seal(domain: &str, value: &mut Value) {
            value["revision"] = json!(tokedex_catalogue::content_digest(
                &format!("{domain}/revision"),
                &value["revisionInputs"]
            ));
            value.as_object_mut().unwrap().remove("contentDigest");
            value["contentDigest"] = json!(tokedex_catalogue::content_digest(
                &format!("{domain}/content"),
                value
            ));
        }
        for (fact, field, asc) in [
            ("cost-per-task", "costPerTask", "fixture-alpha"),
            ("time-per-task", "timePerTask", "fixture-beta"),
        ] {
            for direction in ["asc", "desc"] {
                for case in [
                    "asymmetric",
                    "tie",
                    "missing",
                    "unpinned",
                    "unknown-variant",
                    "wrong-metric",
                ] {
                    let bundled = Catalogue::bundled().unwrap();
                    let mut runtime = bundled.runtime().clone();
                    let mut compiled: Value = serde_json::from_str(include_str!(
                        "../../../../conformance/sdk-runtime/generic-authority.v1.json"
                    ))
                    .unwrap();
                    compiled["deploymentGroups"][0]["canonicalModelId"] =
                        json!("fixture-quality-alpha");
                    compiled["deploymentGroups"][1]["canonicalModelId"] =
                        json!("fixture-quality-beta");
                    compiled["modelGroups"] = json!([{
                        "modelGroupId":"fixture-ranked","publicModelId":"fixture-ranked","enabled":true,"discovery":{"listed":true},
                        "clientDialects":[{"clientDialectId":"openai.chat-completions","candidates":[{"groupId":compiled["deploymentGroups"][0]["groupId"]},{"groupId":compiled["deploymentGroups"][1]["groupId"]}]}],
                        "models":[{"modelId":"fixture-quality-alpha","rankingVariantId":"shown"},{"modelId":"fixture-quality-beta","rankingVariantId":"shown"}],
                        "modelGroupStrategy":{"language":"strategy-tree.v1","strategy":{"pipeline":[{"sort":[{fact:direction}]}]},"facts":{fact:{"metric":"fixture-metric"}}},
                        "maxRequestNativeAttempts":2,"fallbackEligibleFailureClasses":["provider-unavailable"]
                    }]);
                    compiled["modelGroupStrategies"] = json!([]);
                    // The fixture supplies routes and rankings. Its registry links and
                    // executable definitions come from the same bundle as the registries.
                    for field in [
                        "adapterRegistryDigest",
                        "behaviorContractRegistry",
                        "projectionContractRegistryDigest",
                        "routingStrategyRegistryDigest",
                        "modelGroupStrategyRegistryDigest",
                    ] {
                        compiled["revisionInputs"][field] =
                            bundled.compiled()["revisionInputs"][field].clone();
                    }
                    for field in ["behaviorContractDefinitions", "parameterDomainDefinitions"] {
                        compiled[field] = bundled.compiled()[field].clone();
                    }
                    if case == "unpinned" {
                        compiled["modelGroups"][0]["models"][0]
                            .as_object_mut()
                            .unwrap()
                            .remove("rankingVariantId");
                    } else if case == "unknown-variant" {
                        compiled["modelGroups"][0]["models"][0]["rankingVariantId"] =
                            json!("absent");
                    }
                    seal("compiled-provider-configuration.v1", &mut compiled);
                    runtime["compiled"] = compiled;
                    let projection_digest =
                        runtime["compiled"]["revisionInputs"]["selectorDigest"].clone();
                    let metadata = &mut runtime["modelMetadata"];
                    metadata["qualityMetric"] = json!(if case == "wrong-metric" {
                        "other-metric"
                    } else {
                        "fixture-metric"
                    });
                    metadata["revisionInputs"]["projectionDigest"] = projection_digest;
                    metadata["models"] = json!([
                        {"modelId":"fixture-quality-alpha","variants":[{"variantId":"shown","costPerTask":{"usd":"2"},"timePerTask":{"seconds":20}},{"variantId":"other","costPerTask":{"usd":"0.01"},"timePerTask":{"seconds":1}}]},
                        {"modelId":"fixture-quality-beta","variants":[{"variantId":"shown","costPerTask":{"usd":"9"},"timePerTask":{"seconds":3}}]}
                    ]);
                    if case == "tie" {
                        metadata["models"][1]["variants"][0][field] =
                            metadata["models"][0]["variants"][0][field].clone();
                    } else if case == "missing" {
                        metadata["models"][0]["variants"][0][field] = Value::Null;
                    }
                    seal("model-metadata.v3", metadata);
                    let mut facts = bundled.facts().clone();
                    facts["revisionInputs"]["runtimeDigest"] =
                        json!(tokedex_catalogue::content_digest(
                            "compiled-catalogue-runtime.v1",
                            &runtime
                        ));
                    seal("sdk-provider-facts.v1", &mut facts);
                    let catalogue = Catalogue::parse(runtime, facts).unwrap();
                    let replay = Arc::new(Replay::default());
                    let mut engine = CompiledEngine::new(EngineOptions {
                        transport: Some(replay.clone()),
                        credentials: Some(Arc::new(|name: &str| {
                            (!name.ends_with("_WORKLOAD_IDENTITY")).then(|| "fixture-key".into())
                        })),
                        ..Default::default()
                    })
                    .unwrap();
                    // Install coherent invented authority at the existing engine test boundary, not production metadata.
                    Arc::get_mut(&mut engine.inner).unwrap().catalogue = Arc::new(catalogue);
                    let request = CanonicalResponseRequest::from_value(
                        json!({"model":"fixture-ranked","input":"hi"}),
                    )
                    .unwrap();
                    if case == "wrong-metric" {
                        assert!(!engine.models().contains(&"fixture-ranked".into()));
                        assert!(
                            engine
                                .respond(request, CallOptions::default(), false)
                                .await
                                .is_err()
                        );
                        assert!(replay.0.lock().unwrap().is_empty());
                        continue;
                    }
                    assert!(engine.models().contains(&"fixture-ranked".into()));
                    engine
                        .respond(request, CallOptions::default(), false)
                        .await
                        .unwrap();
                    let expected = if case == "tie" {
                        "fixture-alpha"
                    } else if case != "asymmetric" {
                        "fixture-beta"
                    } else if direction == "asc" {
                        asc
                    } else if asc == "fixture-alpha" {
                        "fixture-beta"
                    } else {
                        "fixture-alpha"
                    };
                    assert_eq!(
                        *replay.0.lock().unwrap(),
                        [expected],
                        "{fact} {direction} {case}"
                    );
                }
            }
        }
    }

    #[test]
    fn shared_effort_ranking_vectors_preserve_measured_slot_selection() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../conformance/sdk-runtime/effort-ranking.v1.json"
        ))
        .unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let basis = match case["basis"]["kind"].as_str().unwrap() {
                "best" => Basis::Best,
                "effort" => Basis::Effort(case["basis"]["effort"].as_str().map(str::to_owned)),
                "disabled" => Basis::Disabled,
                "default" => Basis::Default,
                kind => panic!("unknown ranking basis {kind}"),
            };
            let accepted = case["acceptedEfforts"]
                .as_array()
                .unwrap()
                .iter()
                .map(|value| value.as_str().unwrap().to_owned())
                .collect::<Vec<_>>();
            // A case without a pipeline ranks by Intelligence Index alone. A case with one
            // reads exactly the facts it names, each measured at the same variant.
            let strategy = json!({"language":"strategy-tree.v1",
                "strategy":{"pipeline":case.get("pipeline").cloned()
                    .unwrap_or(json!([{"sort":[{"intelligence":"desc"}]}]))}});
            let named = strategy["strategy"]["pipeline"].to_string();
            let publishes = |fact: &str| named.contains(&format!("\"{fact}\""));
            let costed = publishes("cost-per-task") || publishes("time-per-task");
            let pipeline = Pipeline::parse(&strategy).unwrap();
            let at = |slot: &Slot| at_slot(&BTreeMap::new(), slot, publishes);
            let first = |slots: &[Slot]| pipeline.first(&slots.iter().map(at).collect::<Vec<_>>());
            let placed = placement(
                &case["member"],
                case["variants"].as_array().unwrap(),
                case["reviewed"].as_bool().unwrap(),
                &accepted,
                &basis,
                costed.then_some(&first as FirstSlot),
            );
            let facts = at(&placed.slot);
            let ranked = pipeline.first(std::slice::from_ref(&facts)).is_some();
            let expected = &case["expected"];
            let (fact, key) = if case.get("pipeline").is_none() {
                ("intelligence", "score")
            } else if publishes("time-per-task") {
                ("time-per-task", "timePerTask")
            } else {
                ("cost-per-task", "costPerTask")
            };
            assert_eq!(
                facts.get(fact).copied().filter(|_| ranked),
                expected[key].as_f64(),
                "{} {fact}",
                case["id"]
            );
            let effort = if ranked {
                placed.effort
            } else {
                RankedEffort::default()
            };
            assert_eq!(
                json!(effort.send),
                expected["send"],
                "{} effort",
                case["id"]
            );
            assert_eq!(json!(effort.note), expected["note"], "{} note", case["id"]);
        }
    }

    fn variants() -> Vec<Value> {
        [("low", 10), ("high", 70), ("xhigh", 70), ("max", 60)].into_iter().map(|(effort, value)|
            json!({"variantId":format!("fixture-{effort}"),"effort":effort,"reasoning":true,"intelligenceIndex":{"value":value,"estimated":false}})).collect()
    }
    #[test]
    fn native_messages_default_ranks_the_preserved_effort_without_injecting_it() {
        let member = json!({"modelId":"invented-model"});
        let ranked = placement(
            &member,
            &variants(),
            true,
            &[],
            &Basis::NativeDefault("high".into()),
            None,
        );
        assert_eq!(ranked.slot.value, Some(70.0));
        assert!(ranked.effort.send.is_none());
        assert!(ranked.effort.note);
        assert!(
            placement(
                &member,
                &variants(),
                true,
                &[],
                &Basis::NativeDefault("unmeasured".into()),
                None
            )
            .slot
            .value
            .is_none()
        );
    }
    #[test]
    fn measured_effort_selection_obeys_scores_domains_and_vocabulary_ties() {
        let variants = variants();
        let accepted = vec!["low".into(), "high".into(), "xhigh".into(), "max".into()];
        let member = json!({"modelId":"invented-model"});
        let ranked = placement(&member, &variants, true, &accepted, &Basis::Best, None);
        assert_eq!(ranked.slot.value, Some(70.0));
        assert_eq!(ranked.effort.send, Some("high"));
        assert_eq!(
            placement(
                &member,
                &variants,
                true,
                &["max".into()],
                &Basis::Best,
                None
            )
            .slot
            .value,
            Some(60.0)
        );
        assert_eq!(
            placement(
                &member,
                &variants,
                true,
                &accepted,
                &Basis::Effort(Some("low".into())),
                None
            )
            .slot
            .value,
            Some(10.0)
        );
        for basis in [
            Basis::Disabled,
            Basis::Default,
            Basis::Effort(Some("minimal".into())),
        ] {
            assert!(
                placement(&member, &variants, true, &accepted, &basis, None)
                    .slot
                    .value
                    .is_none()
            );
        }
        assert!(
            placement(&member, &variants, false, &accepted, &Basis::Best, None)
                .slot
                .value
                .is_none()
        );
        let pinned = json!({"modelId":"invented-model","rankingVariantId":"fixture-low"});
        let ranked = placement(&pinned, &variants, false, &accepted, &Basis::Disabled, None);
        assert_eq!(ranked.slot.value, Some(10.0));
        assert!(ranked.effort.send.is_none());
    }
    #[test]
    fn ambiguous_estimated_and_unlabelled_slots_have_distinct_semantics() {
        let member = json!({"modelId":"invented-model"});
        let off = json!({"variantId":"off","effort":null,"reasoning":false,"intelligenceIndex":{"value":90,"estimated":false}});
        let default = json!({"variantId":"default","effort":null,"reasoning":true,"intelligenceIndex":{"value":80,"estimated":false}});
        assert_eq!(
            placement(
                &member,
                std::slice::from_ref(&off),
                true,
                &[],
                &Basis::Effort(Some("low".into())),
                None
            )
            .slot
            .value,
            Some(90.0)
        );
        assert!(
            placement(
                &member,
                &[off.clone(), off.clone()],
                true,
                &[],
                &Basis::Best,
                None
            )
            .slot
            .value
            .is_none()
        );
        let result = placement(
            &member,
            &[default.clone(), off.clone()],
            true,
            &[],
            &Basis::Best,
            None,
        );
        assert_eq!(result.slot.value, Some(80.0));
        assert!(result.effort.note);
        assert_eq!(
            placement(
                &member,
                &[default.clone(), off.clone()],
                true,
                &[],
                &Basis::Disabled,
                None
            )
            .slot
            .value,
            Some(90.0)
        );
        assert!(
            placement(
                &member,
                &[default],
                true,
                &["low".into()],
                &Basis::Effort(Some("low".into())),
                None
            )
            .slot
            .value
            .is_none()
        );
        let mut values = variants();
        values.push(off);
        values[1]["intelligenceIndex"]["estimated"] = json!(true);
        assert_eq!(
            placement(
                &member,
                &values,
                true,
                &["high".into(), "max".into()],
                &Basis::Best,
                None
            )
            .effort
            .send,
            Some("max")
        );
        values.push(values[3].clone());
        assert!(
            placement(
                &member,
                &values,
                true,
                &["high".into(), "max".into()],
                &Basis::Best,
                None
            )
            .slot
            .value
            .is_none()
        );
    }
    #[test]
    fn disabled_reasoning_is_rankable_if_one_member_can_serve_it() {
        let catalogue = Catalogue::bundled().unwrap();
        let group = catalogue.compiled()["deploymentGroups"]
            .as_array()
            .unwrap()
            .iter()
            .find(|group| {
                let ids = group["deploymentIds"].as_array().unwrap();
                let accepting = ids
                    .iter()
                    .filter(|id| {
                        deployment_efforts(
                            catalogue,
                            &group["operations"][0],
                            std::slice::from_ref(*id),
                        )
                        .iter()
                        .any(|effort| effort == "none")
                    })
                    .count();
                accepting > 0 && accepting < ids.len()
            })
            .expect("a Group with mixed support for disabling reasoning");
        assert!(
            accepted_efforts(catalogue, group, None)
                .iter()
                .any(|effort| effort == "none")
        );
    }

    fn with_ranked_models(bundled: &Catalogue, models: Value) -> Catalogue {
        let mut runtime = bundled.runtime().clone();
        let metadata = &mut runtime["modelMetadata"];
        metadata["qualityMetric"] = json!("fixture-metric");
        metadata["models"] = models;
        metadata.as_object_mut().unwrap().remove("contentDigest");
        metadata["contentDigest"] = json!(tokedex_catalogue::content_digest(
            "model-metadata.v3/content",
            metadata
        ));
        let mut facts = bundled.facts().clone();
        facts["revisionInputs"]["runtimeDigest"] = json!(tokedex_catalogue::content_digest(
            "compiled-catalogue-runtime.v1",
            &runtime
        ));
        facts["revision"] = json!(tokedex_catalogue::content_digest(
            "sdk-provider-facts.v1/revision",
            &facts["revisionInputs"]
        ));
        facts.as_object_mut().unwrap().remove("contentDigest");
        facts["contentDigest"] = json!(tokedex_catalogue::content_digest(
            "sdk-provider-facts.v1/content",
            &facts
        ));
        Catalogue::parse(runtime, facts).unwrap()
    }

    #[test]
    fn omitted_effort_sends_none_only_where_the_ready_deployment_qualifies() {
        let bundled = Catalogue::bundled().unwrap();
        let mut sources = bundled.compiled()["deploymentGroups"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|group| {
                let efforts = accepted_efforts(bundled, group, None);
                ["none", "high"]
                    .iter()
                    .all(|effort| efforts.iter().any(|value| value == effort))
            });
        let mut off = sources
            .next()
            .expect("a deployment with an off switch")
            .clone();
        let id = off["deploymentIds"][0].clone();
        let mut other = sources
            .find(|group| group["deploymentIds"][0] != id)
            .expect("a second deployment")
            .clone();
        off["groupId"] = json!("group-off");
        off["canonicalModelId"] = json!("fixture-off");
        off["deploymentIds"] = json!([id]);
        other["groupId"] = json!("group-on");
        other["canonicalModelId"] = json!("fixture-on");
        let catalogue = with_ranked_models(
            bundled,
            json!([
                {"modelId":"fixture-off","variants":[{"variantId":"on","effort":"high","reasoning":true,"intelligenceIndex":null},{"variantId":"off","effort":null,"reasoning":false,"intelligenceIndex":{"value":90,"estimated":false}}]},
                {"modelId":"fixture-on","variants":[{"variantId":"high","effort":"high","reasoning":true,"intelligenceIndex":{"value":40,"estimated":false}}]}
            ]),
        );
        let router = json!({"strategySource":"reviewed","models":[{"modelId":"fixture-off"},{"modelId":"fixture-on"}],"modelGroupStrategy":{"language":"strategy-tree.v1","strategy":{"pipeline":[{"sort":[{"intelligence":"desc"}]}]},"facts":{"intelligence":{"metric":"fixture-metric"}}}});
        for (both, expected, effort) in
            [(false, "fixture-off", "none"), (true, "fixture-on", "high")]
        {
            let ranked = rank(
                &catalogue,
                &router,
                vec![off.clone(), other.clone()],
                Some(&json!({"model":"ranked","input":"hi"})),
                (None, None),
                Some(&|deployment| both || deployment["deploymentId"] == id),
                |_, req| Ok(req.clone()),
            )
            .unwrap();
            assert_eq!(ranked[0].group["canonicalModelId"], expected);
            assert_eq!(ranked[0].effort.send, Some(effort));
        }
    }

    #[test]
    fn unrelated_refusals_keep_the_slot_while_unadmitted_efforts_allow_reviewed_drop_reranking() {
        let bundled = Catalogue::bundled().unwrap();
        let source = bundled.compiled()["deploymentGroups"]
            .as_array()
            .unwrap()
            .iter()
            .find(|group| {
                accepted_efforts(bundled, group, None)
                    .iter()
                    .any(|effort| effort == "high")
            })
            .expect("a reviewed group whose deployments accept high effort");
        let groups: Vec<_> = ["fixture-pinned", "fixture-flexible"]
            .into_iter()
            .map(|model| {
                let mut group = source.clone();
                group["groupId"] = json!(model);
                group["canonicalModelId"] = json!(model);
                group
            })
            .collect();
        let pinned = json!("fixture-pinned");
        let model_group = json!({
            "strategySource":"reviewed",
            "models":[{"modelId":pinned,"rankingVariantId":"pinned"},{"modelId":"fixture-flexible"}],
            "modelGroupStrategy":{
                "language":"strategy-tree.v1",
                "strategy":{"pipeline":[{"sort":[{"intelligence":"desc"}]}]},
                "facts":{"intelligence":{"metric":"fixture-metric"}}
            }
        });
        let catalogue = with_ranked_models(
            bundled,
            json!([
                {"modelId":pinned,"variants":[{"variantId":"pinned","intelligenceIndex":{"value":90,"estimated":false}}]},
                {"modelId":"fixture-flexible","variants":[{"variantId":"high","reasoning":true,"effort":"high","intelligenceIndex":{"value":80,"estimated":false}}]}
            ]),
        );
        assert_eq!(
            rank_at(&catalogue, &model_group, &groups, None, &|_| {
                Basis::Best
            })
            .unwrap()
            .len(),
            2,
        );
        let request = json!({"model":"invented-request","input":"prompt","reasoning":{"effort":"minimal"},"fidelity":"best_effort"});
        for effort_only in [false, true] {
            let inspected = std::cell::RefCell::new(Vec::new());
            let result = rank(
                &catalogue,
                &model_group,
                groups.clone(),
                Some(&request),
                (None, None),
                None,
                |group, request| {
                    inspected
                        .borrow_mut()
                        .push(group["canonicalModelId"].clone());
                    if group["canonicalModelId"] == pinned {
                        return Err(tokedex_codecs::canonical::unsupported(
                            if effort_only {
                                "$.reasoning.effort"
                            } else {
                                "$.tools"
                            },
                            if effort_only {
                                "reasoning control is outside the selected deployment domain"
                            } else {
                                "unadmitted tool family"
                            },
                        )
                        .into());
                    }
                    let mut prepared = request.clone();
                    prepared["reasoning"]
                        .as_object_mut()
                        .unwrap()
                        .remove("effort");
                    Ok(prepared)
                },
            )
            .unwrap();
            assert_eq!(
                result
                    .iter()
                    .any(|entry| entry.group["canonicalModelId"] != pinned),
                effort_only
            );
            let expected = if effort_only {
                vec![pinned.clone(), json!("fixture-flexible")]
            } else {
                vec![pinned.clone()]
            };
            assert_eq!(inspected.into_inner(), expected);
            assert_eq!(
                result.iter().any(|entry| entry.effort.send.is_some()),
                effort_only
            );
        }
    }

    #[test]
    fn continued_turn_is_refused_when_its_member_fails_the_strategy_filter_at_the_stated_effort() {
        let bundled = Catalogue::bundled().unwrap();
        let efforts = ["low", "medium", "high", "xhigh"];
        let mut sources = bundled.compiled()["deploymentGroups"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|group| {
                group["deploymentIds"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(move |id| {
                        let accepted = deployment_efforts(
                            bundled,
                            &group["operations"][0],
                            std::slice::from_ref(id),
                        );
                        efforts
                            .iter()
                            .all(|effort| accepted.iter().any(|value| value == effort))
                            .then_some((group, id))
                    })
            });
        let (source, first) = sources
            .next()
            .expect("a deployment accepting low through xhigh");
        let (other, second) = sources
            .find(|(_, id)| id != &first)
            .expect("another deployment accepting those efforts");
        let deployment = first.as_str().unwrap().to_owned();
        let groups: Vec<_> = [
            ("fixture-continued", source, first),
            ("fixture-other", other, second),
        ]
        .into_iter()
        .map(|(model, source, id)| {
            let mut group = source.clone();
            group["groupId"] = json!(model);
            group["canonicalModelId"] = json!(model);
            group["deploymentIds"] = json!([id]);
            group
        })
        .collect();
        let variant = |effort: &str, value: u32| {
            json!({"variantId":effort,"reasoning":true,"effort":effort,
                "intelligenceIndex":{"value":value,"estimated":false}})
        };
        let mut runtime = bundled.runtime().clone();
        let metadata = &mut runtime["modelMetadata"];
        metadata["qualityMetric"] = json!("fixture-metric");
        // The continued member has no xhigh measurement, so that slot excludes it.
        metadata["models"] = json!([
            {"modelId":"fixture-continued","variants":[variant("low", 40), variant("medium", 40), variant("high", 60)]},
            {"modelId":"fixture-other","variants":[variant("low", 70), variant("medium", 30), variant("high", 70), variant("xhigh", 70)]}
        ]);
        metadata.as_object_mut().unwrap().remove("contentDigest");
        metadata["contentDigest"] = json!(tokedex_catalogue::content_digest(
            "model-metadata.v3/content",
            metadata
        ));
        let mut facts = bundled.facts().clone();
        facts["revisionInputs"]["runtimeDigest"] = json!(tokedex_catalogue::content_digest(
            "compiled-catalogue-runtime.v1",
            &runtime
        ));
        facts["revision"] = json!(tokedex_catalogue::content_digest(
            "sdk-provider-facts.v1/revision",
            &facts["revisionInputs"]
        ));
        facts.as_object_mut().unwrap().remove("contentDigest");
        facts["contentDigest"] = json!(tokedex_catalogue::content_digest(
            "sdk-provider-facts.v1/content",
            &facts
        ));
        let catalogue = Catalogue::parse(runtime, facts).unwrap();
        let model_group = |pipeline: Value| {
            json!({
                "strategySource":"reviewed",
                "modelGroupId":"fixture-group",
                "models":[{"modelId":"fixture-continued"},{"modelId":"fixture-other"}],
                "modelGroupStrategy":{
                    "language":"strategy-tree.v1",
                    "strategy":{"pipeline":pipeline},
                    "facts":{"intelligence":{"metric":"fixture-metric"}}
                }
            })
        };
        let filtered = model_group(json!([
            {"filter":{"intelligence":{">=":50}}},
            {"sort":[{"intelligence":"desc"}]}
        ]));
        let sorted = model_group(json!([{"sort":[{"intelligence":"desc"}]}]));
        let call = |model_group: &Value, effort: &str, continued: Option<Option<&str>>| {
            let request = json!({"model":"invented-request","input":"prompt",
                "reasoning":{"effort":effort},"fidelity":"strict"});
            rank(
                &catalogue,
                model_group,
                groups.clone(),
                Some(&request),
                (continued, None),
                None,
                |_, request| Ok(request.clone()),
            )
            .map(|ranked| {
                ranked
                    .into_iter()
                    .map(|entry| entry.group["canonicalModelId"].as_str().unwrap().to_owned())
                    .collect::<Vec<_>>()
            })
        };
        let pinned = Some(Some(deployment.as_str()));
        // Below the threshold at low while another member qualifies, and at
        // medium where no member does: both refuse rather than serve the pin.
        for effort in ["low", "medium"] {
            let Err(EngineError::Gateway(error)) = call(&filtered, effort, pinned) else {
                panic!("a continued member failing the filter at {effort} must be refused");
            };
            assert_eq!(error.kind, GatewayErrorKind::UnsupportedRequest);
            assert_eq!(
                error.code.as_deref(),
                Some("reasoning-effort-value-unadmitted")
            );
            assert!(
                error
                    .message
                    .contains("the continued member fixture-continued fails the strategy filter"),
                "{}",
                error.message
            );
        }
        assert_eq!(call(&filtered, "low", None).unwrap(), ["fixture-other"]);
        assert_eq!(
            call(&filtered, "high", pinned).unwrap(),
            ["fixture-other", "fixture-continued"]
        );
        // Without a filter the continuation still serves its pinned member.
        assert_eq!(call(&sorted, "xhigh", None).unwrap(), ["fixture-other"]);
        assert_eq!(
            call(&sorted, "xhigh", pinned).unwrap(),
            ["fixture-other", "fixture-continued"]
        );
    }

    #[test]
    fn cost_ceiling_then_time_ranks_unpinned_members_without_an_intelligence_fact() {
        let bundled = Catalogue::bundled().unwrap();
        let source = bundled.compiled()["deploymentGroups"]
            .as_array()
            .unwrap()
            .iter()
            .find(|group| {
                let accepted = accepted_efforts(bundled, group, None);
                ["low", "high"]
                    .iter()
                    .all(|effort| accepted.iter().any(|value| value == effort))
            })
            .expect("a reviewed group whose deployments accept low and high effort");
        let groups: Vec<_> = ["fixture-alpha", "fixture-beta"]
            .into_iter()
            .map(|model| {
                let mut group = source.clone();
                group["groupId"] = json!(model);
                group["canonicalModelId"] = json!(model);
                group
            })
            .collect();
        let variant = |effort: &str, usd: &str, seconds: Option<u32>| {
            json!({"variantId":effort,"reasoning":true,"effort":effort,
                "costPerTask":{"usd":usd},"timePerTask":seconds.map(|s| json!({"seconds":s}))})
        };
        let mut runtime = bundled.runtime().clone();
        let metadata = &mut runtime["modelMetadata"];
        metadata["qualityMetric"] = json!("fixture-metric");
        // Alpha's faster high costs too much; beta's cheap low has no measured time.
        metadata["models"] = json!([
            {"modelId":"fixture-alpha","variants":[variant("low", "1", Some(40)), variant("high", "3", Some(10))]},
            {"modelId":"fixture-beta","variants":[variant("low", "0.5", None), variant("high", "2", Some(30))]}
        ]);
        metadata.as_object_mut().unwrap().remove("contentDigest");
        metadata["contentDigest"] = json!(tokedex_catalogue::content_digest(
            "model-metadata.v3/content",
            metadata
        ));
        let mut facts = bundled.facts().clone();
        facts["revisionInputs"]["runtimeDigest"] = json!(tokedex_catalogue::content_digest(
            "compiled-catalogue-runtime.v1",
            &runtime
        ));
        facts["revision"] = json!(tokedex_catalogue::content_digest(
            "sdk-provider-facts.v1/revision",
            &facts["revisionInputs"]
        ));
        facts.as_object_mut().unwrap().remove("contentDigest");
        facts["contentDigest"] = json!(tokedex_catalogue::content_digest(
            "sdk-provider-facts.v1/content",
            &facts
        ));
        let catalogue = Catalogue::parse(runtime, facts).unwrap();
        let model_group = json!({
            "strategySource":"reviewed",
            "modelGroupId":"fixture-group",
            "models":[{"modelId":"fixture-alpha"},{"modelId":"fixture-beta"}],
            "modelGroupStrategy":{
                "language":"strategy-tree.v1",
                "strategy":{"pipeline":[
                    {"filter":{"cost-per-task":{"<=":2}}},
                    {"sort":[{"time-per-task":"asc"}]}
                ]},
                "facts":{"cost-per-task":{"metric":"fixture-metric"},
                    "time-per-task":{"metric":"fixture-metric"}}
            }
        });
        let call = |reasoning: Value| {
            let request = json!({"model":"invented-request","input":"prompt",
                "reasoning":reasoning,"fidelity":"strict"});
            rank(
                &catalogue,
                &model_group,
                groups.clone(),
                Some(&request),
                (None, None),
                None,
                |_, request| Ok(request.clone()),
            )
            .unwrap()
            .into_iter()
            .map(|entry| {
                (
                    entry.group["canonicalModelId"].as_str().unwrap().to_owned(),
                    entry.effort.send,
                )
            })
            .collect::<Vec<_>>()
        };
        assert_eq!(
            call(Value::Null),
            [
                ("fixture-beta".to_owned(), Some("high")),
                ("fixture-alpha".to_owned(), Some("low"))
            ]
        );
        assert_eq!(
            call(json!({"effort":"high"})),
            [("fixture-beta".to_owned(), None)]
        );
        assert_eq!(
            call(json!({"effort":"low"})),
            [("fixture-alpha".to_owned(), None)]
        );
    }

    #[test]
    fn task_metrics_use_pinned_published_values_strict_thresholds_and_stable_ties() {
        use tokedex_catalogue::content_digest;
        let bundled = Catalogue::bundled().unwrap();
        let mut runtime = bundled.runtime().clone();
        let mut facts = bundled.facts().clone();
        let metadata = &mut runtime["modelMetadata"];
        metadata["models"] = json!([
            {"modelId":"alpha","variants":[{"variantId":"only","costPerTask":{"usd":"0.5"},"timePerTask":{"seconds":10}}]},
            {"modelId":"beta","variants":[{"variantId":"only","costPerTask":{"usd":"0.5"},"timePerTask":{"seconds":10}}]},
            {"modelId":"gamma","variants":[{"variantId":"only","costPerTask":{"usd":"0.8"},"timePerTask":{"seconds":8}}]},
            {"modelId":"missing","variants":[{"variantId":"only","costPerTask":null,"timePerTask":null}]}
        ]);
        let metric = metadata["qualityMetric"].clone();
        metadata.as_object_mut().unwrap().remove("contentDigest");
        metadata["contentDigest"] = json!(content_digest("model-metadata.v3/content", metadata));
        facts["revisionInputs"]["runtimeDigest"] =
            json!(content_digest("compiled-catalogue-runtime.v1", &runtime));
        facts["revision"] = json!(content_digest(
            "sdk-provider-facts.v1/revision",
            &facts["revisionInputs"]
        ));
        facts.as_object_mut().unwrap().remove("contentDigest");
        facts["contentDigest"] = json!(content_digest("sdk-provider-facts.v1/content", &facts));
        let catalogue = Catalogue::parse(runtime, facts).unwrap();
        let members = ["beta", "alpha", "missing", "gamma"];
        let groups = members.map(|id| json!({"canonicalModelId":id}));
        let mut mg = json!({"strategySource":"operator", "models":members.map(|id|json!({"modelId":id,"rankingVariantId":"only"})),
            "modelGroupStrategy":{"language":"strategy-tree.v1","facts":{"cost-per-task":{"metric":metric},"time-per-task":{"metric":metric}}}});
        let order = |mg: &Value| {
            rank_at(&catalogue, mg, &groups, None, &|_| Basis::Default)
                .unwrap()
                .into_iter()
                .map(|entry| entry.group["canonicalModelId"].clone())
                .collect::<Vec<_>>()
        };
        mg["modelGroupStrategy"]["strategy"]["pipeline"] = json!([
            {"filter":{"and":[{"cost-per-task":{"<=":0.8}},{"time-per-task":{">=":8}}]}},
            {"sort":[{"time-per-task":"asc"},{"cost-per-task":"desc"}]}]);
        assert_eq!(order(&mg), ["gamma", "beta", "alpha"]);
        mg["modelGroupStrategy"]["strategy"]["pipeline"][0] =
            json!({"filter":{"and":[{"cost-per-task":{"<":0.8}},{"time-per-task":{">":8}}]}});
        assert_eq!(order(&mg), ["beta", "alpha"]);
        mg["models"][0]
            .as_object_mut()
            .unwrap()
            .remove("rankingVariantId");
        assert_eq!(order(&mg), ["alpha"]);
        mg["modelGroupStrategy"]["facts"]["cost-per-task"]["metric"] = json!("unpublished");
        assert!(order(&mg).is_empty());
    }

    #[test]
    fn price_considers_permitted_endpoints_in_every_authored_dialect() {
        let bundled = Catalogue::bundled().unwrap();
        let groups = bundled.compiled()["deploymentGroups"].as_array().unwrap();
        let prices = bundled.runtime()["modelMetadata"]["endpoints"]
            .as_array()
            .unwrap();
        let rows: Vec<_> = groups
            .iter()
            .flat_map(|group| {
                group["deploymentIds"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(move |id| {
                        let deployment = bundled.deployment(id.as_str()?)?;
                        let price = &prices
                            .iter()
                            .find(|row| row["endpointId"] == deployment["endpointId"])?["prices"];
                        Some((group, deployment, (&price["input"], &price["output"])))
                    })
            })
            .collect();
        let (first, second) = rows
            .iter()
            .find_map(|a| {
                rows.iter()
                    .find(|b| {
                        a.0["canonicalModelId"] == b.0["canonicalModelId"]
                            && a.0["clientDialectId"] != b.0["clientDialectId"]
                            && a.1["providerId"] != b.1["providerId"]
                            && a.2 != b.2
                    })
                    .map(|b| (a, b))
            })
            .expect("same model on two dialects with distinct provider prices");
        let mut compiled = bundled.compiled().clone();
        for (group, deployment, _) in [first, second] {
            let selected = compiled["deploymentGroups"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|g| g["groupId"] == group["groupId"])
                .unwrap();
            selected["deploymentIds"] = json!([deployment["deploymentId"]]);
        }
        compiled.as_object_mut().unwrap().remove("contentDigest");
        compiled["contentDigest"] = json!(tokedex_catalogue::content_digest(
            "compiled-provider-configuration.v1/content",
            &compiled
        ));
        let catalogue = bundled.with_compiled(compiled).unwrap();
        let mut mg = json!({"strategySource":"operator","models":[{"modelId":first.0["canonicalModelId"],
            "deploymentGroups":[{"clientDialectId":first.0["clientDialectId"],"groupId":first.0["groupId"]},{"clientDialectId":second.0["clientDialectId"],"groupId":second.0["groupId"]}]}],
            "modelGroupStrategy":{"facts":{"price":{"source":"token-blend","priceBlend":{"inputWeight":1,"outputWeight":1}}}}});
        assert!(
            !facts(
                &catalogue,
                &mg,
                first.0,
                &Basis::Default,
                &Pipeline::default(),
                None
            )
            .0
            .contains_key("price"),
            "a conflicting price in a different dialect excludes the member"
        );
        mg["models"][0]["providers"] = json!([first.1["providerId"]]);
        assert!(
            facts(
                &catalogue,
                &mg,
                first.0,
                &Basis::Default,
                &Pipeline::default(),
                None
            )
            .0
            .contains_key("price"),
            "a denied provider contributes no price"
        );
    }

    #[test]
    fn prices_follow_javascript_number_rounding() {
        let price = blended_price(0.1, 0.5, 2.0, 3.0);
        assert_eq!(price, 0.33999999999999997);
    }
}
