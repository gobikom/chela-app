use crate::{
    life::{Life, Refusal, TaskAdmission, VisiblePhase},
    preferences::{self, PreferencesStore, Record},
};
#[cfg(test)]
use chela_bridge::manager_owner::Dispatch;
use chela_bridge::wire::ChelaCheck;
use chela_bridge::{
    admission::{AdmissionError, StartupFailures, TaskId},
    app::{
        AskCommands, Catalog, ChelaVersion, ChildObservation, Config, DEFAULT_SANDBOX, Disposition,
        Language, MAX_RECENT_FOLDERS, Management, ModelId, Preferences, SANDBOX_CHOICE,
        SafetyPreference, SetupCheck, Startup, TaskCommand, TaskDriver, TaskPending, TaskPhase,
        TaskReady, TaskServer, TaskSnapshot, TaskStart, TaskStatus, Teardown, TextSize, Theme,
        WorkFolder,
    },
    bots::{self, Bot},
    manager_owner::{AllowAllFailed, AllowAllFailure, ContinueFailed, ContinueFailure, Revision},
    models::{self, Provider},
};
use std::path::PathBuf;
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex, MutexGuard, PoisonError, TryLockError},
};
use tokio::sync::watch;

/// Why the settings were reset at launch, for the one-time notice (#366).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ResetNotice {
    /// The unreadable file was kept as `preferences.json.bad`; defaults were loaded.
    Reset,
    /// The unreadable file could not be backed up, so nothing is saved this session.
    NotSaved,
}

/// How a Dismiss ended.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Dismiss {
    /// The notice is gone and will not come back.
    Done,
    /// The write failed: the notice stays.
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
    /// The models a new task may choose (plan item 2, D1): the config models, then the added ones
    /// whose provider has a key (#486). Empty: no choice (a legacy `model` that fails the
    /// catalog's id rule). Rebuilt on add/remove and when a key is saved or removed.
    catalog: Catalog,
    picture_models: models::PictureModels,
    /// The `models` of `config.json`, kept so the catalog can be rebuilt (#486).
    extras: Vec<String>,
    /// The models turned on from an AI services card (#486): ids of `models::addable`, in that
    /// list's order, whether or not their provider has a key now. Saved with the record.
    added: Vec<String>,
    /// The remembered choices for new tasks (plan item 3). The model is a member of `catalog` and
    /// never its default (stored as `None`); `sandbox` is `None` where there is no Safety choice.
    /// On a first run only, `language` may be the Setup window's in-memory pick (#430 D), not a
    /// saved value; the first Chat-side write (the Welcome's Get started/Skip) saves it.
    preferences: Preferences,
    /// `None`: the app config folder is unknown, so nothing can be saved and the snapshot shows
    /// no preferences (the UI then never sends the command).
    store: Option<PreferencesStore>,
    /// The stored bot profiles (#356), always valid. Saved with the rest of the record.
    bots: Vec<Bot>,
    setup_check: Option<SetupCheck>,
    /// Whether the configured chela can ask before running commands (macOS, and Windows as
    /// `Some(false)`). `None`: not asked yet, or Linux, where every task already has the channel.
    ask_available: Option<bool>,
    /// The "cannot" above is only the lack of an answer, so chela is to be asked again.
    ask_unanswered: bool,
    /// Something is already asking again ([`Managed::check_ask_until_answered`]).
    ask_retrying: bool,
    /// The latest Allow all starts that failed for a known reason, oldest first (at most 2).
    allow_all_failed: Vec<AllowAllFailed>,
    continue_failed: Vec<ContinueFailed>,
    setup_inputs: Option<SetupInputs>,
    /// The one-time "settings were reset" notice; cleared by Dismiss (#366).
    reset_notice: Option<ResetNotice>,
    /// Opaque token of the preference fields (#369): incremented under `Managed::saving` on every
    /// change of them. A full `preferences` write applies only if its `base` equals it.
    preferences_revision: u64,
    /// The same for the bot list. Independent of the preference fields, so a theme save and a bot
    /// edit never refuse each other.
    bots_revision: u64,
}

impl Session {
    /// The preferences with a remembered model that `candidate` no longer offers dropped to the
    /// default (`model_reset`, the same note as at launch), and whether that happened (#486).
    fn without_unoffered(&self, candidate: &Catalog) -> (Preferences, bool) {
        let mut preferences = self.preferences.clone();
        let dropped = preferences
            .model
            .as_ref()
            .is_some_and(|model| candidate.get(model.as_str()).is_none());
        if dropped {
            preferences.model = None;
            preferences.model_reset = true;
        }
        (preferences, dropped)
    }

    fn record(&self) -> Record {
        self.record_with(&self.preferences)
    }

    /// The record as it would be with `preferences` in place of the session's, so a change can be
    /// written before memory takes it.
    fn record_with(&self, preferences: &Preferences) -> Record {
        Record {
            language: preferences.language,
            sandbox: preferences.sandbox,
            model: preferences.model.as_ref().map(|m| m.as_str().to_owned()),
            theme: preferences.theme,
            text_size: preferences.text_size,
            notifications: preferences.notifications,
            sidebar_collapsed: preferences.sidebar_collapsed,
            ask_commands: preferences.ask_commands,
            recent_folders: self.recent.iter().cloned().collect(),
            bots: self.bots.clone(),
            added_models: self.added.clone(),
        }
    }
}

/// How long the `doctor` run of the launch task, and of a later check, may take.
pub(crate) const LAUNCH_CHECK_WAIT: std::time::Duration = std::time::Duration::from_secs(3);
/// The first and the longest pause before a chela that gave no answer is asked again.
pub(crate) const ASK_RETRY_FIRST: std::time::Duration = std::time::Duration::from_secs(2);
pub(crate) const ASK_RETRY_MAX: std::time::Duration = std::time::Duration::from_secs(60);

/// Logged once when a legacy default turns model choice off. Fixed text: never the id (#21).
const LEGACY_MODEL: &str =
    "chela-app: config.json model is not a catalog id; model choice is off\n";

/// Logged when a task's model left the menu before it started. Fixed text: never the id (#21).
const MODEL_GONE: &str =
    "chela-app: a task's model is no longer offered; starting with the default\n";

/// Logged when the added models would overfill the menu (only a changed config can do that).
/// Fixed text: never an id (#21).
const ADDED_NOT_FITTING: &str =
    "chela-app: added models do not fit the model menu; showing the config models\n";

/// `config.model` first, then `extras`, then the `added` ids whose provider is in `present`
/// (#486). Extras that fail are an error (the settings validation already refused them); without
/// extras a legacy default gives the empty catalog (and no added ids) and `warn` receives the
/// fixed `LEGACY_MODEL` line, so the lost choice is never silent (D2.4).
fn catalog(
    config: &Config,
    extras: &[String],
    added: &[String],
    present: &[Provider],
    mut warn: impl FnMut(&'static str),
) -> chela_bridge::Result<Catalog> {
    let base = match Catalog::new(&config.model, extras) {
        Ok(catalog) => catalog,
        Err(_) if extras.is_empty() => {
            warn(LEGACY_MODEL);
            return Ok(Catalog::default());
        }
        Err(_) => {
            return Err(chela_bridge::error(
                "config.json: models has an invalid id or more than 7 entries",
            )
            .into());
        }
    };
    let offered: Vec<String> = added
        .iter()
        .filter(|id| present.contains(&Provider::for_id(id)))
        .cloned()
        .collect();
    if offered.is_empty() {
        return Ok(base);
    }
    Ok(
        Catalog::with_added(&config.model, extras, &offered).unwrap_or_else(|_| {
            warn(ADDED_NOT_FITTING);
            base
        }),
    )
}

/// The providers whose added models are offered now: those with an add list that have a key, and
/// the subscription services (Claude Code, Grok, ChatGPT), which have none (they use the person's
/// own sign-in, which the page checks before it shows the control; #491). Reads the key file: call
/// it before taking any lock.
fn present_providers(key_present: &dyn Fn(Provider) -> bool) -> Vec<Provider> {
    Provider::ALL
        .into_iter()
        .filter(|provider| {
            models::prefix(*provider).is_some()
                && (matches!(
                    *provider,
                    Provider::ClaudeCode | Provider::Grok | Provider::Chatgpt
                ) || key_present(*provider))
        })
        .collect()
}

/// `next` as `with_added` would size it, over the config models: false only if it is too many.
fn fits(config: &Config, extras: &[String], next: &[String]) -> bool {
    !matches!(
        Catalog::with_added(&config.model, extras, next),
        Err(models::ModelError::TooMany)
    )
}

/// How an add or remove from a card ended (#486).
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ModelSave {
    /// On disk and in memory; the list is the added models now.
    Saved(Vec<String>),
    /// The id is already offered by `config.json` (its default or `models`): an Add is a success
    /// that writes nothing. The list is the added models, unchanged.
    Configured(Vec<String>),
    /// The id is not in the provider's closed list.
    NotOffered,
    /// Adding it would put the menu over its limit. Nothing changed.
    Full,
    /// A legacy default turned model choice off, so there is nothing to add to. Nothing changed.
    Unavailable,
    /// No store, or the write failed. Nothing changed.
    NotSaved,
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
        sidebar_collapsed: record.sidebar_collapsed,
        ask_commands: record.ask_commands,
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
    /// Nothing changed: the defence-in-depth check refused it, there is no store, or the disk
    /// write failed (#395, #392), so memory and revision are what they were.
    Refused,
    /// Nothing changed: the write was built from an older revision (#369).
    Stale,
}

#[derive(Default)]
pub(crate) struct Managed {
    session: Mutex<Option<Session>>,
    pub(crate) attachment_scopes: crate::attach::Scopes,
    /// Installed once before any bridge start, only when the app owns the profile lock.
    prompt_files: std::sync::OnceLock<Arc<chela_bridge::prompt_files::Cache>>,
    /// The one authority for the model catalog (#486): serializes every toggle of an added model and
    /// every rebuild after a key Save or Remove, and each reads key presence INSIDE it. Lock order:
    /// catalog, then saving, then session; never the reverse, and no key file is read once saving or
    /// session is held.
    catalog_lock: Mutex<()>,
    /// Held from taking a record to its rename, so the file always ends with the latest memory.
    /// Taken before (never while holding) the session lock; disk I/O never holds the session lock.
    saving: Mutex<()>,
    /// The Setup window's language choice for this process (#430 D). Never written to disk; it
    /// only seeds a first run. Lock order: read before taking the session lock, never nested.
    setup_language: Mutex<Option<Language>>,
    /// Test-only: signalled when a caller finds the saving lock held (see `lock_saving`).
    #[cfg(test)]
    contended: Mutex<Option<std::sync::mpsc::Sender<()>>>,
}

impl Managed {
    pub(crate) fn install_prompt_files(&self, cache: Arc<chela_bridge::prompt_files::Cache>) {
        let _ = self.prompt_files.set(cache);
    }

    pub(crate) fn prompt_files(&self) -> Option<Arc<chela_bridge::prompt_files::Cache>> {
        self.prompt_files.get().cloned()
    }

    /// Keeps the Setup window's language pick in memory (the latest save wins; `None` clears).
    pub(crate) fn carry_language(&self, language: Option<Language>) {
        *self
            .setup_language
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = language;
    }

    fn setup_language(&self) -> Option<Language> {
        *self
            .setup_language
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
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

    /// Takes the catalog lock (see the field). Test builds signal a caller that has to wait.
    fn lock_catalog(&self) -> MutexGuard<'_, ()> {
        match self.catalog_lock.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(TryLockError::WouldBlock) => {
                #[cfg(test)]
                self.signal_contended();
                self.catalog_lock
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
            }
        }
    }

    /// Takes the saving lock: every change of a revisioned value, its compare and its write happen
    /// under it (#369).
    fn lock_saving(&self) -> MutexGuard<'_, ()> {
        match self.saving.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(TryLockError::WouldBlock) => {
                #[cfg(test)]
                self.signal_contended();
                self.saving.lock().unwrap_or_else(PoisonError::into_inner)
            }
        }
    }

    /// Test-only: tells a test that a caller is about to wait for the saving lock, so the test
    /// can change state under the lock it holds without sleeping.
    #[cfg(test)]
    fn signal_contended(&self) {
        if let Some(signal) = self.contended.lock().unwrap().as_ref() {
            let _ = signal.send(());
        }
    }

    /// [`Self::save`] for a caller that already holds the saving lock.
    fn save_locked(&self) -> bool {
        let Some((store, record)) = self
            .session()
            .as_ref()
            .and_then(|session| Some((session.store.clone()?, session.record())))
        else {
            return false;
        };
        Self::write(&store, &record)
    }

    /// One disk write; a failure is the one fixed log line.
    fn write(store: &PreferencesStore, record: &Record) -> bool {
        match store.save(record) {
            Ok(()) => true,
            Err(error) => {
                crate::stop_log::warning(preferences::save_failed(error).into());
                false
            }
        }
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
        store: Option<PreferencesStore>,
    ) -> chela_bridge::Result<()> {
        self.start_with(config, models, store, &crate::keys::key_present)
    }

    /// [`Self::start`] with the key check given, so a test needs no key file or environment.
    pub(crate) fn start_with(
        &self,
        config: Config,
        models: &[String],
        mut store: Option<PreferencesStore>,
        key_present: &dyn Fn(Provider) -> bool,
    ) -> chela_bridge::Result<()> {
        // Read before the session lock is taken: it may read the key file.
        let present = present_providers(key_present);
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
        let record = match loaded {
            None | Some(Ok(None)) => Record::default(),
            Some(Ok(Some(record))) => record,
            Some(Err(error)) => {
                crate::stop_log::warning(preferences::read_failed(error).into());
                // Keep the old bytes before any save can replace them; no copy, no store (#358).
                let kept = store.as_ref().is_some_and(|s| s.keep_bad().is_ok());
                if kept {
                    crate::stop_log::warning(preferences::PREFERENCES_KEPT.into());
                    reset_notice = Some(ResetNotice::Reset);
                } else {
                    crate::stop_log::warning(preferences::PREFERENCES_NOT_KEPT.into());
                    store = None;
                    reset_notice = Some(ResetNotice::NotSaved);
                }
                Record::default()
            }
        };
        let bots = record.bots.clone();
        let added = record.added_models.clone();
        let catalog = catalog(&config, models, &added, &present, |line| {
            crate::stop_log::warning(line.into())
        })?;
        let (mut preferences, recent, rewrite) = restore(record, &catalog, SANDBOX_CHOICE, launch);
        preferences.first_run = first_run;
        // #430 D: on a first run (no preferences.json) the Setup window's choice seeds the language
        // in memory, so Chat and its Welcome open in it. A saved language always wins: any present
        // file (valid, corrupt or without a language) means no seed. Setup writes nothing; the
        // Welcome's Get started/Skip (or an accepted new folder) saves it like a step-0 pick.
        // Read before the session lock, and not taken: a retried start in this process seeds again.
        if first_run && preferences.language.is_none() {
            preferences.language = self.setup_language();
        }
        let mut session = self.session();
        if session.is_some() {
            return Err(chela_bridge::error("desktop task listener already started").into());
        }
        let ui = config
            .ui_dir
            .clone()
            .ok_or_else(|| chela_bridge::error("desktop UI unavailable"))?;
        let (mut listener, owner) = TaskServer::bind_with_prompt_files(ui, self.prompt_files())?;
        listener.set_relaunch_env(crate::keys::relaunch_env());
        let (terminal_watch, _) = watch::channel(());
        *session = Some(Session {
            listener,
            owner: Arc::new(owner),
            config,
            terminal_watch,
            recent,
            catalog,
            picture_models: models::PictureModels::default(),
            extras: models.to_vec(),
            added,
            preferences,
            store,
            bots,
            setup_check: None,
            ask_available: None,
            ask_unanswered: false,
            ask_retrying: false,
            allow_all_failed: Vec::new(),
            continue_failed: Vec::new(),
            setup_inputs: None,
            reset_notice,
            preferences_revision: 1,
            bots_revision: 1,
        });
        drop(session);
        if rewrite {
            // Best effort: a failure is the one fixed line, and the stale id is dropped in memory.
            self.save();
        }
        Ok(())
    }

    /// The launch task's options (plan D6): the remembered Safety (only where there is a Safety
    /// choice) and model (a catalog member). With nothing remembered this is
    /// `TaskStart::default()`, so the argv is unchanged. The folder stays the configured one.
    #[cfg(test)]
    pub(crate) fn launch_start(&self) -> TaskStart {
        let checked = self.check_chela(LAUNCH_CHECK_WAIT);
        TaskStart {
            checked: None,
            ..self.launch_start_checked(checked)
        }
    }

    /// [`Self::launch_start`] from what [`check_chela`](chela_bridge::app::check_chela) found. It
    /// runs no chela: it is called on the acting thread, under the lifecycle lock. Without an
    /// answer from the chela file as it is now, a saved wish to be asked is unmet.
    pub(crate) fn launch_start_checked(&self, checked: Option<ChelaCheck>) -> TaskStart {
        let current = self.still_current(checked.clone());
        self.note_ask_check(&current);
        // A launch must not fail on the saved switch, so an unmet wish starts without asking
        // flags; the task says so and nothing is sent to it.
        let ask = match current.ask_support() {
            _ if !self.saved_ask() => AskCommands::Off,
            Some(true) => AskCommands::On,
            Some(false) => AskCommands::Unmet,
            // This system has no such switch.
            None => AskCommands::Off,
        };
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
            ask,
            checked,
            bot: false,
            attachment_draft: None,
            continuing: None,
        }
    }

    /// Asks the configured chela what it can do, once, for a start about to be made
    /// ([`TaskStart::checked`]). It runs chela: blocking and bounded by `wait`, never under a lock.
    pub(crate) fn check_chela(&self, wait: std::time::Duration) -> Option<ChelaCheck> {
        let chela = self.session().as_ref().map(|s| s.config.chela.clone())?;
        Some(chela_bridge::app::check_chela(&chela, wait))
    }

    fn saved_ask(&self) -> bool {
        self.session()
            .as_ref()
            .is_some_and(|session| session.preferences.ask_commands == Some(true))
    }

    /// `check` if the configured chela is still the file that gave it, else no answer.
    fn still_current(&self, check: Option<ChelaCheck>) -> ChelaCheck {
        self.chela_path()
            .zip(check)
            .map_or_else(ChelaCheck::default, |(chela, check)| {
                chela_bridge::app::current_check(&chela, check)
            })
    }

    /// Records what a check said about asking. `true`: what the page is told changed.
    fn note_ask_check(&self, check: &ChelaCheck) -> bool {
        let mut session = self.session();
        let Some(session) = session.as_mut() else {
            return false;
        };
        let found = check.ask_support();
        let changed = session.ask_available != found;
        session.ask_available = found;
        session.ask_unanswered = check.ask_unanswered();
        changed
    }

    #[cfg(all(test, target_os = "macos"))]
    pub(crate) fn ask_available(&self) -> Option<bool> {
        self.session().as_ref().and_then(|s| s.ask_available)
    }

    /// Asks the configured chela again (cheap while the same binary said yes) and records the
    /// answer. Blocking, never under the session lock. `true`: it changed, so publish.
    pub(crate) fn refresh_ask_availability(&self, wait: std::time::Duration) -> bool {
        self.check_chela(wait)
            .is_some_and(|check| self.note_ask_check(&self.still_current(Some(check))))
    }

    /// Asks once; while chela gives no answer, asks again after `pause`, twice as long each
    /// time and never more than [`ASK_RETRY_MAX`], until it answers or the app closes. One such
    /// loop at a time: a call made while one runs only asks once.
    pub(crate) async fn check_ask_until_answered<A, P>(
        &self,
        mut ask: impl FnMut() -> A,
        mut pause: impl FnMut(std::time::Duration) -> P,
    ) where
        A: std::future::Future<Output = ()>,
        P: std::future::Future<Output = ()>,
    {
        ask().await;
        {
            let mut session = self.session();
            match session.as_mut() {
                Some(session) if session.ask_unanswered && !session.ask_retrying => {
                    session.ask_retrying = true;
                }
                _ => return,
            }
        }
        let mut wait = ASK_RETRY_FIRST;
        loop {
            pause(wait).await;
            ask().await;
            // Decided and given up under one lock, so no unanswered check is left unattended.
            let mut session = self.session();
            match session.as_mut() {
                Some(session) if session.ask_unanswered => {}
                Some(session) => {
                    session.ask_retrying = false;
                    return;
                }
                None => return,
            }
            drop(session);
            wait = (wait * 2).min(ASK_RETRY_MAX);
        }
    }

    /// Applies a checked `preferences` command (plan AC7): the carrier's checks again (defence in
    /// depth), then the disk, then memory. Memory and the revision take the new values only after
    /// the write succeeded, so no snapshot can carry a value the host did not save, except one
    /// first-run exception: the Setup window's in-memory language (#430 D), which this save writes; a failed
    /// write changes nothing and ends `Refused` (#395). The caller publishes. Logs are fixed text,
    /// never a value. Always writes, even when the values are unchanged: the first-run overlay's
    /// "Get started" / "Skip" send the current values to create the file (plan item 7, D3). Only a
    /// save that was written ends the first run: after a failed write the file is still missing,
    /// so the snapshot still says first run and the next launch asks again (the UI closes its
    /// overlay for the session on its own).
    ///
    /// Applies only if `base` equals the current preferences revision, compared under the saving
    /// lock that every change of the fields takes (#369); otherwise nothing changes (`Stale`).
    #[allow(clippy::too_many_arguments)] // The seven fields of the full preferences command, plus base.
    pub(crate) fn set_preferences(
        &self,
        base: Revision,
        language: Option<Language>,
        sandbox: Option<SafetyPreference>,
        model: Option<&ModelId>,
        theme: Option<Theme>,
        text_size: Option<TextSize>,
        notifications: Option<bool>,
        sidebar_collapsed: Option<bool>,
        ask_commands: Option<bool>,
    ) -> Save {
        // Before the compare, never after it: a write that waited behind another change must see
        // that change's revision.
        let _saving = self.lock_saving();
        let prepared = {
            let mut session = self.session();
            let Some(session) = session.as_mut().filter(|s| s.store.is_some()) else {
                return Save::Refused;
            };
            if base.value() != session.preferences_revision {
                crate::stop_log::warning(preferences::WRITE_STALE.into());
                return Save::Stale;
            }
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
            let next = Preferences {
                language,
                sandbox,
                model,
                theme,
                text_size,
                notifications,
                sidebar_collapsed,
                // Absent keeps the saved value (the page may not offer the switch).
                ask_commands: ask_commands.or(session.preferences.ask_commands),
                model_reset,
                first_run: false,
            };
            (session.store.clone(), session.record_with(&next), next)
        };
        let (Some(store), record, next) = prepared else {
            return Save::Refused;
        };
        // Disk first, outside the session lock. Every change of the record's fields takes the
        // saving lock, so the record cannot go out of date before it is committed below.
        if !Self::write(&store, &record) {
            return Save::Refused;
        }
        if let Some(session) = self.session().as_mut() {
            session.preferences = next;
            session.preferences_revision += 1;
        }
        Save::Written
    }

    /// Replaces the stored bots (#356). Every entry is re-checked (defence in depth after
    /// the carrier): one invalid entry, a repeated id or more than `MAX_BOTS` refuses the whole
    /// list and changes nothing. Preferences are never touched, and `set_preferences` never
    /// touches bots, so a theme flush cannot clobber a bot edit. The log line is fixed text (#21).
    ///
    /// Disk first, then memory: a failed write changes nothing (`Refused`), like `set_preferences`.
    ///
    /// Applies only if `base` equals the current bots revision (#369), compared under the saving
    /// lock; otherwise nothing changes (`Stale`).
    pub(crate) fn set_bots(&self, base: Revision, list: &[Bot]) -> Save {
        let _saving = self.lock_saving();
        let prepared = {
            let session = self.session();
            let Some(session) = session.as_ref().filter(|s| s.store.is_some()) else {
                return Save::Refused;
            };
            if base.value() != session.bots_revision {
                crate::stop_log::warning(preferences::WRITE_STALE.into());
                return Save::Stale;
            }
            if !bots::list_ok(list) {
                crate::stop_log::warning(preferences::BOTS_REFUSED.into());
                return Save::Refused;
            }
            // Preferences and recents as they are now; only the bots differ.
            let mut record = session.record();
            record.bots = list.to_vec();
            (session.store.clone(), record)
        };
        let (Some(store), record) = prepared else {
            return Save::Refused;
        };
        // Disk first, outside the session lock; memory and the revision move only after it worked.
        if !Self::write(&store, &record) {
            return Save::Refused;
        }
        if let Some(session) = self.session().as_mut() {
            session.bots = list.to_vec();
            session.bots_revision += 1;
        }
        Save::Written
    }

    /// `TaskCommand::Bots` on the acting thread: apply, publish what memory now holds, and map the
    /// outcome like [`Self::apply_preferences`] (a failed disk write is `Denied` and changed nothing, #392).
    pub(crate) fn apply_bots(
        &self,
        life: &Life<Startup, TaskDriver, ChildObservation>,
        base: Revision,
        list: &[Bot],
    ) -> Disposition {
        let saved = self.set_bots(base, list);
        if !matches!(saved, Save::Refused | Save::Stale) {
            self.publish(life);
        }
        match saved {
            Save::Written => Disposition::Accepted,
            Save::Refused => Disposition::Denied,
            Save::Stale => Disposition::Stale,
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

    /// The saved Safety is Read only (job lists cannot keep that promise, so none start).
    pub(crate) fn safety_read_only(&self) -> bool {
        self.session()
            .as_ref()
            .is_some_and(|session| session.preferences.sandbox == Some(SafetyPreference::ReadOnly))
    }

    /// Whether this session's catalog offers `model`: `apply` re-checks what the carrier
    /// checked against the snapshot (defence in depth).
    pub(crate) fn offers(&self, model: &ModelId) -> bool {
        self.session()
            .as_ref()
            .is_some_and(|session| session.catalog.get(model.as_str()).is_some())
    }

    /// `start` was validated by the management carrier; the launch `Config` is never changed.
    ///
    /// The model is checked again here, under the session guard that prepares the child (#486):
    /// the menu can change between the `offers` check and this call (a model turned off, a key
    /// removed). A model that is gone REFUSES the start with a fixed reason. It never falls back to
    /// the default: that could start a different service whose key was not staged. The caller
    /// answers `Denied`, as it does when `offers` fails. Tasks already running keep their model.
    pub(crate) fn prepare(&self, start: TaskStart) -> chela_bridge::Result<(Startup, TaskPending)> {
        let session = self.session();
        let session = session
            .as_ref()
            .ok_or_else(|| chela_bridge::error("desktop task listener closed"))?;
        if start
            .model
            .as_ref()
            .is_some_and(|model| session.catalog.get(model.as_str()).is_none())
        {
            crate::stop_log::warning(MODEL_GONE.into());
            return Err(chela_bridge::error("the chosen model is no longer offered").into());
        }
        let files = start.attachment_draft.clone();
        let (startup, pending) = session.listener.prepare(&session.config, start)?;
        if let Some(scope) = files
            && !self.attachment_scopes.matches_started_draft(
                &scope,
                startup.canonical_work_folder(),
                startup.work_folder_identity(),
            )
        {
            startup.request_stop();
            return Err(chela_bridge::error("the attachment draft folder changed").into());
        }
        Ok((startup, pending))
    }

    /// `TaskCommand::Create` on the acting thread, after the model check: the started task, or the
    /// answer to give. `recheck_ask` runs when the start could not be prepared, outside every lock:
    /// a chela replaced while the app is open then shows that it cannot ask, not only a declined
    /// action. It only asks chela and publishes; it never queues another start.
    pub(crate) fn create_task(
        &self,
        life: &Life<Startup, TaskDriver, ChildObservation>,
        request: u64,
        start: &TaskStart,
        recheck_ask: impl FnOnce(),
    ) -> std::result::Result<(TaskId, TaskPending), Disposition> {
        match life.prepare_task(request, || self.prepare(start.clone())) {
            Ok(TaskAdmission::Started(id, pending)) => Ok((id, pending)),
            Ok(TaskAdmission::Duplicate) => Err(Disposition::Duplicate),
            Ok(TaskAdmission::NotVisible)
            | Err(
                AdmissionError::Quitting
                | AdmissionError::AtCapacity
                | AdmissionError::GenerationExhausted,
            ) => Err(Disposition::Denied),
            Err(AdmissionError::Prepare(_)) => {
                crate::stop_log::warning("chela-app: task preparation failed\n".into());
                recheck_ask();
                Err(Disposition::Denied)
            }
        }
    }

    /// [`Self::apply_preferences`] with every field of a queued `preferences` command.
    pub(crate) fn apply_preferences_command(
        &self,
        life: &Life<Startup, TaskDriver, ChildObservation>,
        command: &TaskCommand,
    ) -> Disposition {
        let TaskCommand::Preferences {
            base,
            language,
            sandbox,
            model,
            theme,
            text_size,
            notifications,
            sidebar_collapsed,
            ask_commands,
            ..
        } = command
        else {
            return Disposition::Denied;
        };
        self.apply_preferences(
            life,
            *base,
            *language,
            *sandbox,
            model.as_ref(),
            *theme,
            *text_size,
            *notifications,
            *sidebar_collapsed,
            *ask_commands,
        )
    }

    /// `TaskCommand::Preferences` on the acting thread: apply, publish what memory now holds, and
    /// map the outcome. A failed disk write is `Denied` and changed nothing (#395): memory and the
    /// snapshot keep the saved values, so what the UI shows is what is on disk.
    #[allow(clippy::too_many_arguments)] // The seven fields of the full preferences command, plus base.
    pub(crate) fn apply_preferences(
        &self,
        life: &Life<Startup, TaskDriver, ChildObservation>,
        base: Revision,
        language: Option<Language>,
        sandbox: Option<SafetyPreference>,
        model: Option<&ModelId>,
        theme: Option<Theme>,
        text_size: Option<TextSize>,
        notifications: Option<bool>,
        sidebar_collapsed: Option<bool>,
        ask_commands: Option<bool>,
    ) -> Disposition {
        let saved = self.set_preferences(
            base,
            language,
            sandbox,
            model,
            theme,
            text_size,
            notifications,
            sidebar_collapsed,
            ask_commands,
        );
        if !matches!(saved, Save::Refused | Save::Stale) {
            self.publish(life);
        }
        match saved {
            Save::Written => Disposition::Accepted,
            Save::Refused => Disposition::Denied,
            Save::Stale => Disposition::Stale,
        }
    }

    /// Records the folder of a create whose task became ready and saves it (best effort); the
    /// next `publish` carries it. A write that succeeds also ends the first run (plan item 7, D3):
    /// the file now exists, so the next launch would not be a first run either, and the snapshot
    /// says the same now. A failed write leaves it, since the file is still missing.
    pub(crate) fn note_accepted(&self, folder: &WorkFolder) {
        // Mutation and write under one saving lock, so the file always ends with the latest memory.
        // Recents are in no revision: no full write of them exists.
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
    pub(crate) fn attach(
        &self,
        id: TaskId,
        startup: Startup,
        ready: TaskReady,
    ) -> Result<TaskDriver, Refusal<Startup>> {
        let identity = startup.work_folder_identity();
        let folder = startup
            .canonical_work_folder()
            .map(std::path::Path::to_path_buf);
        let session = self.session();
        let Some(session) = session.as_ref() else {
            return Err(Box::new((startup, "desktop task listener closed".into())));
        };
        let result = session
            .listener
            // Native task sockets are generation-scoped. The standalone Bridge
            // retains its own compatibility /ws listener and stopped replay.
            .attach(id.value(), false, startup, ready)
            .map_err(|refused| Box::new((refused.startup, refused.error.to_string())));
        if result.is_ok()
            && let Some(folder) = folder
        {
            self.attachment_scopes
                .activate(id.value(), folder, identity);
        }
        result
    }

    /// `None` terminates the runtime's scheduling loop. `Some(true)` only hints
    /// that the main thread may have work when its callback runs.
    pub(crate) fn has_queued(&self) -> Option<bool> {
        Some(self.session().as_ref()?.owner.has_queued())
    }

    /// The model the queued intent would start a task with, if it is a task start: its own choice,
    /// else the launch model. Read without claiming, so keys can be fetched off the acting thread
    /// before the claim (which still checks lease and deadline).
    pub(crate) fn queued_start_model(&self) -> Option<String> {
        let session = self.session();
        let session = session.as_ref()?;
        let launch = session.config.model.clone();
        session
            .owner
            .peek_queued(|command| match command {
                TaskCommand::Create { start, .. } => Some(
                    start
                        .model
                        .as_ref()
                        .map_or(launch, |model| model.as_str().to_owned()),
                ),
                _ => None,
            })
            .flatten()
    }

    /// Test-only: holds a reservation across async steps. Production claims through
    /// `run_next`, which never lets a reservation outlive the acting thread's call.
    #[cfg(test)]
    pub(crate) fn take_command(&self) -> Option<Dispatch> {
        self.session().as_ref()?.owner.try_dispatch()
    }

    /// Test-only: the current (preferences, bots) revisions.
    #[cfg(test)]
    pub(crate) fn revisions(&self) -> (Revision, Revision) {
        let session = self.session();
        let session = session.as_ref().expect("a started session");
        (
            Revision::from(session.preferences_revision),
            Revision::from(session.bots_revision),
        )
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
            self.attachment_scopes.forget_task(id.value());
            // Project current state, including a concurrent Close or replacement.
            self.publish(life);
        }
    }

    /// The pending reset notice, if any. Never changes state.
    pub(crate) fn reset_notice(&self) -> Option<ResetNotice> {
        self.session().as_ref().and_then(|s| s.reset_notice)
    }

    /// Ends the notice for good: the current preferences are written to `preferences.json`
    /// (`preferences.json.bad` stays untouched) so the notice does not return at the next launch.
    /// `Failed` when the write did not work or there is nowhere to write: the notice stays.
    pub(crate) fn dismiss_reset_notice(&self) -> Dismiss {
        // Takes the saving lock so a concurrent setter's write cannot interleave with this one.
        // It writes the values already in memory, so it never moves a revision.
        let _saving = self.lock_saving();
        let has_store = {
            let session = self.session();
            let Some(session) = session.as_ref().filter(|s| s.reset_notice.is_some()) else {
                return Dismiss::Done;
            };
            session.store.is_some()
        };
        // No store (`NotSaved`): nothing can be written, so the notice cannot end for good and the
        // banner would return at the next launch. Same answer as a failed write: the notice stays.
        if !has_store || !self.save_locked() {
            return Dismiss::Failed;
        }
        if let Some(session) = self.session().as_mut() {
            session.reset_notice = None;
        }
        Dismiss::Done
    }

    pub(crate) fn set_setup_inputs(&self, inputs: SetupInputs) {
        if let Some(session) = self.session().as_mut() {
            session.setup_inputs = Some(inputs);
        }
    }

    /// The chela executable this launch runs (the Connectors page runs `chela mcp ...` with it).
    pub(crate) fn chela_path(&self) -> Option<PathBuf> {
        self.session().as_ref().map(|s| s.config.chela.clone())
    }

    /// The models turned on from a card, whether or not their provider has a key now (#486).
    /// The model menu can be changed from a card: false when a legacy default turned model choice off.
    pub(crate) fn model_choice_on(&self) -> bool {
        self.session()
            .as_ref()
            .is_some_and(|session| !session.catalog.is_empty())
    }

    pub(crate) fn added_models(&self) -> Vec<String> {
        self.session()
            .as_ref()
            .map(|session| session.added.clone())
            .unwrap_or_default()
    }

    /// The config models (the default and `config.json models`), so a card can leave out the ids
    /// the menu already has (#486).
    pub(crate) fn config_models(&self) -> Vec<String> {
        self.session()
            .as_ref()
            .map(|session| {
                std::iter::once(session.config.model.clone())
                    .chain(session.extras.iter().cloned())
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Turns `id` on or off in the menu (#486). Defence in depth after the carrier: only an id
    /// that passes [`models::addable_id`] for its provider. Disk first, then memory, under the
    /// saving lock, like [`Self::set_bots`]; the catalog is rebuilt, and a remembered model that is no longer offered
    /// falls back to the default with `model_reset`, bumping the preferences revision so an older
    /// write is `Stale`. A repeated toggle is the same write. The caller publishes.
    ///
    /// Lock order: the catalog lock first, and the key file is read inside it but before the saving
    /// and session locks; then saving, then session, which is never held across the write. A key
    /// Save or Remove rebuilds through [`Self::refresh_catalog`] under the same catalog lock, so a
    /// toggle never commits a presence read from before a key change that already rebuilt.
    pub(crate) fn set_added_model(
        &self,
        provider: Provider,
        id: &str,
        on: bool,
        key_present: &dyn Fn(Provider) -> bool,
    ) -> ModelSave {
        if !models::addable_id(provider, id) {
            return ModelSave::NotOffered;
        }
        let _catalog = self.lock_catalog();
        let present = present_providers(key_present);
        let _saving = self.lock_saving();
        let prepared = {
            let session = self.session();
            let Some(session) = session.as_ref().filter(|s| s.store.is_some()) else {
                return ModelSave::NotSaved;
            };
            // A legacy default turned model choice off: there is no menu to add to.
            if session.catalog.is_empty() {
                return ModelSave::Unavailable;
            }
            // An Add of a model the config already offers is a no-op: it stays the config's, and
            // `added_models` never holds a second copy that a later config edit would orphan.
            if on && (session.config.model == id || session.extras.iter().any(|known| known == id))
            {
                return ModelSave::Configured(session.added.clone());
            }
            let mut next = session.added.clone();
            // An id that is already on keeps its place: a repeat Add is a no-op, so it never
            // moves it to the end of the menu.
            if on {
                if !next.iter().any(|known| known == id) {
                    next.push(id.to_owned());
                }
            } else {
                next.retain(|known| known != id);
            }
            // Add order: the menu shows the models in the order they were turned on (#491).
            if on && !fits(&session.config, &session.extras, &next) {
                return ModelSave::Full;
            }
            let Ok(candidate) = catalog(&session.config, &session.extras, &next, &present, drop)
            else {
                return ModelSave::NotSaved;
            };
            let (preferences, dropped) = session.without_unoffered(&candidate);
            let mut record = session.record_with(&preferences);
            record.added_models = next.clone();
            (
                session.store.clone(),
                record,
                next,
                candidate,
                preferences,
                dropped,
            )
        };
        let (Some(store), record, next, candidate, preferences, dropped) = prepared else {
            return ModelSave::NotSaved;
        };
        if !Self::write(&store, &record) {
            return ModelSave::NotSaved;
        }
        if let Some(session) = self.session().as_mut() {
            session.added = next.clone();
            session.catalog = candidate;
            session.preferences = preferences;
            if dropped {
                session.preferences_revision += 1;
            }
        }
        ModelSave::Saved(next)
    }

    /// Rebuilds the menu after a key was saved or removed (#486). A remembered model that is no
    /// longer offered falls back like [`Self::set_added_model`]; that one change is written (a
    /// failed write is one fixed log line, and memory drops the id anyway, as `start` does).
    /// `true`: the menu or the remembered model changed, so the caller publishes.
    ///
    /// Scope (decided, not an oversight): only the catalog rebuild is serialized here. The key-file
    /// write and the child spawn are NOT under the catalog lock. A key removed at the same instant a
    /// queued task is admitted may let that one task start without the key; chela then fails with
    /// the existing sign-in / add-key card. That is honest and corrupts nothing.
    pub(crate) fn refresh_catalog(&self, key_present: &dyn Fn(Provider) -> bool) -> bool {
        let _catalog = self.lock_catalog();
        let present = present_providers(key_present);
        let _saving = self.lock_saving();
        let (candidate, preferences, dropped, write) = {
            let session = self.session();
            let Some(session) = session.as_ref() else {
                return false;
            };
            let Ok(candidate) = catalog(
                &session.config,
                &session.extras,
                &session.added,
                &present,
                drop,
            ) else {
                return false;
            };
            if candidate == session.catalog {
                return false;
            }
            let (preferences, dropped) = session.without_unoffered(&candidate);
            let write = dropped
                .then(|| session.store.clone())
                .flatten()
                .map(|store| (store, session.record_with(&preferences)));
            (candidate, preferences, dropped, write)
        };
        if let Some((store, record)) = write {
            let _ = Self::write(&store, &record);
        }
        if let Some(session) = self.session().as_mut() {
            session.catalog = candidate;
            session.preferences = preferences;
            if dropped {
                session.preferences_revision += 1;
            }
        }
        true
    }

    /// `id` is a model this session offers (the catalog changes only with an added model or a key).
    pub(crate) fn catalog_has(&self, id: &str) -> bool {
        self.session()
            .as_ref()
            .is_some_and(|s| s.catalog.get(id).is_some())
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

    /// Keeps the fixed reason of a failed Allow all or continuing start for the snapshots; `error`
    /// itself goes nowhere. Call before publishing the failure.
    pub(crate) fn note_start_failure(&self, id: TaskId, error: &str) {
        if let Some(reason) = ContinueFailure::of(error)
            && let Some(session) = self.session().as_mut()
        {
            let failed = &mut session.continue_failed;
            if failed.len() == 2 {
                failed.remove(0);
            }
            failed.push(ContinueFailed {
                task: id.value().into(),
                reason,
            });
        }
        let Some(reason) = AllowAllFailure::of(error) else {
            return;
        };
        if let Some(session) = self.session().as_mut() {
            let failed = &mut session.allow_all_failed;
            if failed.len() == 2 {
                failed.remove(0);
            }
            failed.push(AllowAllFailed {
                task: id.value().into(),
                reason,
            });
        }
    }

    /// Offline hints only; the live child determines whether it can take pictures.
    pub(crate) fn picture_model_names(&self) -> Vec<String> {
        self.session()
            .as_ref()
            .map(|session| {
                session
                    .catalog
                    .entries()
                    .map(|(id, _)| id.as_str().to_owned())
                    .collect()
            })
            .unwrap_or_default()
    }

    pub(crate) fn set_picture_models(&self, pictures: models::PictureModels) {
        if let Some(session) = self.session().as_mut() {
            session.picture_models = pictures;
        }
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
                        models: session
                            .catalog
                            .clone()
                            .with_pictures(&session.picture_models),
                        preferences: session.store.as_ref().map(|_| Preferences {
                            sandbox: session.preferences.sandbox.filter(|_| SANDBOX_CHOICE),
                            ..session.preferences.clone()
                        }),
                        preferences_revision: session
                            .store
                            .as_ref()
                            .map(|_| Revision::from(session.preferences_revision)),
                        bots: session.store.as_ref().map(|_| session.bots.clone()),
                        bots_revision: session
                            .store
                            .as_ref()
                            .map(|_| Revision::from(session.bots_revision)),
                        setup_check: session.setup_check,
                        ask_available: session.ask_available,
                        allow_all_failed: session.allow_all_failed.clone(),
                        continue_failed: session.continue_failed.clone(),
                    });
                }
            },
        );
    }

    pub(crate) fn close_listener(&self) {
        self.attachment_scopes.close(self.prompt_files().as_deref());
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

#[cfg(all(test, unix))]
mod launch_check_tests;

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

#[cfg(all(test, unix))]
mod added_model_tests;
