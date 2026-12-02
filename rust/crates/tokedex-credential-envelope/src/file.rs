//! KEK custody in a LOCAL FILE — the zero-config OSS default. Port of
//! `@tokedex/credential-envelope-file`.
//!
//! WHY THIS EXISTS. Virtual keys already need no key-management service: they
//! are verifier-stored under a local `verifier-root.key`. Only BYOK provider
//! keys need a reversible envelope, so only they need something to hold a KEK —
//! and without this file there are exactly two holders: a real KMS (needs an
//! account, a key, and IAM) and [`crate::InMemoryKeyWrapper`], whose own header
//! says NOT FOR PRODUCTION because every stored envelope becomes undecryptable
//! the moment the process restarts. A self-hoster who wanted BYOK to survive a
//! restart would otherwise have to bring a KMS.
//!
//! ─────────────────────────────────────────────────────────────────────────────
//! THREAT MODEL — STATED, NOT IMPLIED. THIS IS THE LOAD-BEARING PART OF THE FILE.
//!
//! The KEK is 32 random bytes in a `0600` file inside a `0700` directory, beside
//! the store whose rows it opens. So:
//!
//!   IT DEFENDS AGAINST — and these are most real breaches:
//!     · a stolen or dumped store file, a leaked backup, a volume snapshot
//!     · a config file, a row, or an envelope pasted into an issue or a chat
//!     · credentials that reach logs, traces, or an error body
//!     · anyone who reaches the storage layer WITHOUT reaching the filesystem
//!
//!   IT DOES NOT DEFEND AGAINST:
//!     · an attacker who can read the filesystem as the user running the
//!       gateway. If they can read the store, they can read the key file next
//!       to it. There is no HSM here, and no way to pretend otherwise.
//!     · a root-level compromise, a stolen laptop with an unencrypted disk, or
//!       a process memory dump.
//!
//! That is a real, useful tier — most credential disclosures are a copied
//! database, not a filesystem foothold — and it is only honest BECAUSE it is
//! labelled.
//! ─────────────────────────────────────────────────────────────────────────────
//!
//! CUSTODY SHAPE — COPIED DELIBERATELY FROM `gateway/src/auth/verifier_root.rs`:
//! 32 random bytes, hex, `0600` file in a `0700` dir, load-or-create on first
//! use, and NO EPHEMERAL FALLBACK. A KEK file that cannot be established —
//! unwritable directory, unreadable file, malformed contents — is a HARD ERROR.
//! A per-process fallback KEK would mean every envelope written during that
//! window is sealed under a key that ceases to exist at shutdown, and every
//! envelope written before it stops opening. The install would look healthy
//! while destroying credentials. Refusing to start is the loud, correct failure.
//!
//! A malformed file is NEVER overwritten, for the same reason
//! `verifier-root.key` is not: whatever is in there may be the only thing that
//! can open the stored rows. Stop and let a human look.
//!
//! ONE DIFFERENCE FROM THE VERIFIER ROOT: this key rotates. The file holds a map
//! of GENERATIONS and every past generation is retained for unwrap, mirroring a
//! KMS keeping old backing keys for Decrypt — that retention is what lets a
//! not-yet-rewrapped row keep opening while a rotation walk is halfway through.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rand::RngCore as _;
use serde_json::{Map, Value};
use zeroize::Zeroizing;

use crate::aad::{EncryptionContext, KEK_ID_CONTEXT_KEY, KEK_VERSION_CONTEXT_KEY};
use crate::durable_publish::{
    PublishMode, durable_publish, restrict_secret_path, with_exclusive_file_lock,
};
use crate::envelope::DEK_BYTES;
use crate::errors::EnvelopeError;
use crate::key_wrapper::{GeneratedDataKey, KeyWrapper, RewrappedDataKey};
use crate::wrap::{WRAP_NONCE_BYTES, unwrap_dek, wrap_dek};

const DIR_MODE: u32 = 0o700;
const FILE_MODE: u32 = 0o600;
const KEK_BYTES: usize = 32;
const FIRST_VERSION: u64 = 1;

/// The sentinel that serialises rotation, beside the file it protects
/// (`credential-kek.json.rotate-lock`). Same name in all three languages: it is
/// one on-disk protocol, and a lock only excludes holders that agree on its
/// name.
const ROTATION_LOCK_SUFFIX: &str = ".rotate-lock";

/// Default file name inside the custody directory.
pub const KEK_FILE_NAME: &str = "credential-kek.json";

/// Format tag written into the file and checked on load.
///
/// It is a version, not decoration: the generation map is on-disk key material
/// whose layout can never change silently. A future v2 must be recognised and
/// either migrated deliberately or refused — not misread as a v1 and used to
/// derive the wrong wrapping keys.
pub const KEK_FILE_FORMAT: &str = "tokedex/credential-envelope/file-kek/v1";

/// Custody could not be established. ALWAYS fatal — see the module header: there
/// is no degraded mode, because every degraded mode loses credentials.
#[derive(Debug)]
pub struct FileKekError {
    message: String,
}

impl FileKekError {
    fn new(message: impl std::fmt::Display) -> Self {
        Self {
            message: format!(
                "{message} The local-file KEK is required to seal or open any BYOK credential; \
                 refusing to continue rather than fall back to a per-process key that would \
                 orphan every envelope written under it."
            ),
        }
    }
}

impl std::fmt::Display for FileKekError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for FileKekError {}

impl From<std::io::Error> for FileKekError {
    /// So the shared `with_exclusive_file_lock` can surface a held or
    /// unreachable rotation sentinel as this module's own hard custody error.
    /// The lock's message already names the file to delete, which is the whole
    /// recovery instruction.
    fn from(error: std::io::Error) -> Self {
        Self::new(format!("{error}."))
    }
}

impl From<FileKekError> for EnvelopeError {
    /// A custody failure reaching the `KeyWrapper` seam is a wrapper failure —
    /// the same classification TypeScript gives it when `callWrapper` catches a
    /// `FileKekUnavailableError`. It is NOT a tamper alarm, so it must never be
    /// confused with [`EnvelopeError::DataKeyNotAuthentic`].
    fn from(error: FileKekError) -> Self {
        Self::KeyWrapper {
            operation: "reach the local-file KEK".to_owned(),
            cause: Box::new(error),
        }
    }
}

/// How to find the KEK file.
#[derive(Debug, Clone)]
pub struct FileKeyWrapperOptions {
    /// Directory holding the KEK file. Created `0700` if absent.
    pub dir: PathBuf,
    /// File name inside `dir`. Defaults to [`KEK_FILE_NAME`].
    pub file_name: Option<String>,
    /// Identity stamped into the file WHEN IT IS FIRST CREATED, and from then on
    /// read back from it rather than re-derived. It is written into every
    /// envelope and every encryption context, so it has to keep meaning the same
    /// key forever — the same rule as an AWS key ARN.
    pub kek_id: Option<String>,
}

impl FileKeyWrapperOptions {
    /// Defaults for a directory.
    #[must_use]
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self {
            dir: dir.into(),
            file_name: None,
            kek_id: None,
        }
    }
}

/// The parsed file contents.
struct KekFile {
    kek_id: String,
    current_version: u64,
    generations: BTreeMap<u64, Zeroizing<Vec<u8>>>,
}

pub struct FileKeyWrapper {
    path: PathBuf,
    kek_id: String,
    state: Mutex<KekState>,
}

struct KekState {
    current_version: u64,
    generations: BTreeMap<u64, Zeroizing<Vec<u8>>>,
}

impl FileKeyWrapper {
    /// Load-or-create, EAGERLY. Custody problems surface when the wrapper is
    /// built — at control-plane startup — rather than on the first credential
    /// write, when the operator is furthest from the cause and a request is
    /// already in flight.
    ///
    /// # Errors
    /// [`FileKekError`] when the directory cannot be created, the file cannot be
    /// read or written, or an EXISTING file is malformed. There is deliberately
    /// no fallback arm.
    pub fn open(options: &FileKeyWrapperOptions) -> Result<Self, FileKekError> {
        let path = options
            .dir
            .join(options.file_name.as_deref().unwrap_or(KEK_FILE_NAME));
        let contents = load_or_create(&options.dir, &path, options.kek_id.as_deref())?;
        Ok(Self {
            path,
            kek_id: contents.kek_id,
            state: Mutex::new(KekState {
                current_version: contents.current_version,
                generations: contents.generations,
            }),
        })
    }

    /// Where custody actually lives — for the startup line and for error text.
    #[must_use]
    pub fn path(&self) -> &Path {
        &self.path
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
        self.state.lock().expect("KEK state").current_version
    }

    /// Every generation this wrapper can still unwrap under, ascending.
    ///
    /// # Panics
    /// If the state mutex was poisoned by a panic in another thread.
    #[must_use]
    pub fn kek_versions(&self) -> Vec<u64> {
        self.state
            .lock()
            .expect("KEK state")
            .generations
            .keys()
            .copied()
            .collect()
    }

    /// Mint the next generation and persist it, KEEPING every older one.
    ///
    /// Persisted BEFORE it is used, and published through the durable replace, so
    /// a crash mid-rotation leaves either the old file or the new one — never a
    /// truncated file that has lost the generation the stored rows were sealed
    /// under. Losing a generation is unrecoverable data loss.
    ///
    /// ── NEVER WRITE A MAP COMPUTED FROM THIS PROCESS'S VIEW. ────
    ///
    /// The atomic publish makes each write whole; it does NOT make the
    /// read-modify-write whole. `self.state` is a snapshot taken when this
    /// wrapper was constructed, and a second holder of the same file — another
    /// gateway process, a CLI verb, a rotation walk — may have rotated since.
    /// Both would compute the same "next" version from the same stale N, both
    /// would publish a well-formed file, and the second `rename` would DELETE
    /// the first's key material. Every row sealed under it becomes permanently
    /// undecryptable.
    ///
    /// So the whole sequence runs under a cross-process lock (see
    /// [`crate::durable_publish::ExclusiveFileLock`] for why an `O_EXCL` sentinel and not a
    /// timeout-broken one), and inside it the ON-DISK file is re-read and
    /// treated as the truth:
    ///
    ///   1. RELOAD — whatever is there now, not what we remember.
    ///   2. MERGE — the union of disk and this process's set, so a generation
    ///      that only we hold (an earlier crash between our publish and someone
    ///      else's) is restored rather than dropped.
    ///   3. ADVANCE past the HIGHEST version in the merged set, not past ours,
    ///      so the number we mint cannot already be in use.
    ///   4. PUBLISH atomically, then adopt the merge into memory.
    ///
    /// There is no retry loop and no CAS: the lock makes the read-modify-write
    /// exclusive, so there is no concurrent change left to detect.
    ///
    /// # Errors
    /// [`FileKekError`] when the lock is held, the file cannot be re-read, its
    /// identity changed underneath us, or the new file cannot be written. The
    /// in-memory state is left UNCHANGED in that case, so the wrapper keeps
    /// using the generation that is actually on disk.
    ///
    /// # Panics
    /// If the state mutex was poisoned by a panic in another thread.
    pub fn rotate_kek(&self) -> Result<u64, FileKekError> {
        let lock_path = self.path.with_file_name(format!(
            "{}{ROTATION_LOCK_SUFFIX}",
            self.path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or(KEK_FILE_NAME)
        ));
        with_exclusive_file_lock(&lock_path, || self.rotate_under_lock())
    }

    fn rotate_under_lock(&self) -> Result<u64, FileKekError> {
        // The in-process mutex is taken INSIDE the file lock, not around it: two
        // threads of one process must queue on the sentinel exactly as two
        // processes do, so the cross-process path is the one the suite exercises.
        let mut state = self.state.lock().expect("KEK state");

        let raw = fs::read_to_string(&self.path).map_err(|error| {
            FileKekError::new(format!(
                "Could not read the KEK file {}: {error}.",
                self.path.display()
            ))
        })?;
        let on_disk = parse_kek_file(&raw, &self.path)?;
        if on_disk.kek_id != self.kek_id {
            // Custody was REPLACED underneath us — a restored backup, a different
            // install's file copied in. Rotating would staple a generation onto a
            // key whose identity our envelopes do not name. Stop and let a human
            // look.
            return Err(FileKekError::new(format!(
                "The KEK file {} now holds a different key identity than the one this process \
                 loaded, so its generations are not ours to extend.",
                self.path.display()
            )));
        }

        // Disk first, and disk WINS a collision: it is what every other holder is
        // reading. A collision can only arise from a pre-fix orphaning, where one
        // of the two is already lost; preferring the shared view keeps the file
        // consistent with what other processes have, and our own copy stays
        // openable in `state.generations` for this process's lifetime.
        let mut merged = on_disk.generations;
        for (version, material) in &state.generations {
            merged.entry(*version).or_insert_with(|| material.clone());
        }

        let following = merged.keys().copied().max().unwrap_or(FIRST_VERSION) + 1;
        merged.insert(following, random_bytes(KEK_BYTES));

        write_atomically(&self.path, &self.kek_id, following, &merged)?;
        state.generations = merged;
        state.current_version = following;
        Ok(following)
    }

    fn generation(
        state: &KekState,
        version: u64,
        path: &Path,
    ) -> Result<Zeroizing<Vec<u8>>, EnvelopeError> {
        state.generations.get(&version).cloned().ok_or_else(|| {
            FileKekError::new(format!(
                "KEK generation {version} is not loaded from {}.",
                path.display()
            ))
            .into()
        })
    }
}

impl KeyWrapper for FileKeyWrapper {
    fn generate_data_key(
        &self,
        encryption_context: &EncryptionContext,
    ) -> Result<GeneratedDataKey, EnvelopeError> {
        let state = self.state.lock().expect("KEK state");
        let version = state.current_version;
        let context = encryption_context.with_kek_identity(&self.kek_id, version)?;
        let generation = Self::generation(&state, version, &self.path)?;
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
        // The context is used VERBATIM — the port's contract. The caller built
        // it from what the envelope CLAIMS, so a forged kekVersion selects a
        // generation whose derived key cannot open this blob, and a forged kekId
        // is refused outright the way a KMS refuses a blob minted under a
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
        let state = self.state.lock().expect("KEK state");
        let generation = claimed_version.and_then(|version| state.generations.get(&version));
        let Some(generation) = generation else {
            return Err(EnvelopeError::not_authentic(format!(
                "Unknown KEK version {}.",
                quoted(raw_version)
            )));
        };
        if wrapped.len() <= WRAP_NONCE_BYTES {
            return Err(EnvelopeError::not_authentic(
                "Wrapped data key is truncated.",
            ));
        }
        unwrap_dek(generation, wrapped, encryption_context)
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
        let state = self.state.lock().expect("KEK state");
        let version = state.current_version;
        let destination_context = base_context.with_kek_identity(&self.kek_id, version)?;
        let generation = Self::generation(&state, version, &self.path)?;
        let wrapped_key = wrap_dek(&generation, &dek, &destination_context)?;
        Ok(RewrappedDataKey {
            wrapped_key,
            kek_id: self.kek_id.clone(),
            kek_version: version,
        })
    }
}

// --- custody -----------------------------------------------------------------

fn load_or_create(dir: &Path, path: &Path, kek_id: Option<&str>) -> Result<KekFile, FileKekError> {
    fs::create_dir_all(dir).map_err(|error| {
        FileKekError::new(format!(
            "Could not create the KEK directory {}: {error}.",
            dir.display()
        ))
    })?;
    // The directory's mode is checked whether or not it already existed:
    // `create_dir_all` does NOT apply a mode to a directory that is already
    // there, and is subject to the umask when it does create one. See
    // `restrict_secret_path`.
    restrict_custody_path(dir, DIR_MODE)?;

    match fs::read_to_string(path) {
        Ok(raw) => {
            // AFTER the read, deliberately: tightening first would turn a
            // deliberately unreadable (`0000`) file into a readable one, silently
            // repairing the very state the "custody exists and we cannot reach
            // it" arm below must report.
            restrict_custody_path(path, FILE_MODE)?;
            return parse_kek_file(&raw, path);
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            // The only tolerated read failure — it means "first run". EACCES,
            // EISDIR, EIO and friends mean custody EXISTS and we cannot reach
            // it, which is exactly the case that must NOT quietly mint a second
            // KEK on top of it.
        }
        Err(error) => {
            return Err(FileKekError::new(format!(
                "Could not read the KEK file {}: {error}.",
                path.display()
            )));
        }
    }

    let kek_id = kek_id.map_or_else(
        || format!("urn:tokedex:file-kek:{}", hex(&random_bytes(8))),
        str::to_owned,
    );
    let mut generations = BTreeMap::new();
    generations.insert(FIRST_VERSION, random_bytes(KEK_BYTES));
    let serialized = serialize(&kek_id, FIRST_VERSION, &generations);

    match publish(path, &serialized, PublishMode::NoClobber) {
        Ok(()) => Ok(KekFile {
            kek_id,
            current_version: FIRST_VERSION,
            generations,
        }),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            // Lost the creation race — adopt the winner's key rather than
            // clobbering it with the loser's. The winner's file is COMPLETE by
            // construction (see `publish`), so this read cannot observe a
            // half-written one.
            let raw = fs::read_to_string(path).map_err(|error| {
                FileKekError::new(format!(
                    "Could not read the KEK file {}: {error}.",
                    path.display()
                ))
            })?;
            parse_kek_file(&raw, path)
        }
        Err(error) => Err(FileKekError::new(format!(
            "Could not write the KEK file {}: {error}.",
            path.display()
        ))),
    }
}

/// Verify-and-tighten a custody path, re-raised as the hard custody error this
/// module promises.
///
/// [`restrict_secret_path`] is the shared implementation (the verifier root uses
/// it too); this only decides which error an operator sees.
fn restrict_custody_path(path: &Path, allowed: u32) -> Result<(), FileKekError> {
    restrict_secret_path(path, allowed).map_err(|error| {
        FileKekError::new(format!(
            "Could not restrict permissions on {}: {error}.",
            path.display()
        ))
    })
}

/// Strict validation. Every rejection below is a file we refuse to guess about,
/// because guessing means deriving a wrapping key from something other than the
/// bytes the stored rows were sealed under — which fails later, in the dark, as
/// "your credentials are corrupt" instead of here as "your KEK file is wrong".
fn parse_kek_file(raw: &str, path: &Path) -> Result<KekFile, FileKekError> {
    let parsed: Value = serde_json::from_str(raw).map_err(|error| {
        FileKekError::new(format!(
            "The KEK file {} is not valid JSON ({error}). It was NOT overwritten — it may be the \
             only key that opens the stored credentials.",
            path.display()
        ))
    })?;
    let object = parsed.as_object().ok_or_else(|| {
        FileKekError::new(format!(
            "The KEK file {} does not contain a JSON object.",
            path.display()
        ))
    })?;

    if object.get("format").and_then(Value::as_str) != Some(KEK_FILE_FORMAT) {
        return Err(FileKekError::new(format!(
            "The KEK file {} has an unexpected \"format\"; expected \"{KEK_FILE_FORMAT}\".",
            path.display()
        )));
    }
    let kek_id = object
        .get("kekId")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| {
            FileKekError::new(format!(
                "The KEK file {} has no usable \"kekId\".",
                path.display()
            ))
        })?
        .to_owned();
    let current_version = object
        .get("currentVersion")
        .and_then(Value::as_u64)
        .filter(|version| *version >= FIRST_VERSION && *version <= crate::aad::MAX_SAFE_INTEGER)
        .ok_or_else(|| {
            FileKekError::new(format!(
                "The KEK file {} has a malformed \"currentVersion\".",
                path.display()
            ))
        })?;
    let entries = object
        .get("generations")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            FileKekError::new(format!(
                "The KEK file {} has no \"generations\" map.",
                path.display()
            ))
        })?;
    if entries.is_empty() {
        return Err(FileKekError::new(format!(
            "The KEK file {} holds no KEK generations.",
            path.display()
        )));
    }

    let mut generations = BTreeMap::new();
    for (version, material) in entries {
        let parsed_version = parse_generation_key(version).ok_or_else(|| {
            FileKekError::new(format!(
                "The KEK file {} has a non-numeric generation key \"{version}\".",
                path.display()
            ))
        })?;
        // NEVER echo the value: it is key material. The version locates it.
        let bytes = material.as_str().and_then(decode_hex_key).ok_or_else(|| {
            FileKekError::new(format!(
                "Generation {version} in the KEK file {} is not a 256-bit hex key.",
                path.display()
            ))
        })?;
        generations.insert(parsed_version, bytes);
    }
    if !generations.contains_key(&current_version) {
        return Err(FileKekError::new(format!(
            "The KEK file {} names current generation {current_version}, which it does not contain.",
            path.display()
        )));
    }
    Ok(KekFile {
        kek_id,
        current_version,
        generations,
    })
}

/// `^[1-9][0-9]*$`, enumerated rather than delegated: a leading `+`, a leading
/// zero, whitespace, or an underscore must all be refused, and `str::parse`
/// accepts some of those.
fn parse_generation_key(text: &str) -> Option<u64> {
    let mut characters = text.chars();
    match characters.next() {
        Some(first) if first.is_ascii_digit() && first != '0' => {}
        _ => return None,
    }
    if !characters.all(|character| character.is_ascii_digit()) {
        return None;
    }
    text.parse()
        .ok()
        .filter(|value: &u64| *value <= crate::aad::MAX_SAFE_INTEGER)
}

/// 64 LOWERCASE hex digits. Uppercase is refused rather than accepted: two
/// spellings of one key would be one key here and a different one in a port that
/// compared the text.
fn decode_hex_key(text: &str) -> Option<Zeroizing<Vec<u8>>> {
    if text.len() != KEK_BYTES * 2
        || !text
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    {
        return None;
    }
    let mut bytes = Zeroizing::new(Vec::with_capacity(KEK_BYTES));
    for index in 0..KEK_BYTES {
        bytes.push(u8::from_str_radix(&text[index * 2..index * 2 + 2], 16).ok()?);
    }
    Some(bytes)
}

/// The on-disk JSON: two-space indent, trailing newline — the shape TypeScript's
/// `JSON.stringify(contents, null, 2) + "\n"` writes, because the two languages
/// may share one custody directory.
fn serialize(
    kek_id: &str,
    current_version: u64,
    generations: &BTreeMap<u64, Zeroizing<Vec<u8>>>,
) -> String {
    let mut map = Map::new();
    for (version, material) in generations {
        map.insert(version.to_string(), Value::String(hex(material)));
    }
    let document = serde_json::json!({
        "format": KEK_FILE_FORMAT,
        "kekId": kek_id,
        "currentVersion": current_version,
        "generations": Value::Object(map),
    });
    format!(
        "{}\n",
        serde_json::to_string_pretty(&document).unwrap_or_default()
    )
}

/// The KEK publishes through the SHARED atomic+durable writer.
///
/// The verifier root, the config store and this file therefore use ONE
/// implementation of the temp-file → fsync → atomic-link/replace → dir-fsync
/// sequence rather than a hand-copied durability routine per site.
///
/// ── WHY THE FIRST-RUN PATH IS NOT JUST `create_new` + `write` ───────────────
///
/// TypeScript's `writeFileSync(path, .., { flag: 'wx' })` — and the first draft
/// of this function — create the file and THEN write it. Those are two steps,
/// and a second process establishing custody at the same moment can read the
/// file in between: it exists, it is EMPTY, and it parses as "not valid JSON",
/// so a healthy install fails to start with "your KEK file is corrupt, it was
/// NOT overwritten" — pointing the operator at damage that does not exist.
///
/// MEASURED, NOT THEORISED: 16 threads racing to establish custody reproduced it
/// on roughly one run in five (`concurrent_wrappers_converge_on_one_key`).
///
/// `hard_link` is the fix, and it is the only primitive that gives BOTH
/// properties at once: it publishes an already-complete file in one atomic step,
/// AND it fails with `AlreadyExists` rather than clobbering — which `rename`
/// would happily do, turning a startup race into two installs holding different
/// KEKs. The loser reads a file that is whole by construction. The full
/// rationale lives in [`crate::durable_publish`].
fn publish(path: &Path, contents: &str, mode: PublishMode) -> std::io::Result<()> {
    durable_publish(path, contents, mode, FILE_MODE)
}

/// Replace the KEK file atomically. A truncated rewrite during rotation would
/// drop the generations the existing rows were sealed under, which is permanent
/// credential loss.
fn write_atomically(
    path: &Path,
    kek_id: &str,
    current_version: u64,
    generations: &BTreeMap<u64, Zeroizing<Vec<u8>>>,
) -> Result<(), FileKekError> {
    publish(
        path,
        &serialize(kek_id, current_version, generations),
        PublishMode::Replace,
    )
    .map_err(|error| {
        FileKekError::new(format!(
            "Could not rotate the KEK file {}: {error}.",
            path.display()
        ))
    })
}

fn random_bytes(length: usize) -> Zeroizing<Vec<u8>> {
    let mut bytes = Zeroizing::new(vec![0_u8; length]);
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn quoted(value: Option<&str>) -> String {
    value.map_or_else(
        || "undefined".to_owned(),
        |text| Value::String(text.to_owned()).to_string(),
    )
}
