use std::collections::BTreeSet;

use serde_json::{Value, json};
use tokedex_core::ir::{
    Fidelity, FidelityDegradationAction, FidelityIssue, FidelityPolicy,
    apply_provider_degradations, assert_supported, validate_provider_profile,
};

fn profile(code: &str, path: &str) -> Value {
    json!({"id":"fixture:forwarded-control","degradations":[{
        "code":code,"path":path,"when":{"all":["requested_control"]},
        "semantic":"operational","action":"forward_unhonoured",
        "feature":"requested control","source":"requested control","target":"unchanged",
        "reason":"The native wire accepts this control but the selected model ignores it."
    }]})
}

#[test]
fn closed_forwarded_controls_require_explicit_matching_best_effort_approval() {
    for (code, path) in [
        (
            "provider.degradation.tools.parallel_false_unhonoured",
            "$.parallelToolCalls",
        ),
        (
            "provider.degradation.output.stop_sequences_unhonoured",
            "$.stop",
        ),
    ] {
        let profile = profile(code, path);
        validate_provider_profile(&profile).unwrap();
        let features = BTreeSet::from(["requested_control".to_owned()]);
        let issue = FidelityIssue {
            code: Some(code.into()),
            path: path.into(),
            related_paths: None,
            feature: "requested control".into(),
            fidelity: Fidelity::Unsupported,
            reason: None,
            provider_profile_id: Some("fixture:forwarded-control".into()),
        };
        let strict = apply_provider_degradations(
            &profile,
            &features,
            vec![issue.clone()],
            FidelityPolicy::Strict,
        )
        .unwrap();
        assert!(assert_supported(&strict).is_err());
        assert!(strict.degradations.is_empty());
        let best = apply_provider_degradations(
            &profile,
            &features,
            vec![issue.clone()],
            FidelityPolicy::BestEffort,
        )
        .unwrap();
        assert_supported(&best).unwrap();
        assert_eq!(best.fidelity, Fidelity::LossyTransform);
        assert_eq!(best.degradations.len(), 1);
        assert_eq!(
            best.degradations[0].action,
            FidelityDegradationAction::ForwardUnhonoured
        );
        assert_eq!(best.degradations[0].target.as_deref(), Some("unchanged"));
        let unselected = apply_provider_degradations(
            &profile,
            &BTreeSet::new(),
            vec![issue.clone()],
            FidelityPolicy::BestEffort,
        )
        .unwrap();
        assert!(assert_supported(&unselected).is_err());
        let mut foreign = issue;
        foreign.path = "$.input[0].arguments".into();
        let unmatched = apply_provider_degradations(
            &profile,
            &features,
            vec![foreign],
            FidelityPolicy::BestEffort,
        )
        .unwrap();
        assert!(assert_supported(&unmatched).is_err());
    }
}

#[test]
fn a_forced_tool_choice_is_never_forwarded_unhonoured() {
    for code in [
        "provider.degradation.tools.named_choice_unhonoured",
        "provider.degradation.tools.required_choice_unhonoured",
    ] {
        assert!(validate_provider_profile(&profile(code, "$.toolChoice")).is_err());
    }
}

#[test]
fn forwarded_rules_cannot_escape_their_closed_operational_carriers() {
    for (key, value) in [
        ("code", json!("provider.degradation.fixture.ignored")),
        ("path", json!("$.stop")),
        ("path", json!("$['parallelToolCalls']")),
        ("path", json!("$.input[0].providerState")),
        ("path", json!("$.input[0].arguments")),
        ("semantic", json!("advisory")),
        ("relatedPaths", json!([])),
        ("relatedPaths", Value::Null),
        ("relatedPaths", json!(["$.tools"])),
        ("action", json!("ignore")),
    ] {
        let mut candidate = profile(
            "provider.degradation.tools.parallel_false_unhonoured",
            "$.parallelToolCalls",
        );
        candidate["degradations"][0][key] = value;
        assert!(
            validate_provider_profile(&candidate).is_err(),
            "{candidate}"
        );
    }
}

#[test]
fn ordinary_actions_do_not_inherit_forwarding_permission() {
    for action in ["omit", "approximate", "provider_default", "serialize"] {
        let mut candidate = profile(
            "provider.degradation.tools.named_choice_unhonoured",
            "$.toolChoice",
        );
        candidate["degradations"][0]["action"] = json!(action);
        assert!(
            validate_provider_profile(&candidate).is_err(),
            "{candidate}"
        );
    }
}
