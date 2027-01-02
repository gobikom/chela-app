//! Host authority for attachment scopes and unconfirmed outside bytes.
use super::{
    FAILED, Found, NO_ROOM, OUTSIDE_TEXT_TOO_LARGE, Snapshot, UNREADABLE, attached, base_name,
    hex_id, picture, refusal_code,
};
use chela_bridge::folder::DirId;
use chela_bridge::prompt_files::{self, Cache, MAX_PROMPT_FILES, MAX_TEXT_BYTES, Refusal};
use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};

const DRAFT_LIMIT: usize = 16;
const DRAFT_TTL: Duration = Duration::from_secs(60 * 60);
// Long enough for a person to come back to an open question; the page discards it on leaving.
const PENDING_TTL: Duration = Duration::from_secs(10 * 60);
/// The well-formed consent handle no longer names a snapshot in this scope.
const PENDING_EXPIRED: &str = "attach_pending_expired";
const PENDING_LIMIT: usize = MAX_PROMPT_FILES;
const PENDING_BYTES: usize = MAX_TEXT_BYTES * PENDING_LIMIT;

#[derive(Clone, Default)]
pub(crate) struct Scopes(Arc<Mutex<State>>);

#[derive(Default)]
struct State {
    closed: bool,
    current: HashMap<String, Binding>,
    starting: HashMap<String, u32>,
    pending: VecDeque<Pending>,
    // Pending handles name heap snapshots, not paths or cache ids. Never reuse a handle.
    next: u64,
}

pub(super) struct Folder {
    pub(super) path: PathBuf,
    pub(super) identity: Option<DirId>,
}

struct Binding {
    folder: Arc<Folder>,
    touched: Instant,
    clipboard_count: u32,
}

struct Pending {
    id: String,
    scope: String,
    snapshot: Snapshot,
    expires: Instant,
}

impl Scopes {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn bind_draft(
        &self,
        scope: &str,
        folder: PathBuf,
        identity: Option<DirId>,
        cache: Option<&Cache>,
    ) -> Result<Arc<Folder>, &'static str> {
        let mut state = self.lock();
        if state.closed {
            return Err(FAILED);
        }
        state.expire(cache);
        if let Some(binding) = state.current.get_mut(scope) {
            if binding.folder.path != folder || binding.folder.identity != identity {
                return Err(FAILED);
            }
            binding.touched = Instant::now();
            return Ok(binding.folder.clone());
        }
        if state.current.keys().filter(|key| draft(key)).count() >= DRAFT_LIMIT {
            return Err(FAILED);
        }
        Ok(state.bind(scope.to_owned(), folder, identity, 0))
    }

    pub(crate) fn activate(&self, id: u64, folder: PathBuf, identity: Option<DirId>) {
        let mut state = self.lock();
        let scope = task(id);
        if state.closed {
            return;
        }
        let count = state.starting.remove(&scope).unwrap_or(0);
        state.bind(scope, folder, identity, count);
    }

    pub(super) fn folder(&self, scope: &str) -> Result<Arc<Folder>, &'static str> {
        self.lock()
            .current
            .get(scope)
            .map(|binding| binding.folder.clone())
            .ok_or(FAILED)
    }

    pub(crate) fn matches_draft(&self, scope: &str, folder: &Path) -> bool {
        draft(scope)
            && self.lock().current.get(scope).is_some_and(|binding| {
                binding.folder.path.as_path() == folder && binding.touched.elapsed() < DRAFT_TTL
            })
    }

    pub(crate) fn matches_started_draft(
        &self,
        scope: &str,
        folder: Option<&Path>,
        identity: Option<DirId>,
    ) -> bool {
        self.lock().current.get(scope).is_some_and(|binding| {
            draft(scope)
                && Some(binding.folder.path.as_path()) == folder
                && binding.folder.identity == identity
                && binding.touched.elapsed() < DRAFT_TTL
        })
    }

    pub(crate) fn promote(
        &self,
        scope: &str,
        folder: &Path,
        id: u64,
        cache: Option<&Cache>,
    ) -> Result<(), &'static str> {
        let mut state = self.lock();
        let binding = state
            .current
            .get(scope)
            .filter(|binding| {
                draft(scope)
                    && binding.folder.path.as_path() == folder
                    && binding.touched.elapsed() < DRAFT_TTL
            })
            .ok_or(FAILED)?;
        let count = binding.clipboard_count;
        if let Some(cache) = cache {
            cache.transfer(scope, &task(id)).map_err(|_| FAILED)?;
        }
        state.forget(scope);
        state.starting.insert(task(id), count);
        // The live binding will be installed at activation with the actual startup folder.
        Ok(())
    }

    pub(crate) fn forget_task(&self, id: u64) {
        let mut state = self.lock();
        let scope = task(id);
        state.starting.remove(&scope);
        state.forget(&scope);
    }

    /// Retire before asking the startup to stop, so a delayed picker cannot write new bytes.
    /// A task without a driver has no other owner to revoke its promoted snapshots.
    pub(crate) fn retire_startup(&self, id: u64, cache: Option<&Cache>) {
        let mut state = self.lock();
        let scope = task(id);
        state.starting.remove(&scope);
        state.forget(&scope);
        if let Some(cache) = cache {
            cache.drop_scope(&scope);
        }
    }

    /// On app shutdown the active drivers still own their snapshots; no driver owns these.
    pub(crate) fn close(&self, cache: Option<&Cache>) {
        let mut state = self.lock();
        state.closed = true;
        let mut unowned: Vec<_> = state.starting.drain().map(|(scope, _)| scope).collect();
        unowned.extend(state.current.keys().filter(|scope| draft(scope)).cloned());
        state.current.clear();
        state.pending.clear();
        if let Some(cache) = cache {
            for scope in unowned {
                cache.drop_scope(&scope);
            }
        }
    }

    pub(super) fn clear_draft(
        &self,
        scope: &str,
        cache: Option<&Cache>,
    ) -> Result<(), &'static str> {
        if !draft(scope) {
            return Err(FAILED);
        }
        let mut state = self.lock();
        state.forget(scope);
        if let Some(cache) = cache {
            cache.drop_scope(scope);
        }
        Ok(())
    }

    pub(super) fn add(
        &self,
        scope: &str,
        folder: &Arc<Folder>,
        cache: Option<&Cache>,
        found: &mut Found,
        snapshots: Vec<Snapshot>,
    ) -> Result<(), &'static str> {
        let mut state = self.lock();
        if !state.is_current(scope, folder) {
            return Err(FAILED);
        }
        state.expire_pending();
        for snapshot in snapshots {
            let Some(cache) = cache else {
                found.refused(!snapshot.needs_consent, snapshot.needs_consent, UNREADABLE);
                continue;
            };
            if snapshot.needs_consent {
                match state.stage(scope, snapshot) {
                    Ok(pending) => found.pending.push(pending),
                    Err(why) => found.refused(false, true, refusal_code(why)),
                }
            } else {
                match cache.add(scope, &snapshot.name, &snapshot.bytes, true) {
                    Ok(file) => found.files.push(attached(file, snapshot.display)),
                    Err(why) => found.refused(true, false, refusal_code(why)),
                }
            }
        }
        self.expire_pending_later(!found.pending.is_empty());
        Ok(())
    }

    fn expire_pending_later(&self, staged: bool) {
        if staged {
            let scopes = self.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(PENDING_TTL).await;
                scopes.lock().expire_pending();
            });
        }
    }

    pub(super) fn add_paste(
        &self,
        scope: &str,
        folder: &Arc<Folder>,
        cache: Option<&Cache>,
        name: Option<String>,
        bytes: Vec<u8>,
        found: &mut Found,
    ) -> Result<(), &'static str> {
        let mut state = self.lock();
        if !state.is_current(scope, folder) {
            return Err(FAILED);
        }
        let supplied = name.filter(|name| base_name(name));
        let content = match prompt_files::inspect(&bytes, false) {
            Ok(content) => content,
            Err(why) => {
                let picture = prompt_files::looks_like_picture(&bytes);
                let reason = if why == Refusal::TooLarge && !picture {
                    OUTSIDE_TEXT_TOO_LARGE
                } else {
                    refusal_code(why)
                };
                found.refused(picture, !picture, reason);
                return Ok(());
            }
        };
        let Some(cache) = cache else {
            found.refused(content.mime.is_some(), content.mime.is_none(), UNREADABLE);
            return Ok(());
        };
        let Some(ext) = content.extension() else {
            // Bytes from the clipboard have no in-folder provenance, even if their name matches
            // a file there. Text always follows the exact same consent path as outside files.
            let name = supplied.unwrap_or_else(|| "file.txt".into());
            state.expire_pending();
            match state.stage(
                scope,
                Snapshot {
                    display: name.clone(),
                    name,
                    bytes,
                    needs_consent: true,
                },
            ) {
                Ok(pending) => {
                    found.pending.push(pending);
                    self.expire_pending_later(true);
                }
                Err(why) => found.refused(false, true, refusal_code(why)),
            }
            return Ok(());
        };
        let binding = state.current.get_mut(scope).ok_or(FAILED)?;
        let result = (|| {
            let generated = supplied.is_none();
            let name = match supplied {
                Some(name) => name,
                None => {
                    let n = binding
                        .clipboard_count
                        .checked_add(1)
                        .ok_or(Refusal::Unreadable)?;
                    if n == 1 {
                        format!("image.{ext}")
                    } else {
                        format!("image-{n}.{ext}")
                    }
                }
            };
            let file = cache.add(scope, &name, &bytes, true)?;
            if generated {
                binding.clipboard_count += 1;
            }
            Ok(attached(file, name))
        })();
        match result {
            Ok(file) => found.files.push(file),
            Err(why) => found.refused(true, false, refusal_code(why)),
        }
        Ok(())
    }

    pub(super) fn confirm(
        &self,
        scope: &str,
        id: &str,
        cache: &Cache,
    ) -> Result<super::Attached, &'static str> {
        let mut state = self.lock();
        let snapshot = state.take_pending(scope, id)?;
        let file = cache
            .add(scope, &snapshot.name, &snapshot.bytes, false)
            .map_err(|why| {
                if why == Refusal::NoRoom {
                    NO_ROOM
                } else {
                    FAILED
                }
            })?;
        Ok(attached(file, snapshot.display))
    }

    pub(super) fn discard(&self, scope: &str, id: &str) -> Result<(), &'static str> {
        self.lock().take_pending(scope, id).map(|_| ())
    }

    pub(super) fn remove(&self, scope: &str, id: &str, cache: &Cache) -> Result<(), &'static str> {
        let state = self.lock();
        // A stopped task's binding is forgotten while its files live until it closes: the cache
        // checks that the id is that task's. A draft still needs its binding.
        if !valid(scope) || (draft(scope) && !state.current.contains_key(scope)) {
            return Err(FAILED);
        }
        cache.remove(scope, id).map_err(|_| FAILED)
    }
}

impl State {
    fn bind(
        &mut self,
        scope: String,
        path: PathBuf,
        identity: Option<DirId>,
        clipboard_count: u32,
    ) -> Arc<Folder> {
        let folder = Arc::new(Folder { path, identity });
        self.current.insert(
            scope,
            Binding {
                folder: folder.clone(),
                touched: Instant::now(),
                clipboard_count,
            },
        );
        folder
    }

    fn forget(&mut self, scope: &str) {
        self.current.remove(scope);
        self.pending.retain(|entry| entry.scope != scope);
    }

    fn is_current(&self, scope: &str, folder: &Arc<Folder>) -> bool {
        self.current
            .get(scope)
            .is_some_and(|binding| Arc::ptr_eq(&binding.folder, folder))
    }

    fn expire_pending(&mut self) {
        let now = Instant::now();
        self.pending.retain(|entry| entry.expires > now);
    }

    fn expire(&mut self, cache: Option<&Cache>) {
        self.expire_pending();
        let expired: Vec<_> = self
            .current
            .iter()
            .filter(|(scope, binding)| draft(scope) && binding.touched.elapsed() >= DRAFT_TTL)
            .map(|(scope, _)| scope.clone())
            .collect();
        for scope in expired {
            self.forget(&scope);
            if let Some(cache) = cache {
                cache.drop_scope(&scope);
            }
        }
    }

    fn stage(&mut self, scope: &str, snapshot: Snapshot) -> Result<super::Attached, Refusal> {
        if self.pending.len() >= PENDING_LIMIT
            || self
                .pending
                .iter()
                .map(|p| p.snapshot.bytes.len())
                .sum::<usize>()
                + snapshot.bytes.len()
                > PENDING_BYTES
        {
            return Err(Refusal::TooLarge);
        }
        let content = prompt_files::inspect(&snapshot.bytes, false)?;
        if content.mime.is_some() {
            return Err(Refusal::Unsupported);
        }
        self.next = self.next.checked_add(1).ok_or(Refusal::Unreadable)?;
        let id = format!("pending-{:016x}", self.next);
        let result = picture(
            id.clone(),
            snapshot.display.clone(),
            snapshot.bytes.len(),
            content.width,
            content.height,
            false,
        );
        self.pending.push_back(Pending {
            id,
            scope: scope.to_owned(),
            snapshot,
            expires: Instant::now() + PENDING_TTL,
        });
        Ok(result)
    }

    fn take_pending(&mut self, scope: &str, id: &str) -> Result<Snapshot, &'static str> {
        if !id.strip_prefix("pending-").is_some_and(|id| hex_id(id, 16)) {
            return Err(FAILED);
        }
        self.expire_pending();
        // Absence is scoped: a handle from another scope is indistinguishable from a missing one.
        let at = self
            .pending
            .iter()
            .position(|entry| entry.scope == scope && entry.id == id)
            .ok_or(PENDING_EXPIRED)?;
        Ok(self.pending.remove(at).ok_or(FAILED)?.snapshot)
    }
}

pub(super) fn draft(scope: &str) -> bool {
    scope
        .strip_prefix("draft:")
        .is_some_and(|id| hex_id(id, 32))
}

pub(super) fn task(id: u64) -> String {
    format!("task:{id:016x}")
}

pub(super) fn valid(scope: &str) -> bool {
    draft(scope) || scope.strip_prefix("task:").is_some_and(|id| hex_id(id, 16))
}

#[cfg(test)]
mod tests;
