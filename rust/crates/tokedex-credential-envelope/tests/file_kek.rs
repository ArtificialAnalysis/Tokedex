//! The local-file KEK tier. Port of the battery in
//! `credential-envelope-file/src/file-key-wrapper.test.ts`.
//!
//! RESTART SURVIVAL IS THE PROPERTY THIS TIER EXISTS FOR, and it is the one an
//! in-process test can accidentally fake: a wrapper that kept its KEK in the
//! heap would pass every "seal then open" test ever written. So the restart
//! tests here DROP the wrapper entirely and build a new one from nothing but the
//! `0600` file on disk. If the file were not the source of truth, they fail.
//!
//! The other half is fail-closed: a KEK that cannot be established must stop the
//! write, never fall back to a per-process key (which orphans every envelope
//! written under it) and never fall back to plaintext.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use tokedex_credential_envelope::{
    EnvelopeAad, EnvelopeError, FileKeyWrapper, FileKeyWrapperOptions, KEK_FILE_FORMAT,
    KEK_FILE_NAME, open_envelope, rewrap_envelope, seal_envelope, serialize_envelope,
};

const SECRET: &[u8] = b"sk-live-provider-credential-abc123";

/// A unique temp directory for one test (no temp-dir crate dependency), matching
/// the convention in `gateway/src/config/store.rs`.
fn temp_dir(tag: &str) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("aa-file-kek-{}-{tag}-{n}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn aad(binding: &str) -> EnvelopeAad {
    EnvelopeAad {
        tenant_id: "acme".to_owned(),
        credential_binding_id: binding.to_owned(),
        provider_slot: "gateway/env-binding".to_owned(),
        credential_version: 1,
        schema_version: 1,
    }
}

fn wrapper_in(dir: &Path) -> FileKeyWrapper {
    FileKeyWrapper::open(&FileKeyWrapperOptions::new(dir.to_path_buf()))
        .expect("custody establishes")
}

// ── Restart survival ────────────────────────────────────────────────────────

/// THE headline property: seal, DROP the wrapper, rebuild from the same file,
/// and the credential still opens.
#[test]
fn a_rebuilt_wrapper_opens_what_the_previous_one_sealed() {
    let dir = temp_dir("restart");

    let envelope = {
        let first = wrapper_in(&dir);
        seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &first).expect("seals")
        // `first` is dropped here — nothing of it survives into the next block.
    };

    let restarted = wrapper_in(&dir);
    assert_eq!(
        open_envelope(&envelope, &aad("OPENAI_API_KEY"), &restarted)
            .expect("a restart must not lose the credential")
            .as_slice(),
        SECRET
    );
}

/// The paired negative that proves the test above is not self-satisfying: a
/// wrapper built over a DIFFERENT directory holds a different KEK, and must not
/// open the same envelope. Without this, an implementation that ignored the KEK
/// file entirely would also pass the restart test.
#[test]
fn a_wrapper_over_another_directory_does_not_open_it() {
    let dir = temp_dir("mine");
    let envelope = seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &wrapper_in(&dir)).expect("seals");

    let elsewhere = temp_dir("theirs");
    let error = open_envelope(&envelope, &aad("OPENAI_API_KEY"), &wrapper_in(&elsewhere))
        .expect_err("another install's KEK must not open it");
    assert!(
        matches!(error, EnvelopeError::DataKeyNotAuthentic(_)),
        "expected a tamper alarm, got {error}"
    );
}

/// A restart must ALSO reuse the same kekId — it is written into every envelope
/// and every encryption context, so a re-derived one would orphan every row.
#[test]
fn the_kek_identity_is_read_back_not_reminted() {
    let dir = temp_dir("identity");
    let (id, version) = {
        let first = wrapper_in(&dir);
        (first.kek_id().to_owned(), first.kek_version())
    };
    let restarted = wrapper_in(&dir);
    assert_eq!(restarted.kek_id(), id);
    assert_eq!(restarted.kek_version(), version);
    assert!(
        id.starts_with("urn:tokedex:file-kek:"),
        "a minted id should be recognisable: {id}"
    );
}

// ── Custody shape ───────────────────────────────────────────────────────────

#[test]
fn the_kek_file_is_0600_in_a_0700_directory() {
    let dir = temp_dir("modes");
    let wrapper = wrapper_in(&dir);
    assert_eq!(wrapper.path(), dir.join(KEK_FILE_NAME));

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let file_mode = fs::metadata(wrapper.path())
            .expect("stat")
            .permissions()
            .mode()
            & 0o777;
        let dir_mode = fs::metadata(&dir).expect("stat").permissions().mode() & 0o777;
        assert_eq!(file_mode, 0o600, "the KEK file must be owner-only");
        assert_eq!(dir_mode, 0o700, "the KEK directory must be owner-only");
    }
}

/// The file is the TypeScript on-disk shape, because the two languages may share
/// one custody directory.
#[test]
fn the_kek_file_has_the_pinned_shape() {
    let dir = temp_dir("shape");
    let wrapper = wrapper_in(&dir);
    let raw = fs::read_to_string(wrapper.path()).expect("read");
    assert!(raw.ends_with("}\n"), "trailing newline, as TS writes it");

    let parsed: serde_json::Value = serde_json::from_str(&raw).expect("valid JSON");
    assert_eq!(parsed["format"], KEK_FILE_FORMAT);
    assert_eq!(parsed["currentVersion"], 1);
    assert_eq!(parsed["kekId"], wrapper.kek_id());
    let generation = parsed["generations"]["1"].as_str().expect("generation 1");
    assert_eq!(generation.len(), 64, "256 bits of hex");
    assert!(
        generation
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
        "lowercase hex only"
    );
}

/// Two wrappers over one directory adopt ONE key — the creation race must not
/// leave two installs writing envelopes under different KEKs.
#[test]
fn a_second_wrapper_adopts_the_existing_key() {
    let dir = temp_dir("race");
    let first = wrapper_in(&dir);
    let second = wrapper_in(&dir);
    assert_eq!(first.kek_id(), second.kek_id());

    let envelope = seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &first).expect("seals");
    assert_eq!(
        open_envelope(&envelope, &aad("OPENAI_API_KEY"), &second)
            .expect("the second wrapper holds the same key")
            .as_slice(),
        SECRET
    );
}

/// The creation RACE: many wrappers establishing custody at once must converge
/// on ONE key. Two processes that each decided they were the first and wrote a
/// different KEK would leave whichever lost the race unable to open the rows the
/// winner sealed.
///
/// This is what the no-clobber (`create_new`) open guards, and it is the one
/// guarantee in this file the suite can only probe rather than prove: the read
/// happens first, so the guard is reachable only through a genuine interleave.
/// Sixteen threads released together is a probe, not a proof — recorded as such
/// rather than described as coverage it does not have.
#[test]
fn concurrent_wrappers_converge_on_one_key() {
    let dir = temp_dir("concurrent");
    let ready = std::sync::Arc::new(std::sync::Barrier::new(16));
    let handles: Vec<_> = (0..16)
        .map(|_| {
            let dir = dir.clone();
            let ready = std::sync::Arc::clone(&ready);
            std::thread::spawn(move || {
                ready.wait();
                let wrapper = FileKeyWrapper::open(&FileKeyWrapperOptions::new(dir))
                    .expect("custody establishes");
                let envelope =
                    seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &wrapper).expect("seals");
                (wrapper.kek_id().to_owned(), envelope)
            })
        })
        .collect();

    let results: Vec<_> = handles
        .into_iter()
        .map(|handle| handle.join().expect("thread"))
        .collect();
    let (first_id, _) = &results[0];
    for (id, _) in &results {
        assert_eq!(id, first_id, "every wrapper must adopt the same kekId");
    }
    // Sharper than comparing ids: ONE wrapper, built afterwards from the file,
    // must open what EVERY thread sealed. A clobber leaves at least one row that
    // no surviving key can open.
    let survivor = wrapper_in(&dir);
    for (index, (_, envelope)) in results.iter().enumerate() {
        assert_eq!(
            open_envelope(envelope, &aad("OPENAI_API_KEY"), &survivor)
                .unwrap_or_else(|error| panic!("thread {index}'s row must still open: {error}"))
                .as_slice(),
            SECRET
        );
    }
}

// ── Fail closed ─────────────────────────────────────────────────────────────

/// A malformed KEK file is a HARD ERROR and is NEVER overwritten: whatever is in
/// there may be the only thing that can open the stored rows.
#[test]
fn a_malformed_kek_file_is_refused_and_left_untouched() {
    for (tag, contents) in [
        ("notjson", "{ this is not json".to_owned()),
        ("notobject", "[]".to_owned()),
        (
            "badformat",
            serde_json::json!({
                "format": "tokedex/credential-envelope/file-kek/v2",
                "kekId": "urn:x", "currentVersion": 1,
                "generations": { "1": "aa".repeat(32) }
            })
            .to_string(),
        ),
        (
            "nokekid",
            serde_json::json!({
                "format": KEK_FILE_FORMAT, "kekId": "   ", "currentVersion": 1,
                "generations": { "1": "aa".repeat(32) }
            })
            .to_string(),
        ),
        (
            "nogenerations",
            serde_json::json!({
                "format": KEK_FILE_FORMAT, "kekId": "urn:x", "currentVersion": 1,
                "generations": {}
            })
            .to_string(),
        ),
        (
            "shortkey",
            serde_json::json!({
                "format": KEK_FILE_FORMAT, "kekId": "urn:x", "currentVersion": 1,
                "generations": { "1": "aabb" }
            })
            .to_string(),
        ),
        (
            "uppercasekey",
            serde_json::json!({
                "format": KEK_FILE_FORMAT, "kekId": "urn:x", "currentVersion": 1,
                "generations": { "1": "AA".repeat(32) }
            })
            .to_string(),
        ),
        (
            "nonnumericgeneration",
            serde_json::json!({
                "format": KEK_FILE_FORMAT, "kekId": "urn:x", "currentVersion": 1,
                "generations": { "01": "aa".repeat(32) }
            })
            .to_string(),
        ),
        (
            "missingcurrent",
            serde_json::json!({
                "format": KEK_FILE_FORMAT, "kekId": "urn:x", "currentVersion": 3,
                "generations": { "1": "aa".repeat(32) }
            })
            .to_string(),
        ),
    ] {
        let dir = temp_dir(tag);
        let path = dir.join(KEK_FILE_NAME);
        fs::write(&path, &contents).expect("seed");
        let error = FileKeyWrapper::open(&FileKeyWrapperOptions::new(dir.clone()))
            .err()
            .unwrap_or_else(|| panic!("{tag}: a malformed KEK file must be refused"));
        assert!(
            error.to_string().contains("refusing to continue"),
            "{tag}: the error must say it is not falling back: {error}"
        );
        assert_eq!(
            fs::read_to_string(&path).expect("still there"),
            contents,
            "{tag}: the file must NOT have been overwritten"
        );
    }
}

/// PAIRED PRESENCE for the battery above: the same constructor, over the same
/// kind of directory, DOES establish custody for a well-formed file. Without
/// this, a constructor that always failed would pass every case above.
#[test]
fn the_same_constructor_accepts_a_well_formed_file() {
    let dir = temp_dir("wellformed");
    let created = wrapper_in(&dir);
    let raw = fs::read_to_string(created.path()).expect("read");
    drop(created);

    let reopened = FileKeyWrapper::open(&FileKeyWrapperOptions::new(dir.clone()))
        .expect("a well-formed file establishes custody");
    assert_eq!(reopened.kek_versions(), vec![1]);
    assert_eq!(
        fs::read_to_string(reopened.path()).expect("read"),
        raw,
        "reading custody must not rewrite it"
    );
}

/// A custody directory that cannot be CREATED is a hard error, not a
/// per-process key.
///
/// The obvious way to write this test — `chmod 0500` on the custody directory
/// itself — does NOT work, and the reason is worth recording: this process owns
/// that directory, an owner may always chmod, and `load_or_create` deliberately
/// tightens the directory to `0700` before touching the file (the same thing
/// `verifier_root.rs` does for the directory these two files share). So it would
/// simply re-open the directory and succeed. Written the first way, this test
/// FAILED — and the failure was the test's, not the code's. Blocking the PARENT
/// is the condition an owner cannot undo from inside `create_dir_all`.
#[test]
#[cfg(unix)]
fn a_custody_directory_that_cannot_be_created_is_fatal() {
    use std::os::unix::fs::PermissionsExt as _;
    let parent = temp_dir("nocreate");
    fs::set_permissions(&parent, fs::Permissions::from_mode(0o500)).expect("chmod");
    let dir = parent.join("custody");

    let result = FileKeyWrapper::open(&FileKeyWrapperOptions::new(dir.clone()));
    // Restore before asserting, so a failure does not leave an unremovable dir.
    fs::set_permissions(&parent, fs::Permissions::from_mode(0o700)).expect("restore");

    let error = result
        .err()
        .expect("custody that cannot be created must be fatal");
    assert!(
        error.to_string().contains("refusing to continue"),
        "{error}"
    );
    assert!(!dir.exists(), "nothing should have been created");
}

/// THE case that must never quietly mint a second KEK: custody EXISTS but cannot
/// be read. Only `NotFound` may be treated as "first run" — every other read
/// failure means there is a key there we cannot see, and writing a new one on
/// top of it would orphan every stored envelope.
///
/// Driven with a DIRECTORY at the KEK path, which fails the read as `EISDIR`
/// rather than `NotFound` without needing a permission trick an owner can undo.
#[test]
fn unreadable_existing_custody_never_mints_a_second_kek() {
    let dir = temp_dir("unreadable");
    let path = dir.join(KEK_FILE_NAME);
    fs::create_dir_all(&path).expect("occupy the KEK path");

    let error = FileKeyWrapper::open(&FileKeyWrapperOptions::new(dir.clone()))
        .err()
        .expect("unreadable custody must be fatal");
    assert!(
        error.to_string().contains("refusing to continue"),
        "{error}"
    );
    assert!(
        path.is_dir(),
        "the thing occupying the KEK path must be untouched"
    );
}

// ── Rotation ────────────────────────────────────────────────────────────────

/// Rotation retains every previous generation, and the retention is DURABLE:
/// the proof is a rebuilt wrapper opening a row sealed under generation 1.
#[test]
fn rotation_retains_generations_across_a_restart() {
    let dir = temp_dir("rotate");
    let old_envelope = {
        let wrapper = wrapper_in(&dir);
        let envelope = seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &wrapper).expect("seals");
        assert_eq!(envelope.kek_version, 1);
        assert_eq!(wrapper.rotate_kek().expect("rotates"), 2);
        assert_eq!(wrapper.kek_versions(), vec![1, 2]);
        envelope
    };

    // A fresh wrapper, from the file alone.
    let restarted = wrapper_in(&dir);
    assert_eq!(restarted.kek_version(), 2, "the rotation was persisted");
    assert_eq!(
        restarted.kek_versions(),
        vec![1, 2],
        "generation 1 must still be on disk — losing it is unrecoverable"
    );
    assert_eq!(
        open_envelope(&old_envelope, &aad("OPENAI_API_KEY"), &restarted)
            .expect("a not-yet-rewrapped row keeps opening")
            .as_slice(),
        SECRET
    );

    // The rotation walk moves it, ciphertext untouched, and it survives another
    // restart.
    let rewrapped = rewrap_envelope(&old_envelope, &restarted).expect("rewraps");
    assert_eq!(rewrapped.kek_version, 2);
    assert_eq!(rewrapped.ciphertext, old_envelope.ciphertext);
    drop(restarted);

    assert_eq!(
        open_envelope(&rewrapped, &aad("OPENAI_API_KEY"), &wrapper_in(&dir))
            .expect("opens after rotation and restart")
            .as_slice(),
        SECRET
    );
}

/// A new seal after rotation uses the CURRENT generation, and still opens after
/// a restart — the other half of the rotation story.
#[test]
fn a_seal_after_rotation_uses_the_new_generation() {
    let dir = temp_dir("postrotate");
    let envelope = {
        let wrapper = wrapper_in(&dir);
        wrapper.rotate_kek().expect("rotates");
        seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &wrapper).expect("seals")
    };
    assert_eq!(envelope.kek_version, 2);
    assert_eq!(
        open_envelope(&envelope, &aad("OPENAI_API_KEY"), &wrapper_in(&dir))
            .expect("opens")
            .as_slice(),
        SECRET
    );
}

/// The rotation write is atomic and leaves no debris — a `.tmp-` file left
/// behind in a `0700` custody directory is stray key material.
#[test]
fn rotation_leaves_no_temporary_key_material_behind() {
    let dir = temp_dir("atomic");
    let wrapper = wrapper_in(&dir);
    wrapper.rotate_kek().expect("rotates");
    let stray: Vec<String> = fs::read_dir(&dir)
        .expect("readdir")
        .filter_map(Result::ok)
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name != KEK_FILE_NAME)
        .collect();
    assert!(
        stray.is_empty(),
        "custody directory holds debris: {stray:?}"
    );
}

// ── What lands on disk ──────────────────────────────────────────────────────

/// The credential is nowhere in the custody directory — not in the KEK file, and
/// not in the serialized envelope — but still opens. Absence AND presence.
#[test]
fn no_plaintext_credential_reaches_the_custody_directory() {
    let dir = temp_dir("noplaintext");
    let wrapper = wrapper_in(&dir);
    let envelope = seal_envelope(SECRET, &aad("OPENAI_API_KEY"), &wrapper).expect("seals");
    let stored =
        serde_json::to_string(&serialize_envelope(&envelope).expect("serializes")).expect("json");
    let secret = std::str::from_utf8(SECRET).expect("utf-8");

    for entry in fs::read_dir(&dir).expect("readdir") {
        let path = entry.expect("entry").path();
        let contents = fs::read(&path).expect("read");
        assert!(
            !contents
                .windows(SECRET.len())
                .any(|window| window == SECRET),
            "{} contains the raw credential",
            path.display()
        );
    }
    assert!(!stored.contains(secret), "the stored envelope carries it");
    assert_eq!(
        open_envelope(&envelope, &aad("OPENAI_API_KEY"), &wrapper)
            .expect("still opens")
            .as_slice(),
        SECRET,
        "and it is still recoverable — the absence above is not loss"
    );
}
