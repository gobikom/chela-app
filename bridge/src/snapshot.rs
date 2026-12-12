//! An in-process snapshot of a task's work folder, taken when a prompt is sent and again after
//! the turn ends, so the Changed files list also catches what commands changed (#215). It only
//! ever ADDS rows to that list: it makes no claim that the list is complete.
//!
//! Invariant: a snapshot never executes anything (no process, no `git`) and never opens a file
//! to read its content. The folder is pinned once, when the task starts, from the very directory
//! handle chela was started in (the verified one, never its path opened again): a duplicate of
//! it, close-on-exec, whose device and inode must still equal the launch identity. Every walk
//! starts from a fresh handle opened relative to that pin and descends with
//! handle-relative calls only (`openat` and `fstatat` that never follow a link, then the opened
//! handle's device and inode must equal what the entry showed), so a folder or link swapped in
//! while a walk runs can make the walk incomplete but can never make it read outside the
//! folder, and no path string is resolved after the pin. Every walk is bounded in entries
//! visited (skipped and failed ones count), depth, bytes of names held and wall time, and its
//! concurrency slot is released when its walk thread really ends (a detached `std` thread, never
//! a runtime blocking-pool task, so a stalled walk cannot hold up runtime shutdown). When a walk cannot finish
//! the snapshot is incomplete and [`diff`] reports nothing, so a partial walk adds no rows.
//! File content is read by `preview.rs` alone, from the same pin and with the same descent. Nothing is logged here. Names leave this module as text only; the name rule is applied by
//! `changes.rs` (`ChangeSet::add_relative`). Only Unix has handles to pin: elsewhere there is
//! no snapshot (the Changed files list is then what it was before #215).
use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

#[cfg(unix)]
use rustix::{
    fd::{AsFd, AsRawFd, BorrowedFd, OwnedFd},
    fs::{AtFlags, Dir, FileType, Mode, OFlags, Stat, fstat, openat, statat},
    io::fcntl_dupfd_cloexec,
};

/// Most directory entries one walk visits (files, folders, links, skipped and failed ones
/// alike); more makes the snapshot incomplete.
pub(crate) const MAX_ENTRIES: usize = 20_000;
/// Deepest folder level walked (the root is 0); a deeper folder makes the snapshot incomplete.
pub(crate) const MAX_DEPTH: usize = 32;
/// Most bytes of names one snapshot holds (its keys); more makes the snapshot incomplete.
pub(crate) const MAX_NAME_BYTES: usize = 4 * 1024 * 1024;
/// Walks that may run on their threads at once, including ones a caller stopped waiting
/// for. A walk past its wait cannot be cancelled, so a hung mount could otherwise pile up
/// threads one prompt at a time.
const MAX_WALKS: usize = 2;
static WALKS: AtomicUsize = AtomicUsize::new(0);

/// The device and inode of a folder.
pub(crate) type RootId = (u64, u64);

#[cfg_attr(not(unix), allow(dead_code))]
const FILE: u8 = 0;
const DIR: u8 = 1;
#[cfg_attr(not(unix), allow(dead_code))]
const LINK: u8 = 2;
#[cfg(unix)]
const OTHER: u8 = 3;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Entry {
    size: u64,
    mtime_ns: i128,
    kind: u8,
    ino: u64,
}

impl Entry {
    fn is_dir(&self) -> bool {
        self.kind == DIR
    }
}

/// Keys are the names from the root joined with `/` (a name never holds one).
#[derive(Clone, Debug, Default)]
pub(crate) struct Snapshot {
    root_id: RootId,
    entries: BTreeMap<String, Entry>,
    complete: bool,
}

/// The task folder, pinned: a close-on-exec duplicate of the directory handle chela was
/// started in. Shared by the before and after walks of every turn; nothing re-resolves a path.
pub(crate) struct Pin {
    #[cfg(unix)]
    fd: OwnedFd,
    #[cfg_attr(not(unix), allow(dead_code))]
    id: RootId,
}

impl Pin {
    /// Pins the directory chela was started in: duplicates its verified handle and carries the
    /// identity recorded at launch. Makes no filesystem call (a descriptor duplicate is not
    /// filesystem I/O), so it is safe on the activation path: every walk checks the identity
    /// on its own detached thread, and a mismatch makes that walk incomplete (no rows). `None`
    /// without a handle (no snapshot: the Changed files list is then what it was before #215).
    #[cfg(unix)]
    pub(crate) fn of(folder: &crate::folder::Pinned) -> Option<Self> {
        let held = folder.dir()?;
        let want = folder.id()?;
        let fd = fcntl_dupfd_cloexec(held.as_fd(), 3).ok()?;
        Some(Self {
            fd,
            id: (want.dev, want.ino),
        })
    }

    /// No handles to pin: no snapshot.
    #[cfg(not(unix))]
    pub(crate) fn of(_: &crate::folder::Pinned) -> Option<Self> {
        None
    }

    /// Pins `root` by path if it is a folder itself (not a symlink to one). Tests only: the
    /// product pins the launch handle with [`Pin::of`].
    #[cfg(all(test, unix))]
    pub(crate) fn at(root: &std::path::Path) -> Option<Self> {
        let fd = openat(rustix::fs::CWD, root, dir_flags(), Mode::empty()).ok()?;
        let id = ids(&fstat(&fd).ok()?);
        Some(Self { fd, id })
    }

    /// A fresh open directory (its own file offset, close-on-exec) of the pinned folder,
    /// which must still have the launch identity. Filesystem calls: walk threads only.
    #[cfg(unix)]
    pub(crate) fn fresh_root(&self) -> Option<OwnedFd> {
        let fd = openat(&self.fd, c".", dir_flags(), Mode::empty()).ok()?;
        (ids(&fstat(&fd).ok()?) == self.id).then_some(fd)
    }
}

#[cfg(unix)]
pub(crate) fn dir_flags() -> OFlags {
    OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC
}

/// `st_dev` and `st_ino` are different widths on different Unixes: the cast is the point.
#[cfg(unix)]
#[allow(clippy::unnecessary_cast, clippy::useless_conversion)]
pub(crate) fn ids(st: &Stat) -> RootId {
    (st.st_dev as u64, st.st_ino as u64)
}

#[cfg(unix)]
fn entry_of(st: &Stat) -> Entry {
    let kind = match FileType::from_raw_mode(st.st_mode) {
        FileType::Symlink => LINK,
        FileType::Directory => DIR,
        FileType::RegularFile => FILE,
        _ => OTHER,
    };
    Entry {
        size: u64::try_from(st.st_size).unwrap_or_default(),
        mtime_ns: i128::from(st.st_mtime) * 1_000_000_000 + i128::from(st.st_mtime_nsec),
        kind,
        ino: ids(st).1,
    }
}

/// Blocking walk from the pinned folder. Gives up at `budget`.
pub(crate) fn take(pin: &Pin, budget: Duration) -> Snapshot {
    walk(
        pin,
        Instant::now() + budget,
        Limits {
            entries: MAX_ENTRIES,
            depth: MAX_DEPTH,
            name_bytes: MAX_NAME_BYTES,
        },
    )
}

#[derive(Clone, Copy)]
#[cfg_attr(not(unix), allow(dead_code))]
struct Limits {
    entries: usize,
    depth: usize,
    name_bytes: usize,
}

#[cfg(unix)]
struct Walker {
    snap: Snapshot,
    deadline: Instant,
    limits: Limits,
    visited: usize,
    name_bytes: usize,
}

#[cfg(unix)]
fn walk(pin: &Pin, deadline: Instant, limits: Limits) -> Snapshot {
    let mut walker = Walker {
        snap: Snapshot {
            root_id: pin.id,
            entries: BTreeMap::new(),
            complete: true,
        },
        deadline,
        limits,
        visited: 0,
        name_bytes: 0,
    };
    match pin.fresh_root() {
        Some(root) => walker.dir(root, "", 0),
        None => walker.fail(),
    }
    // The deadline binds the walk as a whole: one that ran out of time on its last entry (a
    // slow stat, then the end of the folder) is not complete.
    if Instant::now() >= deadline {
        walker.fail();
    }
    walker.snap
}

#[cfg(not(unix))]
fn walk(_: &Pin, _: Instant, _: Limits) -> Snapshot {
    Snapshot::default()
}

// Test-only seam between an entry's `fstatat` and its `openat`: where a racing change of the
// folder would land. Nothing in a release build.
#[cfg(test)]
type Hook = std::cell::RefCell<Option<Box<dyn Fn(&str)>>>;

#[cfg(test)]
thread_local! {
    static BEFORE_DESCEND: Hook = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn before_descend(key: &str) {
    BEFORE_DESCEND.with(|hook| {
        if let Some(hook) = hook.borrow().as_ref() {
            hook(key);
        }
    });
}

#[cfg(all(unix, not(test)))]
fn before_descend(_: &str) {}

#[cfg(unix)]
impl Walker {
    fn fail(&mut self) {
        self.snap.complete = false;
    }

    /// Reads the folder behind `fd` (`prefix` names it, `depth` names deep). Any failure or
    /// bound ends the whole walk: a partial walk adds no rows anyway.
    ///
    /// One descriptor per level: `owned` (its own file offset, close-on-exec) is read directly
    /// by the directory stream, never duplicated again.
    fn dir(&mut self, owned: OwnedFd, prefix: &str, depth: usize) {
        let Ok(mut dir) = Dir::new(owned) else {
            return self.fail();
        };
        let Ok(raw) = dir.fd().map(|fd| fd.as_raw_fd()) else {
            return self.fail();
        };
        // SAFETY: `raw` is the descriptor `dir` owns, and `dir` outlives every use of `fd`
        // below (it is dropped at the end of this function); nothing here closes it.
        let fd = unsafe { BorrowedFd::borrow_raw(raw) };
        while let Some(item) = dir.read() {
            if !self.snap.complete {
                return;
            }
            let Ok(item) = item else {
                return self.fail();
            };
            let raw = item.file_name();
            if matches!(raw.to_bytes(), b"." | b"..") {
                continue;
            }
            self.visited += 1;
            if self.visited > self.limits.entries || Instant::now() >= self.deadline {
                return self.fail();
            }
            // A name that is not text cannot be shown, so cannot be compared safely.
            let Ok(name) = raw.to_str() else {
                return self.fail();
            };
            let Ok(st) = statat(fd, raw, AtFlags::SYMLINK_NOFOLLOW) else {
                return self.fail();
            };
            let key = if prefix.is_empty() {
                name.to_owned()
            } else {
                format!("{prefix}/{name}")
            };
            self.name_bytes += key.len();
            if self.name_bytes > self.limits.name_bytes {
                return self.fail();
            }
            let entry = entry_of(&st);
            let enter = entry.is_dir() && name != ".git";
            self.snap.entries.insert(key.clone(), entry);
            if !enter {
                continue;
            }
            if depth + 1 > self.limits.depth {
                return self.fail();
            }
            before_descend(&key);
            // The handle, not the name, is what is read from here on: it must be the very
            // folder the entry showed, and it never follows a link.
            let Ok(child) = openat(fd, raw, dir_flags(), Mode::empty()) else {
                return self.fail();
            };
            match fstat(&child) {
                Ok(opened) if ids(&opened) == ids(&st) => {}
                _ => return self.fail(),
            }
            self.dir(child, &key, depth + 1);
        }
    }
}

/// The paths added, removed or changed (size, mtime, kind, inode) between two snapshots of the
/// same folder, sorted; files and links only (a folder is not listed itself). `None` unless both
/// snapshots are complete and of the same folder.
pub(crate) fn diff(before: &Snapshot, after: &Snapshot) -> Option<Vec<Vec<String>>> {
    if !before.complete || !after.complete || before.root_id != after.root_id {
        return None;
    }
    let paths: std::collections::BTreeSet<&String> =
        before.entries.keys().chain(after.entries.keys()).collect();
    let mut changed = Vec::new();
    for path in paths {
        let (was, now) = (before.entries.get(path), after.entries.get(path));
        let listed = was.is_some_and(|e| !e.is_dir()) || now.is_some_and(|e| !e.is_dir());
        if was != now && listed {
            changed.push(path.split('/').map(str::to_owned).collect());
        }
    }
    Some(changed)
}

/// One slot of [`WALKS`], released on drop (also when a walk panics).
struct Slot(&'static AtomicUsize);

impl Slot {
    fn take(counter: &'static AtomicUsize) -> Option<Self> {
        if counter.fetch_add(1, Ordering::AcqRel) >= MAX_WALKS {
            counter.fetch_sub(1, Ordering::AcqRel);
            return None;
        }
        Some(Self(counter))
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

/// [`take`] on its own detached `std` thread, bounded: with no free walk slot, past `wait`, on a
/// panic, or when no thread can be started, the snapshot is incomplete (the caller then adds
/// nothing). A walk past its wait cannot be cancelled, and it must never keep the runtime from
/// shutting down, so it is not on the runtime's blocking pool: the thread is detached and sends
/// its result over a oneshot the waiting side may drop. The slot belongs to the thread, so it
/// is released when the walk really ends, never earlier and never held by a caller that
/// stopped waiting.
pub(crate) async fn take_bounded(pin: Arc<Pin>, budget: Duration, wait: Duration) -> Snapshot {
    take_counted(&WALKS, pin, budget, wait).await
}

async fn take_counted(
    counter: &'static AtomicUsize,
    pin: Arc<Pin>,
    budget: Duration,
    wait: Duration,
) -> Snapshot {
    let Some(slot) = Slot::take(counter) else {
        return Snapshot::default();
    };
    let (tx, rx) = tokio::sync::oneshot::channel();
    let spawned = std::thread::Builder::new()
        .name("chela-snapshot".into())
        .spawn(move || {
            #[cfg(test)]
            stall(&pin);
            let snapshot = take(&pin, budget);
            // The walk is over: free its slot before the result is delivered, so a caller
            // that has its result never finds the slot still held.
            drop(slot);
            // The receiver is gone when the caller stopped waiting.
            let _ = tx.send(snapshot);
        });
    // The handle is dropped on purpose (detached). If no thread started, the closure, and so
    // the slot, was dropped with the error.
    if spawned.is_err() {
        return Snapshot::default();
    }
    match tokio::time::timeout(wait, rx).await {
        Ok(Ok(snapshot)) => snapshot,
        Ok(Err(_)) | Err(_) => Snapshot::default(),
    }
}

/// Test-only: folders whose walks hold still until their id is removed (a hung mount).
#[cfg(test)]
static STALLED: std::sync::Mutex<Vec<RootId>> = std::sync::Mutex::new(Vec::new());

/// Test-only: holds `pin`'s walks until the guard drops.
#[cfg(all(test, unix))]
pub(crate) fn stall_walks_of(pin: &Pin) -> impl Drop + use<> {
    struct Release(RootId);
    impl Drop for Release {
        fn drop(&mut self) {
            STALLED.lock().unwrap().retain(|id| *id != self.0);
        }
    }
    STALLED.lock().unwrap().push(pin.id);
    Release(pin.id)
}

#[cfg(test)]
fn stall(pin: &Pin) {
    let held = || STALLED.lock().unwrap().contains(&pin.id);
    let end = Instant::now() + Duration::from_secs(30);
    while held() && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Entry counts for the log: never a path.
impl Snapshot {
    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }

    pub(crate) fn is_complete(&self) -> bool {
        self.complete
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs::{self, File};
    use std::io::Write;
    use std::path::Path;
    use tempfile::TempDir;

    const BUDGET: Duration = Duration::from_secs(5);

    fn dir() -> TempDir {
        tempfile::tempdir().unwrap()
    }

    fn put(root: &Path, rel: &str, text: &str) {
        let path = root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut file = File::create(path).unwrap();
        file.write_all(text.as_bytes()).unwrap();
    }

    fn names(changed: Vec<Vec<String>>) -> Vec<String> {
        changed.into_iter().map(|p| p.join("/")).collect()
    }

    fn pin(root: &Path) -> Pin {
        Pin::at(root).unwrap()
    }

    fn keys(snap: &Snapshot) -> Vec<&str> {
        snap.entries.keys().map(String::as_str).collect()
    }

    fn limits(entries: usize, depth: usize, name_bytes: usize) -> Limits {
        Limits {
            entries,
            depth,
            name_bytes,
        }
    }

    fn set_hook(hook: impl Fn(&str) + 'static) {
        BEFORE_DESCEND.with(|h| *h.borrow_mut() = Some(Box::new(hook)));
    }

    fn clear_hook() {
        BEFORE_DESCEND.with(|h| *h.borrow_mut() = None);
    }

    #[test]
    fn detects_added() {
        let d = dir();
        put(d.path(), "old.txt", "x");
        let p = pin(d.path());
        let before = take(&p, BUDGET);
        put(d.path(), "sub/new.txt", "y");
        let after = take(&p, BUDGET);
        assert_eq!(names(diff(&before, &after).unwrap()), ["sub/new.txt"]);
    }

    #[test]
    fn detects_modified() {
        let d = dir();
        put(d.path(), "a.txt", "one");
        let p = pin(d.path());
        let before = take(&p, BUDGET);
        // Same size, later mtime: only the time can tell.
        std::thread::sleep(Duration::from_millis(20));
        put(d.path(), "a.txt", "two");
        let after = take(&p, BUDGET);
        assert_eq!(names(diff(&before, &after).unwrap()), ["a.txt"]);
        // A size change is seen too.
        put(d.path(), "a.txt", "three!");
        let later = take(&p, BUDGET);
        assert_eq!(names(diff(&after, &later).unwrap()), ["a.txt"]);
    }

    #[test]
    fn detects_deleted() {
        let d = dir();
        put(d.path(), "gone.txt", "x");
        put(d.path(), "kept.txt", "x");
        let p = pin(d.path());
        let before = take(&p, BUDGET);
        fs::remove_file(d.path().join("gone.txt")).unwrap();
        let after = take(&p, BUDGET);
        assert_eq!(names(diff(&before, &after).unwrap()), ["gone.txt"]);
    }

    #[test]
    fn unchanged_folder_has_an_empty_diff_and_folders_are_not_listed() {
        let d = dir();
        put(d.path(), "a/b.txt", "x");
        let p = pin(d.path());
        let before = take(&p, BUDGET);
        fs::create_dir(d.path().join("emptydir")).unwrap();
        let after = take(&p, BUDGET);
        assert_eq!(diff(&before, &after).unwrap(), Vec::<Vec<String>>::new());
        assert!(before.is_complete() && after.len() >= before.len());
    }

    #[test]
    fn never_follows_symlinks() {
        let outside = dir();
        put(outside.path(), "secret/deep.txt", "x");
        let d = dir();
        std::os::unix::fs::symlink(outside.path(), d.path().join("link")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret"), d.path().join("link2")).unwrap();
        let p = pin(d.path());
        let before = take(&p, BUDGET);
        assert!(before.complete);
        // Only the links themselves are recorded, never what is behind them.
        assert_eq!(keys(&before), ["link", "link2"]);
        assert!(before.entries.values().all(|e| e.kind == LINK));
        // A change behind a link is invisible; a new link is listed as itself.
        put(outside.path(), "secret/new.txt", "y");
        std::os::unix::fs::symlink(outside.path(), d.path().join("link3")).unwrap();
        let after = take(&p, BUDGET);
        assert_eq!(names(diff(&before, &after).unwrap()), ["link3"]);
    }

    #[test]
    fn a_root_that_is_a_symlink_is_not_pinned() {
        let real = dir();
        put(real.path(), "a.txt", "x");
        let holder = dir();
        let link = holder.path().join("root");
        std::os::unix::fs::symlink(real.path(), &link).unwrap();
        assert!(Pin::at(&link).is_none());
        assert!(
            Pin::at(&real.path().join("a.txt")).is_none(),
            "not a folder"
        );
        assert!(Pin::at(&real.path().join("nope")).is_none());
    }

    #[test]
    fn skips_git_dir() {
        let d = dir();
        put(d.path(), ".git/HEAD", "ref");
        put(d.path(), "a.txt", "x");
        let p = pin(d.path());
        let before = take(&p, BUDGET);
        assert_eq!(keys(&before), [".git", "a.txt"]);
        put(d.path(), ".git/objects/x", "y");
        let after = take(&p, BUDGET);
        assert_eq!(diff(&before, &after).unwrap(), Vec::<Vec<String>>::new());
    }

    #[test]
    fn entry_cap_marks_incomplete() {
        let d = dir();
        for i in 0..10 {
            put(d.path(), &format!("f{i}.txt"), "x");
        }
        let p = pin(d.path());
        let deadline = Instant::now() + BUDGET;
        let capped = walk(&p, deadline, limits(5, MAX_DEPTH, MAX_NAME_BYTES));
        assert!(!capped.complete);
        assert!(capped.entries.len() <= 5);
        let full = walk(&p, deadline, limits(10, MAX_DEPTH, MAX_NAME_BYTES));
        assert!(full.complete);
        assert_eq!(diff(&capped, &full), None);
        assert_eq!(diff(&full, &capped), None);
    }

    #[test]
    fn skipped_entries_count_toward_the_cap() {
        let outside = dir();
        let d = dir();
        // Links are recorded and never entered; a `.git` folder is recorded and never read.
        for i in 0..6 {
            std::os::unix::fs::symlink(outside.path(), d.path().join(format!("l{i}"))).unwrap();
        }
        put(d.path(), ".git/HEAD", "ref");
        let p = pin(d.path());
        let deadline = Instant::now() + BUDGET;
        // 6 links + `.git` = 7 entries visited.
        assert!(!walk(&p, deadline, limits(6, MAX_DEPTH, MAX_NAME_BYTES)).complete);
        assert!(walk(&p, deadline, limits(7, MAX_DEPTH, MAX_NAME_BYTES)).complete);
    }

    #[test]
    fn depth_cap_marks_incomplete() {
        let d = dir();
        let deep = (0..6)
            .map(|i| format!("d{i}"))
            .collect::<Vec<_>>()
            .join("/");
        put(d.path(), &format!("{deep}/f.txt"), "x");
        let p = pin(d.path());
        let deadline = Instant::now() + BUDGET;
        let shallow = walk(&p, deadline, limits(MAX_ENTRIES, 3, MAX_NAME_BYTES));
        assert!(!shallow.complete);
        assert!(!shallow.entries.keys().any(|k| k.split('/').count() > 4));
        let enough = walk(&p, deadline, limits(MAX_ENTRIES, 6, MAX_NAME_BYTES));
        assert!(enough.complete);
        assert!(enough.entries.keys().any(|k| k.split('/').count() == 7));
    }

    #[test]
    fn name_bytes_cap_marks_incomplete() {
        let d = dir();
        for i in 0..10 {
            put(d.path(), &format!("long-file-name-{i}.txt"), "x");
        }
        let p = pin(d.path());
        let deadline = Instant::now() + BUDGET;
        let small = walk(&p, deadline, limits(MAX_ENTRIES, MAX_DEPTH, 100));
        assert!(!small.complete);
        assert!(small.entries.keys().map(String::len).sum::<usize>() <= 100);
        let enough = walk(&p, deadline, limits(MAX_ENTRIES, MAX_DEPTH, 10_000));
        assert!(enough.complete);
        assert_eq!(diff(&small, &enough), None);
    }

    #[test]
    fn timeout_marks_incomplete_on_a_wide_folder() {
        let d = dir();
        for i in 0..50 {
            put(d.path(), &format!("f{i}.txt"), "x");
        }
        let p = pin(d.path());
        // The deadline is checked on every entry, not every few hundred.
        let snap = take(&p, Duration::ZERO);
        assert!(!snap.complete && snap.entries.is_empty());
        assert_eq!(diff(&snap, &snap), None);
    }

    #[test]
    fn a_folder_swapped_for_a_link_mid_walk_is_never_read() {
        let outside = dir();
        put(outside.path(), "stolen.txt", "x");
        let d = dir();
        put(d.path(), "sub/inside.txt", "x");
        let p = pin(d.path());
        let (root, target) = (d.path().to_owned(), outside.path().to_owned());
        set_hook(move |key| {
            if key == "sub" {
                fs::remove_dir_all(root.join("sub")).unwrap();
                std::os::unix::fs::symlink(&target, root.join("sub")).unwrap();
            }
        });
        let snap = take(&p, BUDGET);
        clear_hook();
        assert!(!snap.complete, "the swap is noticed");
        assert!(
            !keys(&snap).iter().any(|k| k.contains("stolen")),
            "nothing from outside the folder"
        );
    }

    #[test]
    fn a_folder_swapped_for_another_folder_mid_walk_is_never_read() {
        let outside = dir();
        put(outside.path(), "stolen.txt", "x");
        let d = dir();
        put(d.path(), "sub/inside.txt", "x");
        let p = pin(d.path());
        let (root, target) = (d.path().to_owned(), outside.path().to_owned());
        set_hook(move |key| {
            if key == "sub" {
                // A different real folder takes the name (a rename keeps its inode).
                fs::rename(root.join("sub"), root.join("old")).unwrap();
                fs::rename(&target, root.join("sub")).unwrap();
            }
        });
        let snap = take(&p, BUDGET);
        clear_hook();
        assert!(!snap.complete);
        assert!(!keys(&snap).iter().any(|k| k.contains("stolen")));
    }

    #[test]
    fn a_root_replaced_after_launch_is_not_followed() {
        let d = dir();
        let root = d.path().join("work");
        fs::create_dir(&root).unwrap();
        put(&root, "a.txt", "x");
        let p = pin(&root);
        let before = take(&p, BUDGET);
        assert!(before.complete);
        // Another folder takes the path; the pin still holds the first one.
        fs::rename(&root, d.path().join("moved")).unwrap();
        fs::create_dir(&root).unwrap();
        put(&root, "intruder.txt", "x");
        put(&d.path().join("moved"), "b.txt", "y");
        let after = take(&p, BUDGET);
        assert!(after.complete);
        assert!(!keys(&after).contains(&"intruder.txt"));
        assert_eq!(names(diff(&before, &after).unwrap()), ["b.txt"]);
        // A pin of the new folder is another folder: the two never diff.
        let other = take(&pin(&root), BUDGET);
        assert_eq!(diff(&before, &other), None);
    }

    #[test]
    fn a_walk_that_ends_past_its_deadline_is_incomplete() {
        let d = dir();
        put(d.path(), "sub/x.txt", "x");
        fs::remove_file(d.path().join("sub/x.txt")).unwrap();
        let p = pin(d.path());
        // The last (and only) slow step is the one before the folder ends: no entry is left to
        // check the clock against, yet the budget is spent.
        let slow = Duration::from_millis(150);
        set_hook(move |_| std::thread::sleep(slow));
        let late = walk(
            &p,
            Instant::now() + Duration::from_millis(50),
            limits(MAX_ENTRIES, MAX_DEPTH, MAX_NAME_BYTES),
        );
        let in_time = walk(
            &p,
            Instant::now() + BUDGET,
            limits(MAX_ENTRIES, MAX_DEPTH, MAX_NAME_BYTES),
        );
        clear_hook();
        assert!(!late.complete, "over budget is incomplete");
        assert!(in_time.complete);
        assert_eq!(diff(&late, &in_time), None);
    }

    #[test]
    fn the_pin_is_the_launch_handle_not_the_path() {
        let d = dir();
        let root = d.path().canonicalize().unwrap().join("work");
        fs::create_dir(&root).unwrap();
        put(&root, "a.txt", "x");
        let launched = crate::folder::pin(&root).unwrap();
        // The folder is swapped after the launch handle was taken.
        fs::rename(&root, d.path().join("moved")).unwrap();
        fs::create_dir(&root).unwrap();
        put(&root, "intruder.txt", "x");
        let p = Pin::of(&launched).expect("the launch handle still has its identity");
        let snap = take(&p, BUDGET);
        assert!(snap.complete);
        assert_eq!(keys(&snap), ["a.txt"], "the moved folder, not the new one");
    }

    #[test]
    fn activation_makes_no_filesystem_call_and_the_walk_checks_identity() {
        let d = dir();
        put(d.path(), "a.txt", "x");
        let launched = crate::folder::pin(&d.path().canonicalize().unwrap()).unwrap();
        // `of` never looks at the directory (no fstat), so a wrong launch identity is not
        // noticed there: it is still pinned.
        let wrong = launched.clone().with_other_identity();
        let p = Pin::of(&wrong).expect("activation does not verify the identity");
        // The walk (a detached thread in the product) is where the identity is checked: a
        // wrong one gives an incomplete walk with no rows.
        assert!(p.fresh_root().is_none());
        let snap = take(&p, BUDGET);
        assert!(!snap.complete);
        assert!(keys(&snap).is_empty());
        // The right identity still walks.
        let ok = take(&Pin::of(&launched).unwrap(), BUDGET);
        assert!(ok.complete);
        assert_eq!(keys(&ok), ["a.txt"]);
    }

    #[test]
    fn every_descriptor_the_walk_opens_is_close_on_exec() {
        use rustix::io::{FdFlags, fcntl_getfd};
        let d = dir();
        put(d.path(), "a/b/f.txt", "x");
        let launched = crate::folder::pin(&d.path().canonicalize().unwrap()).unwrap();
        let p = Pin::of(&launched).unwrap();
        let cloexec = |fd: &OwnedFd| fcntl_getfd(fd).unwrap().contains(FdFlags::CLOEXEC);
        assert!(cloexec(&p.fd), "the pin");
        let root = p.fresh_root().unwrap();
        assert!(cloexec(&root), "the root of a walk");
        let child = openat(&root, c"a", dir_flags(), Mode::empty()).unwrap();
        assert!(cloexec(&child), "a level below it");
        // Two walks never share a file offset: the second still lists everything.
        let (first, second) = (take(&p, BUDGET), take(&p, BUDGET));
        assert!(first.complete && second.complete);
        assert_eq!(keys(&first), keys(&second));
        assert_eq!(keys(&first), ["a", "a/b", "a/b/f.txt"]);
    }

    #[test]
    fn a_non_utf8_name_or_an_unreadable_folder_is_incomplete() {
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::PermissionsExt;
        let d = dir();
        put(d.path(), "a.txt", "x");
        let odd = d.path().join(std::ffi::OsStr::from_bytes(b"bad\xff.txt"));
        if File::create(odd).is_ok() {
            assert!(!take(&pin(d.path()), BUDGET).complete);
        }
        let d = dir();
        put(d.path(), "locked/a.txt", "x");
        fs::set_permissions(d.path().join("locked"), fs::Permissions::from_mode(0o000)).unwrap();
        let snap = take(&pin(d.path()), BUDGET);
        // Running as root can read it anyway; otherwise it must be incomplete.
        let readable = fs::read_dir(d.path().join("locked")).is_ok();
        fs::set_permissions(d.path().join("locked"), fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(snap.complete, readable);
    }

    #[tokio::test]
    async fn the_walk_cap_refuses_extra_walks() {
        let d = dir();
        put(d.path(), "a.txt", "x");
        let p = Arc::new(pin(d.path()));
        // A private counter: the real one is shared by every test in this process.
        static LOCAL: AtomicUsize = AtomicUsize::new(0);
        let held: Vec<_> = (0..MAX_WALKS)
            .map(|_| Slot::take(&LOCAL).unwrap())
            .collect();
        // The walk thread drops its slot just after the result is sent: wait for the count.
        async fn slots_are(local: &AtomicUsize, want: usize) {
            let end = Instant::now() + Duration::from_secs(10);
            while local.load(Ordering::Acquire) != want {
                assert!(Instant::now() < end, "the slots never reached {want}");
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }
        let over = take_counted(&LOCAL, p.clone(), BUDGET, Duration::from_secs(2)).await;
        assert!(!over.complete);
        slots_are(&LOCAL, MAX_WALKS).await;
        drop(held);
        slots_are(&LOCAL, 0).await;
        let ok = take_counted(&LOCAL, p, BUDGET, Duration::from_secs(2)).await;
        assert!(ok.complete);
        slots_are(&LOCAL, 0).await; // the slot is released
    }

    #[test]
    fn a_stalled_walk_does_not_keep_the_runtime_from_shutting_down() {
        let d = dir();
        put(d.path(), "a.txt", "x");
        let p = Arc::new(pin(d.path()));
        static LOCAL: AtomicUsize = AtomicUsize::new(0);
        STALLED.lock().unwrap().push(p.id);
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let snap = rt.block_on(take_counted(
            &LOCAL,
            p.clone(),
            BUDGET,
            Duration::from_millis(100),
        ));
        assert!(!snap.complete, "past its wait the snapshot is incomplete");
        assert_eq!(
            LOCAL.load(Ordering::Acquire),
            1,
            "the walk is still stalled"
        );
        // Dropped on a helper thread so a hang is a failed wait, not a hung test; the walk
        // stays stalled until released below, so only not blocking on it lets the drop end.
        let (done, dropped) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            drop(rt);
            let _ = done.send(());
        });
        let shut_down = dropped.recv_timeout(Duration::from_secs(30));
        // Release the stalled thread whatever the assert says.
        STALLED.lock().unwrap().retain(|id| *id != p.id);
        assert!(shut_down.is_ok(), "the runtime drop waited for the walk");
        let end = Instant::now() + Duration::from_secs(30);
        while LOCAL.load(Ordering::Acquire) != 0 && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(LOCAL.load(Ordering::Acquire), 0, "the slot is released");
    }

    #[test]
    fn module_spawns_nothing_reads_nothing_and_logs_nothing() {
        let source = include_str!("snapshot.rs");
        let code = source.split("\nmod tests {").next().unwrap();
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
            ["open", "("].concat(),
        ];
        for needle in banned {
            assert!(!code.contains(&needle), "snapshot.rs must not use {needle}");
        }
    }
}
