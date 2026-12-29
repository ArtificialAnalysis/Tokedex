//! Keep report values and text tied to the admitted controls, never the request body.
use serde_json::{Value, json};
use tokedex_core::ir::{
    FidelityDegradation, FidelityDegradationAction, FidelityReasoningChange, FidelityReasoningMode,
    FidelityReasoningSettings, ReasoningSummary,
};

/// Messages can preserve an enabled budget beside the effort as an extension.
/// Only the closed public settings can cross from an extension into a report.
fn settings(request: &Value) -> FidelityReasoningSettings {
    let reasoning = &request["reasoning"];
    let paired = reasoning["extensions"]["anthropic.messages"]["budget_tokens"].as_number();
    let budget_tokens = reasoning["budgetTokens"]
        .as_number()
        .or(paired)
        .filter(|number| number.as_f64().is_some_and(f64::is_finite))
        .cloned();
    let mode = if budget_tokens.is_some() && (paired.is_some() || reasoning["mode"].is_null()) {
        Some(FidelityReasoningMode::Manual)
    } else {
        serde_json::from_value(reasoning["mode"].clone()).ok()
    };
    let effort = if reasoning["effort"].is_null() {
        &request["providerOptions"]["anthropic"]["outputConfig"]["effort"]
    } else {
        &reasoning["effort"]
    };
    FidelityReasoningSettings {
        mode,
        effort: if effort.is_string() || effort.as_f64().is_some_and(f64::is_finite) {
            serde_json::from_value(effort.clone()).ok()
        } else {
            None
        },
        budget_tokens,
        summary: serde_json::from_value(reasoning["summary"].clone()).ok(),
        display: serde_json::from_value(reasoning["display"].clone()).ok(),
    }
}

fn describe(settings: &FidelityReasoningSettings) -> String {
    let encoded = json!(settings);
    let parts: Vec<_> = encoded
        .as_object()
        .expect("typed settings")
        .iter()
        .map(|(key, value)| match value.as_str() {
            Some(name) => format!("{key}={name}"),
            None => format!("{key}={value}"),
        })
        .collect();
    if parts.is_empty() {
        "provider default".into()
    } else {
        parts.join(", ")
    }
}

fn reasoning_change(change: &FidelityDegradation) -> bool {
    matches!(
        change.path.as_str(),
        "$.reasoning.mode"
            | "$.reasoning.effort"
            | "$.reasoning.budgetTokens"
            | "$.reasoning.summary"
            | "$.reasoning.display"
    )
}

/// Combine Group and codec changes once for the selected attempt, before
/// callbacks. Messages can further rewrite an approved effort to a capped budget.
pub fn report_reasoning_changes(
    changes: &mut [FidelityDegradation],
    requested: &Value,
    prepared: &Value,
    policy: &super::NativePolicy,
) -> Result<(), tokedex_core::errors::RouterError> {
    if !changes.iter().any(reasoning_change) {
        return Ok(());
    }
    let requested = settings(requested);
    let mut effective = if policy.dialect == "anthropic.messages" {
        let catalogue = tokedex_catalogue::Catalogue::bundled()
            .map_err(|_| super::unsupported("$", "catalogue unavailable"))?;
        // The encoder resolves default output ceilings by the catalogue model,
        // which can differ from the caller's Group or deployment alias.
        let mut controls = json!({
            "model": policy.catalogue_model.as_deref().or_else(|| prepared["model"].as_str()),
            "maxOutputTokens": prepared["maxOutputTokens"],
            "reasoning": prepared["reasoning"],
        });
        if let Some(effort) = prepared.pointer("/providerOptions/anthropic/outputConfig/effort") {
            controls["providerOptions"]["anthropic"]["outputConfig"]["effort"] = effort.clone();
        }
        let mut sent = super::anthropic_thinking_for_policy(&controls, catalogue, policy)?.request;
        let reasoning = &sent["reasoning"];
        if super::policy_messages_wire(catalogue, policy)
            .is_some_and(|wire| wire["omittedReasoning"] == "adaptive")
            && reasoning["mode"].is_null()
            && reasoning["budgetTokens"].is_null()
            && reasoning["effort"] != "none"
            && reasoning["extensions"]["anthropic.messages"].is_null()
        {
            sent["reasoning"]["mode"] = json!("adaptive");
        }
        settings(&sent)
    } else {
        settings(prepared)
    };
    // A codec can omit or map controls during encoding without mutating the request.
    use FidelityDegradationAction::{Approximate, Omit, ProviderDefault};
    for change in changes.iter() {
        match (
            change.path.as_str(),
            change.action,
            change.target.as_deref(),
        ) {
            ("$.reasoning.summary", Approximate, Some("xai.detailed_summary")) => {
                effective.summary = Some(ReasoningSummary::Detailed);
            }
            ("$.reasoning.summary", _, _) => effective.summary = None,
            ("$.reasoning.display", Omit, _) => effective.display = None,
            ("$.reasoning.mode", ProviderDefault, _) => effective.mode = None,
            _ => {}
        }
    }
    let suffix = format!(
        " Requested {}. Effective {}.",
        describe(&requested),
        describe(&effective)
    );
    let values = FidelityReasoningChange {
        requested,
        effective,
    };
    for change in changes.iter_mut().filter(|change| reasoning_change(change)) {
        change.reason.push_str(&suffix);
        change.reasoning = Some(Box::new(values.clone()));
    }
    Ok(())
}
