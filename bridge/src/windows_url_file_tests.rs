use super::{UrlFile, announce, announce_with};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::windows::fs::{OpenOptionsExt, symlink_file};
use std::path::Path;
use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};

const RECORD: &str = "synthetic launch record";
const CONTENT: &[u8] = b"synthetic launch record\n";
const FOREIGN: &[u8] = b"unrelated bytes\0\xff";

fn announced(path: &Path) -> UrlFile {
    announce(RECORD, Some(path)).unwrap().unwrap()
}

fn reader_without_delete_sharing(path: &Path) -> File {
    OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .open(path)
        .unwrap()
}

fn create_symlink(target: &Path, link: &Path) {
    symlink_file(target, link).expect("native fixture requires file symlink creation support");
}

#[test]
fn owned_file_is_removed_and_can_be_recreated() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("launch");
    for _ in 0..2 {
        let guard = announced(&path);
        assert_eq!(fs::read(&path).unwrap(), CONTENT);
        drop(guard);
        assert!(!path.try_exists().unwrap());
    }
}

#[test]
fn reader_without_delete_sharing_can_read_then_close_before_cleanup() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("launch");
    let guard = announced(&path);
    let mut reader = reader_without_delete_sharing(&path);
    assert_eq!(io::read_to_string(&mut reader).unwrap().as_bytes(), CONTENT);
    drop(reader);
    drop(guard);
    assert!(!path.try_exists().unwrap());
}

#[test]
fn reader_held_through_cleanup_retains_file_and_logs_fixed_diagnostic() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("launch");
    let guard = announced(&path);
    let mut reader = reader_without_delete_sharing(&path);
    let log_path = dir.path().join("diagnostic");
    let subscriber = tracing_subscriber::fmt()
        .without_time()
        .with_ansi(false)
        .with_target(false)
        .with_max_level(tracing::Level::WARN)
        .with_writer(File::create(&log_path).unwrap())
        .finish();
    tracing::subscriber::with_default(subscriber, || drop(guard));
    assert_eq!(io::read_to_string(&mut reader).unwrap().as_bytes(), CONTENT);
    drop(reader);
    assert_eq!(fs::read(&path).unwrap(), CONTENT);
    assert_eq!(
        fs::read_to_string(&log_path).unwrap().trim(),
        "WARN cannot remove the owned launch URL file; leaving it"
    );
}

#[test]
fn disposition_denied_for_readonly_file_retains_exact_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("launch");
    let guard = announced(&path);
    let mut permissions = fs::metadata(&path).unwrap().permissions();
    permissions.set_readonly(true);
    fs::set_permissions(&path, permissions.clone()).unwrap();
    drop(guard);
    let content = fs::read(&path);
    permissions.set_readonly(false);
    fs::set_permissions(&path, permissions).unwrap();
    assert_eq!(content.unwrap(), CONTENT);
}

#[test]
fn failed_announce_cleans_up_the_partially_written_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("launch");
    let result = announce_with(&path, |mut file| {
        file.write_all(b"partial")?;
        assert_eq!(fs::read(&path).unwrap(), b"partial");
        Err(io::Error::other("injected write failure"))
    });
    let err = result.err().expect("announce unexpectedly succeeded");
    assert!(err.to_string().contains("injected write failure"));
    assert!(!path.try_exists().unwrap());
}

#[test]
fn cleanup_with_original_path_missing_still_removes_the_owned_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("launch");
    let moved = dir.path().join("moved");
    let guard = announced(&path);
    fs::rename(&path, &moved).unwrap();
    assert!(!path.try_exists().unwrap());
    drop(guard);
    assert!(!path.try_exists().unwrap());
    assert!(!moved.try_exists().unwrap());
}

#[test]
fn cleanup_does_not_touch_replacement_at_original_path() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("launch");
    let moved = dir.path().join("moved");
    let guard = announced(&path);
    fs::rename(&path, &moved).unwrap();
    fs::write(&path, FOREIGN).unwrap();
    drop(guard);
    assert!(!moved.try_exists().unwrap());
    assert_eq!(fs::read(&path).unwrap(), FOREIGN);
}

#[test]
fn cleanup_does_not_touch_reparse_replacement_or_target() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("launch");
    let moved = dir.path().join("moved");
    let target = dir.path().join("foreign");
    let guard = announced(&path);
    fs::rename(&path, &moved).unwrap();
    fs::write(&target, FOREIGN).unwrap();
    create_symlink(&target, &path);
    drop(guard);
    assert!(!moved.try_exists().unwrap());
    assert!(fs::symlink_metadata(&path).unwrap().is_symlink());
    assert_eq!(fs::read(&target).unwrap(), FOREIGN);
}

#[test]
fn announce_rejects_existing_file_and_reparse_destination() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("foreign");
    let link = dir.path().join("launch");
    fs::write(&target, FOREIGN).unwrap();
    assert!(announce(RECORD, Some(&target)).is_err());
    create_symlink(&target, &link);
    assert!(announce(RECORD, Some(&link)).is_err());
    assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
    assert_eq!(fs::read(&target).unwrap(), FOREIGN);
}
