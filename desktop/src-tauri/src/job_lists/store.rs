//! Job lists on disk (owner decision 2026-12-28): one folder in the app's per-user data dir, owner
//! only (0700), two owner-only (0600) files per list, each replaced atomically:
//! `<id>.batch.json`, the exact bytes chela is given (and given again on Continue), and
//! `<id>.meta.json`, what the app knows about the list. "Remove list" deletes both.
//! Nothing here logs or implements `Debug`: a list holds what the person typed (rule #21).
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

const BATCH: &str = ".batch.json";
const META: &str = ".meta.json";
const STAGE_PREFIX: &str = ".stage-";
/// chela's own limit on a batch file, and the most either file is ever read back.
pub(super) const MAX_FILE: usize = 1024 * 1024;
/// How many lists are kept; a new one past this is refused until one is removed.
pub(super) const MAX_LISTS: usize = 200;

#[derive(Serialize, Deserialize, Clone)]
pub(super) struct Meta {
    pub name: String,
    /// The canonical work folder chela runs in; its task rows are keyed by it.
    pub folder: String,
    pub model: String,
    pub helper: super::Helper,
    pub at_once: u8,
    pub created_ms: u64,
    /// True from a start until the app saw that run end. Still true with no driver: the app
    /// closed (or died) while the list ran.
    pub running: bool,
    /// The person pressed Stop and has not continued since.
    #[serde(default)]
    pub stopped: bool,
    /// The person cancelled the rest before chela had taken the list in.
    #[serde(default)]
    pub dropped: bool,
    /// Jobs a Stop of an earlier run ended, kept across a Continue.
    #[serde(default)]
    pub stopped_jobs: Vec<u32>,
    /// Kept once every job has ended, so the list screen need not ask chela again.
    #[serde(default)]
    pub ended: Option<Ended>,
}

#[derive(Serialize, Deserialize, Clone, Copy)]
pub(super) struct Ended {
    pub done: u32,
    pub failed: u32,
    #[serde(default)]
    pub cancelled: u32,
    pub total: u32,
}

#[derive(Serialize, Deserialize)]
struct Batch {
    batch_id: String,
    tasks: Vec<Task>,
}

#[derive(Serialize, Deserialize)]
struct Task {
    key: String,
    spec: Spec,
}

#[derive(Serialize, Deserialize)]
struct Spec {
    agent: Agent,
}

#[derive(Serialize, Deserialize)]
struct Agent {
    subagent_type: String,
    description: String,
    prompt: String,
}

/// Why a batch cannot be built.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum TooBig {
    Job,
    List,
}

/// chela's limit on one job's `spec`, JSON escaping included.
pub(super) const MAX_SPEC: usize = 64 * 1024;

/// The key of job `n` (from 1). ASCII, as chela requires.
pub(super) fn key(n: u32) -> String {
    format!("j{n}")
}

/// The batch file's bytes. `jobs` are already trimmed, non-empty and at most 500.
pub(super) fn batch_bytes(
    id: &str,
    helper: super::Helper,
    jobs: &[String],
) -> Result<Vec<u8>, TooBig> {
    let mut tasks = Vec::with_capacity(jobs.len());
    for (at, job) in jobs.iter().enumerate() {
        let title: String = job
            .lines()
            .next()
            .unwrap_or_default()
            .chars()
            .take(80)
            .collect();
        let spec = Spec {
            agent: Agent {
                subagent_type: helper.subagent_type().into(),
                description: title,
                prompt: job.clone(),
            },
        };
        if serde_json::to_vec(&spec).map_or(true, |b| b.len() > MAX_SPEC) {
            return Err(TooBig::Job);
        }
        tasks.push(Task {
            key: key(at as u32 + 1),
            spec,
        });
    }
    let batch = Batch {
        batch_id: id.into(),
        tasks,
    };
    match serde_json::to_vec(&batch) {
        Ok(bytes) if bytes.len() <= MAX_FILE => Ok(bytes),
        _ => Err(TooBig::List),
    }
}

/// An id this module made: `jl-` and 24 hex digits. Anything else never names a file.
pub(super) fn valid_id(id: &str) -> bool {
    id.strip_prefix("jl-").is_some_and(|hex| {
        hex.len() == 24 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

pub(super) fn new_id() -> io::Result<String> {
    let mut random = [0u8; 12];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut random)?;
    Ok(random.iter().fold("jl-".to_owned(), |mut id, b| {
        id.push_str(&format!("{b:02x}"));
        id
    }))
}

/// One writer of list files at a time.
fn writing() -> std::sync::MutexGuard<'static, ()> {
    static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    WRITING
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[derive(Clone)]
pub(super) struct Store(PathBuf);

impl Store {
    pub(super) fn new(dir: PathBuf) -> Self {
        Self(dir)
    }

    pub(super) fn batch_path(&self, id: &str) -> PathBuf {
        self.0.join(format!("{id}{BATCH}"))
    }

    fn meta_path(&self, id: &str) -> PathBuf {
        self.0.join(format!("{id}{META}"))
    }

    /// Every list's id. A missing folder holds none.
    pub(super) fn ids(&self) -> io::Result<Vec<String>> {
        match crate::keys::folder_state(&self.0) {
            crate::keys::Folder::Missing => return Ok(Vec::new()),
            crate::keys::Folder::Real => {}
            crate::keys::Folder::Unsafe => return Err(unsafe_folder()),
        }
        // Either file names a list: one that lost the other is still shown, so it can be removed.
        let _writing = writing();
        let mut ids = BTreeSet::new();
        for entry in std::fs::read_dir(&self.0)? {
            let name = entry?.file_name();
            if let Some(id) = name
                .to_str()
                .and_then(|n| n.strip_suffix(META).or_else(|| n.strip_suffix(BATCH)))
                && valid_id(id)
            {
                ids.insert(id.to_owned());
            }
        }
        Ok(ids.into_iter().collect())
    }

    /// Writes a new list: the batch first, so a meta file never names a list without one.
    pub(super) fn create(&self, id: &str, batch: &[u8], meta: &Meta) -> io::Result<()> {
        crate::keys::create_folder(&self.0)?;
        // Nobody lists a list half written.
        let _writing = writing();
        self.sweep();
        self.replace(&self.batch_path(id), batch)?;
        self.save_meta(id, meta)
    }

    /// Reads, changes and writes back one list's meta, one writer at a time.
    pub(super) fn update(&self, id: &str, change: impl FnOnce(&mut Meta)) -> io::Result<()> {
        let _writing = writing();
        let mut meta = self.meta(id)?;
        change(&mut meta);
        self.save_meta(id, &meta)
    }

    fn save_meta(&self, id: &str, meta: &Meta) -> io::Result<()> {
        let bytes = serde_json::to_vec(meta).map_err(|_| io::Error::other("encode"))?;
        self.replace(&self.meta_path(id), &bytes)
    }

    pub(super) fn meta(&self, id: &str) -> io::Result<Meta> {
        let bytes = self.read(&self.meta_path(id))?;
        serde_json::from_slice(&bytes).map_err(|_| io::Error::other("unreadable"))
    }

    /// The job texts, in order.
    pub(super) fn jobs(&self, id: &str) -> io::Result<Vec<String>> {
        let bytes = self.read(&self.batch_path(id))?;
        let batch: Batch =
            serde_json::from_slice(&bytes).map_err(|_| io::Error::other("unreadable"))?;
        Ok(batch
            .tasks
            .into_iter()
            .map(|t| t.spec.agent.prompt)
            .collect())
    }

    /// Deletes both files. The meta file goes last: a list whose job text could not be deleted
    /// stays listed, so the person can try again.
    pub(super) fn remove(&self, id: &str) -> io::Result<()> {
        // No write of this list is under way, so none can bring a file back.
        let _writing = writing();
        self.sweep();
        for path in [self.batch_path(id), self.meta_path(id)] {
            match std::fs::remove_file(path) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                _ => {}
            }
        }
        Ok(())
    }

    /// Stages a crash left behind hold job text. Only under [`writing`]: every write holds it, so
    /// any stage found then is left over.
    fn sweep(&self) {
        if crate::keys::folder_state(&self.0) == crate::keys::Folder::Real {
            crate::keys::sweep_staged(&self.0, STAGE_PREFIX, "");
        }
    }

    fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
        use std::os::unix::fs::OpenOptionsExt;
        if crate::keys::folder_state(&self.0) != crate::keys::Folder::Real {
            return Err(unsafe_folder());
        }
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        if !file.metadata()?.is_file() {
            return Err(io::Error::other("not a plain file"));
        }
        let mut bytes = Vec::new();
        file.take(MAX_FILE as u64 + 1).read_to_end(&mut bytes)?;
        if bytes.len() > MAX_FILE {
            return Err(io::Error::other("too large"));
        }
        Ok(bytes)
    }

    /// Staged beside the file (0600), synced, then renamed over it.
    fn replace(&self, path: &Path, bytes: &[u8]) -> io::Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let mut stage = tempfile::Builder::new()
            .prefix(STAGE_PREFIX)
            .permissions(std::fs::Permissions::from_mode(0o600))
            .tempfile_in(&self.0)?;
        stage.write_all(bytes)?;
        stage.as_file().sync_all()?;
        stage.persist(path).map_err(|e| e.error)?;
        Ok(())
    }
}

fn unsafe_folder() -> io::Error {
    io::Error::other("data folder is not a plain folder")
}
