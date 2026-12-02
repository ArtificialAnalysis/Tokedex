//! A raised decode error names only a fixed part of the canonical response.
use tokedex_core::errors::{ConfigurationErrorSubkind, RouterError};
use tokedex_core::ir::canonical_response_fault;

// A synthetic secret standing in for anything a provider can put into a path, key or message.
const SENTINEL: &str = "sk-tokedex-sentinel-000000000000";

fn validation(path: &str, message: &str) -> RouterError {
    RouterError::Configuration {
        subkind: ConfigurationErrorSubkind::InvalidConfig,
        message: format!("canonical {path}: {message}"),
        source: None,
    }
}

#[test]
fn canonical_response_fault_names_only_a_fixed_structural_part() {
    for (path, fault) in [
        ("$.usage.outputTokensDetails.reasoningTokens", "usage"),
        ("$.outputTokensDetails.answerTokens", "usage"),
        ("$.termination.reason", "termination"),
        ("$.output[0].content[1].text", "output"),
        ("$.model", "identity"),
    ] {
        assert_eq!(
            canonical_response_fault(&validation(path, "invalid")),
            fault
        );
    }
    let unrelated = RouterError::Configuration {
        subkind: ConfigurationErrorSubkind::InvalidConfig,
        message: SENTINEL.into(),
        source: None,
    };
    assert_eq!(canonical_response_fault(&unrelated), "shape");
}

#[test]
fn canonical_response_fault_never_carries_provider_controlled_detail() {
    let faults = [
        canonical_response_fault(&validation(
            &format!("$.output[0].extensions.{SENTINEL}"),
            &format!("has {SENTINEL}"),
        )),
        canonical_response_fault(&validation(&format!("$.{SENTINEL}.usage"), SENTINEL)),
        canonical_response_fault(&validation(&format!("$.__proto__.{SENTINEL}"), SENTINEL)),
    ];
    assert_eq!(faults, ["output", "usage", "shape"]);
    assert!(faults.iter().all(|fault| !fault.contains(SENTINEL)));
}
