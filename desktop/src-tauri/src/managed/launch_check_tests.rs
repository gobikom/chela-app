//! The `doctor` check of a start (#554): made off the acting thread and outside the lifecycle
//! lock, never a start without asking, and asked again after a failure that passes. The fake
//! chela hangs until a file releases it; the tests wait for events, not for time.
use super::model_tests::{LIMIT, config, life};
use super::*;
use crate::preferences::FILE_NAME;
#[cfg(target_os = "macos")]
use crate::run::with_check;
use crate::run::{check_off_thread, prepare_launch};
#[cfg(target_os = "macos")]
use std::sync::Arc;
use std::{fs, os::unix::fs::PermissionsExt, path::PathBuf, sync::mpsc, time::Duration};
#[cfg(target_os = "macos")]
use tokio::time::timeout;

const MODEL: &str = "agent/claude-sonnet-5";
/// The limit of a check that must end with a hanging chela.
const SHORT: Duration = Duration::from_millis(300);
const UNMET: AskCommands = if cfg!(target_os = "macos") {
    AskCommands::Unmet
} else {
    AskCommands::Off
};

struct Rig {
    dir: tempfile::TempDir,
    exe: PathBuf,
}

impl Rig {
    /// `doctor` prints garbage while `garbage` is there, else hangs until `recovered` is.
    fn new(ask: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("fixture");
        let script = format!(
            r#"#!/bin/sh
cd '{}' || exit 1
if [ "$1" = doctor ]; then
  echo run >> doctor.rec
  [ -f crash ] && kill -9 $$
  if [ -f replace ]; then mv replace "$0"; echo '{{"approval_channel":{{"available":false}}}}'; exit 0; fi
  [ -f garbage ] && {{ echo garbage; exit 0; }}
  while [ ! -f recovered ]; do [ -f doctor.rec ] || exit 1; sleep 0.02; done
  echo '{{"approval_channel":{{"available":true}},"allow_set_model":true}}'
  exit 0
fi
echo start >> started
read -r _init && read -r _probe || exit 1
printf '%s\n' '{{"type":"process_start","seq":0,"version":"1.50.0"}}'
printf '%s\n' '{{"type":"input_ack","input_id":"probe-0","status":"rejected","reason":"no_turn_running"}}'
while read -r _; do :; done
"#,
            dir.path().display()
        );
        fs::write(&exe, script).unwrap();
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
        let rig = Self { dir, exe };
        rig.save_ask(ask);
        rig
    }

    fn save_ask(&self, ask: bool) {
        let prefs = self.dir.path().join("config");
        fs::create_dir_all(&prefs).unwrap();
        let value = serde_json::json!({ "ask_commands": ask });
        fs::write(prefs.join(FILE_NAME), value.to_string()).unwrap();
    }

    fn touch(&self, name: &str) {
        fs::write(self.dir.path().join(name), "").unwrap();
    }

    fn runs(&self) -> usize {
        fs::read_to_string(self.dir.path().join("doctor.rec")).map_or(0, |s| s.lines().count())
    }

    fn config(&self) -> Config {
        config(self.dir.path(), &self.exe, MODEL)
    }

    fn store(&self) -> Option<PreferencesStore> {
        Some(PreferencesStore::in_dir(&self.dir.path().join("config")))
    }

    #[cfg(target_os = "macos")]
    fn start(&self, managed: &Managed) {
        managed.start(self.config(), &[], self.store()).unwrap();
    }

    /// The launch check, as `start_bridge` makes it: the answer arrives on the channel.
    fn check(&self, wait: Duration) -> mpsc::Receiver<ChelaCheck> {
        let (answer, answers) = mpsc::channel();
        check_off_thread(self.exe.clone(), wait, move |checked| {
            answer.send(checked).unwrap();
        });
        answers
    }

    /// Returns once chela is inside `doctor`.
    fn until_asked(&self) {
        while self.runs() == 0 {
            std::thread::yield_now();
        }
    }
}

#[tokio::test(flavor = "current_thread")]
async fn lifecycle_work_goes_on_while_the_launch_check_hangs_and_it_recovers() {
    let rig = Rig::new(false);
    let answers = rig.check(LIMIT * 4);
    rig.until_asked();
    // The acting thread is free and so is the lifecycle lock.
    let life = life();
    assert!(matches!(
        life.prepare_task::<(), ()>(1, || unreachable!("nothing is shown yet")),
        Ok(TaskAdmission::NotVisible)
    ));
    assert!(life.close_task(1).is_none());
    assert!(answers.try_recv().is_err(), "the check was waited for");
    // Turned on while chela is being asked: the switch is read after the check.
    rig.save_ask(true);
    rig.touch("recovered");
    let checked = answers.recv().unwrap();
    let managed = Managed::default();
    let pending = prepare_launch(
        &life,
        &managed,
        rig.config(),
        &[],
        || rig.store(),
        checked.clone(),
    )
    .unwrap();
    assert!(pending.is_some());
    let want = if cfg!(target_os = "macos") {
        AskCommands::On
    } else {
        AskCommands::Off
    };
    assert_eq!(managed.launch_start_checked(Some(checked)).ask, want);
    assert_eq!(rig.runs(), 1, "doctor ran again under the lifecycle lock");
    managed.close_listener();
}

#[tokio::test(flavor = "current_thread")]
async fn a_quit_or_a_close_during_the_check_starts_nothing() {
    for quit in [true, false] {
        let rig = Rig::new(true);
        let answers = rig.check(LIMIT * 4);
        rig.until_asked();
        let life = life();
        if quit {
            let _ = life.quit_with_detached();
        } else {
            let _ = life.setup_closed();
        }
        rig.touch("recovered");
        let checked = answers.recv().unwrap();
        let managed = Managed::default();
        let pending =
            prepare_launch(&life, &managed, rig.config(), &[], || rig.store(), checked).unwrap();
        assert!(pending.is_none(), "quit: {quit}");
        assert!(managed.launch().is_none(), "quit: {quit}");
    }
}

/// A check without an answer, or about a file that has changed since, never starts chela with
/// a wish to be asked counted as met. None of these runs `doctor` again on the way.
#[tokio::test(flavor = "current_thread")]
async fn a_launch_never_counts_on_an_answer_it_does_not_have() {
    let rig = Rig::new(true);
    let timed_out = rig.check(SHORT).recv().unwrap();
    // Replaced after it said yes.
    let replaced = {
        rig.touch("recovered");
        let checked = rig.check(LIMIT * 4).recv().unwrap();
        let next = rig.dir.path().join("next");
        fs::copy(&rig.exe, &next).unwrap();
        fs::rename(&next, &rig.exe).unwrap();
        checked
    };
    for checked in [timed_out, replaced, ChelaCheck::default()] {
        let runs = rig.runs();
        let managed = Managed::default();
        let life = life();
        let pending = prepare_launch(
            &life,
            &managed,
            rig.config(),
            &[],
            || rig.store(),
            checked.clone(),
        )
        .expect("a launch does not fail on the saved switch");
        assert!(pending.is_some());
        assert_eq!(managed.launch_start_checked(Some(checked)).ask, UNMET);
        assert_eq!(rig.runs(), runs);
        managed.close_listener();
    }
}

/// A queued create whose check gave nothing: refused when it must ask, with no `doctor` run on
/// the acting thread.
#[cfg(target_os = "macos")]
#[tokio::test(flavor = "current_thread")]
async fn a_queued_start_without_a_check_is_refused_and_asks_chela_nothing() {
    let rig = Rig::new(false);
    rig.touch("garbage");
    let managed = Managed::default();
    let life = life();
    let checked = rig.check(LIMIT).recv().unwrap();
    let pending = prepare_launch(&life, &managed, rig.config(), &[], || rig.store(), checked)
        .unwrap()
        .unwrap();
    let ready = timeout(LIMIT, pending.ready()).await.unwrap().unwrap();
    let id = life.initial_id().unwrap();
    assert!(matches!(
        life.activate(|startup| managed.attach(id, startup, ready)),
        crate::life::Activated::Published
    ));
    assert!(life.revealed());
    let asking = TaskStart {
        ask: AskCommands::On,
        ..TaskStart::default()
    };
    let (runs, started) = (rig.runs(), rig.dir.path().join("started"));
    let before = fs::read_to_string(&started).unwrap();
    let mut rechecked = false;
    let answer = managed.create_task(&life, 2, &with_check(&asking, None), || rechecked = true);
    assert_eq!(answer.err(), Some(Disposition::Denied));
    assert!(rechecked);
    assert_eq!(rig.runs(), runs);
    assert_eq!(fs::read_to_string(&started).unwrap(), before);
    let _ = life.quit_with_detached();
    managed.close_listener();
}

/// The loop of `schedule_ask_check`, with each pause held until the test lets it go.
#[cfg(target_os = "macos")]
struct Loop {
    pauses: tokio::sync::mpsc::UnboundedReceiver<(Duration, tokio::sync::oneshot::Sender<()>)>,
    done: tokio::task::JoinHandle<()>,
}

#[cfg(target_os = "macos")]
impl Loop {
    fn run(rig: &Rig, managed: &Arc<Managed>) -> Self {
        let (paused, pauses) = tokio::sync::mpsc::unbounded_channel();
        let (managed, dir) = (managed.clone(), rig.dir.path().to_owned());
        let done = tokio::spawn(async move {
            let ask = || {
                let managed = managed.clone();
                // Only a check that is to hang gets the short limit.
                let ends = ["recovered", "crash", "garbage"]
                    .iter()
                    .any(|name| dir.join(name).exists());
                let wait = if ends { LIMIT * 4 } else { SHORT };
                async move {
                    tokio::task::spawn_blocking(move || managed.refresh_ask_availability(wait))
                        .await
                        .unwrap();
                }
            };
            let pause = |wait| {
                let (go, gone) = tokio::sync::oneshot::channel();
                paused.send((wait, go)).unwrap();
                async move {
                    let _ = gone.await;
                }
            };
            managed.check_ask_until_answered(ask, pause).await;
        });
        Self { pauses, done }
    }

    async fn pause(&mut self) -> (Duration, tokio::sync::oneshot::Sender<()>) {
        timeout(LIMIT * 4, self.pauses.recv())
            .await
            .unwrap()
            .expect("the loop ended")
    }

    async fn ended(mut self) {
        timeout(LIMIT * 4, &mut self.done).await.unwrap().unwrap();
        assert!(self.pauses.try_recv().is_err());
    }
}

#[cfg(target_os = "macos")]
#[tokio::test(flavor = "current_thread")]
async fn a_chela_that_hangs_and_then_recovers_is_asked_again_until_it_answers() {
    let rig = Rig::new(true);
    let managed = Arc::new(Managed::default());
    rig.start(&managed);
    let mut checking = Loop::run(&rig, &managed);
    let (first, go) = checking.pause().await;
    // Send is held meanwhile: the page is told chela cannot ask.
    assert_eq!(managed.ask_available(), Some(false));
    // Another call asks once and leaves the pauses to the loop already there.
    Loop::run(&rig, &managed).ended().await;
    go.send(()).unwrap();
    let (second, go) = checking.pause().await;
    assert_eq!((first, second), (ASK_RETRY_FIRST, ASK_RETRY_FIRST * 2));
    rig.touch("recovered");
    go.send(()).unwrap();
    checking.ended().await;
    assert_eq!(managed.ask_available(), Some(true));
    managed.close_listener();
}

#[cfg(target_os = "macos")]
#[tokio::test(flavor = "current_thread")]
async fn the_pauses_grow_to_a_limit_and_end_with_the_app_or_a_new_loop_can_start() {
    let rig = Rig::new(true);
    rig.touch("garbage");
    let managed = Arc::new(Managed::default());
    rig.start(&managed);
    let mut checking = Loop::run(&rig, &managed);
    for seconds in [2, 4, 8, 16, 32, 60, 60] {
        let (wait, go) = checking.pause().await;
        assert_eq!(wait, Duration::from_secs(seconds));
        go.send(()).unwrap();
    }
    // It answers, the loop ends, and a later failure gets a loop of its own.
    let (_, go) = checking.pause().await;
    fs::remove_file(rig.dir.path().join("garbage")).unwrap();
    rig.touch("recovered");
    go.send(()).unwrap();
    checking.ended().await;
    fs::remove_file(rig.dir.path().join("recovered")).unwrap();
    rig.touch("garbage");
    // Another file, so the remembered "yes" is not its answer.
    let next = rig.dir.path().join("next");
    fs::copy(&rig.exe, &next).unwrap();
    fs::rename(&next, &rig.exe).unwrap();
    let mut again = Loop::run(&rig, &managed);
    let (wait, go) = again.pause().await;
    assert_eq!(wait, ASK_RETRY_FIRST);
    managed.close_listener();
    go.send(()).unwrap();
    again.ended().await;
}

#[cfg(target_os = "macos")]
#[tokio::test(flavor = "current_thread")]
async fn a_chela_whose_doctor_crashes_is_asked_again() {
    let rig = Rig::new(true);
    rig.touch("crash");
    let managed = Arc::new(Managed::default());
    rig.start(&managed);
    let mut checking = Loop::run(&rig, &managed);
    let (_, go) = checking.pause().await;
    fs::remove_file(rig.dir.path().join("crash")).unwrap();
    rig.touch("recovered");
    go.send(()).unwrap();
    checking.ended().await;
    assert_eq!(managed.ask_available(), Some(true));
    managed.close_listener();
}

/// The old file's "no" is not the new file's answer.
#[cfg(target_os = "macos")]
#[tokio::test(flavor = "current_thread")]
async fn a_no_from_a_chela_replaced_meanwhile_is_asked_again() {
    let rig = Rig::new(true);
    rig.touch("recovered");
    let managed = Arc::new(Managed::default());
    rig.start(&managed);
    // While it answers "no", the next chela takes its place.
    let next = rig.dir.path().join("replace");
    fs::copy(&rig.exe, &next).unwrap();
    let mut checking = Loop::run(&rig, &managed);
    let (_, go) = checking.pause().await;
    go.send(()).unwrap();
    checking.ended().await;
    assert_eq!(managed.ask_available(), Some(true));
    managed.close_listener();
}
