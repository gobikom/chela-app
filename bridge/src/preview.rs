//! A plain-text preview of one file chela changed in a task (#214).
//!
//! Invariant: a reply carries bytes only from a regular file that (a) sits inside the task's
//! launch-pinned folder, reached by a descent from the pin that follows no link at any component
//! (every step is `fstatat` without following, `openat` without following, then the opened
//! handle's device and inode must equal what the step showed); (b) is named exactly like an entry
//! of the same task's current changed-files list (the caller checks, before any call here);
//! (c) has a name that passes [`secret_name`]; and (d) holds at most [`MAX_PREVIEW_BYTES`] of valid
//! UTF-8 text without a NUL. Every other case is a [`Refusal`], a fixed code, and no content.
//!
//! No path string is resolved after the pin, no FIFO, socket or device is ever opened (the type
//! is checked on the statted entry first; the opened handle is checked again, and the open
//! itself never blocks), and the read stops one byte past the cap whatever the file does. Reads
//! run on their own detached `std` thread, one per task and two at once overall; a read past its
//! wait cannot be cancelled, so its slots are released only when the thread really ends. Nothing
//! is logged here: neither a name nor a byte of content leaves this module except in the reply
//! (rule #21). Only Unix has handles to read from; elsewhere every read is `unavailable`.
use crate::snapshot::Pin;
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

#[cfg(unix)]
use rustix::{
    fs::{AtFlags, FileType, Mode, OFlags, fstat, openat, statat},
    io::Errno,
};

/// Largest file shown, in bytes. A file of exactly this size is shown; one byte more is not.
pub(crate) const MAX_PREVIEW_BYTES: usize = 64 * 1024;
/// Reads that may run on their threads at once, across all tasks, including ones a caller
/// stopped waiting for.
const MAX_READS: usize = 2;
static READS: AtomicUsize = AtomicUsize::new(0);
/// How long a caller waits for one read before it answers `unavailable`.
#[cfg(not(test))]
pub(crate) const READ_WAIT: Duration = Duration::from_secs(2);
#[cfg(test)]
pub(crate) const READ_WAIT: Duration = Duration::from_secs(600);

/// Why no content is returned. A closed set; the wire spelling is [`Refusal::as_str`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    TooLarge,
    Binary,
    Secret,
    NotFound,
    NotListed,
    Busy,
    Unavailable,
}

impl Refusal {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::TooLarge => "too_large",
            Self::Binary => "binary",
            Self::Secret => "secret",
            Self::NotFound => "not_found",
            Self::NotListed => "not_listed",
            Self::Busy => "busy",
            Self::Unavailable => "unavailable",
        }
    }
}

/// `part` as a case-insensitive, normalization-insensitive filesystem (APFS, NTFS) reads it:
/// NFKC, then upper then lower case (which carries the full folds `ß`, `ẞ` -> `ss`, and `ſ` -> `s`,
/// that `to_lowercase` alone misses), repeated until nothing changes. Aggressive on purpose
/// (`ı` also becomes `i`): the only use is to match the secret denylist, where a false hit just
/// hides a harmless file.
fn fold(part: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    let mut now: String = part.nfkc().collect();
    for _ in 0..4 {
        let next: String = now.to_uppercase().to_lowercase().nfkc().collect();
        if next == now {
            break;
        }
        now = next;
    }
    now
}

/// Whether the relative path `rel` (`/`-separated) names a file whose content is never shown:
/// it may hold credentials. The file stays in the changed-files list; only its content is held
/// back. Judged on the text alone, one component at a time, on its [`fold`] (so `credentialſ.json`
/// and `.ßh/id_rsa` are what the disk reads them as), and conservative: a miss would show a
/// secret, a false hit only hides a harmless file.
///
/// Names: `.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.kdbx`, every `id_*` (SSH keys of any
/// type, `.pub` too), `credentials*` (so `.aws/credentials` too), `.netrc`, `.npmrc`, `.pypirc`,
/// `.git-credentials`, `*.ppk`, `*.jks`, `*.keystore`, `*.tfstate`, `*.tfstate.backup`, `.pgpass`,
/// `.htpasswd`, `kubeconfig`, `.docker/config.json`, `.aws/config`, `.kube/config`, anything under
/// `.azure` or `.config/gcloud`; anything under a `.ssh` or `.gnupg` folder;
/// and any path with a `.git` component (its config can hold tokens).
pub(crate) fn secret_name(rel: &str) -> bool {
    let mut parts: Vec<String> = rel.split('/').map(fold).collect();
    let Some(name) = parts.pop() else {
        return false;
    };
    // A `.git` at any depth (a nested repository or submodule too) is a secret, the name of a
    // plain file `.git` included; `.ssh` and `.gnupg` only as folders.
    if name == ".git"
        || parts
            .iter()
            .any(|dir| matches!(dir.as_str(), ".git" | ".ssh" | ".gnupg"))
    {
        return true;
    }
    // Client configs that hold credentials, by the folder they sit directly in: Docker's registry
    // logins, the AWS CLI's profiles (keys, SSO), kubectl's clusters and tokens.
    let parent = parts.last().map(String::as_str);
    if matches!(
        (parent, name.as_str()),
        (Some(".docker"), "config.json") | (Some(".aws" | ".kube"), "config")
    ) {
        return true;
    }
    // Azure CLI's folder, and Google Cloud's (`.config/gcloud`), at any depth.
    if parts.iter().any(|dir| dir == ".azure")
        || parts
            .windows(2)
            .any(|pair| pair[0] == ".config" && pair[1] == "gcloud")
    {
        return true;
    }
    const PREFIXES: [&str; 4] = [".env", "id_", "credentials", ".git-credentials"];
    const SUFFIXES: [&str; 10] = [
        ".pem",
        ".key",
        ".p12",
        ".pfx",
        ".kdbx",
        ".ppk",
        ".jks",
        ".keystore",
        ".tfstate",
        ".tfstate.backup",
    ];
    const EXACT: [&str; 6] = [
        ".netrc",
        ".npmrc",
        ".pypirc",
        ".pgpass",
        ".htpasswd",
        "kubeconfig",
    ];
    PREFIXES.iter().any(|p| name.starts_with(p))
        || SUFFIXES.iter().any(|s| name.ends_with(s))
        || EXACT.contains(&name.as_str())
}

/// Test-only seams where a racing change of the folder would land. Nothing in a release build.
#[cfg(all(test, unix))]
type Hook = std::cell::RefCell<Option<Box<dyn Fn(&str)>>>;

#[cfg(all(test, unix))]
thread_local! {
    /// Called with the path so far, between a component's `fstatat` and its `openat`.
    static BEFORE_OPEN: Hook = const { std::cell::RefCell::new(None) };
    /// Called with the whole path, between the final `fstat` and the first `read`.
    static BEFORE_READ: Hook = const { std::cell::RefCell::new(None) };
    /// Called with the whole path, after the read and before the path is checked again.
    static BEFORE_VERIFY: Hook = const { std::cell::RefCell::new(None) };
}

#[cfg(all(test, unix))]
fn before_open(key: &str) {
    BEFORE_OPEN.with(|h| {
        if let Some(h) = h.borrow().as_ref() {
            h(key);
        }
    });
}

#[cfg(all(test, unix))]
fn before_read(key: &str) {
    BEFORE_READ.with(|h| {
        if let Some(h) = h.borrow().as_ref() {
            h(key);
        }
    });
}

#[cfg(all(test, unix))]
fn before_verify(key: &str) {
    BEFORE_VERIFY.with(|h| {
        if let Some(h) = h.borrow().as_ref() {
            h(key);
        }
    });
}

#[cfg(all(unix, not(test)))]
fn before_verify(_: &str) {}

#[cfg(all(unix, not(test)))]
fn before_open(_: &str) {}

#[cfg(all(unix, not(test)))]
fn before_read(_: &str) {}

/// Blocking read of the file `rel` below the pinned folder: filesystem calls, so never on the
/// driver; see [`read_bounded`]. Any failure to reach a regular file as described above is
/// `NotFound`.
#[cfg(unix)]
pub(crate) fn read(pin: &Pin, rel: &str) -> Result<String, Refusal> {
    read_inner(pin, rel, true).map(|(text, _)| text)
}

/// What a file was when it was read: its identity (device, inode), modified time and size.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FileStamp {
    pub(crate) id: crate::snapshot::RootId,
    mtime: (i64, i64),
    size: u64,
}

/// [`read`] with the file's [`FileStamp`] taken from the very handle that was read.
#[cfg(unix)]
pub(crate) fn read_stamped(pin: &Pin, rel: &str) -> Result<(String, FileStamp), Refusal> {
    read_inner(pin, rel, true)
}

/// The [`FileStamp`] of the regular file `rel` below the pinned folder, reached by the same
/// link-free descent as [`read`], without reading its content.
#[cfg(unix)]
pub(crate) fn stamp(pin: &Pin, rel: &str) -> Result<FileStamp, Refusal> {
    read_inner(pin, rel, false).map(|(_, stamp)| stamp)
}

#[cfg(unix)]
fn read_inner(pin: &Pin, rel: &str, want_text: bool) -> Result<(String, FileStamp), Refusal> {
    use Refusal::{Binary, NotFound, Secret, TooLarge, Unavailable};
    // Also checked by the caller, before anything is started; here so that no caller can forget.
    if secret_name(rel) {
        return Err(Secret);
    }
    let parts: Vec<&str> = rel.split('/').collect();
    if parts.iter().any(|p| matches!(*p, "" | "." | "..")) {
        return Err(NotFound);
    }
    let Some((last, folders)) = parts.split_last() else {
        return Err(NotFound);
    };
    let mut dir = pin.fresh_root().ok_or(Unavailable)?;
    let mut so_far = String::new();
    // What each held handle was: (name, device and inode), folders first, the file last.
    let mut held = Vec::with_capacity(parts.len());
    for part in folders {
        so_far.push_str(part);
        let st = statat(&dir, *part, AtFlags::SYMLINK_NOFOLLOW).map_err(|_| NotFound)?;
        if FileType::from_raw_mode(st.st_mode) != FileType::Directory {
            return Err(NotFound);
        }
        before_open(&so_far);
        let child = openat(&dir, *part, crate::snapshot::dir_flags(), Mode::empty())
            .map_err(|_| NotFound)?;
        match fstat(&child) {
            Ok(opened) if crate::snapshot::ids(&opened) == crate::snapshot::ids(&st) => {}
            _ => return Err(NotFound),
        }
        held.push((*part, crate::snapshot::ids(&st)));
        dir = child;
        so_far.push('/');
    }
    so_far.push_str(last);
    let st = statat(&dir, *last, AtFlags::SYMLINK_NOFOLLOW).map_err(|_| NotFound)?;
    // Only a regular file is ever opened: a FIFO or a device is refused on what the entry shows.
    if FileType::from_raw_mode(st.st_mode) != FileType::RegularFile {
        return Err(NotFound);
    }
    before_open(&so_far);
    // NONBLOCK and NOCTTY: were the entry swapped for a FIFO since the stat, this open still
    // returns at once (a read-only open of a FIFO never waits for a writer when it is
    // non-blocking) and the type check on the opened handle refuses it. A device node cannot be
    // swapped in by anything but root (`mknod`), and no link can reach one from here, so an open
    // that could act on a device (rewind a tape, adopt a terminal) is out of reach of an agent
    // running as the user; NOCTTY covers the one open flag that would still matter.
    let flags =
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK | OFlags::NOCTTY;
    let file = openat(&dir, *last, flags, Mode::empty()).map_err(|_| NotFound)?;
    let opened = fstat(&file).map_err(|_| NotFound)?;
    if FileType::from_raw_mode(opened.st_mode) != FileType::RegularFile
        || crate::snapshot::ids(&opened) != crate::snapshot::ids(&st)
    {
        return Err(NotFound);
    }
    // `st_mtime` / `st_mtime_nsec` are i64 on Linux but other widths elsewhere, so the cast is needed on some targets.
    #[allow(clippy::unnecessary_cast)]
    let stamp = FileStamp {
        id: crate::snapshot::ids(&opened),
        mtime: (opened.st_mtime as i64, opened.st_mtime_nsec as i64),
        size: u64::try_from(opened.st_size).unwrap_or(0),
    };
    if !want_text {
        return Ok((String::new(), stamp));
    }
    if stamp.size > MAX_PREVIEW_BYTES as u64 {
        return Err(TooLarge);
    }
    before_read(&so_far);
    // The size may grow after the stat: the read itself is what stops at the cap plus one.
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match rustix::io::read(&file, &mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                bytes.extend_from_slice(&chunk[..n]);
                if bytes.len() > MAX_PREVIEW_BYTES {
                    return Err(TooLarge);
                }
            }
            Err(Errno::INTR) => {}
            Err(_) => return Err(NotFound),
        }
    }
    held.push((*last, crate::snapshot::ids(&st)));
    before_verify(&so_far);
    // Nothing leaves unless the very path read is still, after the read, the chain of handles that
    // was read through: a folder renamed away (outside the pin) meanwhile fails this.
    if !still_there(pin, &held) {
        return Err(Unavailable);
    }
    if bytes.contains(&0) {
        return Err(Binary);
    }
    String::from_utf8(bytes)
        .map(|text| (text, stamp))
        .map_err(|_| Binary)
}

/// Walks the pinned folder again, one component at a time, never following a link: every
/// component must still be the (device, inode) it was when it was held.
#[cfg(unix)]
fn still_there(pin: &Pin, held: &[(&str, crate::snapshot::RootId)]) -> bool {
    let Some(mut dir) = pin.fresh_root() else {
        return false;
    };
    let Some(((file, want), folders)) = held.split_last() else {
        return false;
    };
    for (part, want) in folders {
        match statat(&dir, *part, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(st) if crate::snapshot::ids(&st) == *want => {}
            _ => return false,
        }
        let Ok(child) = openat(&dir, *part, crate::snapshot::dir_flags(), Mode::empty()) else {
            return false;
        };
        match fstat(&child) {
            Ok(opened) if crate::snapshot::ids(&opened) == *want => {}
            _ => return false,
        }
        dir = child;
    }
    matches!(statat(&dir, *file, AtFlags::SYMLINK_NOFOLLOW),
        Ok(st) if crate::snapshot::ids(&st) == *want)
}

#[cfg(not(unix))]
pub(crate) fn read(_: &Pin, _: &str) -> Result<String, Refusal> {
    Err(Refusal::Unavailable)
}

/// The in-flight marks one read holds until its thread ends: the task's own flag and one of the
/// [`MAX_READS`] slots.
struct Held {
    task: Arc<AtomicBool>,
    slots: &'static AtomicUsize,
}

impl Held {
    fn take(task: &Arc<AtomicBool>, slots: &'static AtomicUsize) -> Option<Self> {
        if task.swap(true, Ordering::AcqRel) {
            return None;
        }
        if slots.fetch_add(1, Ordering::AcqRel) >= MAX_READS {
            slots.fetch_sub(1, Ordering::AcqRel);
            task.store(false, Ordering::Release);
            return None;
        }
        Some(Self {
            task: task.clone(),
            slots,
        })
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        self.slots.fetch_sub(1, Ordering::AcqRel);
        self.task.store(false, Ordering::Release);
    }
}

/// What a task reads previews from: its launch pin, and the counter of reads in flight that it
/// shares with the other tasks (the process-wide [`global_slots`] in the product; a test may
/// give its own, so that tests running side by side never take each other's slots).
#[derive(Clone)]
pub(crate) struct Source {
    pub(crate) pin: Arc<Pin>,
    pub(crate) slots: &'static AtomicUsize,
    /// How long a request waits for its read before it answers `unavailable`.
    pub(crate) wait: Duration,
    /// The launch folder's own path, as text: its components count for the denylist too (a task
    /// started inside `.git` or `.ssh` lists `config` and `id_rsa` as plain names).
    pub(crate) root: Arc<str>,
}

impl Source {
    /// Whether the listed name `rel`, read below the launch folder, is a secret: by its own path
    /// or by the path of the folder it is read in.
    pub(crate) fn secret(&self, rel: &str) -> bool {
        secret_name(rel) || secret_name(&format!("{}/{rel}", self.root))
    }
}

/// The counter every task shares in the product.
pub(crate) fn global_slots() -> &'static AtomicUsize {
    &READS
}

/// A read started on its own thread, whose answer is waited for with a bound.
pub(crate) struct Pending {
    rx: tokio::sync::oneshot::Receiver<Result<String, Refusal>>,
    wait: Duration,
}

impl Pending {
    /// The answer, or `Unavailable` once the wait is over (the thread then still runs on, holding
    /// its marks until it ends).
    pub(crate) async fn result(self) -> Result<String, Refusal> {
        match tokio::time::timeout(self.wait, self.rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) | Err(_) => Err(Refusal::Unavailable),
        }
    }
}

/// [`read`] on its own detached `std` thread, bounded: at most one read in flight per task (its
/// `task` flag) and [`MAX_READS`] overall, else `Busy` (decided here, in request order); when no
/// thread can start, `Unavailable`. The marks belong to the thread, so a read the caller stopped
/// waiting for still holds them until it really ends, and it never keeps the runtime from
/// shutting down.
pub(crate) fn start(
    source: &Source,
    rel: String,
    task: &Arc<AtomicBool>,
) -> Result<Pending, Refusal> {
    if source.secret(&rel) {
        return Err(Refusal::Secret);
    }
    start_counted(source.slots, source.pin.clone(), rel, task, source.wait)
}

fn start_counted(
    slots: &'static AtomicUsize,
    pin: Arc<Pin>,
    rel: String,
    task: &Arc<AtomicBool>,
    wait: Duration,
) -> Result<Pending, Refusal> {
    spawn_job(slots, pin, task, wait, move |pin| {
        #[cfg(test)]
        stall(&rel);
        read(pin, &rel)
    })
}

/// [`start`] for a read that is not of one listed file (a skill's description): the same bounds
/// (one in flight per task, [`MAX_READS`] overall, a wait), with `job` run on the thread against the
/// launch pin. The caller has already decided that the read is allowed.
pub(crate) fn start_job(
    source: &Source,
    task: &Arc<AtomicBool>,
    job: impl FnOnce(&Pin) -> Result<String, Refusal> + Send + 'static,
) -> Result<Pending, Refusal> {
    spawn_job(source.slots, source.pin.clone(), task, source.wait, job)
}

fn spawn_job(
    slots: &'static AtomicUsize,
    pin: Arc<Pin>,
    task: &Arc<AtomicBool>,
    wait: Duration,
    job: impl FnOnce(&Pin) -> Result<String, Refusal> + Send + 'static,
) -> Result<Pending, Refusal> {
    let held = Held::take(task, slots).ok_or(Refusal::Busy)?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("chela-preview".into())
        .spawn(move || {
            let result = job(&pin);
            // Free the marks before the result is delivered, so a caller that has its result
            // never finds them still held.
            drop(held);
            // The receiver is gone when the caller stopped waiting.
            let _ = tx.send(result);
        })
        .map_err(|_| Refusal::Unavailable)?; // the closure, and so the marks, went with the error
    Ok(Pending { rx, wait })
}

/// Test-only: paths whose reads hold still until removed (a hung mount).
#[cfg(test)]
static STALLED: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
#[cfg(test)]
static RELEASED: std::sync::Condvar = std::sync::Condvar::new();

/// Blocks until the guard of `stall_reads_of(rel)` drops (woken by it; no clock involved).
#[cfg(test)]
pub(crate) fn stall(rel: &str) {
    let mut held = STALLED.lock().unwrap();
    while held.iter().any(|p| p == rel) {
        held = RELEASED.wait(held).unwrap();
    }
}

/// Test-only: holds reads of `rel` until the guard drops.
#[cfg(test)]
pub(crate) fn stall_reads_of(rel: &str) -> impl Drop + use<> {
    struct Release(String);
    impl Drop for Release {
        fn drop(&mut self) {
            STALLED.lock().unwrap().retain(|p| *p != self.0);
            RELEASED.notify_all();
        }
    }
    STALLED.lock().unwrap().push(rel.to_owned());
    Release(rel.to_owned())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{
        fs,
        os::unix::{fs::symlink, net::UnixListener},
        path::Path,
    };
    use tempfile::TempDir;

    fn dir() -> TempDir {
        tempfile::tempdir().unwrap()
    }

    fn put(root: &Path, rel: &str, bytes: &[u8]) {
        let path = root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn pin(root: &Path) -> Pin {
        Pin::at(root).unwrap()
    }

    fn set(hook: &'static std::thread::LocalKey<Hook>, f: impl Fn(&str) + 'static) {
        hook.with(|h| *h.borrow_mut() = Some(Box::new(f)));
    }

    fn clear(hook: &'static std::thread::LocalKey<Hook>) {
        hook.with(|h| *h.borrow_mut() = None);
    }

    #[test]
    fn refusal_codes_are_the_closed_wire_set() {
        let all = [
            (Refusal::TooLarge, "too_large"),
            (Refusal::Binary, "binary"),
            (Refusal::Secret, "secret"),
            (Refusal::NotFound, "not_found"),
            (Refusal::NotListed, "not_listed"),
            (Refusal::Busy, "busy"),
            (Refusal::Unavailable, "unavailable"),
        ];
        for (refusal, code) in all {
            assert_eq!(refusal.as_str(), code);
        }
    }

    /// B9, one row per rule of the denylist, with names that must stay readable beside them.
    #[test]
    fn secret_names_table() {
        let secret = [
            ".env",
            ".env.local",
            ".ENV.production",
            "app/.env",
            "server.pem",
            "a/b/KEY.PEM",
            "tls.key",
            "cert.p12",
            "cert.pfx",
            "vault.kdbx",
            "id_rsa",
            "id_rsa.pub",
            "id_ed25519",
            "x/id_ecdsa_old",
            "id_dsa",
            "id_xmss",
            "id_dsa.pub",
            "keys/ID_Whatever",
            // The disk reads these as `credentials.json` and `.ssh/id_rsa` (APFS folds case and
            // normalizes): each of `ſ`, `ß`, `ẞ`, `ﬅ`, `ﬆ` is a way to spell it.
            "credentialſ.json",
            "CREDENTIALſ.json",
            "credentials.json",
            ".ſſh/id_rsa",
            ".ßh/id_rsa",
            ".ẞh/id_rsa",
            ".ſſH/ID_RSA",
            ".ſſh/config",
            ".ßh/config",
            ".ẞH/config",
            "a/.ßh/known_hosts",
            ".ENVſ",
            "ﬅ/.git/config",
            ".gitﬆ/../.git/config",
            "credentials",
            "credentials.json",
            ".aws/credentials",
            ".netrc",
            ".npmrc",
            ".pypirc",
            ".git-credentials",
            ".ssh/config",
            "home/.ssh/known_hosts",
            ".SSH/anything",
            ".git/config",
            ".GIT/hooks/pre-commit",
            ".git/refs/heads/main",
            ".git",
            "putty/server.PPK",
            ".pgpass",
            "db/.PGPASS",
            ".htpasswd",
            "web/.htpasswd",
            "trust.jks",
            "app.keystore",
            "deploy/kubeconfig",
            "KubeConfig",
            ".docker/config.json",
            "home/.DOCKER/config.json",
            ".kube/config",
            "home/.KUBE/config",
            ".aws/config",
            "x/.AWS/config",
            ".azure/accessTokens.json",
            "home/.azure/a/b.txt",
            ".config/gcloud/credentials.db",
            "home/.CONFIG/GCloud/legacy_credentials/x/adc.json",
            ".config/gcloud/configurations/config_default",
            ".gnupg/pubring.kbx",
            "a/.gnupg/private-keys-v1.d/x.key",
            "terraform.tfstate",
            "infra/terraform.tfstate.backup",
            "infra/prod.TFSTATE",
            "sub/.git/config",
            "a/b/.GIT/config",
            "vendor/lib/.git",
        ];
        for name in secret {
            assert!(secret_name(name), "{name} must be hidden");
        }
        let plain = [
            "notes.md",
            "environment.md",
            "env.md",
            "a/envelope.txt",
            "keyboard.txt",
            "monkey.rs",
            "pem.txt",
            "my-credentials-guide.md",
            "ssh/readme.md",
            ".github/workflows/ci.yml",
            ".gitignore",
            "docs/.git-notes.md",
            "idea.md",
            "grid_x.txt",
            "kid_rsa.txt",
            "ﬅ.txt",
            "kubeconfig.md",
            "my-kubeconfig",
            "x.ppkg",
            "keystore.md",
            "tfstate.md",
            "gnupg/readme.md",
            ".docker/compose.yml",
            ".kube/cache/notes.txt",
            "kube/config",
            ".kube.md",
            ".aws/cli.md",
            "aws/config",
            ".aws-notes/config",
            ".azure-pipelines/ci.yml",
            "azure/config.json",
            ".config/app/config.json",
            ".config/gcloud",
            "gcloud/config.json",
            ".config/gcloudx/a.txt",
            "config.json",
            "docker/config.json",
            ".pgpass.md",
            "ﬆatus.md",
            "ß.txt",
            "report.docx",
        ];
        for name in plain {
            assert!(!secret_name(name), "{name} must stay readable");
        }
        assert!(!secret_name(""));
    }

    /// The folds that matter: what an APFS name compares equal to.
    #[test]
    fn fold_reads_a_name_as_the_disk_does() {
        let cases = [
            ("ſ", "s"),
            ("ß", "ss"),
            ("ẞ", "ss"),
            ("ﬅ", "st"),
            ("ﬆ", "st"),
            (".ſſH", ".ssh"),
            ("CREDENTIALſ", "credentials"),
            ("ＩＤ_ＲＳＡ", "id_rsa"),
            ("plain.TXT", "plain.txt"),
        ];
        for (name, want) in cases {
            assert_eq!(fold(name), want, "{name}");
        }
    }

    /// `read` refuses a secret name itself, whoever calls it.
    #[test]
    fn read_refuses_a_secret_name_by_itself() {
        let d = dir();
        put(d.path(), ".env", b"TOKEN=1");
        put(d.path(), "sub/.git/config", b"url=https://x@y");
        let p = pin(d.path());
        assert_eq!(read(&p, ".env"), Err(Refusal::Secret));
        assert_eq!(read(&p, "sub/.git/config"), Err(Refusal::Secret));
    }

    #[test]
    fn reads_a_text_file_as_it_is() {
        let d = dir();
        put(
            d.path(),
            "notes/a.md",
            "# Title\r\nline\ttab \u{feff}ก\n".as_bytes(),
        );
        put(d.path(), "empty.txt", b"");
        put(d.path(), "bom.txt", "\u{feff}x".as_bytes());
        let p = pin(d.path());
        assert_eq!(
            read(&p, "notes/a.md").unwrap(),
            "# Title\r\nline\ttab \u{feff}ก\n"
        );
        assert_eq!(read(&p, "empty.txt").unwrap(), "");
        assert_eq!(read(&p, "bom.txt").unwrap(), "\u{feff}x");
    }

    /// B1: the final component is a link, to a file inside or outside the folder.
    #[test]
    fn preview_refuses_symlink_final() {
        let d = dir();
        let outside = dir();
        put(outside.path(), "out.txt", b"outside");
        put(d.path(), "real.txt", b"inside");
        symlink(outside.path().join("out.txt"), d.path().join("to_out.txt")).unwrap();
        symlink("real.txt", d.path().join("to_in.txt")).unwrap();
        let p = pin(d.path());
        assert_eq!(read(&p, "to_out.txt"), Err(Refusal::NotFound));
        assert_eq!(read(&p, "to_in.txt"), Err(Refusal::NotFound));
        assert_eq!(read(&p, "real.txt").unwrap(), "inside");
    }

    /// B2: an intermediate folder is a link.
    #[test]
    fn preview_refuses_symlink_dir() {
        let d = dir();
        let outside = dir();
        put(outside.path(), "x.txt", b"outside");
        put(d.path(), "real/x.txt", b"inside");
        symlink(outside.path(), d.path().join("linked")).unwrap();
        symlink("real", d.path().join("linked_in")).unwrap();
        let p = pin(d.path());
        assert_eq!(read(&p, "linked/x.txt"), Err(Refusal::NotFound));
        assert_eq!(read(&p, "linked_in/x.txt"), Err(Refusal::NotFound));
        assert_eq!(read(&p, "real/x.txt").unwrap(), "inside");
    }

    /// B3: a folder is swapped for a link, or for another folder, between the stat and the open.
    #[test]
    fn preview_swap_between_list_and_read_is_refused() {
        let d = dir();
        let outside = dir();
        put(outside.path(), "x.txt", b"outside");
        put(d.path(), "sub/x.txt", b"inside");
        put(d.path(), "sub2/x.txt", b"other folder");
        let p = pin(d.path());
        let root = d.path().to_owned();
        let out = outside.path().to_owned();
        // To a link to a folder outside: `openat` without following refuses it.
        set(&BEFORE_OPEN, {
            let (root, out) = (root.clone(), out.clone());
            move |key| {
                if key == "sub" {
                    fs::rename(root.join("sub"), root.join("sub.old")).unwrap();
                    symlink(&out, root.join("sub")).unwrap();
                }
            }
        });
        assert_eq!(read(&p, "sub/x.txt"), Err(Refusal::NotFound));
        clear(&BEFORE_OPEN);
        // To another real folder: the opened handle is not the one the stat showed.
        fs::remove_file(root.join("sub")).unwrap();
        fs::rename(root.join("sub.old"), root.join("sub")).unwrap();
        set(&BEFORE_OPEN, {
            let root = root.clone();
            move |key| {
                if key == "sub" {
                    fs::rename(root.join("sub"), root.join("sub.old")).unwrap();
                    fs::rename(root.join("sub2"), root.join("sub")).unwrap();
                }
            }
        });
        assert_eq!(read(&p, "sub/x.txt"), Err(Refusal::NotFound));
        clear(&BEFORE_OPEN);
        // The file itself swapped for a link, or for another file, before the open.
        put(d.path(), "f.txt", b"first");
        set(&BEFORE_OPEN, {
            let (root, out) = (root.clone(), out.clone());
            move |key| {
                if key == "f.txt" {
                    fs::remove_file(root.join("f.txt")).unwrap();
                    symlink(out.join("x.txt"), root.join("f.txt")).unwrap();
                }
            }
        });
        assert_eq!(read(&p, "f.txt"), Err(Refusal::NotFound));
        clear(&BEFORE_OPEN);
        fs::remove_file(root.join("f.txt")).unwrap();
        // The file swapped for another regular file of the folder: the old one is kept alive, so
        // the new one cannot reuse its inode, and the opened handle is not the one the stat showed.
        put(d.path(), "g.txt", b"first");
        set(&BEFORE_OPEN, {
            let root = root.clone();
            move |key| {
                if key == "g.txt" {
                    fs::rename(root.join("g.txt"), root.join("g.old")).unwrap();
                    fs::write(root.join("g.txt"), b"second").unwrap();
                }
            }
        });
        assert_eq!(read(&p, "g.txt"), Err(Refusal::NotFound));
        clear(&BEFORE_OPEN);
        // A link to the very same file (or folder) put in its place: the identity matches, so
        // only refusing to follow a link at the open itself stops it.
        put(d.path(), "h.txt", b"first");
        set(&BEFORE_OPEN, {
            let root = root.clone();
            move |key| {
                if key == "h.txt" {
                    fs::rename(root.join("h.txt"), root.join("h.old")).unwrap();
                    symlink("h.old", root.join("h.txt")).unwrap();
                }
            }
        });
        assert_eq!(read(&p, "h.txt"), Err(Refusal::NotFound));
        clear(&BEFORE_OPEN);
        put(d.path(), "dd/x.txt", b"first");
        set(&BEFORE_OPEN, {
            let root = root.clone();
            move |key| {
                if key == "dd" {
                    fs::rename(root.join("dd"), root.join("dd.old")).unwrap();
                    symlink("dd.old", root.join("dd")).unwrap();
                }
            }
        });
        assert_eq!(read(&p, "dd/x.txt"), Err(Refusal::NotFound));
        clear(&BEFORE_OPEN);
    }

    /// B4: a FIFO is refused without blocking, and so is a socket.
    #[test]
    fn preview_fifo_does_not_block() {
        let d = dir();
        let fifo = std::ffi::CString::new(d.path().join("pipe").to_str().unwrap()).unwrap();
        // SAFETY: a valid NUL-terminated path.
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        let _sock = UnixListener::bind(d.path().join("sock")).unwrap();
        let p = pin(d.path());
        assert_eq!(read(&p, "pipe"), Err(Refusal::NotFound));
        assert_eq!(read(&p, "sock"), Err(Refusal::NotFound));
        // The entry becomes a FIFO after the stat showed a regular file: the open does not wait
        // for a writer and the type check on the opened handle refuses it. Run on its own thread
        // and awaited as an event, so a regression hangs nothing but fails after a generous bound.
        put(d.path(), "late.txt", b"x");
        let root = d.path().to_owned();
        let (done, finished) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            set(&BEFORE_OPEN, {
                let root = root.clone();
                move |key| {
                    if key == "late.txt" {
                        fs::remove_file(root.join("late.txt")).unwrap();
                        let path = std::ffi::CString::new(root.join("late.txt").to_str().unwrap())
                            .unwrap();
                        // SAFETY: a valid NUL-terminated path.
                        assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
                    }
                }
            });
            let p = Pin::at(&root).unwrap();
            let _ = done.send(read(&p, "late.txt"));
        });
        let got = finished
            .recv_timeout(Duration::from_secs(60))
            .expect("opening the swapped-in FIFO blocked");
        assert_eq!(got, Err(Refusal::NotFound));
    }

    /// A folder renamed away (outside the pin) after the descent trusted it: the path is walked
    /// again before anything is returned, and nothing is.
    #[test]
    fn preview_refuses_when_the_path_moved_out_after_the_read() {
        let d = dir();
        let outside = dir();
        put(d.path(), "sub/deep/x.txt", b"content");
        let p = pin(d.path());
        // Positive control: untouched, the same read returns its text.
        assert_eq!(read(&p, "sub/deep/x.txt").unwrap(), "content");
        let (root, out) = (d.path().to_owned(), outside.path().to_owned());
        set(&BEFORE_VERIFY, move |key| {
            assert_eq!(key, "sub/deep/x.txt");
            fs::rename(root.join("sub"), out.join("sub")).unwrap();
        });
        assert_eq!(read(&p, "sub/deep/x.txt"), Err(Refusal::Unavailable));
        clear(&BEFORE_VERIFY);
        // The same for a folder in the middle swapped for another one, and for the file itself.
        fs::rename(outside.path().join("sub"), d.path().join("sub")).unwrap();
        let root = d.path().to_owned();
        set(&BEFORE_VERIFY, move |_| {
            fs::rename(root.join("sub/deep"), root.join("sub/deep.old")).unwrap();
            fs::create_dir(root.join("sub/deep")).unwrap();
            fs::write(root.join("sub/deep/x.txt"), b"other").unwrap();
        });
        assert_eq!(read(&p, "sub/deep/x.txt"), Err(Refusal::Unavailable));
        clear(&BEFORE_VERIFY);
        fs::remove_dir_all(d.path().join("sub/deep")).unwrap();
        fs::rename(d.path().join("sub/deep.old"), d.path().join("sub/deep")).unwrap();
        let root = d.path().to_owned();
        set(&BEFORE_VERIFY, move |_| {
            fs::rename(root.join("sub/deep/x.txt"), root.join("sub/deep/y.txt")).unwrap();
        });
        assert_eq!(read(&p, "sub/deep/x.txt"), Err(Refusal::Unavailable));
        clear(&BEFORE_VERIFY);
    }

    /// B5: deleted, or replaced by a folder; and a folder is never a file.
    #[test]
    fn preview_deleted_or_dir() {
        let d = dir();
        put(d.path(), "sub/x.txt", b"x");
        let p = pin(d.path());
        assert_eq!(read(&p, "gone.txt"), Err(Refusal::NotFound));
        assert_eq!(read(&p, "sub"), Err(Refusal::NotFound));
        assert_eq!(read(&p, "sub/gone.txt"), Err(Refusal::NotFound));
        assert_eq!(read(&p, "nodir/x.txt"), Err(Refusal::NotFound));
        // A file under a name that is a file, not a folder.
        assert_eq!(read(&p, "sub/x.txt/deeper"), Err(Refusal::NotFound));
        for bad in ["", "/etc/passwd", "../x", "a/../x", "a//b", "./x", "a/."] {
            assert_eq!(read(&p, bad), Err(Refusal::NotFound), "{bad}");
        }
    }

    /// B6, the accepted residual: a hard link inside the folder reads as the in-folder name.
    #[test]
    fn preview_hardlink_reads_in_folder_name_only() {
        let d = dir();
        let outside = dir();
        put(outside.path(), "orig.txt", b"shared content");
        fs::hard_link(outside.path().join("orig.txt"), d.path().join("hard.txt")).unwrap();
        let p = pin(d.path());
        assert_eq!(read(&p, "hard.txt").unwrap(), "shared content");
        assert_eq!(read(&p, "orig.txt"), Err(Refusal::NotFound));
    }

    /// B10, with the edge: exactly the cap is shown, one byte more is not.
    #[test]
    fn preview_too_large() {
        let d = dir();
        put(d.path(), "at.txt", &vec![b'a'; MAX_PREVIEW_BYTES]);
        put(d.path(), "over.txt", &vec![b'a'; MAX_PREVIEW_BYTES + 1]);
        let p = pin(d.path());
        assert_eq!(read(&p, "at.txt").unwrap().len(), MAX_PREVIEW_BYTES);
        assert_eq!(read(&p, "over.txt"), Err(Refusal::TooLarge));
    }

    /// B11.
    #[test]
    fn preview_binary_nul_and_invalid_utf8() {
        let d = dir();
        put(d.path(), "nul.bin", b"abc\0def");
        put(d.path(), "latin1.txt", b"caf\xe9");
        put(d.path(), "cut.txt", &"ก".as_bytes()[..2]);
        put(d.path(), "png", b"\x89PNG\r\n\x1a\n\0\0");
        let p = pin(d.path());
        for name in ["nul.bin", "latin1.txt", "cut.txt", "png"] {
            assert_eq!(read(&p, name), Err(Refusal::Binary), "{name}");
        }
    }

    /// B12: the file grows after the stat; the read stops one byte past the cap.
    #[test]
    fn preview_grows_after_fstat() {
        let d = dir();
        put(d.path(), "grow.txt", b"small");
        let p = pin(d.path());
        let root = d.path().to_owned();
        set(&BEFORE_READ, move |key| {
            assert_eq!(key, "grow.txt");
            fs::write(root.join("grow.txt"), vec![b'x'; MAX_PREVIEW_BYTES * 4]).unwrap();
        });
        assert_eq!(read(&p, "grow.txt"), Err(Refusal::TooLarge));
        clear(&BEFORE_READ);
    }

    /// The pin holds the folder itself: a new folder at the old name is never read.
    #[test]
    fn a_pin_reads_the_launch_folder_not_the_name() {
        let d = dir();
        let inner = d.path().join("inner");
        fs::create_dir(&inner).unwrap();
        fs::write(inner.join("f.txt"), b"x").unwrap();
        let p = pin(&inner);
        assert_eq!(read(&p, "f.txt").unwrap(), "x");
        // The pinned folder is replaced by another one at the same name: the pin still holds the
        // old directory, which is what is read (not what the name now says).
        fs::rename(&inner, d.path().join("moved")).unwrap();
        fs::create_dir(&inner).unwrap();
        fs::write(inner.join("f.txt"), b"new").unwrap();
        assert_eq!(read(&p, "f.txt").unwrap(), "x");
    }

    fn fresh_slots() -> &'static AtomicUsize {
        Box::leak(Box::new(AtomicUsize::new(0)))
    }

    async fn until(what: &str, mut done: impl FnMut() -> bool) {
        tokio::time::timeout(Duration::from_secs(30), async {
            while !done() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{what}"));
    }

    fn begin(
        slots: &'static AtomicUsize,
        pin: &Arc<Pin>,
        name: &str,
        task: &Arc<AtomicBool>,
        wait: Duration,
    ) -> Result<Pending, Refusal> {
        start_counted(slots, pin.clone(), name.to_owned(), task, wait)
    }

    fn flag() -> Arc<AtomicBool> {
        Arc::new(AtomicBool::new(false))
    }

    /// B14: one read in flight per task; the slots are also bounded across tasks.
    #[tokio::test]
    async fn preview_busy_when_in_flight() {
        let d = dir();
        for name in ["busy-a.txt", "busy-b.txt", "busy-c.txt"] {
            put(d.path(), name, name.as_bytes());
        }
        let p = Arc::new(pin(d.path()));
        let slots = fresh_slots();
        let wait = Duration::from_secs(600);
        let (task1, task2, task3) = (flag(), flag(), flag());
        let hold_a = stall_reads_of("busy-a.txt");
        let hold_b = stall_reads_of("busy-b.txt");
        let first = begin(slots, &p, "busy-a.txt", &task1, wait).unwrap();
        // The same task: busy, whatever the file.
        assert_eq!(
            begin(slots, &p, "busy-c.txt", &task1, wait).err(),
            Some(Refusal::Busy)
        );
        let second = begin(slots, &p, "busy-b.txt", &task2, wait).unwrap();
        // Another task, but every slot is taken.
        assert_eq!(
            begin(slots, &p, "busy-c.txt", &task3, wait).err(),
            Some(Refusal::Busy)
        );
        assert!(
            !task3.load(Ordering::Acquire),
            "a refused request holds nothing"
        );
        drop((hold_a, hold_b));
        assert_eq!(first.result().await.unwrap(), "busy-a.txt");
        assert_eq!(second.result().await.unwrap(), "busy-b.txt");
        until("the marks were never released", || {
            slots.load(Ordering::Acquire) == 0 && !task1.load(Ordering::Acquire)
        })
        .await;
        // Free again.
        let again = begin(slots, &p, "busy-c.txt", &task1, wait).unwrap();
        assert_eq!(again.result().await.unwrap(), "busy-c.txt");
    }

    /// The wait expiring answers `unavailable`; the stalled thread keeps its marks until it ends.
    #[tokio::test]
    async fn preview_wait_expiry_is_unavailable_and_holds_until_the_thread_ends() {
        let d = dir();
        put(d.path(), "expiry-slow.txt", b"slow");
        let p = Arc::new(pin(d.path()));
        let slots = fresh_slots();
        let task = flag();
        let hold = stall_reads_of("expiry-slow.txt");
        // The read cannot end while stalled, so the wait expiring is the only way out.
        let pending = begin(
            slots,
            &p,
            "expiry-slow.txt",
            &task,
            Duration::from_millis(20),
        )
        .unwrap();
        assert_eq!(pending.result().await, Err(Refusal::Unavailable));
        assert!(
            task.load(Ordering::Acquire),
            "the thread still holds the task's mark"
        );
        assert_eq!(slots.load(Ordering::Acquire), 1);
        let wait = Duration::from_secs(1);
        assert_eq!(
            begin(slots, &p, "expiry-slow.txt", &task, wait).err(),
            Some(Refusal::Busy)
        );
        drop(hold);
        until("the stalled read never ended", || {
            slots.load(Ordering::Acquire) == 0 && !task.load(Ordering::Acquire)
        })
        .await;
    }

    /// The reply for a file at the cap, in its worst JSON spelling, stays a bounded frame.
    #[test]
    fn the_largest_reply_is_a_bounded_frame() {
        let worst = crate::protocol::UiEvent::Preview {
            id: "x".repeat(crate::protocol::MAX_PREVIEW_ID),
            path: "ก".repeat(crate::changes::MAX_SHOWN_CHARS),
            text: Some("\u{1}".repeat(MAX_PREVIEW_BYTES)),
            refused: None,
        };
        let frame = serde_json::to_string(&worst).unwrap();
        // Every control character is six bytes (`\u0001`); no other byte grows more.
        assert!(
            frame.len() < MAX_PREVIEW_BYTES * 6 + 4096,
            "{}",
            frame.len()
        );
    }

    /// Rule #21 and the plan's scan: this module spawns nothing, resolves no path string, prints
    /// and logs nothing, and goes through the pinned handle for every open.
    #[test]
    fn module_spawns_nothing_resolves_no_path_and_logs_nothing() {
        let source = include_str!("preview.rs");
        let code = source
            .split("\n#[cfg(all(test, unix))]\nmod tests {")
            .next()
            .unwrap();
        // The needles are split so this test does not match itself.
        let banned = [
            ["Com", "mand"].concat(),
            ["process", "::"].concat(),
            ["canonical", "ize"].concat(),
            ["read", "_link"].concat(),
            ["read", "_dir"].concat(),
            ["symlink", "_metadata"].concat(),
            ["print", "ln!"].concat(),
            ["eprint", "ln!"].concat(),
            ["d", "bg!"].concat(),
            ["trac", "ing::"].concat(),
            ["std::", "fs"].concat(),
            ["fs::", "metadata"].concat(),
            [" metadata", "("].concat(),
            [".metadata", "()"].concat(),
            ["fs::", "File"].concat(),
            ["File::", "open"].concat(),
            ["File", "::create"].concat(),
            [" open", "("].concat(),
            [".open", "("].concat(),
            ["CW", "D"].concat(),
            ["Dir", "::new"].concat(),
            ["spawn_", "blocking"].concat(),
        ];
        for needle in banned {
            assert!(!code.contains(&needle), "preview.rs must not use {needle}");
        }
        // Every open is relative to a held handle and refuses a link at the last component.
        assert_eq!(code.matches("openat(").count(), 3);
    }
}
