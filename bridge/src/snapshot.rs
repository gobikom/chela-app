//! An in-process snapshot of a task's work folder, taken when a prompt is sent and again after
//! the turn ends, so the Changed files list also catches what commands changed (#215).
//!
//! Invariant: a snapshot never executes anything (no process, no `git`), never follows a
//! symlink (`symlink_metadata` only, a link is recorded and never entered), never leaves the
//! pinned folder (the root's device and inode must match the task's), is bounded in entries,
//! depth, time and concurrent walks, and never logs a path. When it cannot finish (a cap, the
//! deadline, an unreadable subtree, a name that is not UTF-8, a swapped root) the snapshot is
//! incomplete and [`diff`] reports nothing: the caller keeps the `unlisted` line instead of
//! claiming a complete list. Names leave this module as text only; the name rule is applied by
//! `changes.rs` (`ChangeSet::add_relative`).
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering},
    time::{Duration, Instant, UNIX_EPOCH},
};

/// Most entries (files, folders, links) one walk records; more makes the snapshot incomplete.
pub(crate) const MAX_ENTRIES: usize = 20_000;
/// Deepest folder level walked (the root is 0); a deeper folder makes the snapshot incomplete.
pub(crate) const MAX_DEPTH: usize = 32;
/// Walks that may run on the blocking pool at once, including ones a caller stopped waiting
/// for. A walk past its wait cannot be cancelled, so a hung mount could otherwise pile up
/// blocking threads one prompt at a time.
const MAX_WALKS: usize = 2;
static WALKS: AtomicUsize = AtomicUsize::new(0);
/// How often (in entries) the deadline is checked inside one folder.
const CHECK_EVERY: usize = 256;

/// The device and inode of a folder (both 0 where the platform has no inode, Windows).
pub(crate) type RootId = (u64, u64);

const FILE: u8 = 0;
const DIR: u8 = 1;
const LINK: u8 = 2;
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

#[derive(Clone, Debug, Default)]
pub(crate) struct Snapshot {
    root_id: RootId,
    entries: BTreeMap<Vec<String>, Entry>,
    complete: bool,
}

#[cfg(unix)]
fn ids(meta: &fs::Metadata) -> (RootId, u64) {
    use std::os::unix::fs::MetadataExt;
    ((meta.dev(), meta.ino()), meta.ino())
}

#[cfg(not(unix))]
fn ids(_: &fs::Metadata) -> (RootId, u64) {
    ((0, 0), 0)
}

fn entry_of(meta: &fs::Metadata) -> Entry {
    let kind = match meta.file_type() {
        t if t.is_symlink() => LINK,
        t if t.is_dir() => DIR,
        t if t.is_file() => FILE,
        _ => OTHER,
    };
    let mtime_ns = match meta.modified() {
        Ok(at) => match at.duration_since(UNIX_EPOCH) {
            Ok(after) => i128::try_from(after.as_nanos()).unwrap_or(i128::MAX),
            Err(before) => -i128::try_from(before.duration().as_nanos()).unwrap_or(i128::MAX),
        },
        Err(_) => 0,
    };
    Entry {
        size: meta.len(),
        mtime_ns,
        kind,
        ino: ids(meta).1,
    }
}

/// The identity of `root` if it is a folder itself (not a symlink to one).
pub(crate) fn root_id(root: &Path) -> Option<RootId> {
    let meta = fs::symlink_metadata(root).ok()?;
    meta.file_type().is_dir().then(|| ids(&meta).0)
}

/// Blocking walk of `root`. `expect` is the identity the task started with: a different one
/// (the folder was swapped) yields an incomplete, empty snapshot. Gives up at `budget`.
pub(crate) fn take(root: &Path, expect: Option<RootId>, budget: Duration) -> Snapshot {
    walk(
        root,
        expect,
        Instant::now() + budget,
        MAX_ENTRIES,
        MAX_DEPTH,
    )
}

fn walk(
    root: &Path,
    expect: Option<RootId>,
    deadline: Instant,
    max_entries: usize,
    max_depth: usize,
) -> Snapshot {
    let mut snap = Snapshot::default();
    let Some(id) = root_id(root) else {
        return snap;
    };
    snap.root_id = id;
    if expect.is_some_and(|expected| expected != id) {
        return snap;
    }
    snap.complete = true;
    // (path, names so far); the depth is the number of names.
    let mut stack: Vec<(PathBuf, Vec<String>)> = vec![(root.to_owned(), Vec::new())];
    'dirs: while let Some((dir, names)) = stack.pop() {
        if Instant::now() >= deadline {
            snap.complete = false;
            break;
        }
        let Ok(read) = fs::read_dir(&dir) else {
            snap.complete = false; // unreadable: skip the subtree
            continue;
        };
        for item in read {
            if snap.entries.len() >= max_entries
                || (snap.entries.len() % CHECK_EVERY == 0 && Instant::now() >= deadline)
            {
                snap.complete = false;
                break 'dirs;
            }
            let Ok(item) = item else {
                snap.complete = false;
                continue;
            };
            let Ok(name) = item.file_name().into_string() else {
                snap.complete = false; // cannot be shown, so cannot be compared safely
                continue;
            };
            let Ok(meta) = fs::symlink_metadata(item.path()) else {
                snap.complete = false;
                continue;
            };
            let entry = entry_of(&meta);
            let mut path = names.clone();
            path.push(name);
            if entry.is_dir() && path.last().map(String::as_str) != Some(".git") {
                if path.len() > max_depth {
                    snap.complete = false;
                } else {
                    stack.push((item.path(), path.clone()));
                }
            }
            snap.entries.insert(path, entry);
        }
    }
    // The folder must still be the one we started in, or what we read may be another folder's.
    if root_id(root) != Some(id) {
        snap.complete = false;
    }
    snap
}

/// The paths added, removed or changed (size, mtime, kind, inode) between two snapshots of the
/// same folder, sorted; files and links only (a folder is not listed itself). `None` unless both
/// snapshots are complete and of the same folder.
pub(crate) fn diff(before: &Snapshot, after: &Snapshot) -> Option<Vec<Vec<String>>> {
    if !before.complete || !after.complete || before.root_id != after.root_id {
        return None;
    }
    let paths: std::collections::BTreeSet<&Vec<String>> =
        before.entries.keys().chain(after.entries.keys()).collect();
    let mut changed = Vec::new();
    for path in paths {
        let (was, now) = (before.entries.get(path), after.entries.get(path));
        let listed = was.is_some_and(|e| !e.is_dir()) || now.is_some_and(|e| !e.is_dir());
        if was != now && listed {
            changed.push(path.clone());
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

/// [`take`] on the blocking pool, bounded: over [`MAX_WALKS`] walks in flight, or past `wait`,
/// or a panic, gives an incomplete snapshot (the caller then keeps `unlisted`).
pub(crate) async fn take_bounded(
    root: PathBuf,
    expect: Option<RootId>,
    budget: Duration,
    wait: Duration,
) -> Snapshot {
    take_counted(&WALKS, root, expect, budget, wait).await
}

async fn take_counted(
    counter: &'static AtomicUsize,
    root: PathBuf,
    expect: Option<RootId>,
    budget: Duration,
    wait: Duration,
) -> Snapshot {
    let Some(slot) = Slot::take(counter) else {
        return Snapshot::default();
    };
    let task = tokio::task::spawn_blocking(move || {
        let _slot = slot;
        take(&root, expect, budget)
    });
    match tokio::time::timeout(wait, task).await {
        Ok(Ok(snapshot)) => snapshot,
        Ok(Err(_)) | Err(_) => Snapshot::default(),
    }
}

/// Entry and change counts for the log: never a path.
impl Snapshot {
    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }

    pub(crate) fn is_complete(&self) -> bool {
        self.complete
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, File};
    use std::io::Write;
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

    fn id_of(root: &Path) -> Option<RootId> {
        root_id(root)
    }

    #[test]
    fn detects_added() {
        let d = dir();
        put(d.path(), "old.txt", "x");
        let before = take(d.path(), id_of(d.path()), BUDGET);
        put(d.path(), "sub/new.txt", "y");
        let after = take(d.path(), id_of(d.path()), BUDGET);
        assert_eq!(names(diff(&before, &after).unwrap()), ["sub/new.txt"]);
    }

    #[test]
    fn detects_modified() {
        let d = dir();
        put(d.path(), "a.txt", "one");
        let before = take(d.path(), id_of(d.path()), BUDGET);
        // Same size, later mtime: only the time can tell.
        std::thread::sleep(Duration::from_millis(20));
        put(d.path(), "a.txt", "two");
        let after = take(d.path(), id_of(d.path()), BUDGET);
        assert_eq!(names(diff(&before, &after).unwrap()), ["a.txt"]);
        // A size change is seen too.
        let later = {
            put(d.path(), "a.txt", "three!");
            take(d.path(), id_of(d.path()), BUDGET)
        };
        assert_eq!(names(diff(&after, &later).unwrap()), ["a.txt"]);
    }

    #[test]
    fn detects_deleted() {
        let d = dir();
        put(d.path(), "gone.txt", "x");
        put(d.path(), "kept.txt", "x");
        let before = take(d.path(), id_of(d.path()), BUDGET);
        fs::remove_file(d.path().join("gone.txt")).unwrap();
        let after = take(d.path(), id_of(d.path()), BUDGET);
        assert_eq!(names(diff(&before, &after).unwrap()), ["gone.txt"]);
    }

    #[test]
    fn unchanged_folder_has_an_empty_diff_and_folders_are_not_listed() {
        let d = dir();
        put(d.path(), "a/b.txt", "x");
        let before = take(d.path(), id_of(d.path()), BUDGET);
        fs::create_dir(d.path().join("emptydir")).unwrap();
        let after = take(d.path(), id_of(d.path()), BUDGET);
        assert_eq!(diff(&before, &after).unwrap(), Vec::<Vec<String>>::new());
        assert!(before.is_complete() && after.len() >= before.len());
    }

    #[cfg(unix)]
    #[test]
    fn never_follows_symlinks() {
        let outside = dir();
        put(outside.path(), "secret/deep.txt", "x");
        let d = dir();
        std::os::unix::fs::symlink(outside.path(), d.path().join("link")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret"), d.path().join("link2")).unwrap();
        let before = take(d.path(), id_of(d.path()), BUDGET);
        assert!(before.complete);
        // Only the links themselves are recorded, never what is behind them.
        let keys: Vec<_> = before.entries.keys().map(|k| k.join("/")).collect();
        assert_eq!(keys, ["link", "link2"]);
        assert!(before.entries.values().all(|e| e.kind == LINK));
        // A change behind a link is invisible; a new link is listed as itself.
        put(outside.path(), "secret/new.txt", "y");
        std::os::unix::fs::symlink(outside.path(), d.path().join("link3")).unwrap();
        let after = take(d.path(), id_of(d.path()), BUDGET);
        assert_eq!(names(diff(&before, &after).unwrap()), ["link3"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_root_that_is_a_symlink_is_refused() {
        let real = dir();
        put(real.path(), "a.txt", "x");
        let holder = dir();
        let link = holder.path().join("root");
        std::os::unix::fs::symlink(real.path(), &link).unwrap();
        let snap = take(&link, None, BUDGET);
        assert!(!snap.complete && snap.entries.is_empty());
        assert_eq!(root_id(&link), None);
    }

    #[test]
    fn skips_git_dir() {
        let d = dir();
        put(d.path(), ".git/HEAD", "ref");
        put(d.path(), "a.txt", "x");
        let before = take(d.path(), id_of(d.path()), BUDGET);
        let keys: Vec<_> = before.entries.keys().map(|k| k.join("/")).collect();
        assert_eq!(keys, [".git", "a.txt"]);
        put(d.path(), ".git/objects/x", "y");
        let after = take(d.path(), id_of(d.path()), BUDGET);
        assert_eq!(diff(&before, &after).unwrap(), Vec::<Vec<String>>::new());
    }

    #[test]
    fn entry_cap_marks_incomplete() {
        let d = dir();
        for i in 0..10 {
            put(d.path(), &format!("f{i}.txt"), "x");
        }
        let deadline = Instant::now() + BUDGET;
        let capped = walk(d.path(), id_of(d.path()), deadline, 5, MAX_DEPTH);
        assert!(!capped.complete);
        assert!(capped.entries.len() <= 5);
        let full = walk(d.path(), id_of(d.path()), deadline, 10, MAX_DEPTH);
        assert!(full.complete);
        assert_eq!(diff(&capped, &full), None);
        assert_eq!(diff(&full, &capped), None);
    }

    #[test]
    fn depth_cap_marks_incomplete() {
        let d = dir();
        let deep = (0..6)
            .map(|i| format!("d{i}"))
            .collect::<Vec<_>>()
            .join("/");
        put(d.path(), &format!("{deep}/f.txt"), "x");
        let deadline = Instant::now() + BUDGET;
        let shallow = walk(d.path(), id_of(d.path()), deadline, MAX_ENTRIES, 3);
        assert!(!shallow.complete);
        assert!(!shallow.entries.keys().any(|k| k.len() > 4));
        let enough = walk(d.path(), id_of(d.path()), deadline, MAX_ENTRIES, 6);
        assert!(enough.complete);
        assert!(enough.entries.keys().any(|k| k.len() == 7));
    }

    #[test]
    fn timeout_marks_incomplete() {
        let d = dir();
        put(d.path(), "a/b.txt", "x");
        let snap = take(d.path(), id_of(d.path()), Duration::ZERO);
        assert!(!snap.complete);
        assert_eq!(diff(&snap, &snap), None);
    }

    #[cfg(unix)]
    #[test]
    fn root_swap_marks_incomplete() {
        let d = dir();
        let root = d.path().join("work");
        fs::create_dir(&root).unwrap();
        put(&root, "a.txt", "x");
        let id = root_id(&root);
        let before = take(&root, id, BUDGET);
        assert!(before.complete);
        // Another folder takes the path.
        fs::rename(&root, d.path().join("moved")).unwrap();
        fs::create_dir(&root).unwrap();
        put(&root, "a.txt", "x");
        let after = take(&root, id, BUDGET);
        assert!(!after.complete && after.entries.is_empty());
        assert_eq!(diff(&before, &after), None);
        // And two complete snapshots of different folders never diff.
        let other = take(&root, root_id(&root), BUDGET);
        assert!(other.complete);
        assert_eq!(diff(&before, &other), None);
    }

    #[test]
    fn a_missing_root_is_incomplete() {
        let d = dir();
        let snap = take(&d.path().join("nope"), None, BUDGET);
        assert!(!snap.complete && snap.entries.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_non_utf8_name_or_an_unreadable_folder_is_incomplete() {
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::PermissionsExt;
        let d = dir();
        put(d.path(), "a.txt", "x");
        let odd = d.path().join(std::ffi::OsStr::from_bytes(b"bad\xff.txt"));
        if File::create(odd).is_ok() {
            assert!(!take(d.path(), id_of(d.path()), BUDGET).complete);
        }
        let d = dir();
        put(d.path(), "locked/a.txt", "x");
        fs::set_permissions(d.path().join("locked"), fs::Permissions::from_mode(0o000)).unwrap();
        let snap = take(d.path(), id_of(d.path()), BUDGET);
        // Running as root can read it anyway; otherwise it must be incomplete.
        let readable = fs::read_dir(d.path().join("locked")).is_ok();
        fs::set_permissions(d.path().join("locked"), fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(snap.complete, readable);
    }

    #[tokio::test]
    async fn the_walk_cap_refuses_extra_walks() {
        let d = dir();
        put(d.path(), "a.txt", "x");
        // A private counter: the real one is shared by every test in this process.
        static LOCAL: AtomicUsize = AtomicUsize::new(0);
        let held: Vec<_> = (0..MAX_WALKS)
            .map(|_| Slot::take(&LOCAL).unwrap())
            .collect();
        let over = take_counted(
            &LOCAL,
            d.path().to_owned(),
            id_of(d.path()),
            BUDGET,
            Duration::from_secs(2),
        )
        .await;
        assert!(!over.complete);
        drop(held);
        let ok = take_counted(
            &LOCAL,
            d.path().to_owned(),
            id_of(d.path()),
            BUDGET,
            Duration::from_secs(2),
        )
        .await;
        assert!(ok.complete);
    }

    #[test]
    fn module_spawns_nothing_follows_nothing_and_logs_nothing() {
        let source = include_str!("snapshot.rs");
        let code = source.split("#[cfg(test)]").next().unwrap();
        // The needles are split so this test does not match itself.
        let banned = [
            ["Com", "mand"].concat(),
            ["process", "::"].concat(),
            ["canonical", "ize"].concat(),
            ["read", "_link"].concat(),
            ["print", "ln!"].concat(),
            ["eprint", "ln!"].concat(),
            ["d", "bg!"].concat(),
            ["trac", "ing::"].concat(),
            ["fs::", "metadata"].concat(),
            [" metadata", "("].concat(),
            [".metadata", "()"].concat(),
            ["fs::", "File"].concat(),
            ["File::", "open"].concat(),
            ["open", "("].concat(),
        ];
        for needle in banned {
            assert!(!code.contains(&needle), "snapshot.rs must not use {needle}");
        }
    }
}
