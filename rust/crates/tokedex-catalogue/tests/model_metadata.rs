//! The same independent dated-price inventory runs against every implementation.
//!
//! One test per case of `conformance/model-metadata-validation.v1.json`, named
//! after the case id.
use libtest_mimic::{Arguments, Trial};
use serde_json::Value;

fn main() {
    let arguments = Arguments::from_args();
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../conformance/model-metadata-validation.v1.json"
    ))
    .unwrap();
    let trials = fixture["cases"]
        .as_array()
        .unwrap()
        .iter()
        .map(|case| {
            let (baseline, case) = (fixture["baseline"].clone(), case.clone());
            Trial::test(case["id"].as_str().unwrap().to_owned(), move || {
                shared_dated_price_validation_contract(baseline, &case);
                Ok(())
            })
        })
        .collect();
    libtest_mimic::run(&arguments, trials).exit();
}

fn shared_dated_price_validation_contract(mut input: Value, case: &Value) {
    for patch in case["patches"].as_array().unwrap() {
        let path = patch["path"].as_array().unwrap();
        let mut target = &mut input;
        for part in &path[..path.len() - 1] {
            target = if let Some(index) = part.as_u64() {
                &mut target[index as usize]
            } else {
                &mut target[part.as_str().unwrap()]
            };
        }
        let last = path.last().unwrap();
        if let Some(index) = last.as_u64() {
            target[index as usize] = patch["value"].clone();
        } else {
            target[last.as_str().unwrap()] = patch["value"].clone();
        }
    }
    let result = tokedex_catalogue::validate_model_metadata(&input);
    assert_eq!(
        result.is_ok(),
        case["valid"].as_bool().unwrap(),
        "{}: {result:?}",
        case["id"]
    );
}
