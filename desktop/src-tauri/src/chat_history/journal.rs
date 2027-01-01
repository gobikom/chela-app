//! The open-chat journal (#488): a chat that is still open is also kept, as it goes, in
//! `<app data dir>/chat-history/open-<32hex>.jsonl`, so a crash, a force quit or a power cut does not lose it.
//!
//! Same invariant as the rest of `chat_history`: chat text only ever lands in the user-only history folder (0600 in a
//! 0700 folder that is not a link, never the work folder), never in a log, `Debug` text or error. A journal holds only
//! what a closed chat holds: the folder, the task's number and name, each prompt as the person saw it, applied steers,
//! each finished reply segment and how each turn ended. No previews, thinking, tool or command text, approvals or changed files.
//!
//! Writing: the bridge's `drive()` calls a [`TaskJournal`] at the producer; it only queues (a bounded queue, never
//! waits on the disk) and one writer thread appends JSON Lines. A write error, a full queue or a size cap stops that
//! task's journal for good (a `gap` or `cap` marker if it can be written): the file is always a faithful prefix, never
//! one with a hole. Recovery (`Store::recover`) runs once at startup under the profile lock, before any task can start.
use super::engine::{self, Engine};
use super::resume;
use super::{
    CLOSED_LIMIT, Entry, FILE_MAX, HistoryError, MESSAGES_MAX, NAME_MAX, NUMBER_MAX, Note, Role,
    Source, State, Store, StoredMessage, TEXT_MAX, TIME_MAX, valid_id,
};
use chela_bridge::{folder, journal as hook};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

const FLUSH_WAIT: Duration = Duration::from_millis(500);

const PREFIX: &str = "open-";
const SUFFIX: &str = ".jsonl";
const BAD_SUFFIX: &str = ".jsonl.bad";
/// Records waiting for the writer. Past this the task's journal stops (`gap`); `drive()` never waits.
const QUEUE: usize = 256;
/// A journal stops before it could pass what recovery reads (`FILE_MAX`), whatever the records' sizes.
const BYTES_MAX: u64 = FILE_MAX - 1024 * 1024;

pub(super) fn file_name(id: &str) -> String {
    format!("{PREFIX}{id}{SUFFIX}")
}

/// The id in `open-<32hex>.jsonl`, if the name has exactly that shape.
pub(super) fn id_of(name: &str) -> Option<&str> {
    let id = name.strip_prefix(PREFIX)?.strip_suffix(SUFFIX)?;
    valid_id(id).then_some(id)
}

/// The id in `open-<32hex>.jsonl.bad`, if the name has exactly that shape.
pub(super) fn bad_id_of(name: &str) -> Option<&str> {
    let id = name.strip_prefix(PREFIX)?.strip_suffix(BAD_SUFFIX)?;
    valid_id(id).then_some(id)
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Open,
    Label,
    User,
    Steer,
    Reply,
    Turn,
    Gap,
    Cap,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum End {
    Clean,
    Interrupted,
    Failed,
}

/// One line. No `Debug` derive: it holds chat text. Which fields a kind may carry is [`Line::well_formed`].
#[derive(Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Line {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    v: Option<u32>,
    k: Kind,
    t: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    folder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    number: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    note: Option<Note>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    end: Option<End>,
}

impl Line {
    fn new(k: Kind, t: i64) -> Self {
        Self {
            v: None,
            k,
            t,
            id: None,
            folder: None,
            number: None,
            name: None,
            text: None,
            note: None,
            end: None,
        }
    }

    /// Exactly the fields of its kind, each within the limits a closed chat has.
    fn well_formed(&self) -> bool {
        let none = |present: &[bool]| present.iter().all(|p| !p);
        let (v, id, folder_set, number, name, text, note, end) = (
            self.v.is_some(),
            self.id.is_some(),
            self.folder.is_some(),
            self.number.is_some(),
            self.name.is_some(),
            self.text.is_some(),
            self.note.is_some(),
            self.end.is_some(),
        );
        (0..=TIME_MAX).contains(&self.t)
            && self.name.as_ref().is_none_or(|n| n.len() <= NAME_MAX)
            && self.text.as_ref().is_none_or(|t| t.len() <= TEXT_MAX)
            && self.number.is_none_or(|n| n <= NUMBER_MAX)
            && self
                .folder
                .as_ref()
                .is_none_or(|f| f.len() <= folder::MAX_FOLDER && !folder::spoofable(f))
            && match self.k {
                Kind::Open => {
                    self.v == Some(1)
                        && self.id.as_deref().is_some_and(valid_id)
                        && none(&[number, name, text, note, end])
                }
                Kind::Label => number && none(&[v, id, folder_set, text, note, end]),
                Kind::User => {
                    text && self.id.as_deref().is_none_or(valid_id)
                        && none(&[v, folder_set, number, name, end])
                }
                Kind::Steer => {
                    text && self.id.as_deref().is_none_or(valid_id)
                        && none(&[v, folder_set, number, name, note, end])
                }
                Kind::Reply => text && none(&[v, id, folder_set, number, name, note, end]),
                Kind::Turn => end && none(&[v, id, folder_set, number, name, text, note]),
                Kind::Gap | Kind::Cap => none(&[v, id, folder_set, number, name, text, note, end]),
            }
    }

    fn bytes(&self) -> Option<Vec<u8>> {
        let mut bytes = serde_json::to_vec(self).ok()?;
        bytes.push(b'\n');
        Some(bytes)
    }
}

pub(super) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
        .clamp(0, TIME_MAX)
}

/// What the writer needs from the disk, so every failure is testable.
trait Disk: Send + 'static {
    fn create(&mut self, path: &Path) -> io::Result<File>;
    fn append(&mut self, file: &mut File, bytes: &[u8]) -> io::Result<()>;
    fn sync(&mut self, file: &File) -> io::Result<()>;
    fn sync_dir(&mut self, dir: &Path) -> io::Result<()>;
}

struct RealDisk;

impl Disk for RealDisk {
    /// Created and owner-only in one step (`O_CREAT | O_EXCL`, mode 0600, no link followed), never wider.
    fn create(&mut self, path: &Path) -> io::Result<File> {
        let mut options = std::fs::OpenOptions::new();
        options.append(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        }
        options.open(path)
    }

    fn append(&mut self, file: &mut File, bytes: &[u8]) -> io::Result<()> {
        file.write_all(bytes)
    }

    fn sync(&mut self, file: &File) -> io::Result<()> {
        file.sync_all()
    }

    fn sync_dir(&mut self, dir: &Path) -> io::Result<()> {
        File::open(dir).and_then(|d| d.sync_all())
    }
}

/// What the queue carries. The queue only ever holds the records of the allowed kinds.
enum Cmd {
    Open {
        id: String,
        folder: Option<String>,
        dead: Arc<AtomicBool>,
    },
    /// A journal that carries the kept chat `chat` on (see `resume`).
    Resume {
        id: String,
        chat: String,
        folder: Option<String>,
        dead: Arc<AtomicBool>,
    },
    Line {
        id: String,
        line: Line,
        sync: bool,
    },
    /// The chat was saved, removed or cleared: close the journal, stop writing it, and delete the file.
    Forget {
        id: String,
    },
    /// The task's driver ended: close its file; one that holds no text is deleted (nothing to restore), one with text stays
    /// for recovery until the page saves the chat.
    Close {
        id: String,
    },
    /// What is needed to continue the chat (`None`: it cannot be, so what was kept goes).
    Engine {
        id: String,
        engine: Option<Engine>,
    },
    /// Answers, once every line queued before it is written, whether the journal of chat `id` is missing none.
    Flush {
        id: String,
        done: std::sync::mpsc::Sender<bool>,
    },
    /// Clear: every journal stops, then every journal file is deleted, in this order on the writer thread, so a task that
    /// starts later gets a fresh journal that nothing deletes. Answers whether every file is gone.
    StopAll(std::sync::mpsc::Sender<bool>),
    /// Clear, after its walk: an engine file written while it ran, for a chat it then deleted, goes.
    Sweep(std::sync::mpsc::Sender<()>),
}

struct Live {
    file: File,
    text: usize,
    bytes: u64,
    messages: usize,
    dead: Arc<AtomicBool>,
}

/// The writer's state, apart from its thread so tests drive it directly.
struct Core<D: Disk> {
    dir: PathBuf,
    store: Store,
    disk: D,
    live: BTreeMap<String, Live>,
    /// Ids that must not be written again: stopped by a failure, a cap, a save, a removal or a Clear.
    stopped: BTreeSet<String>,
    /// What each task of this run last said continues it, so a chat saved after Clear gets its file back. In memory
    /// only.
    engines: BTreeMap<String, Engine>,
    /// The journals that carry a kept chat on: journal id to chat id. The page knows only the chat id.
    links: BTreeMap<String, String>,
    /// Journals a failure left short of records.
    broken: BTreeSet<String>,
}

/// Which fixed log line a failure gets (never an id, a name, a path or an error text).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Failure {
    Create,
    Write,
    Engine,
}

impl Failure {
    fn line(self) -> &'static str {
        match self {
            Self::Create => "chela-app: chat journal failed (create)\n",
            Self::Write => "chela-app: chat journal failed (write)\n",
            Self::Engine => "chela-app: chat journal failed (engine)\n",
        }
    }
}

impl<D: Disk> Core<D> {
    fn new(store: Store, disk: D) -> Self {
        Self {
            dir: store.dir(),
            store,
            disk,
            live: BTreeMap::new(),
            stopped: BTreeSet::new(),
            engines: BTreeMap::new(),
            links: BTreeMap::new(),
            broken: BTreeSet::new(),
        }
    }

    fn path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{PREFIX}{id}{SUFFIX}"))
    }

    /// The journal a chat id is written to now: its own, or the one carrying it on.
    fn journal_of(&self, id: &str) -> String {
        if self.live.contains_key(id) {
            return id.to_owned();
        }
        self.links
            .iter()
            .find(|(_, chat)| *chat == id)
            .map_or_else(|| id.to_owned(), |(journal, _)| journal.clone())
    }

    fn apply(&mut self, cmd: Cmd) -> Option<Failure> {
        match cmd {
            Cmd::Open { id, folder, dead } => self.open(id, folder, dead),
            Cmd::Resume {
                id,
                chat,
                folder,
                dead,
            } => {
                // Without its link the journal would come back as a second chat: none is made then. A chat that was
                // cleared meanwhile has no second row to come back beside, and what is said is still journaled.
                if self.store.write_link(&id, &chat).is_err() && self.store.has_chat(&chat) {
                    self.broken.insert(chat);
                    self.stopped.insert(id);
                    return Some(Failure::Create);
                }
                self.links.insert(id.clone(), chat);
                self.open(id, folder, dead)
            }
            Cmd::Line { id, line, sync } => {
                let id = self.journal_of(&id);
                self.write(&id, line, sync)
            }
            Cmd::Forget { id } => {
                self.broken.remove(&id);
                self.live.remove(&id);
                self.stopped.insert(id.clone());
                super::step();
                let _ = std::fs::remove_file(self.path(&id));
                for (journal, chat) in std::mem::take(&mut self.links) {
                    if chat == id || journal == id {
                        self.broken.remove(&journal);
                        self.broken.remove(&chat);
                        self.live.remove(&journal);
                        self.stopped.insert(journal.clone());
                        super::step();
                        let _ = std::fs::remove_file(self.path(&journal));
                        super::step();
                        let _ = std::fs::remove_file(self.store.link_path(&journal));
                    } else {
                        self.links.insert(journal, chat);
                    }
                }
                // Saved (or removed, which `keep_engine` sees): Clear may have taken the file since it was written.
                let engine = self.engines.get(&id).cloned()?;
                self.keep_engine(&id, Some(engine))
            }
            Cmd::Close { id } => {
                // A record dropped after the last one written is marked before the file is let go.
                if self
                    .live
                    .get(&id)
                    .is_some_and(|l| l.dead.load(Ordering::Relaxed))
                {
                    self.fail(&id);
                }
                if let Some(live) = self.live.remove(&id)
                    && live.text == 0
                    && live.messages == 0
                    && !self.links.contains_key(&id)
                {
                    drop(live);
                    super::step();
                    let _ = std::fs::remove_file(self.path(&id));
                    super::step();
                    let _ = std::fs::remove_file(self.store.link_path(&id));
                    if !self.store.has_chat(&id) {
                        self.store.drop_engine(&id);
                    }
                }
                None
            }
            Cmd::Engine { id, engine } => {
                // Kept for the chat, not for the journal that carries it on.
                let id = self.links.get(&id).cloned().unwrap_or(id);
                match &engine {
                    Some(engine) => self.engines.insert(id.clone(), engine.clone()),
                    None => self.engines.remove(&id),
                };
                self.keep_engine(&id, engine)
            }
            Cmd::Flush { id, done } => {
                let id = self.journal_of(&id);
                let failure = self
                    .live
                    .get(&id)
                    .is_some_and(|l| l.dead.load(Ordering::Relaxed))
                    .then(|| self.fail(&id))
                    .flatten();
                let _ = done.send(!self.broken.contains(&id));
                failure
            }
            Cmd::StopAll(done) => {
                self.stopped
                    .extend(std::mem::take(&mut self.live).into_keys());
                self.links.clear();
                self.broken.clear();
                let _ = done.send(self.purge());
                None
            }
            Cmd::Sweep(done) => {
                self.store.sweep_engines();
                let _ = done.send(());
                None
            }
        }
    }

    /// Keeps the file only beside a chat that is kept or journaled; a saved chat's journal is gone, so this is not
    /// gated on `stopped`. Looked at again after the write: a Remove on another thread may have passed in between
    /// (it deletes the chat first and this file last, so one of the two sees it).
    fn keep_engine(&self, id: &str, engine: Option<Engine>) -> Option<Failure> {
        let Some(engine) = engine else {
            self.store.drop_engine(id);
            return None;
        };
        if !self.store.has_chat(id) {
            return None;
        }
        if self.store.keep_engine(id, &engine).is_err() {
            return Some(Failure::Engine);
        }
        if !self.store.has_chat(id) {
            self.store.drop_engine(id);
        }
        None
    }

    /// Deletes every journal file, set-aside journal and engine file (staged ones too) in the folder: the engine
    /// files are written by this thread only, so none of them changes under it. `false`: one could not be (or the folder could not be read).
    fn purge(&self) -> bool {
        let Ok(names) = std::fs::read_dir(&self.dir) else {
            // No folder, no journals.
            return !self.dir.exists();
        };
        let mut complete = true;
        for name in names {
            let Ok(name) = name else {
                complete = false;
                continue;
            };
            let name = name.file_name();
            if let Some(name) = name.to_str()
                && (id_of(name)
                    .or_else(|| bad_id_of(name))
                    .or_else(|| engine::id_of(name))
                    .or_else(|| resume::id_of(name))
                    .is_some()
                    || engine::staged(name)
                    || resume::staged(name))
            {
                complete &= Store::remove_entry(&self.dir.join(name)).is_ok();
            }
        }
        complete
    }

    fn open(
        &mut self,
        id: String,
        folder: Option<String>,
        dead: Arc<AtomicBool>,
    ) -> Option<Failure> {
        if self.stopped.contains(&id) || !valid_id(&id) {
            return None;
        }
        super::step();
        let made = self
            .store
            .ready(true)
            .map_err(|_| ())
            .and_then(|real| real.then_some(()).ok_or(()))
            .and_then(|()| self.disk.create(&self.path(&id)).map_err(|_| ()));
        let Ok(file) = made else {
            self.broken.insert(id.clone());
            self.stopped.insert(id);
            return Some(Failure::Create);
        };
        let mut head = Line::new(Kind::Open, now_ms());
        head.v = Some(1);
        head.id = Some(id.clone());
        super::step();
        head.folder = folder.filter(|f| f.len() <= folder::MAX_FOLDER && !folder::spoofable(f));
        let live = Live {
            file,
            text: 0,
            bytes: 0,
            messages: 0,
            dead,
        };
        self.live.insert(id.clone(), live);
        let failed = self.write(&id, head, true);
        // The new name must survive a power cut too, or the journal is a file nobody can find.
        if failed.is_none() && self.disk.sync_dir(&self.dir).is_err() {
            return self.fail(&id);
        }
        failed
    }

    fn fail(&mut self, id: &str) -> Option<Failure> {
        // Best effort: say where saving stopped. A file that cannot take it is still a faithful prefix.
        if let Some(mut live) = self.live.remove(id)
            && let Some(bytes) = Line::new(Kind::Gap, now_ms()).bytes()
        {
            let _ = self.disk.append(&mut live.file, &bytes);
        }
        self.stopped.insert(id.to_owned());
        self.broken.insert(id.to_owned());
        Some(Failure::Write)
    }

    fn write(&mut self, id: &str, line: Line, sync: bool) -> Option<Failure> {
        let dead = self.live.get(id).map(|l| l.dead.load(Ordering::Relaxed))?;
        if dead {
            // The queue was full at some point: records are missing, so nothing after it may be written.
            return self.fail(id);
        }
        let Some(bytes) = line.bytes() else {
            return self.fail(id);
        };
        let live = self.live.get_mut(id)?;
        let text = line.text.as_ref().map_or(0, String::len);
        let message = usize::from(matches!(line.k, Kind::User | Kind::Steer));
        if live.text + text > TEXT_MAX
            || live.bytes + bytes.len() as u64 > BYTES_MAX
            || live.messages + message > MESSAGES_MAX
        {
            // Over what a closed chat may hold: saving stops here, as a closed chat that long is not kept either.
            if let Some(cap) = Line::new(Kind::Cap, line.t).bytes()
                && self.disk.append(&mut live.file, &cap).is_ok()
            {
                let _ = self.disk.sync(&live.file);
            }
            self.live.remove(id);
            self.stopped.insert(id.to_owned());
            return None;
        }
        super::step();
        if self.disk.append(&mut live.file, &bytes).is_err()
            || (sync && self.disk.sync(&live.file).is_err())
        {
            return self.fail(id);
        }
        live.text += text;
        live.bytes += bytes.len() as u64;
        live.messages += message;
        None
    }
}

/// The queue's two ends and what the writer thread needs; one per process.
struct Writer {
    tx: SyncSender<Cmd>,
}

static WRITER: OnceLock<Writer> = OnceLock::new();

/// Starts the one writer thread (macOS history only) and installs the bridge's sink. Called once, after recovery.
pub(crate) fn start(data: PathBuf) {
    let (tx, rx) = sync_channel(QUEUE);
    if WRITER.set(Writer { tx }).is_err() {
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("chat-journal".into())
        .spawn({
            let data = data.clone();
            move || run(Core::new(Store::new(data), RealDisk), &rx)
        });
    if spawned.is_ok() {
        hook::install(Arc::new(Host { data }));
    }
}

fn run(mut core: Core<RealDisk>, rx: &Receiver<Cmd>) {
    while let Ok(cmd) = rx.recv() {
        if let Some(failure) = core.apply(cmd) {
            crate::stop_log::warning(failure.line().into());
        }
    }
}

fn send(cmd: Cmd) {
    if let Some(writer) = WRITER.get() {
        // A full queue is handled by the task's `dead` flag; here there is nothing else to do.
        let _ = writer.tx.try_send(cmd);
    }
}

/// The task was saved, removed or cleared: its journal is closed and deleted, and never written again.
pub(super) fn forget(id: &str) {
    if let Some(writer) = WRITER.get() {
        // Not droppable: a lost `Forget` would leave a journal that lives on. It waits for room (the writer is quick).
        let _ = writer.tx.send(Cmd::Forget { id: id.to_owned() });
    }
}

/// Waits for the lines queued so far; answers whether the journal of chat `id` is missing none. `None`: no writer.
pub(super) fn flush(id: &str) -> Option<bool> {
    WRITER.get().map(|writer| writer.flush(id))
}

impl Writer {
    fn flush(&self, id: &str) -> bool {
        let (done, wait) = std::sync::mpsc::channel();
        self.tx
            .try_send(Cmd::Flush {
                id: id.to_owned(),
                done,
            })
            .is_ok()
            && wait.recv_timeout(FLUSH_WAIT).unwrap_or(false)
    }
}

/// Clear: every live journal stops and every journal file is deleted, by the writer, in that order. `None`: no writer is
/// running (nothing is live, so the caller's own walk deletes the files); `Some(false)`: a file could not be deleted.
pub(super) fn stop_all() -> Option<bool> {
    let writer = WRITER.get()?;
    let (done, wait) = std::sync::mpsc::channel();
    writer.tx.send(Cmd::StopAll(done)).ok()?;
    wait.recv().ok()
}

/// Clear's last step, on the writer's thread (the only one that writes engine files), waited for.
pub(super) fn sweep() {
    if let Some(writer) = WRITER.get() {
        let (done, wait) = std::sync::mpsc::channel();
        if writer.tx.send(Cmd::Sweep(done)).is_ok() {
            let _ = wait.recv();
        }
    }
}

/// The page names or renumbers a task. Best effort; the last one wins.
pub(super) fn label(id: &str, number: u32, name: Option<String>) {
    let mut line = Line::new(Kind::Label, now_ms());
    line.number = Some(number);
    line.name = name;
    send(Cmd::Line {
        id: id.to_owned(),
        line,
        sync: false,
    });
}

/// The bridge's sink: a task asks for a journal when it starts.
struct Host {
    data: PathBuf,
}

/// A kept chat one new task carries on. It holds the claim for as long as the task has it.
struct Continued {
    chat: String,
    tx: SyncSender<Cmd>,
    _claim: resume::Claim,
}

impl hook::Continued for Continued {
    fn open(&self, folder: &str) -> Option<(String, Box<dyn hook::Task>)> {
        let id = new_id();
        let dead = Arc::new(AtomicBool::new(false));
        // Even with no room for this, the task keeps the chat's id: its close writes the one chat.
        let open = Cmd::Resume {
            id: id.clone(),
            chat: self.chat.clone(),
            folder: Some(folder.to_owned()),
            dead: dead.clone(),
        };
        if self.tx.try_send(open).is_err() {
            dead.store(true, Ordering::Relaxed);
        }
        let journal = TaskJournal {
            id,
            dead,
            tx: self.tx.clone(),
        };
        Some((self.chat.clone(), Box::new(journal)))
    }
}

static COUNTER: AtomicU64 = AtomicU64::new(0);

/// A fresh id: 128 bits of the OS-seeded hasher, the clock and a counter. It names a file; it is not a secret, and a
/// clash only means that task is not journaled (the file is created exclusively).
pub(super) fn new_id() -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut halves = [0u64; 2];
    for (n, half) in halves.iter_mut().enumerate() {
        let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
        hasher.write_u64(COUNTER.fetch_add(1, Ordering::Relaxed));
        hasher.write_i64(now_ms());
        hasher.write_usize(n);
        *half = hasher.finish();
    }
    format!("{:016x}{:016x}", halves[0], halves[1])
}

impl hook::Sink for Host {
    fn continuation(&self, chat: &str) -> Option<hook::Continuation> {
        let writer = WRITER.get()?;
        let store = Store::new(self.data.clone());
        // The claim first: between the look and the claim, a Remove could take the chat away.
        let claim = store.claim(chat)?;
        let (_, engine) = store.continuable(chat)?;
        Some(hook::Continuation::new(
            engine.session(),
            PathBuf::from(engine.folder()),
            Arc::new(Continued {
                chat: chat.to_owned(),
                tx: writer.tx.clone(),
                _claim: claim,
            }),
        ))
    }

    fn open(&self, folder: &str) -> Option<(String, Box<dyn hook::Task>)> {
        let writer = WRITER.get()?;
        let id = new_id();
        let dead = Arc::new(AtomicBool::new(false));
        let open = Cmd::Open {
            id: id.clone(),
            folder: Some(folder.to_owned()),
            dead: dead.clone(),
        };
        // No room even for the first record: no journal for this task (and so no id for the page).
        writer.tx.try_send(open).ok()?;
        Some((
            id.clone(),
            Box::new(TaskJournal {
                id,
                dead,
                tx: writer.tx.clone(),
            }),
        ))
    }
}

/// One task's journal. It only queues.
struct TaskJournal {
    id: String,
    dead: Arc<AtomicBool>,
    tx: SyncSender<Cmd>,
}

impl TaskJournal {
    fn push(&self, line: Line, sync: bool) {
        let cmd = Cmd::Line {
            id: self.id.clone(),
            line,
            sync,
        };
        if self.tx.try_send(cmd).is_err() {
            // A record is missing: the writer must not write another one for this task.
            self.dead.store(true, Ordering::Relaxed);
        }
    }
}

impl TaskJournal {
    /// For what may not be dropped and is not worth blocking the driver for: a full queue is waited out on a thread of
    /// its own.
    fn must_send(&self, cmd: Cmd) {
        if let Err(std::sync::mpsc::TrySendError::Full(cmd)) = self.tx.try_send(cmd) {
            let tx = self.tx.clone();
            let _ = std::thread::Builder::new()
                .name("chat-journal-close".into())
                .spawn(move || {
                    let _ = tx.send(cmd);
                });
        }
    }
}

impl hook::Task for TaskJournal {
    fn close(&self) {
        // A lost close leaves a file open until exit.
        self.must_send(Cmd::Close {
            id: self.id.clone(),
        });
    }

    fn engine(&self, session: &str, folder: &Path) {
        // A lost update would leave the file naming an earlier chela session.
        self.must_send(Cmd::Engine {
            id: self.id.clone(),
            engine: folder.to_str().and_then(|f| Engine::new(session, f)),
        });
    }

    fn user(&self, text: &str, note: Option<hook::Note>, prompt_id: Option<&str>) {
        let mut line = Line::new(Kind::User, now_ms());
        line.id = prompt_id.map(str::to_owned);
        line.text = Some(text.to_owned());
        line.note = note.map(|n| match n {
            hook::Note::ClaudeCode => Note::ClaudeCode,
            hook::Note::Codex => Note::Codex,
        });
        self.push(line, true);
    }

    fn steer(&self, id: &str, text: &str) {
        // The writer already knows the physical journal id; the page's request id links the row on a partial close.
        let mut line = Line::new(Kind::Steer, now_ms());
        line.id = if valid_id(id) {
            Some(id.to_owned())
        } else {
            None
        };
        line.text = Some(text.to_owned());
        self.push(line, true);
    }

    fn reply(&self, text: &str) {
        let mut line = Line::new(Kind::Reply, now_ms());
        line.text = Some(text.to_owned());
        self.push(line, false);
    }

    fn turn(&self, end: hook::TurnEnd) {
        let mut line = Line::new(Kind::Turn, now_ms());
        line.end = Some(match end {
            hook::TurnEnd::Clean => End::Clean,
            hook::TurnEnd::Interrupted => End::Interrupted,
            hook::TurnEnd::Failed => End::Failed,
        });
        self.push(line, true);
    }
}

/// What a journal holds, read back.
pub(super) struct Replayed {
    pub(super) folder: Option<String>,
    pub(super) number: u32,
    pub(super) name: Option<String>,
    pub(super) last_t: i64,
    pub(super) messages: Vec<StoredMessage>,
    /// Identified user records (ordinary prompts and applied steers) mapped to positions in `messages`.
    pub(super) prompts: BTreeMap<String, usize>,
    /// Applied steer positions, and whether they follow another user row in the same turn.
    steers: BTreeMap<usize, bool>,
    /// Positions in `messages` of the replies whose turn failed: the page's unfinished text never extends them.
    pub(super) failed: BTreeSet<usize>,
    pub(super) too_long: bool,
    /// It ends before the task did: a failed write or the cap.
    pub(super) short: bool,
}

impl Replayed {
    /// Put each page-only prompt before its next journaled neighbor, or at the end.
    /// A matching incomplete page reply can extend the journal's incomplete reply.
    pub(super) fn with_page(
        mut self,
        entry: &Entry,
        part: &resume::PagePart,
    ) -> Vec<StoredMessage> {
        // A dismissed notice has no page message, but its journaled prompt is still unsure.
        for at in part
            .unsure_prompt_ids
            .iter()
            .filter_map(|id| self.prompts.get(id))
            .filter(|at| !self.steers.contains_key(*at))
        {
            self.messages[*at].prompt_status = Some(super::PromptStatus::Unknown);
        }
        // An ordinary prompt and its applied steers can all anchor the same reply. A separate ordinary prompt
        // (even one without an id) still makes a boundary. Compute this once, regardless of the number of steers.
        let mut replies = vec![None; self.messages.len()];
        for (at, message) in self.messages.iter().enumerate().rev() {
            if message.role != Role::User {
                continue;
            }
            let next = at + 1;
            replies[at] = if self.steers.get(&next) == Some(&true) {
                replies[next]
            } else if self
                .messages
                .get(next)
                .is_some_and(|m| m.role == Role::Assistant)
                && self
                    .messages
                    .get(next + 1)
                    .is_none_or(|m| m.role == Role::User)
            {
                Some(next)
            } else {
                None
            };
        }
        let mut before = BTreeMap::<usize, Vec<StoredMessage>>::new();
        let mut next = self.messages.len();
        for (page_at, (message, id)) in entry
            .messages
            .iter()
            .zip(&part.prompt_ids)
            .enumerate()
            .rev()
        {
            if message.role != Role::User {
                continue;
            }
            if let Some(&at) = id.as_ref().and_then(|id| self.prompts.get(id)) {
                next = at;
                if let Some(reply_at) = replies[at]
                    && !self.failed.contains(&reply_at)
                    && let Some(page) = entry.messages.get(page_at + 1)
                    && page.role == Role::Assistant
                    && page.incomplete
                    && let Some(reply) = self.messages.get_mut(reply_at)
                    && reply.incomplete
                    && page.text.starts_with(reply.text.as_str())
                {
                    reply.text.clone_from(&page.text);
                }
            } else {
                let mut added = message.clone();
                if !(added.incomplete && added.prompt_status == Some(super::PromptStatus::Pending))
                {
                    added.prompt_status = Some(super::PromptStatus::Unknown);
                }
                before.entry(next).or_default().push(added);
            }
        }
        let mut messages = Vec::new();
        for (at, message) in self.messages.into_iter().enumerate() {
            messages.extend(before.remove(&at).into_iter().flatten().rev());
            messages.push(message);
        }
        messages.extend(before.into_values().flatten().rev());
        messages
    }
}

fn user_message(text: String, note: Option<Note>) -> StoredMessage {
    StoredMessage {
        role: Role::User,
        text,
        incomplete: false,
        prompt_status: None,
        note,
    }
}

fn assistant_message(text: String, incomplete: bool) -> StoredMessage {
    StoredMessage {
        role: Role::Assistant,
        text,
        incomplete,
        prompt_status: None,
        note: None,
    }
}

/// The longest valid prefix of a journal as a chat. `None`: it has no valid header (first record `open` with this id).
/// A torn last line, a line that is not exactly an allowed record and anything after it is dropped: a middle line is
/// never skipped, so half a chat is never shown as the chat.
fn replay(bytes: &[u8], expected_id: &str) -> Option<Replayed> {
    let mut lines = bytes.split_inclusive(|b| *b == b'\n').map(|raw| {
        let body = raw.strip_suffix(b"\n")?; // an unterminated last line is torn
        serde_json::from_slice::<Line>(body)
            .ok()
            .filter(Line::well_formed)
    });
    let head = lines.next().flatten().filter(|l| l.k == Kind::Open)?;
    (head.id.as_deref() == Some(expected_id)).then_some(())?;
    let mut out = Replayed {
        folder: head.folder,
        number: 0,
        name: None,
        last_t: head.t,
        messages: Vec::new(),
        prompts: BTreeMap::new(),
        steers: BTreeMap::new(),
        failed: BTreeSet::new(),
        too_long: false,
        short: false,
    };
    let (mut turn_open, mut reply_open) = (false, false);
    for line in lines {
        let Some(line) = line.filter(|line| line.k != Kind::Open) else {
            out.short = true;
            break;
        };
        out.last_t = line.t;
        match line.k {
            Kind::Open => unreachable!("filtered header"),
            Kind::Label => {
                out.number = line.number.unwrap_or(0);
                out.name = line.name;
            }
            Kind::User => {
                if let Some(id) = line.id {
                    out.prompts.entry(id).or_insert(out.messages.len());
                }
                out.messages
                    .push(user_message(line.text.unwrap_or_default(), line.note));
                (turn_open, reply_open) = (true, false);
            }
            Kind::Steer => {
                // Group with the running reply, even if part of it was journaled before this steer applied.
                // Moving only the final assistant row leaves all prior user positions (and steer order) unchanged.
                let at = out.messages.len() - usize::from(reply_open);
                if let Some(id) = line.id {
                    out.prompts.entry(id).or_insert(at);
                }
                out.steers.insert(at, turn_open);
                out.messages
                    .insert(at, user_message(line.text.unwrap_or_default(), None));
                turn_open = true;
            }
            Kind::Reply => {
                let text = line.text.unwrap_or_default();
                match out.messages.last_mut() {
                    Some(last) if reply_open => last.text.push_str(&text),
                    _ => out.messages.push(assistant_message(text, false)),
                }
                (turn_open, reply_open) = (true, true);
            }
            Kind::Turn => {
                if line.end != Some(End::Clean) && turn_open {
                    mark_incomplete(&mut out.messages, reply_open);
                    if line.end == Some(End::Failed) {
                        out.failed.insert(out.messages.len() - 1);
                    }
                }
                (turn_open, reply_open) = (false, false);
            }
            Kind::Gap => {
                out.short = true;
                break;
            }
            Kind::Cap => {
                (out.too_long, out.short) = (true, true);
                break;
            }
        }
    }
    // A turn that never ended (the app went away mid-reply, or the journal reached its cap) reads as incomplete.
    if turn_open {
        mark_incomplete(&mut out.messages, reply_open);
    }
    // What the replay makes of the records can be more messages than a chat may hold (a prompt and its reply are two): that is
    // "too long to keep", the same row a capped journal gets, not an unreadable file.
    if out.messages.len() > MESSAGES_MAX {
        out.too_long = true;
    }
    // The messages stay, for a chat this journal carries on; restored on its own, a "too long" row holds none.
    Some(out)
}

fn mark_incomplete(messages: &mut Vec<StoredMessage>, reply_open: bool) {
    match messages.last_mut() {
        Some(last) if reply_open => last.incomplete = true,
        _ => messages.push(assistant_message(String::new(), true)),
    }
}

/// What a journal says, for adding it to the chat it carries on. `None`: it is not a readable journal.
pub(super) fn read(path: &Path, id: &str) -> Option<Replayed> {
    replay(&read_journal(path).ok()?, id)
}

/// Reads one journal without following a link and without blocking on a pipe (the pattern of `Store::read_one`).
fn read_journal(path: &Path) -> Result<Vec<u8>, ()> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_file() => {}
        _ => return Err(()),
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(
        &mut options,
        libc::O_NOFOLLOW | libc::O_NONBLOCK,
    );
    let file = options.open(path).map_err(|_| ())?;
    if !file.metadata().is_ok_and(|m| m.is_file()) {
        return Err(());
    }
    let mut bytes = Vec::new();
    file.take(FILE_MAX + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ())?;
    (bytes.len() as u64 <= FILE_MAX).then_some(bytes).ok_or(())
}

/// What a startup recovery came to.
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub(crate) struct Recovery {
    /// Chats now kept that were still open when the last run ended.
    pub(crate) restored: usize,
    /// A journal that could not be turned into a chat (the disk said no): it stays for the next launch.
    pub(crate) failed: usize,
}

impl Store {
    pub(super) fn open_path(&self, id: &str) -> PathBuf {
        self.dir().join(format!("{PREFIX}{id}{SUFFIX}"))
    }

    /// Turns the journals a dead process left into kept chats. Call it once at startup, **only while holding the
    /// profile lock** (the OS drops that lock on any exit, a crash included, so every journal found before the first
    /// task starts belongs to a dead process) and before the writer starts. Newest first, at most `CLOSED_LIMIT`
    /// (older ones would be evicted the moment they were written). An unreadable journal is set aside as `.bad`.
    pub(crate) fn recover(&self, st: &mut State) -> Recovery {
        let mut done = Recovery::default();
        st.restored.clear();
        if !matches!(self.ready(false), Ok(true)) {
            return done;
        }
        let dir = self.dir();
        // Journals that carry a kept chat on are added to it first.
        let held = self.recover_links(st, &mut done);
        let Ok(names) = std::fs::read_dir(&dir) else {
            return done;
        };
        let mut found = Vec::new();
        for name in names.flatten().map(|e| e.file_name()) {
            let Some(name) = name.to_str() else { continue };
            let Some(id) = id_of(name) else { continue };
            if held.contains(id) {
                continue;
            }
            let path = dir.join(name);
            match read_journal(&path)
                .ok()
                .and_then(|bytes| replay(&bytes, id))
            {
                Some(replayed) => found.push((replayed.last_t, id.to_owned(), replayed)),
                None => Self::set_aside(&path, st),
            }
        }
        Self::trim_bad(&dir);
        found.sort_by(|a, b| (b.0, &a.1).cmp(&(a.0, &b.1)));
        for (n, (_, id, replayed)) in found.into_iter().enumerate() {
            let path = self.open_path(&id);
            let chat_exists = std::fs::symlink_metadata(self.path(&id)).is_ok();
            let nothing = replayed.messages.is_empty() && !replayed.too_long;
            // Over the cap, already saved (the crash came between the two steps: the chat file wins), removed
            // or with no text: the journal has nothing left to give.
            if n >= CLOSED_LIMIT || chat_exists || nothing || st.tombstones.contains(&id) {
                let _ = Self::remove_entry(&path);
                continue;
            }
            let entry = Entry {
                version: 1,
                id: id.clone(),
                source: Source::Closed,
                number: replayed.number,
                name: replayed.name,
                folder: replayed.folder,
                closed_at: replayed.last_t,
                truncated: false,
                too_long: replayed.too_long,
                messages: if replayed.too_long {
                    Vec::new()
                } else {
                    replayed.messages
                },
                origin: None,
                recovered: true,
            };
            match self.put(st, &entry) {
                Ok(()) => {
                    let _ = Self::remove_entry(&path);
                    st.restored.push(id);
                    done.restored += 1;
                }
                Err(HistoryError::Stale) => {
                    let _ = Self::remove_entry(&path);
                }
                Err(HistoryError::Invalid) => Self::set_aside(&path, st),
                // The disk said no: the journal stays, the next launch tries again.
                Err(_) => done.failed += 1,
            }
        }
        // After the journals: a restored chat now has its file, a dropped one has neither.
        self.sweep_engines();
        self.sweep_links();
        #[cfg(unix)]
        let _ = File::open(&dir).and_then(|d| d.sync_all());
        done
    }

    /// A chat was written under `id`, removed or cleared: its journal is closed and deleted, and never written again.
    pub(super) fn drop_journal(&self, id: &str) {
        if std::fs::symlink_metadata(self.open_path(id)).is_ok() || !self.links_to(id).is_empty() {
            forget(id);
        }
        super::step();
        let _ = std::fs::remove_file(self.open_path(id));
        let _ = self.drop_links_to(id);
    }
}

#[cfg(test)]
#[path = "journal_tests.rs"]
mod tests;

#[cfg(all(test, unix))]
#[path = "resume_tests.rs"]
mod resume_tests;
