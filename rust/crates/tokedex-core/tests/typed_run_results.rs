//! Typed run results retain their wire discriminator when serialized or replayed.

use serde::Deserialize;
use serde_json::{Value, json};
use tokedex_core::run::{OutputRunResult, RunTerminationReason};
use tokedex_core::run_stream::RunEvent;

#[derive(Debug, PartialEq, serde::Serialize, Deserialize)]
struct Answer {
    answer: String,
}

fn result_value(reason: &str) -> Value {
    let usage = json!({"inputTokens": 3, "outputTokens": 2, "totalTokens": 5});
    json!({
        "finalResponse": {
            "id": "fixture-response",
            "provider": "fixture-provider",
            "model": "fixture-model",
            "text": "final answer",
            "toolCalls": [],
            "finishReason": "stop",
            "usage": usage
        },
        "steps": [],
        "messages": [],
        "usage": usage,
        "terminationReason": reason
    })
}

fn completed_value() -> Value {
    let mut value = result_value("completed");
    value["output"] = json!({"answer": "ready"});
    value
}

#[test]
fn valid_typed_results_keep_the_exact_logical_wire_values() {
    let completed = completed_value();
    let result: OutputRunResult<Answer> = serde_json::from_value(completed.clone()).unwrap();
    assert_eq!(result.termination_reason(), RunTerminationReason::Completed);
    assert!(
        matches!(&result, OutputRunResult::Completed(payload) if payload.output.answer == "ready")
    );
    assert_eq!(serde_json::to_value(result).unwrap(), completed);

    let max_steps = result_value("max_steps");
    let result: OutputRunResult<Answer> = serde_json::from_value(max_steps.clone()).unwrap();
    assert_eq!(result.termination_reason(), RunTerminationReason::MaxSteps);
    assert!(
        matches!(&result, OutputRunResult::MaxSteps(payload) if payload.final_response.text == "final answer")
    );
    assert_eq!(serde_json::to_value(result).unwrap(), max_steps);
}

#[test]
fn completed_requires_output_even_when_the_type_accepts_null() {
    let missing = result_value("completed");
    assert!(serde_json::from_value::<OutputRunResult<Option<Answer>>>(missing.clone()).is_err());
    assert!(serde_json::from_value::<OutputRunResult<Value>>(missing.clone()).is_err());
    assert!(serde_json::from_value::<OutputRunResult<()>>(missing).is_err());

    let mut explicit_null = result_value("completed");
    explicit_null["output"] = Value::Null;
    let optional: OutputRunResult<Option<Answer>> =
        serde_json::from_value(explicit_null.clone()).unwrap();
    assert!(matches!(&optional, OutputRunResult::Completed(payload) if payload.output.is_none()));
    assert_eq!(serde_json::to_value(optional).unwrap(), explicit_null);
    let untyped: OutputRunResult<Value> = serde_json::from_value(explicit_null.clone()).unwrap();
    assert!(matches!(&untyped, OutputRunResult::Completed(payload) if payload.output.is_null()));
    assert_eq!(serde_json::to_value(untyped).unwrap(), explicit_null);
    assert!(serde_json::from_value::<OutputRunResult<Answer>>(explicit_null).is_err());
}

#[test]
fn invalid_completed_output_cannot_fall_back_to_max_steps() {
    for output in [json!({"answer": 42}), json!({}), json!("wrong type")] {
        let mut value = result_value("completed");
        value["output"] = output;
        assert!(serde_json::from_value::<OutputRunResult<Answer>>(value).is_err());
    }
}

#[test]
fn max_steps_rejects_every_present_output_including_null() {
    for output in [
        Value::Null,
        json!({"answer": "ready"}),
        json!(0),
        json!(false),
    ] {
        let mut value = result_value("max_steps");
        value["output"] = output;
        let error = serde_json::from_value::<OutputRunResult<Value>>(value.clone()).unwrap_err();
        assert!(
            error.to_string().contains("must not contain output"),
            "{error}"
        );
        assert!(serde_json::from_value::<OutputRunResult<Option<Answer>>>(value).is_err());
    }
}

#[test]
fn the_wire_discriminator_is_required_and_closed() {
    for reason in [Value::Null, json!("unknown"), json!(1)] {
        let mut value = completed_value();
        value["terminationReason"] = reason;
        assert!(serde_json::from_value::<OutputRunResult<Answer>>(value).is_err());
    }
    let mut missing = completed_value();
    missing.as_object_mut().unwrap().remove("terminationReason");
    assert!(serde_json::from_value::<OutputRunResult<Answer>>(missing).is_err());
}

#[test]
fn duplicate_discriminators_and_outputs_are_rejected_at_json_ingress() {
    let wire = serde_json::to_string(&completed_value()).unwrap();
    for extra in [
        r#""terminationReason":"completed""#,
        r#""terminationReason":"max_steps""#,
        r#""output":{"answer":"another answer"}"#,
    ] {
        let duplicated = format!("{{{extra},{}", &wire[1..]);
        assert!(serde_json::from_str::<OutputRunResult<Answer>>(&duplicated).is_err());
        let event = format!(r#"{{"type":"run.completed","result":{duplicated}}}"#);
        assert!(serde_json::from_str::<RunEvent<OutputRunResult<Answer>>>(&event).is_err());
    }
}

#[test]
fn unrelated_future_fields_remain_ignorable_for_both_variants() {
    for value in [completed_value(), result_value("max_steps")] {
        let mut extended = value.clone();
        extended["futureMetadata"] = json!({"fixture": true});
        let result: OutputRunResult<Answer> = serde_json::from_value(extended).unwrap();
        assert_eq!(serde_json::to_value(result).unwrap(), value);
    }
}

#[test]
fn nested_terminal_events_preserve_valid_results_and_reject_malformed_ones() {
    for result in [completed_value(), result_value("max_steps")] {
        let value = json!({"type": "run.completed", "result": result});
        let event: RunEvent<OutputRunResult<Answer>> =
            serde_json::from_value(value.clone()).unwrap();
        assert!(matches!(event, RunEvent::RunCompleted { .. }));
        assert_eq!(serde_json::to_value(event).unwrap(), value);
    }

    let mut malformed_completed = completed_value();
    malformed_completed["output"] = json!({"answer": 42});
    let mut malformed_max_steps = result_value("max_steps");
    malformed_max_steps["output"] = Value::Null;
    for result in [
        result_value("completed"),
        malformed_completed,
        malformed_max_steps,
    ] {
        let event = json!({"type": "run.completed", "result": result});
        assert!(
            serde_json::from_value::<RunEvent<OutputRunResult<Answer>>>(event.clone()).is_err()
        );
        assert!(
            serde_json::from_value::<RunEvent<OutputRunResult<Option<Answer>>>>(event).is_err()
        );
    }
}
