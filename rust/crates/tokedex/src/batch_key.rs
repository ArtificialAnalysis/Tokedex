//! The per-user key shared by the embedded SDKs when no explicit secret is supplied.
use aes_gcm::{Aes256Gcm, KeyInit, aead::OsRng};
use std::{
    env, fs,
    io::{self, Read},
    path::{Path, PathBuf},
};
use tokedex_credential_envelope::durable_publish::{PublishMode, durable_publish};

fn state_home() -> io::Result<PathBuf> {
    let absolute = |name| {
        env::var_os(name)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    };
    if let Some(path) = env::var_os("XDG_STATE_HOME").filter(|p| !p.is_empty()) {
        let path = PathBuf::from(path);
        return path
            .is_absolute()
            .then_some(path)
            .ok_or_else(|| io::Error::other("Batch state directory must be absolute"));
    }
    #[cfg(windows)]
    let state = absolute("LOCALAPPDATA");
    #[cfg(not(windows))]
    let state = absolute("HOME").map(|p| p.join(".local/state"));
    state.ok_or_else(|| io::Error::other("Batch receipt key requires a per-user state directory"))
}
pub(crate) fn load() -> io::Result<String> {
    load_in(&state_home()?)
}
fn verify(metadata: &fs::Metadata, dir: bool, _forbidden: u32) -> io::Result<()> {
    if if dir {
        !metadata.is_dir()
    } else {
        !metadata.is_file()
    } {
        return Err(io::Error::other("unexpected Batch receipt key path type"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: geteuid takes no arguments and always returns the calling process's effective UID.
        let uid = unsafe { libc::geteuid() };
        if metadata.uid() != uid || metadata.mode() & _forbidden != 0 {
            return Err(io::Error::other(
                "Batch receipt key path must be private and owned by the current user",
            ));
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err(io::Error::other(
                "Batch receipt key path is a reparse point",
            ));
        }
    }
    Ok(())
}
fn read_key(path: &Path) -> io::Result<String> {
    verify(&fs::symlink_metadata(path)?, false, 0o077)?;
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = opts.open(path)?;
    verify(&file.metadata()?, false, 0o077)?;
    let mut key = String::new();
    file.take(66).read_to_string(&mut key)?;
    if key.len() != 65
        || !key.ends_with('\n')
        || !key.as_bytes()[..64]
            .iter()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
    {
        return Err(io::Error::other("invalid Batch receipt key file"));
    }
    key.truncate(64);
    Ok(key)
}
fn load_in(state: &Path) -> io::Result<String> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(state)?;
    verify(&fs::symlink_metadata(state)?, true, 0o022)?;
    let dir = state.join("tokedex");
    builder.recursive(false);
    match builder.create(&dir) {
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
        other => other?,
    }
    verify(&fs::symlink_metadata(&dir)?, true, 0o077)?;
    let path = dir.join("batch-receipt.key");
    match read_key(&path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        result => return result,
    }
    let key = Aes256Gcm::generate_key(&mut OsRng)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>()
        + "\n";
    match durable_publish(&path, &key, PublishMode::NoClobber, 0o600) {
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
        other => other?,
    }
    read_key(&path)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::{PermissionsExt, symlink};
    #[test]
    fn receipt_key_is_initialized_atomically_and_unsafe_files_are_refused() {
        let root = std::env::temp_dir().join(format!("tokedex-batch-key-{}", uuid::Uuid::new_v4()));
        let dir = root.join("tokedex");
        let keys = std::thread::scope(|s| {
            (0..6)
                .map(|_| s.spawn(|| load_in(&root).unwrap()))
                .collect::<Vec<_>>()
                .into_iter()
                .map(|h| h.join().unwrap())
                .collect::<Vec<_>>()
        });
        assert!(keys.iter().all(|k| k == &keys[0]));
        assert_eq!(keys[0].len(), 64);
        let path = dir.join("batch-receipt.key");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(load_in(&root).is_err());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        fs::write(&path, b"damaged").unwrap();
        assert!(load_in(&root).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"damaged");
        fs::remove_file(&path).unwrap();
        symlink(root.join("elsewhere"), &path).unwrap();
        assert!(load_in(&root).is_err());
        fs::remove_file(&path).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(load_in(&root).is_err());
        assert!(!path.exists());
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o777)).unwrap();
        assert!(load_in(&root).is_err());
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        let linked_root = root.join("link");
        symlink(&root, &linked_root).unwrap();
        assert!(load_in(&linked_root).is_err());
        assert!(!path.exists());
        fs::remove_dir_all(root).unwrap();
    }
}
