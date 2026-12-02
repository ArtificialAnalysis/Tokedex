//! A reasoning count above the output it is part of is clamped and disclosed; billing stays strict.
use serde_json::{Value, json};
use tokedex_core::ir::{
    ProviderUsageAccumulator, RawProviderUsageSnapshot, USAGE_DISCLOSURE_EXTENSION,
    normalize_provider_usage,
};

fn inclusive() -> Value {
    json!({"usage":{"inputTokens":"cache_inclusive","outputTokens":"reasoning_inclusive","streaming":"cumulative"}})
}

fn reported(total: u64, reasoning: u64) -> RawProviderUsageSnapshot {
    RawProviderUsageSnapshot {
        input_tokens: Some(15),
        output_tokens: Some(16),
        total_tokens: Some(total),
        reasoning_tokens: Some(reasoning),
        ..Default::default()
    }
}

#[test]
fn usage_clamps_a_reasoning_count_above_its_output_and_discloses_it() {
    let usage = normalize_provider_usage(&reported(31, 18), &inclusive()).unwrap();
    assert_eq!(
        serde_json::to_value(&usage).unwrap(),
        json!({
            "inputTokens": 15, "outputTokens": 16, "totalTokens": 31,
            "outputTokensDetails": {"reasoningTokens": 16, "answerTokens": 0},
            "extensions": {USAGE_DISCLOSURE_EXTENSION: {"reportedReasoningTokens": 18}},
        })
    );
    // Billing counts stay strict: a total that disagrees still refuses the response.
    assert!(normalize_provider_usage(&reported(33, 18), &inclusive()).is_err());
    // With an answer count beside it, reasoning above the output is contradicted, not clamped.
    let contradicted = RawProviderUsageSnapshot {
        answer_tokens: Some(0),
        ..reported(31, 18)
    };
    assert!(normalize_provider_usage(&contradicted, &inclusive()).is_err());
    let mut stream = ProviderUsageAccumulator::new(inclusive());
    let clamped = stream.apply(reported(31, 17)).unwrap();
    assert_eq!(
        clamped.output_tokens_details.unwrap().reasoning_tokens,
        Some(16)
    );
}
