//! The command against a fake chela (a shell script): no model, no network, no real chela.
use super::drivers::{Drivers, Exit, QUIET_READS};
use super::engine::{self, Status};
use super::quit::{Gate, Step};
use super::service::{Cx, MAX_JOBS};
use super::settings::Settings;
use super::store::{self, Store, TooBig};
use super::{
    Availability, Detail, DriverState, Helper, JobStatus, ListState, Problem, Reply, Request,
    RunProblem, Shortened, StopCause,
};
use crate::keys::KeyProvider;
use crate::notify::Lang;
use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError, mpsc};
use std::time::Duration;

static LOG: Mutex<Vec<String>> = Mutex::new(Vec::new());

pub(super) fn record(line: &str) {
    LOG.lock()
        .unwrap_or_else(PoisonError::into_inner)
        .push(line.to_owned());
}

/// Behaviour is chosen by files beside the script: `version`, `mode`, `report.json`, `show.json`.
/// A run that ends exits as chela does: 1 when its record shows a job that did not finish well,
/// and 1 as well for an error of its own (`fail`), which leaves no record.
const FAKE: &str = r#"#!/bin/sh
dir=$(dirname "$0")
case "$1" in
--version) echo "chela $(cat "$dir/version")" ;;
doctor) cat "$dir/doctor.json"; exit 1 ;;
tasks)
  echo "$*" >> "$dir/tasks"
  # What the report says once a cancel went through.
  if [ "$2" = cancel ] && [ -f "$dir/after_cancel.json" ]; then cp "$dir/after_cancel.json" "$dir/report.json"; fi
  if [ "$2" = show ]; then cat "$dir/show.json"; fi ;;
orchestrate)
  if [ "$2" = --report ]; then
    # Held once, for a test that needs something to happen during a read.
    if [ -p "$dir/gate" ]; then mv "$dir/gate" "$dir/taken"; echo up > "$dir/up"; cat "$dir/taken" > /dev/null; fi
    if [ -f "$dir/report.json" ]; then cat "$dir/report.json"; exit 0; fi
    echo "chela: no such batch $3" >&2
    exit 1
  fi
  env > "$dir/env"
  if [ -f "$dir/fdnum" ]; then
    if [ -e "/dev/fd/$(cat "$dir/fdnum")" ]; then echo open; else echo shut; fi > "$dir/fd"
  fi
  echo "$*" > "$dir/argv"
  pwd -P > "$dir/cwd"
  cp "$3" "$dir/batch"
  case "$(cat "$dir/mode")" in
  done)
    if grep -Eq '"status":"(failed|cancelled|stuck)"' "$dir/report.json" 2>/dev/null; then exit 1; fi
    exit 0 ;;
  late) cat "$dir/go" > /dev/null; echo "chela: another chela orchestrate is driving batch x" >&2; exit 2 ;;
  busy) echo "chela: another chela orchestrate is driving batch x" >&2; exit 2 ;;
  fail) echo "SECRET-STDERR" >&2; exit 1 ;;
  refuses) cat "$dir/refusal" >&2; exit "$(cat "$dir/code")" ;;
  hang)
    # A worker in a process group of its own, holding a pipe open for as long as it lives.
    set -m
    trap 'kill $worker; echo term > "$dir/term"; exit 130' TERM
    (exec 3> "$dir/alive"; exec sleep 600) &
    worker=$!
    wait ;;
  deaf)
    trap '' TERM
    (exec 3> "$dir/alive"; exec sleep 600) &
    wait ;;
  esac ;;
esac
"#;

struct Rig {
    root: tempfile::TempDir,
    drivers: Arc<Drivers>,
    read_only: bool,
    saved_keys: bool,
    preflight: Option<Problem>,
    settings: Settings,
    /// Run inside a start, after its checks and right before the spawn.
    during_preflight: Option<Box<dyn Fn() + Send + Sync>>,
}

impl Drop for Rig {
    fn drop(&mut self) {
        self.drivers.kill_all();
    }
}

impl Rig {
    fn new() -> Self {
        let rig = Self {
            root: tempfile::tempdir().unwrap(),
            drivers: Arc::default(),
            read_only: false,
            saved_keys: true,
            preflight: None,
            settings: Settings::default(),
            during_preflight: None,
        };
        for name in ["fake", "work"] {
            std::fs::create_dir(rig.path(name)).unwrap();
        }
        std::fs::write(rig.exe(), FAKE).unwrap();
        std::fs::set_permissions(rig.exe(), std::fs::Permissions::from_mode(0o700)).unwrap();
        rig.set("version", "1.64.0+adccfc3");
        rig.set("mode", "done");
        rig.set("doctor.json", r#"{"orchestrate_no_commands":true}"#);
        // No worker holds any job. Without the file `tasks show` fails.
        rig.set("show.json", r#"{"task":{}}"#);
        rig
    }

    fn path(&self, name: &str) -> PathBuf {
        std::fs::canonicalize(self.root.path()).unwrap().join(name)
    }

    fn exe(&self) -> PathBuf {
        self.path("fake").join("chela")
    }

    fn set(&self, name: &str, value: &str) {
        std::fs::write(self.path("fake").join(name), value).unwrap();
    }

    fn got(&self, name: &str) -> String {
        std::fs::read_to_string(self.path("fake").join(name)).unwrap_or_default()
    }

    /// `jobs`: (status, attempt, reason) of j1, j2, ...; the task number is 10 + n.
    fn report(&self, jobs: &[(&str, u64, Option<&str>)]) {
        let tasks: Vec<_> = jobs
            .iter()
            .enumerate()
            .map(|(at, (status, attempt, reason))| {
                serde_json::json!({
                    "id": 11 + at, "key": format!("j{}", at + 1), "status": status,
                    "attempt": attempt, "latest_reason": reason,
                    "latest_reported_cost": {"input_tokens": 100, "output_tokens": 5},
                })
            })
            .collect();
        let report = serde_json::json!({
            "totals": {"reported_usd": 0.25, "cost_partial": false}, "tasks": tasks,
        });
        self.set("report.json", &report.to_string());
    }

    /// What `tasks show` says of a job's lease: held by process `pid` until `until_ms` from now.
    fn lease(&self, pid: u32, until_ms: i64) {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        let task = serde_json::json!({"task": {
            "lease_owner": format!("chela-supervisor:some.host:{pid}:s0"),
            "lease_expires_ms": now + until_ms,
        }});
        self.set("show.json", &task.to_string());
    }

    fn summary(&self) -> super::Summary {
        let Reply::Lists { mut lists } = self.call(Request::List) else {
            panic!("no lists");
        };
        lists.remove(0)
    }

    fn fifo(&self, name: &str) -> PathBuf {
        let path = self.path("fake").join(name);
        let _ = std::fs::remove_file(&path);
        let c = std::ffi::CString::new(path.to_str().unwrap()).unwrap();
        // SAFETY: a NUL-terminated path of our own.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        path
    }

    /// Opens a FIFO's write end once the stand-in has it open for reading, as a blocking open would.
    /// A stand-in that never comes fails the test here instead of holding it for ever.
    fn open_gate(&self, name: &str) -> std::fs::File {
        use std::os::unix::fs::OpenOptionsExt;
        let path = self.path("fake").join(name);
        let end = std::time::Instant::now() + std::time::Duration::from_secs(120);
        loop {
            let opened = std::fs::OpenOptions::new()
                .write(true)
                .custom_flags(libc::O_NONBLOCK)
                .open(&path);
            match opened {
                Ok(file) => return file,
                Err(e) if e.raw_os_error() == Some(libc::ENXIO) => {
                    assert!(
                        std::time::Instant::now() < end,
                        "the stand-in never opened {name}"
                    );
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                Err(e) => panic!("{name} could not be opened: {e}"),
            }
        }
    }

    /// A read of `id` during which `meanwhile` happens: held at chela's report until it is done.
    fn read_during(&self, id: &str, meanwhile: impl FnOnce()) {
        self.fifo("gate");
        let up = self.fifo("up");
        std::thread::scope(|scope| {
            scope.spawn(|| self.detail(id));
            std::fs::read(&up).unwrap();
            meanwhile();
            drop(self.open_gate("taken"));
        });
    }

    fn pipe(&self) {
        let path = self.path("fake").join("alive");
        let _ = std::fs::remove_file(&path);
        let name = std::ffi::CString::new(path.to_str().unwrap()).unwrap();
        // SAFETY: a NUL-terminated path of our own.
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
    }

    /// Blocks until the fake's worker is up; the receiver hears when the last holder of the pipe
    /// is gone.
    fn worker(&self) -> mpsc::Receiver<()> {
        let path = self.path("fake").join("alive");
        let (up, is_up) = mpsc::channel();
        let (gone, is_gone) = mpsc::channel();
        std::thread::spawn(move || {
            let mut pipe = std::fs::File::open(path).unwrap();
            up.send(()).unwrap();
            let _ = pipe.read_to_end(&mut Vec::new());
            let _ = gone.send(());
        });
        is_up
            .recv_timeout(Duration::from_secs(60))
            .expect("the worker never started");
        is_gone
    }

    fn call(&self, request: Request) -> Reply {
        let env = |provider: KeyProvider| {
            self.saved_keys
                .then(|| format!("SECRET-KEY-{}", provider.env()))
        };
        let preflight = |_: &Path, _: &Path, _: &str, _: &Option<(&'static str, String)>| {
            if let Some(during) = &self.during_preflight {
                during();
            }
            self.preflight.map_or(Ok(()), Err)
        };
        Cx {
            store: self.store(),
            drivers: &self.drivers,
            exe: Some(self.exe()),
            claude_bin: None,
            home: Some(self.path("home")),
            settings: self.settings.clone(),
            read_only: self.read_only,
            default_model: "gpt-test".to_owned(),
            offered: &|model| model != "gpt-not-offered",
            saved_key: &env,
            preflight: &preflight,
        }
        .handle(request)
    }

    fn store(&self) -> Store {
        Store::new(self.path("store"))
    }

    fn create_with(&self, jobs: &[&str], model: Option<&str>, at_once: u8) -> Reply {
        self.call(Request::Create {
            name: "SECRET-NAME".to_owned(),
            folder: self.path("work").to_str().unwrap().to_owned(),
            model: model.map(str::to_owned),
            helper: Helper::General,
            at_once,
            jobs: jobs.iter().map(|j| (*j).to_owned()).collect(),
            lang: Lang::En,
        })
    }

    fn create(&self, jobs: &[&str]) -> String {
        match self.create_with(jobs, None, 1) {
            Reply::Created { id } => id,
            other => panic!("not created: {:?}", problem(&other)),
        }
    }

    fn detail(&self, id: &str) -> Box<Detail> {
        match self.call(Request::Detail { id: id.to_owned() }) {
            Reply::Detail { list } => list,
            other => panic!("no detail: {:?}", problem(&other)),
        }
    }

    fn statuses(&self, id: &str) -> Vec<JobStatus> {
        self.detail(id).jobs.iter().map(|j| j.status).collect()
    }

    fn stored(&self) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(self.path("store"))
            .map(|d| {
                d.map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }
}

fn remove(id: &str) -> Request {
    Request::Remove {
        id: id.to_owned(),
        anyway: false,
    }
}

fn anyway(id: &str) -> Request {
    Request::Remove {
        id: id.to_owned(),
        anyway: true,
    }
}

fn drop_rest(id: &str) -> Request {
    Request::Drop { id: id.to_owned() }
}

fn problem(reply: &Reply) -> Option<Problem> {
    match reply {
        Reply::Problem { code } => Some(*code),
        _ => None,
    }
}

fn refused(reply: Reply, wanted: Problem) {
    assert!(problem(&reply) == Some(wanted), "wanted {}", json(&wanted));
}

fn json<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_string(value).unwrap()
}

fn mode_of(path: &Path) -> u32 {
    std::fs::metadata(path).unwrap().permissions().mode() & 0o777
}

#[test]
fn a_new_list_is_stored_privately_and_run_with_the_fixed_command() {
    let rig = Rig::new();
    let id = rig.create(&["first job\nmore of it", "second job"]);
    rig.drivers.wait_idle(&id);

    assert!(store::valid_id(&id));
    let batch = rig.path("store").join(format!("{id}.batch.json"));
    assert_eq!(mode_of(&rig.path("store")), 0o700);
    assert_eq!(mode_of(&batch), 0o600);
    assert_eq!(
        mode_of(&rig.path("store").join(format!("{id}.meta.json"))),
        0o600
    );
    assert_eq!(
        rig.got("argv").trim(),
        format!(
            "orchestrate --batch {} --no-commands --max-parallel 1",
            batch.display()
        )
    );
    assert_eq!(rig.got("cwd").trim(), rig.path("work").to_str().unwrap());
    let sent: serde_json::Value = serde_json::from_str(&rig.got("batch")).unwrap();
    assert_eq!(sent["batch_id"], id.as_str());
    assert_eq!(sent["tasks"][1]["key"], "j2");
    let agent = &sent["tasks"][0]["spec"]["agent"];
    assert_eq!(agent["subagent_type"], "general-purpose");
    assert_eq!(agent["description"], "first job");
    assert_eq!(agent["prompt"], "first job\nmore of it");
}

#[test]
fn a_run_gets_the_confinement_switch_and_only_its_models_key() {
    for (model, key) in [
        ("gpt-test", "OPENAI_API_KEY"),
        ("deepseek-test", "DEEPSEEK_API_KEY"),
    ] {
        let rig = Rig::new();
        let Reply::Created { id } = rig.create_with(&["job"], Some(model), 2) else {
            panic!("not created");
        };
        rig.drivers.wait_idle(&id);
        let env = rig.got("env");
        let keys: Vec<&str> = env
            .lines()
            .filter_map(|l| l.split_once('=').map(|(name, _)| name))
            .filter(|name| chela_bridge::wire::LAUNCH_ENV_NAMES.contains(name))
            .collect();
        assert_eq!(keys, [key]);
        assert!(env.lines().any(|l| l == format!("{key}=SECRET-KEY-{key}")));
        assert!(env.lines().any(|l| l == "CHELA_REQUIRE_CONFINEMENT=1"));
        assert!(env.lines().any(|l| l == format!("CHELA_MODEL={model}")));
        assert!(rig.got("argv").contains("--max-parallel 2"));
    }
}

#[test]
fn only_the_models_own_key_name_is_inherited_or_added() {
    let gone: Vec<_> = engine::removed(Some("OPENAI_API_KEY")).collect();
    assert_eq!(
        gone,
        ["ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY", "OPENCODE_API_KEY"]
    );
    assert_eq!(engine::removed(None).count(), 4);

    let mut cmd = engine::command(Path::new("/bin/true"), Path::new("/"));
    engine::key_env(
        &mut cmd,
        Some("OPENAI_API_KEY"),
        Some(("DEEPSEEK_API_KEY", "other".to_owned())),
    );
    assert!(
        cmd.get_envs()
            .all(|(_, value)| value != Some("other".as_ref()))
    );
}

#[test]
fn quitting_kills_every_process_and_leaves_the_job_resumable() {
    let mut rig = Rig::new();
    rig.set("mode", "hang");
    rig.pipe();
    let id = rig.create(&["one", "two"]);
    let gone = rig.worker();
    let leader = libc::pid_t::try_from(rig.drivers.pid(&id).unwrap()).unwrap();
    rig.report(&[("active", 1, None), ("queued", 0, None)]);
    assert!(rig.detail(&id).driver == DriverState::Running);

    rig.drivers.kill_all();

    gone.recv_timeout(Duration::from_secs(30))
        .expect("a worker was left behind");
    // SAFETY: signal 0 only asks whether the process is there.
    assert_eq!(unsafe { libc::kill(leader, 0) }, -1, "not reaped");
    assert_eq!(
        rig.got("term"),
        "",
        "chela was asked to end, which fails the job"
    );
    assert!(rig.store().meta(&id).unwrap().running);
    // No new run once the app is going.
    refused(rig.create_with(&["late"], None, 1), Problem::StartFailed);

    // The next launch.
    rig.drivers = Arc::default();
    let list = rig.detail(&id);
    assert!(list.state == ListState::Stopped);
    assert!(list.stop_cause == Some(StopCause::Closed));
    assert!(list.jobs[0].status == JobStatus::Interrupted);
    assert!(list.jobs[1].status == JobStatus::Queued);

    let batch = rig.got("batch");
    rig.set("argv", "");
    rig.pipe();
    let reply = rig.call(Request::Continue {
        id: id.clone(),
        lang: Lang::En,
    });
    assert!(matches!(reply, Reply::Ok));
    let _gone = rig.worker();
    assert_eq!(rig.got("batch"), batch, "Continue reruns the same bytes");
    assert_eq!(
        rig.got("argv").trim(),
        format!(
            "orchestrate --batch {} --no-commands --max-parallel 1",
            rig.path("store").join(format!("{id}.batch.json")).display()
        ),
        "a continued list is denied commands too"
    );
    assert!(rig.statuses(&id)[0] == JobStatus::Restarting);
    rig.report(&[("active", 2, None), ("queued", 0, None)]);
    assert!(rig.statuses(&id)[0] == JobStatus::Active);
}

#[test]
fn stop_asks_chela_to_end_and_says_the_person_stopped_it() {
    let rig = Rig::new();
    rig.set("mode", "hang");
    rig.pipe();
    let id = rig.create(&["one", "two"]);
    let gone = rig.worker();
    refused(rig.call(remove(&id)), Problem::Running);
    refused(
        rig.call(Request::Continue {
            id: id.clone(),
            lang: Lang::En,
        }),
        Problem::Running,
    );
    rig.report(&[("failed", 1, Some("stopped")), ("queued", 0, None)]);

    assert!(matches!(
        rig.call(Request::Stop { id: id.clone() }),
        Reply::Ok
    ));
    rig.drivers.wait_idle(&id);
    gone.recv_timeout(Duration::from_secs(30)).unwrap();

    assert_eq!(rig.got("term").trim(), "term");
    let list = rig.detail(&id);
    assert!(list.state == ListState::Stopped);
    assert!(list.stop_cause == Some(StopCause::Stopped));
    assert!(list.run_problem.is_none());
    assert_eq!(list.jobs[0].reason, Some("stopped"));
}

#[test]
fn a_chela_that_ignores_stop_is_killed() {
    let rig = Rig::new();
    rig.set("mode", "deaf");
    rig.pipe();
    let id = rig.create(&["one"]);
    let gone = rig.worker();
    assert!(rig.drivers.stop(&id, Duration::from_millis(50)));
    rig.drivers.wait_idle(&id);
    gone.recv_timeout(Duration::from_secs(30))
        .expect("a worker was left behind");
}

#[test]
fn a_run_that_did_nothing_says_why() {
    for (mode, wanted, cause) in [
        // Another chela still drives it: the earlier run's end is still not known.
        ("busy", RunProblem::BusyElsewhere, StopCause::Closed),
        ("fail", RunProblem::CouldNotRun, StopCause::Ended),
    ] {
        let rig = Rig::new();
        rig.set("mode", mode);
        let id = rig.create(&["one"]);
        rig.drivers.wait_idle(&id);
        let list = rig.detail(&id);
        assert!(list.run_problem == Some(wanted));
        assert!(list.stop_cause == Some(cause));
        assert!(list.driver == DriverState::None);
    }
}

#[test]
fn a_list_that_ran_to_its_end_with_jobs_not_done_did_run() {
    for (second, failed, cancelled) in [("failed", 1, 0), ("cancelled", 0, 1), ("stuck", 1, 0)] {
        let rig = Rig::new();
        rig.report(&[("done", 1, None), (second, 1, None)]);
        // chela exits 1 here.
        let id = rig.create(&["a", "b"]);
        rig.drivers.wait_idle(&id);
        assert!(rig.drivers.view(&id).exit == Some(Exit::Ran), "{second}");
        assert!(!rig.store().meta(&id).unwrap().running, "{second}");
        let list = rig.detail(&id);
        assert!(list.state == ListState::Finished, "{second}");
        assert!(list.run_problem.is_none(), "{second}");
        assert!(list.stop_cause.is_none(), "{second}");
        let summary = rig.summary();
        assert_eq!(
            (summary.done, summary.failed, summary.cancelled),
            (1, failed, cancelled)
        );
    }
}

#[test]
fn a_run_that_cannot_start_leaves_jobs_and_says_so() {
    // No record at all, and a record with jobs still to do.
    for report in [None, Some([("queued", 0, None), ("queued", 0, None)])] {
        let rig = Rig::new();
        rig.set("mode", "fail");
        if let Some(jobs) = report {
            rig.report(&jobs);
        }
        let id = rig.create(&["a", "b"]);
        rig.drivers.wait_idle(&id);
        assert!(rig.drivers.view(&id).exit == Some(Exit::Failed));
        assert!(!rig.store().meta(&id).unwrap().running);
        let list = rig.detail(&id);
        assert!(list.state == ListState::Stopped);
        assert!(list.run_problem == Some(RunProblem::CouldNotRun));
    }
}

#[test]
fn a_list_read_as_done_after_its_run_ended_did_run() {
    // The record could not be read when the run ended, and can be now.
    let rig = Rig::new();
    rig.set("mode", "fail");
    let id = rig.create(&["a", "b"]);
    rig.drivers.wait_idle(&id);
    assert!(rig.drivers.view(&id).exit == Some(Exit::Failed));
    rig.report(&[("done", 1, None), ("failed", 1, None)]);
    let list = rig.detail(&id);
    assert!(list.state == ListState::Finished);
    assert!(list.run_problem.is_none());
}

/// A process id that nothing has any more.
fn gone_pid() -> u32 {
    let mut child = std::process::Command::new("/usr/bin/true").spawn().unwrap();
    child.wait().unwrap();
    child.id()
}

#[test]
fn a_job_a_worker_from_before_still_holds_is_not_interrupted() {
    let mut rig = Rig::new();
    let id = cut_off(&mut rig);
    rig.report(&[("active", 1, None), ("queued", 0, None)]);

    // The lease runs and its process is there.
    rig.lease(std::process::id(), 30_000);
    let list = rig.detail(&id);
    assert!(list.state == ListState::Elsewhere);
    assert!(list.stop_cause.is_none());
    assert!(list.jobs[0].status == JobStatus::Active);
    assert!(rig.summary().state == ListState::Elsewhere);

    // The worker is gone and its lease has not run out yet: a first read offers Continue at
    // once. So it does when the lease has run out, whatever has the process id now.
    for (pid, until) in [(gone_pid(), 30_000), (std::process::id(), -1)] {
        rig.drivers = Arc::default();
        rig.lease(pid, until);
        let list = rig.detail(&id);
        assert!(list.state == ListState::Stopped, "{until}");
        assert!(list.stop_cause == Some(StopCause::Closed), "{until}");
        assert!(list.jobs[0].status == JobStatus::Interrupted, "{until}");
        assert!(rig.summary().state == ListState::Stopped, "{until}");
    }
}

/// A list left by a crash, its first job seen held by the process `pid`.
fn seen_elsewhere(rig: &mut Rig, pid: u32) -> String {
    let id = cut_off(rig);
    rig.report(&[("active", 1, None), ("queued", 0, None)]);
    rig.lease(pid, 30_000);
    assert!(rig.detail(&id).state == ListState::Elsewhere);
    id
}

#[test]
fn a_gap_between_jobs_is_not_the_end_of_the_run() {
    let mut rig = Rig::new();
    // The lease's process is alive all along: here the test itself.
    let id = seen_elsewhere(&mut rig, std::process::id());
    rig.report(&[("done", 1, None), ("queued", 0, None)]);
    for _ in 0..QUIET_READS * 3 {
        let list = rig.detail(&id);
        assert!(list.state == ListState::Elsewhere && list.checking);
    }
    rig.report(&[("done", 1, None), ("active", 1, None)]);
    let list = rig.detail(&id);
    assert!(list.state == ListState::Elsewhere);
    assert!(list.jobs[1].status == JobStatus::Active);
}

#[test]
fn a_dead_run_is_continued_after_several_quiet_reads() {
    let mut rig = Rig::new();
    let mut worker = std::process::Command::new("/bin/sleep")
        .arg("600")
        .spawn()
        .unwrap();
    let id = seen_elsewhere(&mut rig, worker.id());
    // It dies with the job's lease still running.
    worker.kill().unwrap();
    worker.wait().unwrap();
    for read in 1..QUIET_READS {
        // The overview's reads count as well.
        let state = if read == 2 {
            rig.summary().state
        } else {
            rig.detail(&id).state
        };
        assert!(state == ListState::Elsewhere, "{read}");
    }
    let list = rig.detail(&id);
    assert!(list.state == ListState::Stopped && !list.checking);
    assert!(list.stop_cause == Some(StopCause::Closed));
    assert!(list.jobs[0].status == JobStatus::Interrupted);
}

#[test]
fn a_call_that_fails_is_never_read_as_gone() {
    let mut rig = Rig::new();
    let id = seen_elsewhere(&mut rig, std::process::id());
    for broken in ["show.json", "report.json"] {
        std::fs::remove_file(rig.path("fake").join(broken)).unwrap();
        if broken == "report.json" {
            rig.set(broken, "not a report");
        }
        for _ in 0..QUIET_READS * 3 {
            assert!(rig.detail(&id).state == ListState::Elsewhere, "{broken}");
            assert!(rig.summary().state == ListState::Elsewhere, "{broken}");
        }
    }
    // A first read that cannot ask says neither, and looks again.
    rig.drivers = Arc::default();
    rig.report(&[("active", 1, None), ("queued", 0, None)]);
    let list = rig.detail(&id);
    assert!(list.state == ListState::Unknown && list.checking);
    assert!(list.jobs[0].status == JobStatus::Unknown);
}

#[test]
fn a_first_read_in_a_gap_reads_a_few_more_times_and_corrects_itself() {
    let mut rig = Rig::new();
    let id = cut_off(&mut rig);
    rig.report(&[("done", 1, None), ("queued", 0, None)]);
    let list = rig.detail(&id);
    assert!(list.state == ListState::Stopped && list.checking);
    rig.report(&[("done", 1, None), ("active", 1, None)]);
    rig.lease(std::process::id(), 30_000);
    assert!(rig.detail(&id).state == ListState::Elsewhere);

    // Nothing there: the reading stops.
    rig.drivers = Arc::default();
    rig.report(&[("done", 1, None), ("queued", 0, None)]);
    for read in 1..=QUIET_READS {
        assert_eq!(rig.summary().checking, read < QUIET_READS, "{read}");
    }
}

#[test]
fn what_busy_said_is_dropped_once_the_other_chela_is_seen_or_done() {
    let rig = Rig::new();
    rig.set("mode", "busy");
    let id = rig.create(&["a", "b"]);
    rig.drivers.wait_idle(&id);
    // Between two of the other chela's jobs: nothing shows it at work.
    rig.report(&[("done", 1, None), ("queued", 0, None)]);
    assert!(rig.detail(&id).run_problem == Some(RunProblem::BusyElsewhere));
    rig.report(&[("done", 1, None), ("active", 1, None)]);
    rig.lease(std::process::id(), 30_000);
    let list = rig.detail(&id);
    assert!(list.state == ListState::Elsewhere);
    assert!(list.run_problem.is_none());
}

#[test]
fn a_read_does_not_erase_a_busy_it_did_not_see() {
    // The read starts while the new run is there, or while an older busy is all it knows.
    for older in [false, true] {
        let rig = Rig::new();
        rig.report(&[("waiting", 1, None)]);
        rig.set("mode", if older { "busy" } else { "late" });
        rig.fifo("go");
        let id = rig.create(&["a"]);
        let finish = || {
            drop(rig.open_gate("go"));
            rig.drivers.wait_idle(&id);
        };
        if older {
            rig.drivers.wait_idle(&id);
            rig.read_during(&id, || {
                rig.set("mode", "late");
                let again = Request::Continue {
                    id: id.clone(),
                    lang: Lang::En,
                };
                assert!(matches!(rig.call(again), Reply::Ok));
                finish();
            });
        } else {
            rig.read_during(&id, finish);
        }
        assert!(rig.drivers.view(&id).exit == Some(Exit::Busy), "{older}");
    }
}

#[test]
fn a_long_gap_ends_even_while_the_process_is_there() {
    let mut rig = Rig::new();
    // The test's own process stands for one that took over the number.
    let id = seen_elsewhere(&mut rig, std::process::id());
    rig.report(&[("done", 1, None), ("queued", 0, None)]);
    for read in 1..60 {
        assert!(rig.detail(&id).state == ListState::Elsewhere, "{read}");
    }
    let list = rig.detail(&id);
    assert!(list.state == ListState::Stopped && !list.checking);
}

#[test]
fn reads_that_cannot_ask_do_not_go_on_for_ever() {
    // What fails (chela's report, or only `tasks show`), and whether the seen process is there.
    for (folder_gone, there) in [(true, false), (false, false), (false, true)] {
        let mut rig = Rig::new();
        let mut worker = std::process::Command::new("/bin/sleep")
            .arg("600")
            .spawn()
            .unwrap();
        let id = seen_elsewhere(&mut rig, worker.id());
        if !there {
            worker.kill().unwrap();
            worker.wait().unwrap();
        }
        if folder_gone {
            std::fs::remove_dir_all(rig.path("work")).unwrap();
        } else {
            std::fs::remove_file(rig.path("fake").join("show.json")).unwrap();
        }
        for read in 1..60 {
            let list = rig.detail(&id);
            assert!(
                list.state == ListState::Elsewhere && list.checking,
                "{read}"
            );
        }
        let list = rig.detail(&id);
        assert!(!list.checking, "{folder_gone} {there}");
        match (folder_gone, there) {
            (true, _) => assert!(list.state == ListState::Unknown),
            (false, false) => {
                assert!(list.state == ListState::Stopped);
                assert!(list.stop_cause == Some(StopCause::Closed));
            }
            (false, true) => assert!(list.state == ListState::Elsewhere),
        }
        worker.kill().unwrap();
        worker.wait().unwrap();
    }
}

#[test]
fn what_busy_said_expires_when_no_worker_is_seen() {
    let rig = Rig::new();
    rig.set("mode", "busy");
    let id = rig.create(&["a", "b"]);
    rig.drivers.wait_idle(&id);
    rig.report(&[("done", 1, None), ("queued", 0, None)]);
    for read in 1..QUIET_READS {
        let list = rig.detail(&id);
        assert!(
            list.run_problem == Some(RunProblem::BusyElsewhere),
            "{read}"
        );
    }
    let list = rig.detail(&id);
    assert!(list.run_problem.is_none() && !list.checking);
    assert!(list.state == ListState::Stopped);
}

#[test]
fn what_busy_said_goes_at_once_when_nothing_is_left_to_run() {
    for (second, state) in [
        ("waiting", ListState::Waiting),
        ("done", ListState::Finished),
    ] {
        let rig = Rig::new();
        rig.set("mode", "busy");
        let id = rig.create(&["a", "b"]);
        rig.drivers.wait_idle(&id);
        rig.report(&[("done", 1, None), (second, 1, None)]);
        let list = rig.detail(&id);
        assert!(list.state == state, "{second}");
        assert!(list.run_problem.is_none() && !list.checking, "{second}");
    }
}

#[test]
fn a_run_that_ends_with_an_unreadable_record_is_not_said_to_have_failed() {
    let rig = Rig::new();
    rig.set("mode", "fail");
    rig.set("report.json", "not a report");
    let id = rig.create(&["a"]);
    rig.drivers.wait_idle(&id);
    let list = rig.detail(&id);
    assert!(list.state == ListState::Unknown);
    assert!(list.run_problem.is_none());
    // Read again once it can be: the jobs are still to do, so it did not run.
    rig.report(&[("queued", 0, None)]);
    assert!(rig.detail(&id).run_problem == Some(RunProblem::CouldNotRun));
}

#[test]
fn a_price_after_a_retry_is_only_part_of_it() {
    let rig = Rig::new();
    let id = rig.create(&["a"]);
    rig.drivers.wait_idle(&id);
    for (attempt, partial) in [(1, false), (2, true)] {
        rig.report(&[("done", attempt, None)]);
        rig.store().update(&id, |m| m.ended = None).unwrap();
        assert_eq!(rig.detail(&id).usd_partial, partial, "{attempt}");
    }
}

#[test]
fn a_job_cut_short_is_told_from_one_that_only_failed() {
    let rig = Rig::new();
    let id = rig.create(&["a", "b"]);
    rig.drivers.wait_idle(&id);
    for (jobs, cut) in [
        (
            [("done", 1, None), ("failed", 1, Some("provider_auth"))],
            false,
        ),
        ([("done", 1, None), ("cancelled", 0, None)], false),
        ([("done", 1, None), ("cancelled", 1, None)], true),
        ([("done", 1, None), ("failed", 1, Some("stopped"))], true),
        (
            [("done", 1, None), ("failed", 1, Some("credits_exhausted"))],
            true,
        ),
        ([("done", 1, None), ("failed", 1, Some("boom"))], true),
        ([("done", 1, None), ("stuck", 1, None)], true),
        ([("done", 1, None), ("failed", 0, Some("boom"))], false),
        // An earlier attempt may have worked, whatever stopped the last one.
        (
            [("done", 1, None), ("failed", 2, Some("provider_auth"))],
            true,
        ),
    ] {
        rig.report(&jobs);
        rig.store().update(&id, |m| m.ended = None).unwrap();
        assert_eq!(rig.detail(&id).cut_short, cut, "{jobs:?}");
    }
}

#[test]
fn an_answer_chela_cut_is_marked() {
    let rig = Rig::new();
    let id = rig.create(&["a"]);
    rig.drivers.wait_idle(&id);
    rig.report(&[("done", 1, None)]);
    let cut = "ก".repeat(500);
    let whole = "ก".repeat(501);
    let short = "ก".repeat(20);
    for (summary, artifacts, truncated, wanted) in [
        (&cut, vec![&whole], true, Some(Shortened::Kept)),
        (&cut, vec![], true, Some(Shortened::Lost)),
        // Cut for something other than its text.
        (&short, vec![&short], true, None),
        (&cut, vec![&cut], false, None),
    ] {
        let result = serde_json::json!({
            "summary": summary, "artifacts": artifacts, "truncated": truncated,
        });
        let task = serde_json::json!({"task": {"result_json": result.to_string()}});
        rig.set("show.json", &task.to_string());
        let Reply::Answer { text, shortened } = rig.call(Request::Answer {
            id: id.clone(),
            job: 1,
        }) else {
            panic!("no answer");
        };
        assert_eq!(&text, summary);
        assert!(shortened == wanted, "{truncated} {}", artifacts.len());
    }
}

#[test]
fn a_finished_list_maps_the_report_and_is_listed_without_asking_again() {
    let rig = Rig::new();
    let id = rig.create(&["a", "b", "c"]);
    rig.drivers.wait_idle(&id);
    rig.report(&[
        ("done", 1, Some("approval: old")),
        ("failed", 1, Some("provider_auth: SECRET-DETAIL")),
        ("cancelled", 1, Some("never heard of it")),
    ]);
    let list = rig.detail(&id);
    assert!(list.state == ListState::Finished);
    assert_eq!(list.tokens, 315);
    assert_eq!(list.usd, Some(0.25));
    let reasons: Vec<_> = list.jobs.iter().map(|j| j.reason).collect();
    assert_eq!(reasons, [None, Some("provider_auth"), None]);
    assert!(!json(&Reply::Detail { list }).contains("SECRET-DETAIL"));

    std::fs::remove_file(rig.path("fake").join("report.json")).unwrap();
    let Reply::Lists { lists } = rig.call(Request::List) else {
        panic!("no lists");
    };
    assert_eq!((lists[0].total, lists[0].done, lists[0].failed), (3, 1, 1));
    assert!(lists[0].state == ListState::Finished);
}

#[test]
fn cancel_deny_and_answer_name_chelas_task() {
    let rig = Rig::new();
    let id = rig.create(&["a", "b", "c"]);
    rig.drivers.wait_idle(&id);
    rig.report(&[("active", 1, None), ("waiting", 1, None), ("done", 1, None)]);
    let list = rig.detail(&id);
    assert!(list.state == ListState::Waiting);
    assert!(list.jobs[1].status == JobStatus::Waiting);
    rig.set(
        "show.json",
        &serde_json::json!({"task": {"result_json": "{\"summary\":\"all good\"}"}}).to_string(),
    );
    let on = |job| (id.clone(), job);
    let (id_, job) = on(1);
    assert!(matches!(
        rig.call(Request::Cancel { id: id_, job }),
        Reply::Ok
    ));
    let (id_, job) = on(2);
    assert!(matches!(
        rig.call(Request::Deny { id: id_, job }),
        Reply::Ok
    ));
    let (id_, job) = on(1);
    refused(rig.call(Request::Deny { id: id_, job }), Problem::Failed);
    let (id_, job) = on(9);
    refused(
        rig.call(Request::Cancel { id: id_, job }),
        Problem::NotFound,
    );
    let (id_, job) = on(3);
    let Reply::Answer { text, .. } = rig.call(Request::Answer { id: id_, job }) else {
        panic!("no answer");
    };
    assert_eq!(text, "all good");
    assert_eq!(
        rig.got("tasks"),
        "tasks cancel 11 --force\ntasks deny 12\ntasks show 13 --json\n"
    );

    // Jobs chela still shows as open: not dropped, and nothing is written.
    rig.set("tasks", "");
    let before = json(&rig.store().meta(&id).unwrap());
    refused(rig.call(drop_rest(&id)), Problem::StillOpen);
    assert_eq!(
        rig.got("tasks"),
        "tasks cancel 11 --force\ntasks cancel 12\n"
    );
    assert_eq!(json(&rig.store().meta(&id).unwrap()), before);

    let closed = serde_json::json!({"tasks": [
        {"id": 11, "key": "j1", "status": "cancelled"},
        {"id": 12, "key": "j2", "status": "cancelled"},
        {"id": 13, "key": "j3", "status": "done"},
    ]});
    rig.set("after_cancel.json", &closed.to_string());
    assert!(matches!(rig.call(drop_rest(&id)), Reply::Ok));
}

#[test]
fn a_list_chela_never_took_in_can_be_dropped() {
    let rig = Rig::new();
    rig.set("mode", "fail");
    let id = rig.create(&["a"]);
    rig.drivers.wait_idle(&id);
    assert!(matches!(
        rig.call(Request::Drop { id: id.clone() }),
        Reply::Ok
    ));
    assert!(rig.detail(&id).state == ListState::Finished);
    assert!(rig.statuses(&id) == [JobStatus::Cancelled]);
    refused(
        rig.call(Request::Continue { id, lang: Lang::En }),
        Problem::Invalid,
    );
}

#[test]
fn remove_deletes_the_lists_files() {
    let rig = Rig::new();
    let keep = rig.create(&["kept"]);
    let id = rig.create(&["SECRET-JOB"]);
    rig.drivers.wait_idle(&keep);
    rig.drivers.wait_idle(&id);
    assert_eq!(rig.stored().len(), 4);
    assert!(matches!(rig.call(remove(&id)), Reply::Ok));
    assert_eq!(
        rig.stored(),
        [format!("{keep}.batch.json"), format!("{keep}.meta.json")]
    );
    refused(rig.call(Request::Detail { id }), Problem::NotFound);
    refused(rig.call(remove("../work")), Problem::NotFound);
}

#[test]
fn read_only_offers_no_list_and_starts_none() {
    let mut rig = Rig::new();
    let id = rig.create(&["a"]);
    rig.drivers.wait_idle(&id);
    std::fs::remove_file(rig.path("fake").join("argv")).unwrap();
    rig.read_only = true;
    assert!(matches!(
        rig.call(Request::Status),
        Reply::Status {
            availability: Availability::ReadOnly
        }
    ));
    refused(rig.create_with(&["a"], None, 1), Problem::ReadOnly);
    refused(
        rig.call(Request::Continue {
            id: id.clone(),
            lang: Lang::En,
        }),
        Problem::ReadOnly,
    );
    assert_eq!(rig.got("argv"), "");
    // What is there can still be read and removed.
    assert!(matches!(rig.call(remove(&id)), Reply::Ok));
}

#[test]
fn an_older_chela_offers_nothing() {
    for version in ["1.63.9", "nonsense"] {
        let rig = Rig::new();
        rig.set("version", version);
        let Reply::Status { availability } = rig.call(Request::Status) else {
            panic!("no status");
        };
        assert!(availability != Availability::Ready);
        assert!(problem(&rig.create_with(&["a"], None, 1)).is_some());
        assert!(rig.stored().is_empty());
    }
}

#[test]
fn a_chela_that_cannot_deny_commands_is_never_asked_to_run_a_list() {
    for said in [
        "{}",
        r#"{"orchestrate_no_commands":false}"#,
        r#"{"orchestrate_no_commands":"true"}"#,
        "no json",
        "",
    ] {
        let rig = Rig::new();
        // A list from when chela had the flag.
        let id = rig.create(&["a"]);
        rig.drivers.wait_idle(&id);
        rig.set("argv", "");
        rig.set("doctor.json", said);
        assert!(
            matches!(
                rig.call(Request::Status),
                Reply::Status {
                    availability: Availability::OldChela
                }
            ),
            "{said}"
        );
        refused(rig.create_with(&["b"], None, 1), Problem::OldChela);
        refused(
            rig.call(Request::Continue {
                id: id.clone(),
                lang: Lang::En,
            }),
            Problem::OldChela,
        );
        assert_eq!(rig.got("argv"), "", "orchestrate ran: {said}");
        assert_eq!(rig.stored().len(), 2, "{said}");
    }
}

#[test]
fn a_run_finds_claude_as_a_chat_does() {
    let rig = Rig::new();
    let bin = rig.path("home").join(".local/bin");
    std::fs::create_dir_all(&bin).unwrap();
    let claude = bin.join("claude");
    std::fs::write(&claude, "#!/bin/sh\n").unwrap();
    std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o700)).unwrap();
    let id = rig.create(&["a"]);
    rig.drivers.wait_idle(&id);
    let wanted = format!("CLAUDE_BIN={}", claude.display());
    assert!(rig.got("env").lines().any(|l| l == wanted));
}

#[test]
fn a_run_inherits_no_descriptor_of_the_apps() {
    use std::os::fd::AsRawFd;
    let rig = Rig::new();
    let file = std::fs::File::open(rig.exe()).unwrap();
    // SAFETY: duplicates our own open file, without close-on-exec, at a number no child uses.
    let leak = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_DUPFD, 200) };
    assert!(leak >= 200);
    rig.set("fdnum", &leak.to_string());
    let id = rig.create(&["a"]);
    rig.drivers.wait_idle(&id);
    // SAFETY: the duplicate made above.
    unsafe { libc::close(leak) };
    assert_eq!(rig.got("fd").trim(), "shut");
}

#[test]
fn a_stuck_job_can_be_cancelled() {
    let rig = Rig::new();
    let id = rig.create(&["a", "b"]);
    rig.drivers.wait_idle(&id);
    rig.report(&[("stuck", 3, None), ("done", 1, None)]);
    assert!(rig.statuses(&id)[0] == JobStatus::Stuck);
    assert!(matches!(
        rig.call(Request::Cancel {
            id: id.clone(),
            job: 1
        }),
        Reply::Ok
    ));
    assert_eq!(rig.got("tasks"), "tasks cancel 11\n");
}

/// The list as the next launch finds it: its run was cut off without an end being recorded.
fn cut_off(rig: &mut Rig) -> String {
    rig.set("mode", "hang");
    rig.pipe();
    let id = rig.create(&["SECRET-JOB", "two"]);
    let _gone = rig.worker();
    rig.drivers.kill_all();
    rig.drivers = Arc::default();
    id
}

#[test]
fn removing_a_cut_off_list_cancels_its_jobs_first() {
    let mut rig = Rig::new();
    let id = cut_off(&mut rig);
    rig.report(&[("active", 1, None), ("queued", 0, None)]);
    let closed = serde_json::json!({"tasks": [
        {"id": 11, "key": "j1", "status": "cancelled"},
        {"id": 12, "key": "j2", "status": "cancelled"},
    ]});
    rig.set("after_cancel.json", &closed.to_string());
    assert!(matches!(rig.call(remove(&id)), Reply::Ok));
    let mut asked: Vec<String> = rig.got("tasks").lines().map(str::to_owned).collect();
    asked.sort();
    assert_eq!(asked, ["tasks cancel 11 --force", "tasks cancel 12"]);
    assert!(rig.stored().is_empty());
}

#[test]
fn a_cut_off_list_is_kept_when_its_jobs_cannot_be_confirmed_closed() {
    // The cancel does not take; then chela's report cannot be read.
    for report in [None, Some("not a report")] {
        let mut rig = Rig::new();
        let id = cut_off(&mut rig);
        rig.report(&[("active", 1, None), ("queued", 0, None)]);
        if let Some(text) = report {
            rig.set("report.json", text);
        }
        refused(rig.call(remove(&id)), Problem::NotConfirmed);
        assert_eq!(rig.stored().len(), 2);
        assert!(rig.store().meta(&id).unwrap().running);
    }
}

#[test]
fn cancel_the_rest_that_is_not_confirmed_does_not_open_the_way_to_remove() {
    // The cancel fails (the report does not move); then it "works" but the report still says
    // a job is active.
    let still_active = serde_json::json!({"tasks": [
        {"id": 11, "key": "j1", "status": "active", "attempt": 1},
        {"id": 12, "key": "j2", "status": "cancelled"},
    ]});
    for after in [None, Some(still_active.to_string())] {
        let mut rig = Rig::new();
        let id = cut_off(&mut rig);
        rig.report(&[("active", 1, None), ("queued", 0, None)]);
        if let Some(after) = &after {
            rig.set("after_cancel.json", after);
        }
        refused(rig.call(drop_rest(&id)), Problem::StillOpen);
        assert!(rig.store().meta(&id).unwrap().running);
        refused(rig.call(remove(&id)), Problem::NotConfirmed);
        assert_eq!(rig.stored().len(), 2);
    }
}

#[test]
fn a_moved_folder_with_a_link_left_behind_confirms_nothing() {
    let closed = serde_json::json!({"tasks": [{"id": 11, "key": "j1", "status": "cancelled"}]});
    let moved = |rig: &Rig| {
        std::fs::rename(rig.path("work"), rig.path("moved")).unwrap();
        std::os::unix::fs::symlink(rig.path("moved"), rig.path("work")).unwrap();
    };
    // Whatever chela says from the folder's new place is about another record.
    let mut rig = Rig::new();
    let id = cut_off(&mut rig);
    rig.set("report.json", &closed.to_string());
    moved(&rig);
    refused(rig.call(drop_rest(&id)), Problem::StillOpen);
    refused(rig.call(remove(&id)), Problem::NotConfirmed);
    assert_eq!(rig.stored().len(), 2);

    // A run that ended: "no such batch" there must not mark the list dropped either.
    let rig = Rig::new();
    rig.set("mode", "fail");
    let id = rig.create(&["a"]);
    rig.drivers.wait_idle(&id);
    moved(&rig);
    refused(rig.call(drop_rest(&id)), Problem::StillOpen);
    assert!(!rig.store().meta(&id).unwrap().dropped);
}

#[test]
fn no_such_batch_proves_nothing_while_a_runs_end_is_unrecorded() {
    let mut rig = Rig::new();
    let id = cut_off(&mut rig);
    refused(rig.call(drop_rest(&id)), Problem::StillOpen);
    refused(rig.call(remove(&id)), Problem::NotConfirmed);
    assert_eq!(rig.stored().len(), 2);
}

#[test]
fn remove_anyway_is_only_for_a_cut_off_list_this_app_is_not_running() {
    // Running here.
    let rig = Rig::new();
    rig.set("mode", "hang");
    rig.pipe();
    let id = rig.create(&["a"]);
    let _gone = rig.worker();
    refused(rig.call(anyway(&id)), Problem::Running);
    assert_eq!(rig.stored().len(), 2);

    // Its run ended: the ordinary Remove is the way.
    let rig = Rig::new();
    let id = rig.create(&["a"]);
    rig.drivers.wait_idle(&id);
    refused(rig.call(anyway(&id)), Problem::Invalid);
    assert_eq!(rig.stored().len(), 2);

    // Cut off, with no folder left to ask about: it goes, and chela is not touched.
    let mut rig = Rig::new();
    let id = cut_off(&mut rig);
    rig.report(&[("active", 1, None)]);
    std::fs::remove_dir_all(rig.path("work")).unwrap();
    refused(rig.call(remove(&id)), Problem::NotConfirmed);
    assert!(matches!(rig.call(anyway(&id)), Reply::Ok));
    assert!(rig.stored().is_empty());
    assert_eq!(rig.got("tasks"), "");
}

#[test]
fn a_continue_that_cannot_spawn_leaves_the_list_as_it_was() {
    let mut rig = Rig::new();
    let id = rig.create(&["a"]);
    rig.drivers.wait_idle(&id);
    rig.store().update(&id, |m| m.stopped = true).unwrap();
    rig.report(&[("queued", 0, None)]);
    let before = json(&rig.store().meta(&id).unwrap());
    let exe = rig.exe();
    // chela goes away between the checks and the spawn.
    rig.during_preflight = Some(Box::new(move || std::fs::remove_file(&exe).unwrap()));
    refused(
        rig.call(Request::Continue {
            id: id.clone(),
            lang: Lang::En,
        }),
        Problem::StartFailed,
    );
    assert_eq!(json(&rig.store().meta(&id).unwrap()), before);
}

#[test]
fn a_remove_waits_for_a_continue_under_way() {
    #[derive(Debug, PartialEq)]
    enum Event {
        Starting,
        Waiting,
        Removed(&'static str),
    }
    let mut rig = Rig::new();
    let id = rig.create(&["a"]);
    rig.drivers.wait_idle(&id);
    rig.report(&[("queued", 0, None)]);
    rig.set("mode", "hang");
    rig.pipe();

    let (events, seen) = mpsc::channel();
    let (go, gate) = mpsc::channel::<()>();
    let gate = Mutex::new(gate);
    let started = events.clone();
    rig.during_preflight = Some(Box::new(move || {
        started.send(Event::Starting).unwrap();
        let _ = gate.lock().unwrap().recv();
    }));
    let waiting = events.clone();
    *rig.drivers.waiting.lock().unwrap() = Some(Box::new(move || {
        waiting.send(Event::Waiting).unwrap();
    }));
    let next = || seen.recv_timeout(Duration::from_secs(60)).unwrap();
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let reply = rig.call(Request::Continue {
                id: id.clone(),
                lang: Lang::En,
            });
            assert!(matches!(reply, Reply::Ok));
        });
        assert_eq!(next(), Event::Starting);
        scope.spawn(|| {
            let reply = rig.call(remove(&id));
            let said = match problem(&reply) {
                Some(Problem::Running) => "running",
                Some(_) => "refused",
                None => "gone",
            };
            events.send(Event::Removed(said)).unwrap();
        });
        let first = next();
        go.send(()).unwrap();
        assert_eq!(first, Event::Waiting, "Remove did not wait");
        assert_eq!(next(), Event::Removed("running"));
    });
    assert_eq!(rig.stored().len(), 2);
}

#[test]
fn stages_a_crash_left_are_swept_when_a_list_is_made_or_removed() {
    let rig = Rig::new();
    let first = rig.create(&["a"]);
    rig.drivers.wait_idle(&first);
    let stage = rig.path("store").join(".stage-left");
    std::fs::write(&stage, "SECRET-JOB").unwrap();
    let second = rig.create(&["b"]);
    rig.drivers.wait_idle(&second);
    assert!(!stage.exists(), "create");
    std::fs::write(&stage, "SECRET-JOB").unwrap();
    assert!(matches!(rig.call(remove(&second)), Reply::Ok));
    assert!(!stage.exists(), "remove");
}

#[test]
fn a_list_another_chela_drives_is_not_taken_as_still() {
    let rig = Rig::new();
    rig.set("mode", "busy");
    let id = rig.create(&["a"]);
    rig.drivers.wait_idle(&id);
    rig.report(&[("active", 1, None)]);
    refused(rig.call(remove(&id)), Problem::NotConfirmed);
}

#[test]
fn a_list_whose_run_ended_is_removed_even_when_chela_cannot_be_asked() {
    let rig = Rig::new();
    let id = rig.create(&["a"]);
    rig.drivers.wait_idle(&id);
    rig.set("report.json", "not a report");
    assert!(matches!(rig.call(remove(&id)), Reply::Ok));
    assert!(rig.stored().is_empty());
}

#[test]
fn stopped_is_said_only_of_a_job_the_person_stopped() {
    let rig = Rig::new();
    let id = rig.create(&["one", "two"]);
    rig.drivers.wait_idle(&id);
    rig.report(&[("failed", 1, Some("stopped")), ("queued", 0, None)]);
    assert_eq!(rig.detail(&id).jobs[0].reason, Some("ended_early"));

    // After a Stop it is theirs, and stays theirs when the list goes on.
    rig.store().update(&id, |m| m.stopped = true).unwrap();
    assert_eq!(rig.detail(&id).jobs[0].reason, Some("stopped"));
    assert!(matches!(
        rig.call(Request::Continue {
            id: id.clone(),
            lang: Lang::En
        }),
        Reply::Ok
    ));
    rig.drivers.wait_idle(&id);
    assert!(!rig.store().meta(&id).unwrap().stopped);
    assert_eq!(rig.detail(&id).jobs[0].reason, Some("stopped"));
}

#[test]
fn an_unreadable_list_is_listed_and_can_be_removed_with_its_text() {
    for broken in ["meta", "batch", "no meta"] {
        let rig = Rig::new();
        let id = rig.create(&["SECRET-JOB"]);
        rig.drivers.wait_idle(&id);
        let file = |kind: &str| rig.path("store").join(format!("{id}.{kind}.json"));
        match broken {
            "no meta" => std::fs::remove_file(file("meta")).unwrap(),
            kind => std::fs::write(file(kind), "{broken").unwrap(),
        }
        let Reply::Lists { lists } = rig.call(Request::List) else {
            panic!("no lists");
        };
        assert!(lists.len() == 1, "{broken}");
        assert!(lists[0].state == ListState::Unreadable, "{broken}");
        assert!(matches!(rig.call(remove(&id)), Reply::Ok));
        assert!(rig.stored().is_empty(), "{broken}");
    }
}

fn create_in(rig: &Rig, folder: &Path) -> Reply {
    rig.call(Request::Create {
        name: "SECRET-NAME".to_owned(),
        folder: folder.to_str().unwrap().to_owned(),
        model: None,
        helper: Helper::General,
        at_once: 1,
        jobs: vec!["SECRET-JOB".to_owned()],
        lang: Lang::En,
    })
}

/// The check the Create page makes, and Create itself, agree; a refusal stores nothing.
fn folder_refused(rig: &Rig, folder: &Path) {
    let raw = folder.to_str().unwrap().to_owned();
    let asked = rig.call(Request::Folder { folder: raw });
    assert_eq!(problem(&asked), Some(Problem::FolderSettings), "{folder:?}");
    refused(create_in(rig, folder), Problem::FolderSettings);
    assert!(rig.stored().is_empty());
    assert_eq!(rig.got("argv"), "");
}

fn folder_allowed(rig: &Rig, folder: &Path) {
    let raw = folder.to_str().unwrap().to_owned();
    let asked = rig.call(Request::Folder { folder: raw });
    assert!(matches!(asked, Reply::Ok), "{folder:?}");
}

#[test]
fn a_folder_with_settings_in_or_around_it_is_refused() {
    let rig = Rig::new();
    let home = rig.path("home");
    std::fs::create_dir_all(home.join("Documents")).unwrap();
    // Neither settings folder exists yet: where they would be counts.
    folder_refused(&rig, &home);
    folder_refused(&rig, &rig.path(""));
    folder_refused(&rig, &rig.path("HOME"));
    for folder in [".chela", ".claude/projects"] {
        std::fs::create_dir_all(home.join(folder)).unwrap();
    }
    std::os::unix::fs::symlink(&home, rig.path("link")).unwrap();
    for folder in [
        "home",
        "home/.chela",
        "home/.claude/projects",
        "home/.CLAUDE/Projects",
        "link",
        "link/.claude",
    ] {
        folder_refused(&rig, &rig.path(folder));
    }
    folder_allowed(&rig, &home.join("Documents"));
    assert!(matches!(
        create_in(&rig, &home.join("Documents")),
        Reply::Created { .. }
    ));
}

#[test]
fn settings_that_were_moved_are_still_kept_out_of_reach() {
    let mut rig = Rig::new();
    for folder in ["kept/chela/logs", "away", "dotfiles", "home"] {
        std::fs::create_dir_all(rig.path(folder)).unwrap();
    }
    rig.settings.chela_home = Some(rig.path("kept/CHELA").into_os_string());
    for folder in ["kept", "kept/chela", "kept/chela/logs"] {
        folder_refused(&rig, &rig.path(folder));
    }
    // Not made yet, and reached by another spelling: what is there is still the same folder.
    rig.settings.chela_home = Some(rig.path("KEPT/not-yet").into_os_string());
    folder_refused(&rig, &rig.path("kept"));
    // A link to a folder not made yet, and a link that is inside the work folder.
    std::os::unix::fs::symlink(rig.path("away/claude"), rig.path("home/.claude")).unwrap();
    folder_refused(&rig, &rig.path("away"));
    std::fs::remove_file(rig.path("home/.claude")).unwrap();
    std::os::unix::fs::symlink(rig.path("away"), rig.path("dotfiles/claude")).unwrap();
    rig.settings.claude_config = Some(rig.path("dotfiles/claude").into_os_string());
    folder_refused(&rig, &rig.path("dotfiles"));
    folder_refused(&rig, &rig.path("away"));
    folder_allowed(&rig, &rig.path("work"));
    // A relative one is inside whatever folder the run starts in.
    rig.settings.claude_config = Some("cfg".into());
    folder_refused(&rig, &rig.path("work"));
}

#[test]
fn moving_the_settings_does_not_open_up_the_default_folders() {
    let mut rig = Rig::new();
    for folder in [
        "home/.chela/sub",
        "home/.claude/sub",
        "moved/chela",
        "moved/claude",
    ] {
        std::fs::create_dir_all(rig.path(folder)).unwrap();
    }
    rig.settings.chela_home = Some(rig.path("moved/chela").into_os_string());
    rig.settings.claude_config = Some(rig.path("moved/claude").into_os_string());
    for folder in [
        "home",
        "home/.chela",
        "home/.chela/sub",
        "home/.claude",
        "home/.claude/sub",
        "moved",
        "moved/chela",
        "moved/claude",
    ] {
        folder_refused(&rig, &rig.path(folder));
    }
    folder_allowed(&rig, &rig.path("work"));
}

#[test]
fn continue_refuses_a_folder_that_now_holds_settings() {
    let mut rig = Rig::new();
    let id = cut_off(&mut rig);
    let before = std::fs::read(rig.path("store").join(format!("{id}.meta.json"))).unwrap();
    std::fs::remove_file(rig.path("fake").join("argv")).unwrap();
    rig.settings.claude_config = Some(rig.path("work/cfg").into_os_string());
    let reply = rig.call(Request::Continue {
        id: id.clone(),
        lang: Lang::En,
    });
    refused(reply, Problem::FolderSettings);
    assert_eq!(rig.got("argv"), "");
    let after = std::fs::read(rig.path("store").join(format!("{id}.meta.json"))).unwrap();
    assert_eq!(before, after);
}

#[test]
fn detail_looks_again_whether_the_folder_is_refused() {
    let mut rig = Rig::new();
    let id = cut_off(&mut rig);
    let refused = |rig: &Rig| rig.detail(&id).folder_refused;
    assert!(!refused(&rig));
    rig.settings.claude_config = Some(rig.path("work/cfg").into_os_string());
    assert!(refused(&rig));
    // Put right: the next read offers it again, with nothing kept from before.
    rig.settings.claude_config = None;
    assert!(!refused(&rig));
    // A run in progress offers no Continue: nothing to take away.
    rig.pipe();
    let reply = rig.call(Request::Continue {
        id: id.clone(),
        lang: Lang::En,
    });
    assert!(matches!(reply, Reply::Ok));
    let gone = rig.worker();
    rig.settings.claude_config = Some(rig.path("work/cfg").into_os_string());
    assert!(!refused(&rig));
    rig.drivers.kill_all();
    gone.recv_timeout(Duration::from_secs(30)).unwrap();
}

/// What chela 9c51e2a5 writes to stderr, with exit 12.
const ENGINE_REFUSAL: &str = "chela orchestrate: protected_work_folder: --no-commands refuses \
this work folder: it is, holds or is inside the settings folder /SECRET/.claude; choose another \
folder\n";

/// Makes the fake chela end a batch with these words on stderr and this exit.
fn says(rig: &Rig, words: &str, code: u8) {
    rig.set("mode", "refuses");
    rig.set("refusal", words);
    rig.set("code", &code.to_string());
}

#[test]
fn chelas_own_refusal_of_a_folder_is_said_as_such_at_start_and_at_continue() {
    let rig = Rig::new();
    says(&rig, ENGINE_REFUSAL, 12);
    let id = rig.create(&["one"]);
    rig.drivers.wait_idle(&id);
    let list = rig.detail(&id);
    assert!(list.run_problem == Some(RunProblem::FolderSettings));
    assert!(list.stop_cause == Some(StopCause::Ended));
    // A warning ahead of it changes nothing.
    says(&rig, &format!("chela: a warning\n{ENGINE_REFUSAL}"), 12);
    std::fs::remove_file(rig.path("fake/argv")).unwrap();
    assert!(matches!(
        rig.call(Request::Continue {
            id: id.clone(),
            lang: Lang::En
        }),
        Reply::Ok
    ));
    rig.drivers.wait_idle(&id);
    assert!(rig.got("argv").contains("--batch"));
    assert!(rig.detail(&id).run_problem == Some(RunProblem::FolderSettings));
}

#[test]
fn only_exit_12_with_its_code_is_a_folder_refusal() {
    for (words, code) in [
        ("chela orchestrate: some_other_code: no\n", 12),
        ("chela: something else\n", 12),
        ("a job said protected_work_folder: \n", 12),
        (ENGINE_REFUSAL, 2),
        (ENGINE_REFUSAL, 1),
    ] {
        let rig = Rig::new();
        says(&rig, words, code);
        let id = rig.create(&["one"]);
        rig.drivers.wait_idle(&id);
        let problem = rig.detail(&id).run_problem;
        assert!(
            problem != Some(RunProblem::FolderSettings),
            "{words:?} {code}"
        );
    }
}

#[test]
fn a_refused_list_stores_and_runs_nothing() {
    let mut rig = Rig::new();
    let many = vec!["x"; MAX_JOBS + 1];
    let big = "y".repeat(70 * 1024);
    let large = "z".repeat(60 * 1024);
    let total = vec![large.as_str(); 20];
    refused(rig.create_with(&many, None, 1), Problem::TooManyJobs);
    refused(rig.create_with(&[&big], None, 1), Problem::JobTooBig);
    refused(rig.create_with(&total, None, 1), Problem::ListTooBig);
    refused(rig.create_with(&[], None, 1), Problem::Invalid);
    refused(rig.create_with(&["a", "  "], None, 1), Problem::Invalid);
    refused(rig.create_with(&["a"], None, 3), Problem::Invalid);
    refused(
        rig.create_with(&["a"], Some("gpt-not-offered"), 1),
        Problem::ModelUnavailable,
    );
    rig.preflight = Some(Problem::SignIn);
    refused(rig.create_with(&["a"], None, 1), Problem::SignIn);
    rig.preflight = None;
    for folder in ["/", "/no/such/folder", "relative"] {
        let reply = rig.call(Request::Create {
            name: "n".to_owned(),
            folder: folder.to_owned(),
            model: None,
            helper: Helper::Explore,
            at_once: 1,
            jobs: vec!["a".to_owned()],
            lang: Lang::En,
        });
        assert!(problem(&reply).is_some(), "{folder}");
    }
    assert!(rig.stored().is_empty());
    assert_eq!(rig.got("argv"), "");
}

#[test]
fn the_batch_limits_are_exact() {
    let id = store::new_id().unwrap();
    let jobs = |n: usize, len: usize| vec!["a".repeat(len); n];
    assert!(store::batch_bytes(&id, Helper::General, &jobs(500, 10)).is_ok());
    assert!(matches!(
        store::batch_bytes(&id, Helper::General, &jobs(1, 64 * 1024)),
        Err(TooBig::Job)
    ));
    assert!(matches!(
        store::batch_bytes(&id, Helper::General, &jobs(40, 30 * 1024)),
        Err(TooBig::List)
    ));
}

#[test]
fn a_report_with_an_unknown_status_is_refused() {
    let text = br#"{"tasks":[{"id":1,"key":"j1","status":"paused"}]}"#;
    assert!(engine::parse_report(text).is_none());
    let text = br#"{"tasks":[{"id":1,"key":"j1","status":"stuck"}],"totals":{"reported_usd":1.0,"cost_partial":true}}"#;
    let report = engine::parse_report(text).unwrap();
    assert!(report.rows["j1"].status == Status::Stuck);
    assert_eq!(report.usd, Some(1.0));
    assert!(report.usd_partial);
    // No price at all is not a partial one.
    let text = br#"{"tasks":[],"totals":{"reported_usd":0.0,"cost_partial":true}}"#;
    let report = engine::parse_report(text).unwrap();
    assert!(report.usd.is_none() && !report.usd_partial);
}

#[test]
fn the_quit_warning_is_asked_once() {
    let gate = Gate::new();
    assert_eq!(gate.step(false), Step::Proceed);
    assert_eq!(gate.step(true), Step::Ask);
    assert_eq!(gate.step(true), Step::Hold);
    gate.answer(false);
    assert_eq!(gate.step(true), Step::Ask);
    gate.answer(true);
    assert_eq!(gate.step(true), Step::Proceed);
}

#[test]
fn nothing_a_list_holds_is_logged() {
    let rig = Rig::new();
    rig.set("mode", "fail");
    let id = rig.create(&["SECRET-JOB"]);
    rig.drivers.wait_idle(&id);
    rig.create_with(&["SECRET-JOB"], Some("gpt-not-offered"), 1);
    rig.call(Request::Detail {
        id: "SECRET-ID".to_owned(),
    });
    let lines = LOG.lock().unwrap_or_else(PoisonError::into_inner).clone();
    assert!(lines.contains(&"chela-app: job_lists run failed\n".to_owned()));
    assert!(lines.contains(&"chela-app: job_lists detail not_found\n".to_owned()));
    let work = rig.path("work");
    for line in lines {
        assert!(!line.contains("SECRET"), "{line}");
        assert!(!line.contains(work.to_str().unwrap()), "{line}");
    }

    // `log` takes two fixed words and is the only way out: no other print or log call.
    let sources = [
        include_str!("../job_lists.rs"),
        include_str!("drivers.rs"),
        include_str!("engine.rs"),
        include_str!("quit.rs"),
        include_str!("service.rs"),
        include_str!("store.rs"),
    ]
    .concat();
    for call in ["println!", "eprintln!", "eprint!", "dbg!", "tracing::"] {
        assert!(!sources.contains(call), "{call}");
    }
    assert_eq!(sources.matches("stop_log::").count(), 1);
    // Every `log::` is the tail of a longer name (`stop_log::`, `..._dialog::`): no logging crate.
    for (at, _) in sources.match_indices("log::") {
        let before = sources[..at].chars().next_back();
        assert!(before.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_'));
    }
    assert_eq!(
        sources
            .matches("fn log(action: &'static str, code: &'static str)")
            .count(),
        1
    );
}
