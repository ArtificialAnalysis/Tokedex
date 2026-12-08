//! A bounded cache contains validated immutable authority, never per-host execution state.
use crate::catalogue::validate_catalogue;
use crate::error::{EngineError, config};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex, OnceLock},
};
use tokedex_catalogue::Catalogue;
const MAX_PLANS: usize = 4;
const MAX_SNAPSHOT_BYTES: usize = 16 * 1024 * 1024;
struct Entry {
    snapshot: String,
    catalogue: Arc<Catalogue>,
}
struct Plans {
    // Retain the complete immutable installed authority once for this cache context.
    _installed_snapshot: String,
    entries: Mutex<VecDeque<Entry>>,
}
static PLANS: OnceLock<Result<Plans, String>> = OnceLock::new();
static BUNDLED: OnceLock<Result<Arc<Catalogue>, String>> = OnceLock::new();
pub(super) fn admit(authority: Option<Value>) -> Result<Arc<Catalogue>, EngineError> {
    let Some(authority) = authority else {
        // `Catalogue::bundled` has checked every seal and link of the runtime, the
        // provider facts and the resolved routers, so those bytes are the ones the
        // crate was built with. Validation is a function of that content alone, so
        // this crate's
        // `bundled_catalogue_passes_the_validation_that_serving_it_skips` test runs it
        // instead of every process. A supplied authority is validated below.
        return BUNDLED
            .get_or_init(|| {
                Catalogue::bundled()
                    .map(|bundled| Arc::new(bundled.clone()))
                    .map_err(|e| e.to_string())
            })
            .clone()
            .map_err(|e| config(&e));
    };
    let plans = PLANS
        .get_or_init(|| {
            let bundled = Catalogue::bundled().map_err(|error| error.to_string())?;
            let schema = Catalogue::canonical_ir().map_err(|error| error.to_string())?;
            let installed_snapshot = serde_json::to_string(
                &json!({"runtime":bundled.runtime(),"facts":bundled.facts(),"schema":schema}),
            )
            .map_err(|error| error.to_string())?;
            Ok(Plans {
                _installed_snapshot: installed_snapshot,
                entries: Mutex::default(),
            })
        })
        .as_ref()
        .map_err(|error| config(error))?;
    // Every supplied byte of content participates; claimed seals are never cache keys.
    // Different object order may miss this cache and undergo full validation again.
    let snapshot = serde_json::to_string(&authority)
        .map_err(|_| config("cannot snapshot supplied authority"))?;
    let cache = &plans.entries;
    if let Some(catalogue) = cache
        .lock()
        .expect("admitted catalogue cache")
        .iter()
        .find(|entry| entry.snapshot == snapshot)
        .map(|entry| entry.catalogue.clone())
    {
        return Ok(catalogue);
    }
    let catalogue = Arc::new(validate_catalogue(authority)?);
    if snapshot.len() <= MAX_SNAPSHOT_BYTES {
        let mut plans = cache.lock().expect("admitted catalogue cache");
        // A racing validation is harmless; retain only one immutable snapshot.
        if !plans.iter().any(|entry| entry.snapshot == snapshot) {
            while plans.len() >= MAX_PLANS
                || plans
                    .iter()
                    .map(|entry| entry.snapshot.len())
                    .sum::<usize>()
                    + snapshot.len()
                    > MAX_SNAPSHOT_BYTES
            {
                plans.pop_front();
            }
            plans.push_back(Entry {
                snapshot,
                catalogue: catalogue.clone(),
            });
        }
    }
    Ok(catalogue)
}
