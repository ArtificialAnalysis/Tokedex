use serde_json::Value;

/// Every conversation item with its path: `instructions` holds them as well as `input`.
pub fn pathed_items(request: &Value) -> impl Iterator<Item = (&Value, String)> {
    ["instructions", "input"].into_iter().flat_map(|field| {
        request[field]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .map(move |(index, item)| (item, format!("$.{field}[{index}]")))
    })
}
