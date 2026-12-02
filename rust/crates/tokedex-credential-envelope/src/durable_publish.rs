//! Atomic, durable publication of a secret file — port of
//! `credential-envelope-file/src/durable-publish.ts`.
//!
//! Extracted from the KEK writer so every secret-bearing file uses ONE
//! implementation rather than a hand-copied durability routine per site (the
//! cross-language-copy defect, one level down). The verifier root, the config
//! store and the KEK all publish through here.
//!
//! THE CONTRACT, and why each step is load-bearing:
//!
//!   1. Write to a TEMP file, not the target. Creating the final inode and THEN
//!      writing it — which is what `create_new` + `write_all` does — leaves a
//!      window in which a concurrent reader sees a file that EXISTS and is
//!      EMPTY, and a healthy install fails with "this file is corrupt".
//!      Measured (16 threads, ~1 in 5) for the KEK; the same shape exists for
//!      any create-then-write secret file.
//!   2. Loop the write: `write(2)` may be short, and a secret file that lost its
//!      tail publishes as valid-looking, unusable material. (`write_all` is that
//!      loop.)
//!   3. `fsync` the file BEFORE publishing: the publish step is atomic, but an
//!      unflushed write is not on disk, and a crash between them loses the
//!      content while leaving the (published) name — the store persists but its
//!      root does not, and every verifier under it becomes uncheckable.
//!   4. Publish in ONE step: `hard_link` for no-clobber creation (fails
//!      `AlreadyExists` rather than clobbering — two racing creators must not
//!      each publish a different secret, leaving the loser unable to read the
//!      winner's data), `rename` for a replace that has already read what it
//!      overwrites (rotation, store rewrite).
//!   5. `fsync` the DIRECTORY: the atomic publish updates a directory entry,
//!      which is itself only durable after the parent dir is synced.

use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};

use rand::RngCore as _;

/// How a fully-written temp file becomes the target.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PublishMode {
    /// Refuse to replace an existing file — first-run creation. Fails with
    /// [`std::io::ErrorKind::AlreadyExists`] when the target is already there,
    /// so the caller can adopt the winner of a race.
    NoClobber,
    /// Replace whatever is there — a rewrite that has already read the old file.
    Replace,
}

/// Write `contents` to `path` atomically and durably.
///
/// On [`PublishMode::NoClobber`], returns the raw `io` error (`AlreadyExists`
/// included) so the caller can distinguish a lost creation race from a real
/// failure. Never leaves a partial file at `path`, and never a stray temp file
/// on the happy path.
///
/// `file_mode` is the unix permission bits for the created file (e.g. `0o600`);
/// it is ignored on non-unix, where POSIX modes do not apply.
///
/// # Errors
/// Any filesystem error from the temp write, the `fsync`, or the publish step.
pub fn durable_publish(
    path: &Path,
    contents: &str,
    mode: PublishMode,
    file_mode: u32,
) -> std::io::Result<()> {
    let temporary = temp_sibling(path);

    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(file_mode);
    }
    let written = options.open(&temporary).and_then(|mut file| {
        // The open mode is masked by the umask; a secret file must not inherit a
        // permissive one, so the bits are set explicitly.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            file.set_permissions(fs::Permissions::from_mode(file_mode))?;
        }
        file.write_all(contents.as_bytes())?;
        file.sync_all()
    });
    if let Err(error) = written {
        let _ = fs::remove_file(&temporary);
        return Err(error);
    }

    let published = match mode {
        PublishMode::NoClobber => fs::hard_link(&temporary, path),
        PublishMode::Replace => fs::rename(&temporary, path),
    };
    // A hard link leaves the temp name behind on success; a rename consumes it.
    // Either way the directory must not keep stray secret material.
    if mode == PublishMode::NoClobber || published.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    published?;

    if let Some(parent) = path.parent() {
        fsync_dir(parent);
    }
    Ok(())
}

/// A collision-free temp name beside `path`: `<name>.tmp-<pid>-<random>`.
fn temp_sibling(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .map_or_else(|| "secret".to_owned(), |n| n.to_string_lossy().into_owned());
    let mut suffix = [0_u8; 4];
    rand::rngs::OsRng.fill_bytes(&mut suffix);
    let suffix: String = suffix.iter().map(|byte| format!("{byte:02x}")).collect();
    path.with_file_name(format!("{name}.tmp-{}-{suffix}", std::process::id()))
}

/// `fsync` a directory so a just-published entry is durable.
///
/// Best effort: not every platform lets you open a directory for `fsync` (it is
/// not meaningful on Windows), and the file contents are already synced and
/// published by the time this runs.
pub fn fsync_dir(directory: &Path) {
    #[cfg(unix)]
    if let Ok(handle) = fs::File::open(directory) {
        let _ = handle.sync_all();
    }
    #[cfg(not(unix))]
    let _ = directory;
}

/// Verify — and if necessary TIGHTEN — the permission bits of a secret path.
///
/// THE DEFECT THIS CLOSES. `0700`/`0600` used to be applied only where a path
/// was CREATED. Custody that arrives any other way — restored from a backup,
/// unpacked from an archive, materialised by config management, copied by an
/// operator, inherited through a permissive umask on a pre-existing directory —
/// kept whatever mode it came with. A `0644` KEK beside a `0755` directory means
/// every local user can read the key that opens the credential rows, which is
/// precisely the protection this tier claims to provide, ineffective for exactly
/// the installs (restored, provisioned) most likely to be production ones.
///
/// TIGHTEN, DON'T MERELY REFUSE — the decision, recorded. Hard-failing on a
/// too-open file was the alternative and matches the surrounding fail-closed
/// posture, but it turns an upgrade into an outage for every install whose mode
/// drifted, with the only remedy a `chmod` the process could equally well have
/// performed itself. Tightening is idempotent, leaves the same end state, and is
/// still fail-closed where it counts: if the mode is STILL too open after the
/// attempt, that is a hard error, because at that point the filesystem cannot
/// express the protection the tier is advertising and pretending otherwise is
/// the dishonesty this package's threat model exists to avoid.
///
/// WHAT IT CANNOT UNDO: anything that already read the file while it was open.
/// Tightening closes the exposure going forward; it is not a reason to skip
/// rotating a key that was world-readable on a shared host.
///
/// "Tighten" means tighten. A mode STRICTER than `allowed` (an operator who set
/// `0400`) is left exactly as it is.
///
/// # Errors
/// The `stat`/`chmod` error when the path cannot be inspected or tightened, and
/// [`std::io::ErrorKind::PermissionDenied`] when the mode is STILL too open
/// after the attempt.
#[cfg_attr(not(unix), allow(unused_variables))]
pub fn restrict_secret_path(path: &Path, allowed: u32) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let too_open = |path: &Path| -> std::io::Result<u32> {
            Ok((fs::metadata(path)?.permissions().mode() & 0o777) & !allowed)
        };
        if too_open(path)? == 0 {
            return Ok(());
        }
        fs::set_permissions(path, fs::Permissions::from_mode(allowed))?;
        let remaining = too_open(path)?;
        if remaining != 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                format!(
                    "{} still permits {} after tightening it to {}. Secret material must not be \
                     readable beyond its owner; this filesystem appears unable to express that.",
                    path.display(),
                    format_mode(remaining),
                    format_mode(allowed)
                ),
            ));
        }
    }
    Ok(())
}

#[cfg(unix)]
fn format_mode(mode: u32) -> String {
    format!("0{mode:03o}")
}

/// Serialise a READ-MODIFY-WRITE over a published file.
///
/// [`durable_publish`] makes one write atomic. It does NOT make "read the file,
/// compute a new value from it, write it back" atomic — and for the KEK
/// generation map that sequence is where credentials die: two holders that both
/// read version N each publish their own N+1, the second `rename` wins, and
/// every row sealed under the loser's generation is permanently unopenable.
/// Atomicity of the write cannot help, because both writes were individually
/// well-formed.
///
/// WHY AN `O_EXCL` SENTINEL, and not something cleverer — the design decision
/// copied verbatim from the TypeScript canon:
///
///   · It must be CROSS-PROCESS. A gateway, a CLI verb and a rotation walk are
///     three processes over one directory, so an in-process mutex proves
///     nothing.
///   · `O_EXCL` create is the one mutual-exclusion primitive every POSIX
///     filesystem, every runtime and all three of our languages already have
///     (`openSync(.., 'wx')`, `os.open(.., O_CREAT|O_EXCL)`,
///     `OpenOptions::create_new`). `flock(2)` is not in Node's core `fs`, so
///     choosing it would put the three languages on different primitives for one
///     on-disk protocol.
///   · An advisory lock cannot be a CAS on the file itself: `rename` always
///     clobbers, and the no-clobber `hard_link` path cannot replace an existing
///     file. There is no compare-and-swap syscall to reach for.
///
/// STALE LOCKS FAIL LOUD, DELIBERATELY. A process killed mid-rotation leaves the
/// sentinel behind, and this waits a bounded time and then FAILS, naming the
/// file. The tempting alternative — treat a lock older than N seconds as dead
/// and break it — trades a visible, one-command recovery (`rm` the sentinel) for
/// an invisible one: a rotation that pauses for longer than the timeout (a
/// loaded host, a stopped process, a slow disk) has its lock stolen and we are
/// back to two writers and a lost generation. The failure this exists to prevent
/// is unrecoverable; the failure it can cause is a rotation an operator must
/// retry.
///
/// The lock is only ever held across a rotation — a read, a merge and one
/// publish — so the bounded wait below is orders of magnitude above the real
/// hold time.
pub struct ExclusiveFileLock {
    path: PathBuf,
}

impl ExclusiveFileLock {
    /// Take the sentinel, waiting a bounded ~2s for a holder to release it.
    ///
    /// # Errors
    /// [`std::io::ErrorKind::TimedOut`], naming the file to delete, when the
    /// sentinel is still held after the bounded wait; any other filesystem error
    /// from creating it.
    pub fn acquire(path: &Path) -> std::io::Result<Self> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(LOCK_FILE_MODE);
        }
        for attempt in 0..LOCK_ATTEMPTS {
            match options.open(path) {
                // The handle is dropped immediately: the LOCK IS THE NAME, not
                // an open descriptor, because that is the only interpretation
                // all three languages can share.
                Ok(_) => {
                    return Ok(Self {
                        path: path.to_path_buf(),
                    });
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    if attempt + 1 < LOCK_ATTEMPTS {
                        std::thread::sleep(LOCK_BACKOFF);
                    }
                }
                Err(error) => return Err(error),
            }
        }
        Err(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            format!(
                "Timed out after {}s waiting for the lock file {}. Another process is holding it, \
                 or a process that crashed mid-write left it behind. If nothing is writing this \
                 file, delete {} and retry — it is a lock, it holds no data.",
                LOCK_ATTEMPTS as u64 * LOCK_BACKOFF.as_millis() as u64 / 1000,
                path.display(),
                path.display()
            ),
        ))
    }
}

impl Drop for ExclusiveFileLock {
    fn drop(&mut self) {
        // Released on EVERY exit path, including a panic while the caller holds
        // it — the reason this is a guard rather than an explicit unlock call.
        let _ = fs::remove_file(&self.path);
    }
}

/// Run `action` while holding the [`ExclusiveFileLock`] at `lock_path`.
///
/// The naming parity with TypeScript's `withExclusiveFileLock` and Python's
/// `with_exclusive_file_lock` is deliberate: one on-disk protocol, one name.
///
/// # Errors
/// Whatever `action` returns, or the lock failure converted through `From`.
pub fn with_exclusive_file_lock<T, E>(
    lock_path: &Path,
    action: impl FnOnce() -> Result<T, E>,
) -> Result<T, E>
where
    E: From<std::io::Error>,
{
    let _lock = ExclusiveFileLock::acquire(lock_path)?;
    action()
}

/// ~2s total. Far above a rotation's real hold time (a read, a merge, one
/// publish).
const LOCK_ATTEMPTS: u32 = 200;
const LOCK_BACKOFF: std::time::Duration = std::time::Duration::from_millis(10);
const LOCK_FILE_MODE: u32 = 0o600;
