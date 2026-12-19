use crate::{
    life::{Life, VisiblePhase},
    preferences::{self, PreferencesStore, Record},
};
#[cfg(test)]
use chela_bridge::manager_owner::Dispatch;
use chela_bridge::{
    admission::{StartupFailures, TaskId},
    app::{
        Catalog, ChelaVersion, ChildObservation, Config, DEFAULT_SANDBOX, Disposition, Language,
        MAX_RECENT_FOLDERS, Management, ModelId, Preferences, SANDBOX_CHOICE, SafetyPreference,
        SetupCheck, Startup, TaskCommand, TaskDriver, TaskPending, TaskPhase, TaskReady,
        TaskServer, TaskSnapshot, TaskStart, TaskStatus, Teardown, TextSize, Theme, WorkFolder,
    },
    bots::{self, Bot},
};
use std::path::PathBuf;
use std::{
    collections::VecDeque,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicUsize, Ordering},
    },
};
use tokio::sync::watch;

/// Why the settings were reset at launch, for the one-time notice (#366).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ResetNotice {
    /// A readable last-good copy exists: Restore can bring it back.
    Restorable,
    /// No usable last-good copy.
    NoCopy,
    /// A copy exists, but the recovery marker that protects it could not be written: Restore is not
    /// offered, and the copy stays untouched for the whole session.
    Unprotected,
    /// The unreadable file could not be backed up, so nothing is saved this session.
    NotSaved,
}

/// How a restore ended.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Restore {
    /// In memory and on disk.
    Done,
    /// In memory for this session only: the disk write failed.
    MemoryOnly,
    /// Nothing changed: no restorable copy, or it could not be used.
    Failed,
}

/// What a successful Restore put in memory: the closed preference fields and the bots, exactly as the
/// snapshot will carry them. The page waits for a snapshot equal to it. Never logged (rule #21).
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
pub(crate) struct RestoredView {
    pub preferences: RestoredPreferences,
    pub bots: Vec<Bot>,
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
pub(crate) struct RestoredPreferences {
    pub language: Option<Language>,
    pub sandbox: Option<SafetyPreference>,
    pub model: Option<String>,
    pub theme: Option<Theme>,
    pub text_size: Option<TextSize>,
    pub notifications: Option<bool>,
}

/// How a Dismiss ended.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Dismiss {
    /// The notice is gone and will not come back.
    Done,
    /// The write or the marker removal failed: the notice stays.
    Failed,
}

/// What "Check again" needs from the launch that reached readiness (#366).
#[derive(Clone)]
pub(crate) struct SetupInputs {
    pub cwd: PathBuf,
    pub version: Option<ChelaVersion>,
}

struct Session {
    listener: TaskServer,
    config: Config,
    owner: Arc<Management>,
    terminal_watch: watch::Sender<()>,
    /// Display forms of the folders of accepted creates, most recent first: the launch folder,
    /// then the saved ones (plan item 3, AC9). Saved with the preferences when there is a store.
    recent: VecDeque<String>,
    /// The models a new task may choose (plan item 2, D1). Empty: no choice (a legacy `model`
    /// that fails the catalog's id rule). Fixed for the session.
    catalog: Catalog,
    /// The remembered choices for new tasks (plan item 3). The model is a member of `catalog` and
    /// never its default (stored as `None`); `sandbox` is `None` where there is no Safety choice.
    preferences: Preferences,
    /// `None`: the app config folder is unknown, so nothing can be saved and the snapshot shows
    /// no preferences (the UI then never sends the command).
    store: Option<PreferencesStore>,
    /// The stored bot profiles (#356), always valid. Saved with the rest of the record.
    bots: Vec<Bot>,
    setup_check: Option<SetupCheck>,
    setup_inputs: Option<SetupInputs>,
    /// The one-time "settings were reset" notice; cleared by Dismiss or Restore (#366).
    reset_notice: Option<ResetNotice>,
    /// While set, saves leave `preferences.last-good.json` alone so a Restore can still use it.
    /// Set only when the recovery marker was written durably; cleared only once it was removed.
    last_good_frozen: bool,
    /// The marker could not be written: the copy stays frozen for this whole session, whatever
    /// Dismiss or a save does (the next launch decides again).
    keep_last_good: bool,
    /// Restore or Dismiss succeeded: the next save that lands removes the marker (retried until
    /// it works) and only then lets the last-good copy follow saves again (#366).
    thaw_on_save: bool,
}

impl Session {
    fn record(&self) -> Record {
        Record {
            language: self.preferences.language,
            sandbox: self.preferences.sandbox,
            model: self
                .preferences
                .model
                .as_ref()
                .map(|m| m.as_str().to_owned()),
            theme: self.preferences.theme,
            text_size: self.preferences.text_size,
            notifications: self.preferences.notifications,
            recent_folders: self.recent.iter().cloned().collect(),
            bots: self.bots.clone(),
        }
    }
}

/// Best effort: a failed copy is one fixed line and never fails the caller (#366).
fn mirror_last_good(store: &PreferencesStore, record: &Record) {
    if store.save_last_good(record).is_err() {
        crate::stop_log::warning(preferences::LAST_GOOD_NOT_SAVED.into());
    }
}

/// Logged once when a legacy default turns model choice off. Fixed text: never the id (#21).
const LEGACY_MODEL: &str =
    "chela-app: config.json model is not a catalog id; model choice is off\n";

/// `config.model` first, then `extras`. Extras that fail are an error (the settings validation
/// already refused them); without extras a legacy default gives the empty catalog and `warn`
/// receives the fixed `LEGACY_MODEL` line, so the lost choice is never silent (D2.4).
fn catalog(
    config: &Config,
    extras: &[String],
    warn: impl FnOnce(&'static str),
) -> chela_bridge::Result<Catalog> {
    match Catalog::new(&config.model, extras) {
        Ok(catalog) => Ok(catalog),
        Err(_) if extras.is_empty() => {
            warn(LEGACY_MODEL);
            Ok(Catalog::default())
        }
        Err(_) => Err(chela_bridge::error(
            "config.json: models has an invalid id or more than 7 entries",
        )
        .into()),
    }
}

/// Moves `folder` to the front, deduplicated by display form (the canonical path, home shown as
/// `~`), keeping at most [`MAX_RECENT_FOLDERS`].
fn remember(recent: &mut VecDeque<String>, folder: &str) {
    // A display string the snapshot could not carry is not remembered (the home folder part of
    // the display string is not checked by `resolve`).
    if !crate::preferences::recent_ok(folder) {
        return;
    }
    recent.retain(|known| known != folder);
    recent.push_front(folder.to_owned());
    recent.truncate(MAX_RECENT_FOLDERS);
}

/// A saved model the catalog offers, or why not. Equal to the default is stored as `None`, so a
/// later change of the operator's default still applies (plan D4).
enum Membership {
    Default,
    Chosen(ModelId),
    NotOffered,
}

fn membership(catalog: &Catalog, model: &str) -> Membership {
    match catalog.get(model) {
        None => Membership::NotOffered,
        Some(id) if catalog.default_model() == Some(id) => Membership::Default,
        Some(id) => Membership::Chosen(id.clone()),
    }
}

/// The loaded record as the session's starting values (plan D2/D4, AC6/AC9). `launch` is the
/// launch folder's display form when it passed the folder checks; the saved recents follow it,
/// deduplicated, never probed. A saved model the catalog no longer offers is dropped with
/// `model_reset`, and the returned flag asks for one write so it cannot come back if the model
/// is listed again later. Safety is dropped where the host has no Safety choice.
fn restore(
    record: Record,
    catalog: &Catalog,
    sandbox_choice: bool,
    launch: Option<String>,
) -> (Preferences, VecDeque<String>, bool) {
    let (model, model_reset) = match record.model.as_deref().map(|m| membership(catalog, m)) {
        None | Some(Membership::Default) => (None, false),
        Some(Membership::Chosen(id)) => (Some(id), false),
        Some(Membership::NotOffered) => (None, true),
    };
    let mut recent = VecDeque::new();
    for folder in launch.into_iter().chain(record.recent_folders) {
        if !recent.contains(&folder) {
            recent.push_back(folder);
        }
    }
    recent.truncate(MAX_RECENT_FOLDERS);
    let preferences = Preferences {
        language: record.language,
        sandbox: record.sandbox.filter(|_| sandbox_choice),
        model,
        theme: record.theme,
        text_size: record.text_size,
        notifications: record.notifications,
        model_reset,
        // `start` sets it from the file's absence; a loaded record means the file exists.
        first_run: false,
    };
    (preferences, recent, model_reset)
}

/// How a `preferences` command ended (plan D7/Q6).
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Save {
    /// In memory and on disk.
    Written,
    /// In memory for this session only: the disk write failed.
    MemoryOnly,
    /// Nothing changed: the defence-in-depth check refused it, or there is no store.
    Refused,
}

#[derive(Default)]
pub(crate) struct Managed {
    session: Mutex<Option<Session>>,
    /// Held from changing the saved values in memory to the rename, so the file always ends with
    /// the latest memory and Restore cannot interleave with a setter. Taken before (never while
    /// holding) the session lock; disk I/O never holds the session lock.
    saving: Mutex<()>,
    /// Restores that have started and not ended, and how many have ended. A full preferences or
    /// bots write that arrives while one runs, or that waited behind one, was built from the old
    /// state and must not land on top of the restored one (the page also holds its writes).
    restoring: AtomicUsize,
    restored: AtomicUsize,
    /// Test-only: runs once inside Restore, after the last-good copy was read and before the
    /// session changes, so a test can interleave a setter at that exact point.
    #[cfg(test)]
    restore_pause: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    /// Test-only: runs when a caller found `saving` held and is about to wait for it.
    #[cfg(test)]
    contended: Mutex<Option<Box<dyn Fn() + Send>>>,
}

impl Managed {
    /// Takes `saving`. Under test, says first when it has to wait for another holder.
    fn lock_saving(&self) -> MutexGuard<'_, ()> {
        #[cfg(test)]
        if matches!(
            self.saving.try_lock(),
            Err(std::sync::TryLockError::WouldBlock)
        ) && let Some(hook) = self
            .contended
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
        {
            hook();
        }
        self.saving.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// `Some(seen)`: no Restore is running, and `seen` is how many ended so far. `None`: one runs.
    fn restore_clear(&self) -> Option<usize> {
        let seen = self.restored.load(Ordering::SeqCst);
        (self.restoring.load(Ordering::SeqCst) == 0).then_some(seen)
    }

    /// Under `saving`: whether a Restore ran since [`Self::restore_clear`] said it was clear. Logs the
    /// fixed line when the write must be dropped.
    fn stale_write(&self, seen: Option<usize>) -> bool {
        let stale = seen.is_none_or(|seen| seen != self.restored.load(Ordering::SeqCst));
        if stale {
            crate::stop_log::warning(preferences::WRITE_DURING_RESTORE.into());
        }
        stale
    }

    fn refuse_during_restore(&self) -> Save {
        self.stale_write(None);
        Save::Refused
    }

    fn session(&self) -> MutexGuard<'_, Option<Session>> {
        self.session.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Writes the session's current record, if there is a store. `false`: the write failed (one
    /// fixed log line) or there is no session or store.
    fn save(&self) -> bool {
        let _saving = self.lock_saving();
        self.save_locked()
    }

    /// [`Self::save`] for a caller that already holds `saving`. Every mutation of the session's
    /// saved values happens under that lock too, so memory and disk cannot interleave (#366).
    fn save_locked(&self) -> bool {
        let Some((store, record)) = self
            .session()
            .as_ref()
            .and_then(|session| Some((session.store.clone()?, session.record())))
        else {
            return false;
        };
        match store.save(&record) {
            Ok(()) => {
                if !self.thaw(&store) {
                    mirror_last_good(&store, &record);
                }
                true
            }
            Err(error) => {
                crate::stop_log::warning(preferences::save_failed(error).into());
                false
            }
        }
    }

    /// Ends the recovery once Restore or Dismiss succeeded: removes the marker, and only a removal
    /// that worked unfreezes the last-good copy. A failed removal keeps it frozen and is retried by
    /// the next save. Returns whether the copy is still frozen. Disk I/O without the session lock.
    fn thaw(&self, store: &PreferencesStore) -> bool {
        let due = self
            .session()
            .as_ref()
            .is_some_and(|s| s.last_good_frozen && s.thaw_on_save);
        if due {
            if store.clear_recovery_pending() {
                if let Some(session) = self.session().as_mut() {
                    session.last_good_frozen = false;
                    session.thaw_on_save = false;
                }
            } else {
                crate::stop_log::warning(preferences::RECOVERY_NOT_CLEARED.into());
            }
        }
        self.session().as_ref().is_some_and(|s| s.last_good_frozen)
    }

    /// The listener binds before the application schedules its first child. `models` are the
    /// extra model ids of `config.json` (none from the environment). `store` is the app-owned
    /// `preferences.json`; a missing or unusable file gives the defaults and never fails the start.
    /// An unusable file is first copied to `preferences.json.bad`; if that copy fails the session
    /// has no store, so nothing is written over it (#358).
    pub(crate) fn start(
        &self,
        config: Config,
        models: &[String],
        mut store: Option<PreferencesStore>,
    ) -> chela_bridge::Result<()> {
        let catalog = catalog(&config, models, |line| {
            crate::stop_log::warning(line.into())
        })?;
        // The launch folder seeds the recents only if it passes the same checks as a chosen one.
        // Checked before the session lock is taken: it touches the filesystem.
        let launch = config.cwd.to_str().and_then(|cwd| {
            let folder = chela_bridge::folder::resolve(cwd).ok()?;
            chela_bridge::folder::permit(folder.path(), DEFAULT_SANDBOX).ok()?;
            Some(folder.display().to_owned())
        });
        let loaded = store.as_ref().map(PreferencesStore::load);
        // First run (plan item 7, D3): only a missing file. A present file, even one that is
        // unreadable or corrupt, means this is not a first launch, so the app never nags.
        // An unreadable config folder (a load `Err`) counts as not-first-run too (D3 "never nag").
        let first_run = matches!(loaded, Some(Ok(None)));
        let mut reset_notice = None;
        let mut mirror = None;
        // A marker from an earlier reset: its last-good copy is still the only good record, so a
        // clean launch must neither overwrite it nor hide the notice (#366).
        let pending_copy = loaded.as_ref().is_some_and(|result| result.is_ok())
            && store.as_ref().is_some_and(|s| {
                s.recovery_pending()
                    && (matches!(s.load_last_good(), Ok(Some(_))) || {
                        // Nothing left to protect.
                        s.clear_recovery_pending();
                        false
                    })
            });
        if pending_copy {
            reset_notice = Some(ResetNotice::Restorable);
        }
        let record = match loaded {
            None | Some(Ok(None)) => Record::default(),
            Some(Ok(Some(record))) => {
                if !pending_copy {
                    mirror = Some(record.clone());
                }
                record
            }
            Some(Err(error)) => {
                crate::stop_log::warning(preferences::read_failed(error).into());
                // Keep the old bytes before any save can replace them; no copy, no store (#358).
                let kept = store.as_ref().is_some_and(|s| s.keep_bad().is_ok());
                if kept {
                    crate::stop_log::warning(preferences::PREFERENCES_KEPT.into());
                    // Before the session lock: this reads the disk.
                    let mut restorable = matches!(
                        store.as_ref().map(PreferencesStore::load_last_good),
                        Some(Ok(Some(_)))
                    );
                    let mut unprotected = false;
                    if let Some(s) = store.as_ref() {
                        // Restore is offered only if the marker is durable: it is what keeps a clean
                        // launch or a save from overwriting the copy. No marker, no promise.
                        if restorable && s.set_recovery_pending().is_err() {
                            crate::stop_log::warning(preferences::RECOVERY_NOT_MARKED.into());
                            restorable = false;
                            unprotected = true;
                        }
                        if !restorable {
                            s.clear_recovery_pending();
                        }
                    }
                    reset_notice = Some(if restorable {
                        ResetNotice::Restorable
                    } else if unprotected {
                        ResetNotice::Unprotected
                    } else {
                        ResetNotice::NoCopy
                    });
                } else {
                    crate::stop_log::warning(preferences::PREFERENCES_NOT_KEPT.into());
                    store = None;
                    reset_notice = Some(ResetNotice::NotSaved);
                }
                Record::default()
            }
        };
        let bots = record.bots.clone();
        let (mut preferences, recent, rewrite) = restore(record, &catalog, SANDBOX_CHOICE, launch);
        preferences.first_run = first_run;
        let mirror_store = store.clone();
        let mut session = self.session();
        if session.is_some() {
            return Err(chela_bridge::error("desktop task listener already started").into());
        }
        let ui = config
            .ui_dir
            .clone()
            .ok_or_else(|| chela_bridge::error("desktop UI unavailable"))?;
        let (listener, owner) = TaskServer::bind(ui)?;
        let (terminal_watch, _) = watch::channel(());
        *session = Some(Session {
            listener,
            owner: Arc::new(owner),
            config,
            terminal_watch,
            recent,
            catalog,
            preferences,
            store,
            bots,
            setup_check: None,
            setup_inputs: None,
            last_good_frozen: matches!(
                reset_notice,
                Some(ResetNotice::Restorable | ResetNotice::Unprotected)
            ),
            keep_last_good: reset_notice == Some(ResetNotice::Unprotected),
            thaw_on_save: false,
            reset_notice,
        });
        drop(session);
        if let (Some(record), Some(store)) = (mirror, mirror_store) {
            mirror_last_good(&store, &record);
        }
        if rewrite {
            // Best effort: a failure is the one fixed line, and the stale id is dropped in memory.
            self.save();
        }
        Ok(())
    }

    /// The launch task's options (plan D6): the remembered Safety (only where there is a Safety
    /// choice) and model (a catalog member). With nothing remembered this is
    /// `TaskStart::default()`, so the argv is unchanged. The folder stays the configured one.
    pub(crate) fn launch_start(&self) -> TaskStart {
        let session = self.session();
        let Some(session) = session.as_ref() else {
            return TaskStart::default();
        };
        TaskStart {
            folder: None,
            sandbox: session
                .preferences
                .sandbox
                .filter(|_| SANDBOX_CHOICE)
                .map(Into::into),
            model: session
                .preferences
                .model
                .as_ref()
                .and_then(|model| session.catalog.get(model.as_str()))
                .cloned(),
        }
    }

    /// Applies a checked `preferences` command (plan AC7): the carrier's checks again (defence in
    /// depth), then memory, then the disk. A failed write keeps the new values for this session.
    /// The caller publishes. Logs are fixed text, never a value. Always writes, even when the
    /// values are unchanged: the first-run overlay's "Get started" / "Skip" send the current
    /// values to create the file (plan item 7, D3). Any save that passes the checks ends the first
    /// run for this session, even one whose write fails (memory keeps what the user chose, plan
    /// Q6); the file is still missing then, so the next launch asks again.
    pub(crate) fn set_preferences(
        &self,
        language: Option<Language>,
        sandbox: Option<SafetyPreference>,
        model: Option<&ModelId>,
        theme: Option<Theme>,
        text_size: Option<TextSize>,
        notifications: Option<bool>,
    ) -> Save {
        let seen = self.restore_clear();
        if seen.is_none() {
            return self.refuse_during_restore();
        }
        let _saving = self.lock_saving();
        if self.stale_write(seen) {
            return Save::Refused;
        }
        {
            let mut session = self.session();
            let Some(session) = session.as_mut().filter(|s| s.store.is_some()) else {
                return Save::Refused;
            };
            if sandbox.is_some() && !SANDBOX_CHOICE {
                crate::stop_log::warning("chela-app: preferences Safety not offered\n".into());
                return Save::Refused;
            }
            let model = match model.map(|m| membership(&session.catalog, m.as_str())) {
                None | Some(Membership::Default) => None,
                Some(Membership::Chosen(id)) => Some(id),
                Some(Membership::NotOffered) => {
                    crate::stop_log::warning("chela-app: preferences model not offered\n".into());
                    return Save::Refused;
                }
            };
            // The "saved model is gone" note stays until the user picks a model (plan D4): a save
            // that leaves the model at the default (a language or Safety change) keeps it.
            let model_reset = session.preferences.model_reset
                && model.is_none()
                && session.preferences.model.is_none();
            session.preferences = Preferences {
                language,
                sandbox,
                model,
                theme,
                text_size,
                notifications,
                model_reset,
                first_run: false,
            };
        }
        if self.save_locked() {
            Save::Written
        } else {
            Save::MemoryOnly
        }
    }

    /// Replaces the stored bots (#356) and saves. Every entry is re-checked (defence in depth after
    /// the carrier): one invalid entry, a repeated id or more than `MAX_BOTS` refuses the whole
    /// list and changes nothing. Preferences are never touched, and `set_preferences` never
    /// touches bots, so a theme flush cannot clobber a bot edit. The log line is fixed text (#21).
    pub(crate) fn set_bots(&self, list: &[Bot]) -> Save {
        let seen = self.restore_clear();
        if seen.is_none() {
            return self.refuse_during_restore();
        }
        let _saving = self.lock_saving();
        if self.stale_write(seen) {
            return Save::Refused;
        }
        {
            let mut session = self.session();
            let Some(session) = session.as_mut().filter(|s| s.store.is_some()) else {
                return Save::Refused;
            };
            if !bots::list_ok(list) {
                crate::stop_log::warning(preferences::BOTS_REFUSED.into());
                return Save::Refused;
            }
            session.bots = list.to_vec();
        }
        if self.save_locked() {
            Save::Written
        } else {
            Save::MemoryOnly
        }
    }

    /// `TaskCommand::Bots` on the acting thread: apply, publish what memory now holds, and map the
    /// outcome like [`Self::apply_preferences`] (a failed disk write is `Denied`, memory keeps it).
    pub(crate) fn apply_bots(
        &self,
        life: &Life<Startup, TaskDriver, ChildObservation>,
        list: &[Bot],
    ) -> Disposition {
        let saved = self.set_bots(list);
        if saved != Save::Refused {
            self.publish(life);
        }
        match saved {
            Save::Written => Disposition::Accepted,
            Save::MemoryOnly | Save::Refused => Disposition::Denied,
        }
    }

    pub(crate) fn appearance(&self) -> (Option<Theme>, Option<TextSize>) {
        self.session().as_ref().map_or((None, None), |session| {
            (session.preferences.theme, session.preferences.text_size)
        })
    }

    /// The saved `notifications` preference is on (#277): a missing or unsaved value is off.
    pub(crate) fn notifications_on(&self) -> bool {
        self.session()
            .as_ref()
            .is_some_and(|session| session.preferences.notifications == Some(true))
    }

    /// Whether this session's catalog offers `model`: `apply` re-checks what the carrier
    /// checked against the snapshot (defence in depth).
    pub(crate) fn offers(&self, model: &ModelId) -> bool {
        self.session()
            .as_ref()
            .is_some_and(|session| session.catalog.get(model.as_str()).is_some())
    }

    /// `start` was validated by the management carrier; the launch `Config` is never changed.
    pub(crate) fn prepare(&self, start: TaskStart) -> chela_bridge::Result<(Startup, TaskPending)> {
        let session = self.session();
        let session = session
            .as_ref()
            .ok_or_else(|| chela_bridge::error("desktop task listener closed"))?;
        session.listener.prepare(&session.config, start)
    }

    /// `TaskCommand::Preferences` on the acting thread: apply, publish what memory now holds, and
    /// map the outcome. A failed disk write is `Denied`, but memory and the snapshot keep the new
    /// values, so the UI and the desktop agree for this session (plan Q6).
    #[allow(clippy::too_many_arguments)] // The six fields of the full preferences command, plus life.
    pub(crate) fn apply_preferences(
        &self,
        life: &Life<Startup, TaskDriver, ChildObservation>,
        language: Option<Language>,
        sandbox: Option<SafetyPreference>,
        model: Option<&ModelId>,
        theme: Option<Theme>,
        text_size: Option<TextSize>,
        notifications: Option<bool>,
    ) -> Disposition {
        let saved = self.set_preferences(language, sandbox, model, theme, text_size, notifications);
        if saved != Save::Refused {
            self.publish(life);
        }
        match saved {
            Save::Written => Disposition::Accepted,
            Save::MemoryOnly | Save::Refused => Disposition::Denied,
        }
    }

    /// Records the folder of a create whose task became ready and saves it (best effort); the
    /// next `publish` carries it. A write that succeeds also ends the first run (plan item 7, D3):
    /// the file now exists, so the next launch would not be a first run either, and the snapshot
    /// says the same now. A failed write leaves it, since the file is still missing.
    pub(crate) fn note_accepted(&self, folder: &WorkFolder) {
        let _saving = self.lock_saving();
        let changed = self.session().as_mut().is_some_and(|session| {
            let before = session.recent.clone();
            remember(&mut session.recent, folder.display());
            session.store.is_some() && session.recent != before
        });
        // Best effort on purpose: a recent folder is a convenience, so a failed save is only
        // logged (one fixed line). It stays in memory for this session.
        if changed
            && self.save_locked()
            && let Some(session) = self.session().as_mut()
        {
            session.preferences.first_run = false;
        }
    }

    // The refusal returns the owned launch so admission can still stop it.
    #[allow(clippy::result_large_err)]
    pub(crate) fn attach(
        &self,
        id: TaskId,
        startup: Startup,
        ready: TaskReady,
    ) -> Result<TaskDriver, (Startup, String)> {
        let session = self.session();
        let Some(session) = session.as_ref() else {
            return Err((startup, "desktop task listener closed".into()));
        };
        session
            .listener
            // Native task sockets are generation-scoped. The standalone Bridge
            // retains its own compatibility /ws listener and stopped replay.
            .attach(id.value(), false, startup, ready)
            .map_err(|refused| (refused.startup, refused.error.to_string()))
    }

    /// `None` terminates the runtime's scheduling loop. `Some(true)` only hints
    /// that the main thread may have work when its callback runs.
    pub(crate) fn has_queued(&self) -> Option<bool> {
        Some(self.session().as_ref()?.owner.has_queued())
    }

    /// Test-only: holds a reservation across async steps. Production claims through
    /// `run_next`, which never lets a reservation outlive the acting thread's call.
    #[cfg(test)]
    pub(crate) fn take_command(&self) -> Option<Dispatch> {
        self.session().as_ref()?.owner.try_dispatch()
    }

    /// Claim, apply and complete the next intent on the calling (acting) thread.
    pub(crate) fn run_next(&self, apply: impl FnOnce(&TaskCommand) -> Disposition) -> Option<bool> {
        // The session guard must not be held while `apply` runs: `apply` re-enters
        // `Managed` (prepare, publish), and the mutex is not reentrant.
        let owner = self.session().as_ref()?.owner.clone();
        owner.run_next(apply)
    }

    pub(crate) fn launch(&self) -> Option<(String, u16)> {
        let session = self.session();
        let listener = &session.as_ref()?.listener;
        Some((listener.url().to_owned(), listener.port()))
    }

    pub(crate) async fn observe_terminal(
        &self,
        life: &Life<Startup, TaskDriver, ChildObservation>,
        id: TaskId,
    ) {
        let Some(child) = life.observe_task(id) else {
            return;
        };
        let Some(mut shutdown) = self
            .session()
            .as_ref()
            .map(|session| session.terminal_watch.subscribe())
        else {
            return;
        };
        let end = tokio::select! {
            biased;
            _ = shutdown.changed() => return,
            end = child.terminal() => end,
        };
        if matches!(end, Teardown::Exited(_))
            && let Some(output) = life.observe_running(id, TaskDriver::managed_output)
        {
            tokio::select! {
                biased;
                _ = shutdown.changed() => return,
                () = output.wait_after_natural_exit() => {}
            }
        }
        if life.note_terminal(id, matches!(end, Teardown::Unconfirmed(_))) {
            // Project current state, including a concurrent Close or replacement.
            self.publish(life);
        }
    }

    /// The pending reset notice, if any. Never changes state.
    pub(crate) fn reset_notice(&self) -> Option<ResetNotice> {
        self.session().as_ref().and_then(|s| s.reset_notice)
    }

    /// Ends the notice for good: the current preferences are written to `preferences.json`
    /// (`preferences.json.bad` stays untouched) so the notice does not return at the next launch,
    /// then the recovery marker is removed and the last-good copy follows saves again. `Failed`
    /// when the write or the marker removal did not work: the notice stays with its actions.
    pub(crate) fn dismiss_reset_notice(&self) -> Dismiss {
        let _saving = self.lock_saving();
        let has_store = {
            let mut session = self.session();
            let Some(session) = session.as_mut().filter(|s| s.reset_notice.is_some()) else {
                return Dismiss::Done;
            };
            session.thaw_on_save = session.last_good_frozen && !session.keep_last_good;
            session.store.is_some()
        };
        // No store (`NotSaved`): nothing can be written and nothing is protected.
        let ended = !has_store
            || (self.save_locked()
                && self
                    .session()
                    .as_ref()
                    .is_some_and(|s| s.keep_last_good || !s.last_good_frozen));
        let mut session = self.session();
        let Some(session) = session.as_mut() else {
            return Dismiss::Failed;
        };
        if ended {
            session.reset_notice = None;
            Dismiss::Done
        } else {
            // The person must ask again; a later save must not resolve it behind their back.
            session.thaw_on_save = false;
            Dismiss::Failed
        }
    }

    /// Loads the last-good copy over the defaults, then writes `preferences.json`. Only while the
    /// notice is `Restorable`; an unusable copy turns it into `NoCopy`. The caller publishes.
    #[cfg(test)]
    pub(crate) fn restore_last_good(&self) -> Restore {
        self.restore_with_view().0
    }

    /// [`Self::restore_last_good`] and, when the restored values are in memory, what the snapshot
    /// will carry for them (taken under the same lock, so nothing can change it in between).
    pub(crate) fn restore_with_view(&self) -> (Restore, Option<RestoredView>) {
        struct Running<'a>(&'a Managed);
        impl Drop for Running<'_> {
            fn drop(&mut self) {
                self.0.restored.fetch_add(1, Ordering::SeqCst);
                self.0.restoring.fetch_sub(1, Ordering::SeqCst);
            }
        }
        self.restoring.fetch_add(1, Ordering::SeqCst);
        let _saving = self.lock_saving();
        // Dropped first: the count of ended Restores changes while `saving` is still held.
        let _running = Running(self);
        self.restore_locked()
    }

    fn restore_locked(&self) -> (Restore, Option<RestoredView>) {
        let Some(store) = self
            .session()
            .as_ref()
            .filter(|s| s.reset_notice == Some(ResetNotice::Restorable))
            .and_then(|s| s.store.clone())
        else {
            return (Restore::Failed, None);
        };
        // Disk I/O before the session lock.
        let loaded = store.load_last_good();
        #[cfg(test)]
        if let Some(pause) = self
            .restore_pause
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
        {
            pause();
        }
        let Ok(Some(record)) = loaded else {
            crate::stop_log::warning(preferences::LAST_GOOD_UNUSABLE.into());
            if let Some(session) = self.session().as_mut() {
                session.reset_notice = Some(ResetNotice::NoCopy);
                session.last_good_frozen = false;
                session.thaw_on_save = false;
            }
            // The copy is gone: there is nothing left to protect.
            store.clear_recovery_pending();
            return (Restore::Failed, None);
        };
        let bots = record.bots.clone();
        let view;
        {
            let mut session = self.session();
            let Some(session) = session.as_mut() else {
                return (Restore::Failed, None);
            };
            let (preferences, restored, _) =
                restore(record, &session.catalog, SANDBOX_CHOICE, None);
            let mut recent = std::mem::take(&mut session.recent);
            for folder in restored {
                if !recent.contains(&folder) {
                    recent.push_back(folder);
                }
            }
            recent.truncate(MAX_RECENT_FOLDERS);
            session.recent = recent;
            session.preferences = preferences;
            session.bots = bots;
            view = Some(RestoredView {
                preferences: RestoredPreferences {
                    language: session.preferences.language,
                    sandbox: session.preferences.sandbox,
                    model: session
                        .preferences
                        .model
                        .as_ref()
                        .map(|m| m.as_str().to_owned()),
                    theme: session.preferences.theme,
                    text_size: session.preferences.text_size,
                    notifications: session.preferences.notifications,
                },
                bots: session.bots.clone(),
            });
            session.reset_notice = None;
            // The copy stays protected until the restored record is on disk.
            session.thaw_on_save = true;
        }
        if self.save_locked() {
            crate::stop_log::warning(preferences::PREFERENCES_RESTORED.into());
            (Restore::Done, view)
        } else {
            (Restore::MemoryOnly, view)
        }
    }

    pub(crate) fn set_setup_inputs(&self, inputs: SetupInputs) {
        if let Some(session) = self.session().as_mut() {
            session.setup_inputs = Some(inputs);
        }
    }

    pub(crate) fn setup_inputs(&self) -> Option<SetupInputs> {
        self.session().as_ref().and_then(|s| s.setup_inputs.clone())
    }

    pub(crate) fn set_setup_check(&self, check: SetupCheck) -> bool {
        let mut session = self.session();
        let Some(session) = session.as_mut() else {
            return false;
        };
        session.setup_check = Some(check);
        true
    }

    pub(crate) fn publish(&self, life: &Life<Startup, TaskDriver, ChildObservation>) {
        let _ = life.with_snapshot(
            |id, request, phase| TaskStatus {
                task: id.value().into(),
                request: request.map(Into::into),
                phase: match phase {
                    VisiblePhase::Starting => TaskPhase::Starting,
                    VisiblePhase::Ready => TaskPhase::Ready,
                    VisiblePhase::Stopped => TaskPhase::Stopped,
                    VisiblePhase::Closing => TaskPhase::Closing,
                    VisiblePhase::Unconfirmed => TaskPhase::Unconfirmed,
                    VisiblePhase::Failed => TaskPhase::Failed,
                    VisiblePhase::FailedUnconfirmed => TaskPhase::FailedUnconfirmed,
                },
            },
            |tasks, failed| {
                if let Some(session) = self.session().as_ref() {
                    let _ = session.owner.publish(TaskSnapshot {
                        tasks,
                        failed: match failed {
                            StartupFailures::None => StartupFailures::None,
                            StartupFailures::One(id) => StartupFailures::One(id.value().into()),
                            StartupFailures::Two(ids) => {
                                StartupFailures::Two(ids.map(|id| id.value().into()))
                            }
                        },
                        recent_folders: session.recent.iter().cloned().collect(),
                        sandbox_choice: SANDBOX_CHOICE,
                        models: session.catalog.clone(),
                        preferences: session.store.as_ref().map(|_| Preferences {
                            sandbox: session.preferences.sandbox.filter(|_| SANDBOX_CHOICE),
                            ..session.preferences.clone()
                        }),
                        bots: session.store.as_ref().map(|_| session.bots.clone()),
                        setup_check: session.setup_check,
                    });
                }
            },
        );
    }

    pub(crate) fn close_listener(&self) {
        let session = self.session().take();
        if let Some(session) = session {
            drop(session.terminal_watch);
            session.owner.close();
            session.listener.shutdown_blocking();
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests;

#[cfg(all(test, unix))]
mod model_tests;

#[cfg(test)]
mod recent_tests {
    use super::*;

    #[test]
    fn recents_are_most_recent_first_deduplicated_by_canonical_path_and_bounded() {
        let dirs: Vec<_> = (0..7).map(|_| tempfile::tempdir().unwrap()).collect();
        let folder =
            |i: usize| chela_bridge::folder::resolve(dirs[i].path().to_str().unwrap()).unwrap();
        let mut recent = VecDeque::new();
        for i in 0..3 {
            remember(&mut recent, folder(i).display());
        }
        // The same folder through another spelling moves to the front, once.
        let again =
            chela_bridge::folder::resolve(&format!("{}/.", dirs[0].path().display())).unwrap();
        remember(&mut recent, again.display());
        let shown = |i: usize| folder(i).display().to_owned();
        assert_eq!(Vec::from(recent.clone()), [shown(0), shown(2), shown(1)]);
        for i in 3..7 {
            remember(&mut recent, folder(i).display());
        }
        assert_eq!(recent.len(), MAX_RECENT_FOLDERS);
        assert_eq!(Vec::from(recent), [6, 5, 4, 3, 0].map(shown));
    }

    #[test]
    fn a_display_string_the_snapshot_could_not_carry_is_not_remembered() {
        let mut recent = VecDeque::from(["~/a".to_owned()]);
        for bad in ["~/r\u{202E}tl", "~/z\u{200B}w", "~/n\nx", ""] {
            remember(&mut recent, bad);
        }
        assert_eq!(Vec::from(recent), ["~/a"]);
    }
}

#[cfg(all(test, unix))]
mod preference_tests;
