//! The shared atomic+durable publisher and the permission tightener.
//! Port of `credential-envelope-file/src/durable-publish.test.ts`.
//!
//! This is the ONE implementation every secret-bearing file publishes through
//! (the KEK, the verifier root, the config store), so its contract is pinned
//! here rather than re-asserted at each site.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use tokedex_credential_envelope::{PublishMode, durable_publish, restrict_secret_path};

fn temp_dir(tag: &str) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("aa-durable-{}-{tag}-{n}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn entries(dir: &std::path::Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .expect("read dir")
        .map(|entry| {
            entry
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    names.sort();
    names
}

#[cfg(unix)]
fn mode_of(path: &std::path::Path) -> u32 {
    use std::os::unix::fs::PermissionsExt as _;
    fs::metadata(path).expect("stat").permissions().mode() & 0o777
}

/// The happy path, both modes: the contents land whole, at the right mode, with
/// no temp file left beside them.
#[test]
fn publishes_the_contents_at_the_requested_mode_and_leaves_no_litter() {
    let dir = temp_dir("happy");
    let path = dir.join("secret.json");

    durable_publish(&path, "{\"a\":1}\n", PublishMode::NoClobber, 0o600).expect("creates");
    assert_eq!(fs::read_to_string(&path).expect("read"), "{\"a\":1}\n");
    assert_eq!(entries(&dir), vec!["secret.json".to_owned()]);
    #[cfg(unix)]
    assert_eq!(mode_of(&path), 0o600);

    durable_publish(&path, "{\"a\":2}\n", PublishMode::Replace, 0o600).expect("replaces");
    assert_eq!(fs::read_to_string(&path).expect("read"), "{\"a\":2}\n");
    assert_eq!(
        entries(&dir),
        vec!["secret.json".to_owned()],
        "a rename consumes its temp file"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// NO-CLOBBER REFUSES, and the raw error kind survives — that is what lets the
/// KEK's creation race adopt the winner instead of publishing a second key over
/// it.
#[test]
fn no_clobber_refuses_an_existing_target_without_touching_it() {
    let dir = temp_dir("noclobber");
    let path = dir.join("secret.json");
    durable_publish(&path, "first", PublishMode::NoClobber, 0o600).expect("creates");

    let error = durable_publish(&path, "second", PublishMode::NoClobber, 0o600)
        .expect_err("a second creation must not clobber the first");
    assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists);
    assert_eq!(
        fs::read_to_string(&path).expect("read"),
        "first",
        "the winner's contents must be untouched"
    );
    assert_eq!(
        entries(&dir),
        vec!["secret.json".to_owned()],
        "the loser must not leave its temp file behind"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// A failure BEFORE the publish step leaves the target exactly as it was — the
/// whole-or-nothing property. Driven with an unwritable temp path (the parent
/// directory removed under it), which is the shape a full disk or a revoked
/// mount takes.
#[test]
fn a_failed_write_never_publishes_a_partial_target() {
    let dir = temp_dir("partial");
    let path = dir.join("secret.json");
    durable_publish(&path, "committed", PublishMode::Replace, 0o600).expect("creates");

    let missing = dir.join("gone").join("secret.json");
    let error = durable_publish(&missing, "never", PublishMode::Replace, 0o600)
        .expect_err("a temp file that cannot be created must fail the publish");
    assert_eq!(error.kind(), std::io::ErrorKind::NotFound);
    assert!(!missing.exists(), "nothing is published on the failed path");
    assert_eq!(
        fs::read_to_string(&path).expect("read"),
        "committed",
        "the untouched target keeps its contents"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// The target is never created-then-written: a reader that catches the publish
/// mid-flight sees the OLD file or the NEW one, never an empty one. Asserted
/// structurally — every intermediate state lives under a temp name, so the
/// target's size is never zero once it exists.
#[test]
fn the_target_is_published_whole_never_created_then_written() {
    let dir = temp_dir("whole");
    let path = dir.join("secret.json");
    let body = "x".repeat(64 * 1024);

    for round in 0..20 {
        let mode = if round == 0 {
            PublishMode::NoClobber
        } else {
            PublishMode::Replace
        };
        durable_publish(&path, &body, mode, 0o600).expect("publishes");
        assert_eq!(
            fs::metadata(&path).expect("stat").len() as usize,
            body.len(),
            "a zero-length or truncated target was observable"
        );
    }
    let _ = fs::remove_dir_all(&dir);
}

// ── restrict_secret_path ─────────────────────────────────────

/// A file whose mode DRIFTED — restored from a backup, unpacked from an archive,
/// copied by an operator — is TIGHTENED on open rather than left world-readable.
#[cfg(unix)]
#[test]
fn a_drifted_secret_file_is_tightened_rather_than_left_open() {
    use std::os::unix::fs::PermissionsExt as _;
    let dir = temp_dir("tighten");
    let path = dir.join("secret.json");
    fs::write(&path, "material").expect("write");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).expect("loosen");

    restrict_secret_path(&path, 0o600).expect("tightens");
    assert_eq!(
        mode_of(&path),
        0o600,
        "the file is still readable beyond its owner"
    );
    assert_eq!(
        fs::read_to_string(&path).expect("read"),
        "material",
        "tightening must not disturb the contents"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// "TIGHTEN" MEANS TIGHTEN. An operator who set `0400` has made a deliberate
/// choice that is STRICTER than what we require, and it is left exactly as it
/// is — this is not a "normalise the mode" routine.
#[cfg(unix)]
#[test]
fn a_mode_stricter_than_required_is_left_alone() {
    use std::os::unix::fs::PermissionsExt as _;
    let dir = temp_dir("stricter");
    let path = dir.join("secret.json");
    fs::write(&path, "material").expect("write");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o400)).expect("tighten further");

    restrict_secret_path(&path, 0o600).expect("accepts a stricter mode");
    assert_eq!(
        mode_of(&path),
        0o400,
        "the operator's choice was overwritten"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// Idempotent, and a directory is subject to the same rule as a file — the KEK
/// directory is `0700` and is checked whether or not this process created it.
#[cfg(unix)]
#[test]
fn tightening_is_idempotent_and_applies_to_directories_too() {
    use std::os::unix::fs::PermissionsExt as _;
    let dir = temp_dir("dirmode");
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).expect("loosen");

    restrict_secret_path(&dir, 0o700).expect("tightens");
    assert_eq!(mode_of(&dir), 0o700);
    restrict_secret_path(&dir, 0o700).expect("is idempotent");
    assert_eq!(mode_of(&dir), 0o700);
    let _ = fs::remove_dir_all(&dir);
}

/// A path that is not there at all is an error, not a silent pass: the caller is
/// about to treat it as custody.
#[cfg(unix)]
#[test]
fn a_missing_path_is_reported_rather_than_silently_accepted() {
    let dir = temp_dir("missing");
    let error = restrict_secret_path(&dir.join("nope"), 0o600)
        .expect_err("a missing secret path must not pass a permission check");
    assert_eq!(error.kind(), std::io::ErrorKind::NotFound);
    let _ = fs::remove_dir_all(&dir);
}
