//! A `KeyWrapper` for tests and local development. Port of
//! `credential-envelope/src/in-memory-key-wrapper.ts`.
//!
//! It stands in for a KMS, so it reproduces the two behaviours the security
//! properties actually rest on:
//!
//!   1. ENCRYPTION CONTEXT IS BINDING. A DEK wrapped under one context cannot be
//!      unwrapped under another. Implemented by deriving the wrapping key from
//!      HKDF(KEK generation, info = canonical context) AND passing the same
//!      bytes as AES-GCM additional data — either one alone would do; both make
//!      the failure unambiguous.
//!   2. ROTATION RETAINS OLD GENERATIONS. `rotate_kek()` mints a new generation
//!      and bumps the version, but every previous generation stays available for
//!      unwrap, exactly as a KMS keeps old backing keys for Decrypt. That is
//!      what lets a not-yet-rewrapped envelope keep opening during a rotation
//!      walk.
//!
//! NOT FOR PRODUCTION: the KEK lives in this process's heap. There is no HSM, no
//! IAM policy on the unwrap, and no audit trail.

use std::collections::BTreeMap;
use std::sync::Mutex;

use rand::RngCore as _;
use sha2::{Digest as _, Sha256};
use zeroize::Zeroizing;

use crate::aad::{EncryptionContext, KEK_ID_CONTEXT_KEY, KEK_VERSION_CONTEXT_KEY};
use crate::envelope::DEK_BYTES;
use crate::errors::EnvelopeError;
use crate::key_wrapper::{GeneratedDataKey, KeyWrapper, RewrappedDataKey};
use crate::wrap::{WRAP_NONCE_BYTES, unwrap_dek, wrap_dek};

const KEK_BYTES: usize = 32;
const FIRST_VERSION: u64 = 1;

/// Development-only options.
#[derive(Debug, Clone, Default)]
pub struct InMemoryKeyWrapperOptions {
    /// Stable identity for this "key". Rotation bumps the version, never the id
    /// — as with a KMS key ARN.
    pub kek_id: Option<String>,
    /// DEVELOPMENT ONLY. Derive the KEK generations deterministically from this
    /// seed instead of minting random ones, so a process restart can still open
    /// envelopes written by the previous run. A seeded KEK is by definition
    /// reproducible by anyone holding the seed, so this must never carry a real
    /// credential.
    pub dev_seed: Option<Vec<u8>>,
}

struct State {
    /// Key material per generation. Populated eagerly when random, lazily when
    /// seeded.
    generations: BTreeMap<u64, Zeroizing<Vec<u8>>>,
    /// Which generations exist at all — the seeded mode derives their bytes on
    /// demand.
    versions: Vec<u64>,
    current_version: u64,
}

pub struct InMemoryKeyWrapper {
    kek_id: String,
    dev_seed: Option<Vec<u8>>,
    state: Mutex<State>,
}

impl InMemoryKeyWrapper {
    /// A wrapper with a random KEK and a random id.
    #[must_use]
    pub fn new() -> Self {
        Self::with_options(InMemoryKeyWrapperOptions::default())
    }

    #[must_use]
    pub fn with_options(options: InMemoryKeyWrapperOptions) -> Self {
        let kek_id = options.kek_id.unwrap_or_else(|| {
            let mut suffix = [0_u8; 8];
            rand::rngs::OsRng.fill_bytes(&mut suffix);
            format!("urn:tokedex:in-memory-kek:{}", hex(&suffix))
        });
        let mut generations = BTreeMap::new();
        if options.dev_seed.is_none() {
            generations.insert(FIRST_VERSION, random_kek());
        }
        Self {
            kek_id,
            dev_seed: options.dev_seed,
            state: Mutex::new(State {
                generations,
                versions: vec![FIRST_VERSION],
                current_version: FIRST_VERSION,
            }),
        }
    }

    #[must_use]
    pub fn kek_id(&self) -> &str {
        &self.kek_id
    }

    /// The generation new envelopes are sealed under.
    ///
    /// # Panics
    /// If the state mutex was poisoned by a panic in another thread.
    #[must_use]
    pub fn kek_version(&self) -> u64 {
        self.state
            .lock()
            .expect("in-memory KEK state")
            .current_version
    }

    /// Mint the next KEK generation, keeping every older one available for
    /// unwrap.
    ///
    /// # Panics
    /// If the state mutex was poisoned by a panic in another thread.
    pub fn rotate_kek(&self) -> u64 {
        let mut state = self.state.lock().expect("in-memory KEK state");
        let next = state.current_version + 1;
        state.versions.push(next);
        if self.dev_seed.is_none() {
            state.generations.insert(next, random_kek());
        }
        state.current_version = next;
        next
    }

    /// Key material for one generation. Seeded mode derives it as
    /// `SHA-256(seed || "tokedex/in-memory-kek/vN")` and caches it, so the
    /// same seed reproduces the same generations in the same order across
    /// restarts.
    fn generation(
        &self,
        state: &mut State,
        version: u64,
    ) -> Result<Zeroizing<Vec<u8>>, EnvelopeError> {
        if let Some(cached) = state.generations.get(&version) {
            return Ok(cached.clone());
        }
        let Some(seed) = self.dev_seed.as_ref() else {
            return Err(EnvelopeError::schema(format!(
                "Unknown KEK version {version}."
            )));
        };
        if !state.versions.contains(&version) {
            return Err(EnvelopeError::schema(format!(
                "Unknown KEK version {version}."
            )));
        }
        let mut hasher = Sha256::new();
        hasher.update(seed);
        hasher.update(format!("tokedex/in-memory-kek/v{version}").as_bytes());
        let derived = Zeroizing::new(hasher.finalize().to_vec());
        state.generations.insert(version, derived.clone());
        Ok(derived)
    }
}

impl Default for InMemoryKeyWrapper {
    fn default() -> Self {
        Self::new()
    }
}

impl KeyWrapper for InMemoryKeyWrapper {
    fn generate_data_key(
        &self,
        encryption_context: &EncryptionContext,
    ) -> Result<GeneratedDataKey, EnvelopeError> {
        let mut state = self.state.lock().expect("in-memory KEK state");
        let version = state.current_version;
        let context = encryption_context.with_kek_identity(&self.kek_id, version)?;
        let generation = self.generation(&mut state, version)?;
        let mut dek = Zeroizing::new(vec![0_u8; DEK_BYTES]);
        rand::rngs::OsRng.fill_bytes(&mut dek);
        let wrapped_key = wrap_dek(&generation, &dek, &context)?;
        Ok(GeneratedDataKey {
            plaintext_key: dek,
            wrapped_key,
            kek_id: self.kek_id.clone(),
            kek_version: version,
        })
    }

    fn unwrap_data_key(
        &self,
        wrapped: &[u8],
        encryption_context: &EncryptionContext,
    ) -> Result<Zeroizing<Vec<u8>>, EnvelopeError> {
        // The context is used VERBATIM (the port's contract): the caller built
        // it from what the envelope claims, so a forged kekVersion selects a
        // generation whose derived key cannot open this blob — and a forged
        // kekId is rejected outright, the way KMS refuses a blob minted by a
        // different key.
        let claimed_kek_id = encryption_context.get(KEK_ID_CONTEXT_KEY);
        if claimed_kek_id != Some(self.kek_id.as_str()) {
            return Err(EnvelopeError::not_authentic(format!(
                "Wrapped key claims KEK {}, which this wrapper does not hold.",
                quoted(claimed_kek_id)
            )));
        }
        let raw_version = encryption_context.get(KEK_VERSION_CONTEXT_KEY);
        let claimed_version = raw_version.and_then(|text| text.parse::<u64>().ok());
        let mut state = self.state.lock().expect("in-memory KEK state");
        let known = claimed_version.is_some_and(|version| state.versions.contains(&version));
        if !known {
            return Err(EnvelopeError::not_authentic(format!(
                "Unknown KEK version {}.",
                quoted(raw_version)
            )));
        }
        if wrapped.len() <= WRAP_NONCE_BYTES {
            return Err(EnvelopeError::not_authentic(
                "Wrapped data key is truncated.",
            ));
        }
        let generation = self.generation(&mut state, claimed_version.unwrap_or_default())?;
        unwrap_dek(&generation, wrapped, encryption_context)
    }

    fn supports_rewrap(&self) -> bool {
        true
    }

    fn rewrap_data_key(
        &self,
        wrapped: &[u8],
        source_context: &EncryptionContext,
        base_context: &EncryptionContext,
    ) -> Result<RewrappedDataKey, EnvelopeError> {
        let dek = self.unwrap_data_key(wrapped, source_context)?;
        let mut state = self.state.lock().expect("in-memory KEK state");
        let version = state.current_version;
        let destination_context = base_context.with_kek_identity(&self.kek_id, version)?;
        let generation = self.generation(&mut state, version)?;
        let wrapped_key = wrap_dek(&generation, &dek, &destination_context)?;
        Ok(RewrappedDataKey {
            wrapped_key,
            kek_id: self.kek_id.clone(),
            kek_version: version,
        })
    }
}

fn random_kek() -> Zeroizing<Vec<u8>> {
    let mut bytes = Zeroizing::new(vec![0_u8; KEK_BYTES]);
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A context value as JSON text for an error message — TS builds the same
/// strings with `JSON.stringify`, including `undefined` for an absent key.
fn quoted(value: Option<&str>) -> String {
    value.map_or_else(
        || "undefined".to_owned(),
        |text| serde_json::Value::String(text.to_owned()).to_string(),
    )
}
