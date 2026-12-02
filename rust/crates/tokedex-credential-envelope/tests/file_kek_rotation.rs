//! ROTATION MUST NOT ORPHAN A GENERATION. Port of the battery in
//! `credential-envelope-file/src/file-key-wrapper.test.ts`, mirroring the Python
//! port in `python/tests/credential_envelope/test_file_key_wrapper.py`.
//!
//! `rotate_kek` is a READ-MODIFY-WRITE over the on-disk generation map. The
//! atomic publish makes each write whole; it does not make the sequence whole.
//! Two holders that both read version N each publish their own N+1, the second
//! `rename` wins, and every row sealed under the loser's generation is
//! permanently unopenable — unrecoverable credential loss, not an inconvenience.
//!
//! Both arms below FAILED before the lock landed:
//!
//!   the second rotation re-minted a version that already exists on disk
//!     left: 2, right: 2
//!   two racers minted the same generation: [2, 2, 2, 2, 2, 2, 2, 2]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Barrier, Mutex};

use tokedex_credential_envelope::{
    EncryptionContext, EnvelopeAad, FileKeyWrapper, FileKeyWrapperOptions, KEK_FILE_NAME,
    KeyWrapper as _, encryption_context_from_aad, open_envelope, seal_envelope,
};

const SECRET: &[u8] = b"sk-live-provider-credential-abc123";

/// What one racer produced: the generation it minted, and a data key wrapped
/// under it. The wrapped key is the sharp part — a generation that was silently
/// destroyed shows up as a key a restarted wrapper cannot unwrap.
type RacerResult = (u64, Vec<u8>, Vec<u8>);

fn temp_dir(tag: &str) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("aa-kek-rot-{}-{tag}-{n}", std::process::id()));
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

/// THE REPRODUCTION, deterministic and single-threaded.
///
/// No timing window is needed, because the staleness is a property of the
/// in-memory view, not of an interleaving. Two wrappers load the same file at v1
/// — a second gateway process, a CLI verb run beside a running server, a
/// rotation walk holding its own handle. `left` rotates; `right`'s view is now a
/// version behind.
#[test]
fn a_rotation_from_a_stale_view_must_not_orphan_the_other_holders_generation() {
    let dir = temp_dir("stale");
    let left = wrapper_in(&dir);
    let right = wrapper_in(&dir);
    assert_eq!(left.kek_version(), 1);
    assert_eq!(right.kek_version(), 1);

    let left_version = left.rotate_kek().expect("left rotates");
    let left_sealed = seal_envelope(SECRET, &aad("ACME_KEY"), &left).expect("seals under left");
    assert_eq!(left_sealed.kek_version, left_version);

    // BEFORE THE FIX: `right` wrote {1, 2} from its stale in-memory set, so the
    // file's generation 2 became RIGHT's key and `left_sealed` could never be
    // opened again by anything. The version it mints must therefore advance past
    // what is already ON DISK, not past what this process remembers.
    let right_version = right.rotate_kek().expect("right rotates");
    assert_ne!(
        right_version, left_version,
        "the second rotation re-minted a version that already exists on disk"
    );
    let right_sealed =
        seal_envelope(SECRET, &aad("GLOBEX_KEY"), &right).expect("seals under right");

    // The assertion that actually matters — a RESTART, holding nothing but the
    // file, must still open BOTH. This is the "unrecoverable data loss" arm.
    let restarted = wrapper_in(&dir);
    let mut expected = vec![1, left_version, right_version];
    expected.sort_unstable();
    expected.dedup();
    assert_eq!(restarted.kek_versions(), expected);
    assert_eq!(
        open_envelope(&left_sealed, &aad("ACME_KEY"), &restarted)
            .expect("the first rotation's generation was orphaned")
            .as_slice(),
        SECRET
    );
    assert_eq!(
        open_envelope(&right_sealed, &aad("GLOBEX_KEY"), &restarted)
            .expect("the second rotation's generation was orphaned")
            .as_slice(),
        SECRET
    );
    let _ = fs::remove_dir_all(&dir);
}

/// The concurrent half, which the deterministic test above cannot reach.
///
/// The read-modify-write must be mutually EXCLUSIVE, not merely reloading. Eight
/// racers released together into `rotate_kek()` — without the lock they
/// interleave read→write and generations vanish; with it every racer observes
/// its predecessor's file.
#[test]
fn rotations_are_serialised_across_threads_so_every_generation_survives() {
    let dir = temp_dir("race");
    let seed = wrapper_in(&dir); // establish custody before the race
    let kek_id = seed.kek_id().to_owned();
    drop(seed);

    const RACERS: usize = 8;
    let start = Arc::new(Barrier::new(RACERS));
    let results: Arc<Mutex<Vec<RacerResult>>> = Arc::new(Mutex::new(Vec::new()));
    let context: EncryptionContext =
        encryption_context_from_aad(&aad("ACME_KEY")).expect("context");

    std::thread::scope(|scope| {
        for _ in 0..RACERS {
            let start = Arc::clone(&start);
            let results = Arc::clone(&results);
            let dir = dir.clone();
            let context = context.clone();
            scope.spawn(move || {
                let wrapper = wrapper_in(&dir);
                start.wait();
                let version = wrapper.rotate_kek().expect("racer rotates");
                let generated = wrapper
                    .generate_data_key(&context)
                    .expect("racer generates a data key");
                results.lock().expect("results").push((
                    version,
                    generated.plaintext_key.to_vec(),
                    generated.wrapped_key.clone(),
                ));
            });
        }
    });

    let results = Arc::try_unwrap(results)
        .expect("no racer outlives the scope")
        .into_inner()
        .expect("results");

    // 1. EVERY racer got its OWN version — nobody re-minted a number in use.
    let mut versions: Vec<u64> = results.iter().map(|(version, _, _)| *version).collect();
    let unique: std::collections::BTreeSet<u64> = versions.iter().copied().collect();
    assert_eq!(
        unique.len(),
        versions.len(),
        "two racers minted the same generation: {versions:?}"
    );

    // 2. EVERY generation SURVIVED. This is the sharp one: a lost write shows up
    //    here as a data key a restarted wrapper cannot unwrap.
    let restarted = wrapper_in(&dir);
    versions.push(1);
    versions.sort_unstable();
    assert_eq!(
        restarted.kek_versions(),
        versions,
        "the surviving file lost a generation"
    );
    for (index, (version, plaintext, wrapped)) in results.iter().enumerate() {
        let identity = context
            .with_kek_identity(&kek_id, *version)
            .expect("identity");
        assert_eq!(
            restarted
                .unwrap_data_key(wrapped, &identity)
                .unwrap_or_else(|error| panic!(
                    "racer {index}'s data key no longer unwraps — its generation was orphaned: \
                     {error}"
                ))
                .as_slice(),
            plaintext.as_slice()
        );
    }

    // 3. No lock file or temp file left behind holding key material.
    let mut leftovers: Vec<String> = fs::read_dir(&dir)
        .expect("read custody dir")
        .map(|entry| {
            entry
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    leftovers.sort();
    assert_eq!(
        leftovers,
        vec![KEK_FILE_NAME.to_owned()],
        "custody directory has leftovers"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// A stale sentinel is an operator-visible failure, never a broken lock.
///
/// DELIBERATELY NOT a timeout-broken lock: stealing the sentinel from a merely
/// slow rotation puts two writers back in and loses a generation — trading a
/// recoverable failure (retry the rotation) for the unrecoverable one the lock
/// exists to prevent. This test is what a later "helpful" breaker has to argue
/// with.
#[test]
fn a_held_rotation_lock_fails_loud_rather_than_being_stolen() {
    let dir = temp_dir("heldlock");
    let wrapper = wrapper_in(&dir);
    let lock_path = dir.join(format!("{KEK_FILE_NAME}.rotate-lock"));
    fs::write(&lock_path, "").expect("plant a stale sentinel");

    let error = wrapper
        .rotate_kek()
        .expect_err("a held lock must fail rather than be stolen");
    let message = error.to_string();
    assert!(
        message.contains(&lock_path.display().to_string()),
        "the failure must name the file an operator has to delete: {message}"
    );
    // The generation map is untouched: nothing was published under the lock.
    assert_eq!(wrapper.kek_versions(), vec![1]);
    assert_eq!(wrapper_in(&dir).kek_versions(), vec![1]);
    let _ = fs::remove_dir_all(&dir);
}

/// A kekId that changed underneath us — a restored backup, another install's
/// file copied in — is a hard error. Rotating would staple a generation onto a
/// key whose identity our envelopes do not name.
#[test]
fn a_kek_identity_that_changed_underneath_us_refuses_to_rotate() {
    let dir = temp_dir("identity");
    let wrapper = wrapper_in(&dir);
    let path = dir.join(KEK_FILE_NAME);
    let raw = fs::read_to_string(&path).expect("read custody");
    let swapped = raw.replace(wrapper.kek_id(), "urn:tokedex:file-kek:0000000000000000");
    assert_ne!(
        swapped, raw,
        "the fixture must actually change the identity"
    );
    fs::write(&path, swapped).expect("plant a foreign custody file");

    let error = wrapper
        .rotate_kek()
        .expect_err("a foreign key identity must not be extended");
    assert!(
        error.to_string().contains("identity"),
        "the refusal must say what it refused: {error}"
    );
    let _ = fs::remove_dir_all(&dir);
}
