//! Best-effort delivery of desktop diagnostics, outside the native event loop.
use std::{
    fs::File,
    io::{self, Write},
    sync::{
        OnceLock,
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

const ACK_WAIT: Duration = Duration::from_millis(50);
static WRITER: OnceLock<Result<mpsc::SyncSender<Request>, InitFailure>> = OnceLock::new();

#[derive(Clone, Copy)]
pub(crate) enum InitFailure {
    DuplicateStderr,
    SpawnWriter,
}

#[cfg(target_os = "linux")]
pub(crate) fn native_exit(
    code: i32,
    uncertain: bool,
    notice_pending: bool,
    init: Result<(), InitFailure>,
) -> i32 {
    match (code, uncertain, notice_pending, init) {
        (0, true, _, _) => 2,
        (0, false, true, _) => 3,
        (0, false, false, Err(InitFailure::DuplicateStderr)) => 4,
        (0, false, false, Err(InitFailure::SpawnWriter)) => 5,
        (toolkit, _, _, _) => toolkit,
    }
}
// At most one warning of each kind in flight, leaving space for a stop record.
static WARNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static SETUP_WARNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static LOST: AtomicUsize = AtomicUsize::new(0);

struct Request {
    record: Record,
    done: Option<mpsc::SyncSender<io::Result<()>>>,
    release: Option<&'static std::sync::atomic::AtomicBool>,
}

#[derive(Debug, PartialEq, Eq)]
#[must_use]
pub(crate) enum Delivery {
    Written,
    WriteFailed,
    Unavailable,
    QueueFull,
    AckElapsed,
}

type Record = std::borrow::Cow<'static, str>;

// The worker owns an independent handle, so a blocked write cannot hold Rust's stderr lock.
#[cfg(unix)]
fn owned_stderr() -> io::Result<File> {
    use std::os::fd::AsFd;
    io::stderr().as_fd().try_clone_to_owned().map(File::from)
}

#[cfg(windows)]
fn owned_stderr() -> io::Result<File> {
    use std::os::windows::io::AsHandle;
    io::stderr()
        .as_handle()
        .try_clone_to_owned()
        .map(File::from)
}

fn start_writer(
    sink: impl Write + Send + 'static,
    lost: &'static AtomicUsize,
) -> io::Result<mpsc::SyncSender<Request>> {
    let (send, receive) = mpsc::sync_channel(3);
    thread::Builder::new()
        .name("chela-stop-diagnostic".into())
        .spawn(move || drain(sink, receive, lost))?;
    Ok(send)
}

fn drain(mut sink: impl Write, receive: mpsc::Receiver<Request>, lost: &AtomicUsize) {
    while let Ok(Request {
        record,
        done,
        release,
    }) = receive.recv()
    {
        let result = sink.write_all(record.as_bytes());
        let written = result.is_ok();
        if !written {
            add_loss(lost, 1);
        }
        if let Some(release) = release {
            release.store(false, Ordering::Release);
        }
        if written && lost.load(Ordering::Relaxed) != 0 {
            let count = lost.swap(0, Ordering::Relaxed);
            if writeln!(sink, "chela-app: diagnostics lost: {count}").is_err() {
                add_loss(lost, count);
            }
        }
        if let Some(done) = done {
            let _ = done.try_send(result);
        }
    }
}

fn add_loss(lost: &AtomicUsize, n: usize) {
    use Ordering::Relaxed;
    let mut count = lost.load(Relaxed);
    while let Err(current) =
        lost.compare_exchange_weak(count, count.saturating_add(n), Relaxed, Relaxed)
    {
        count = current;
    }
}

pub(crate) fn warning(line: String) {
    try_warning(line, &WARNING);
}

pub(crate) fn setup_warning(line: String) {
    try_warning(line, &SETUP_WARNING);
}

fn try_warning(line: String, slot: &'static std::sync::atomic::AtomicBool) {
    if !WRITER
        .get()
        .and_then(|result| result.as_ref().ok())
        .is_some_and(|send| enqueue_warning(send, line, slot))
    {
        add_loss(&LOST, 1);
    }
}

fn enqueue_warning(
    send: &mpsc::SyncSender<Request>,
    line: String,
    slot: &'static std::sync::atomic::AtomicBool,
) -> bool {
    if slot.swap(true, Ordering::Acquire) {
        return false;
    }
    let request = Request {
        record: line.into(),
        done: None,
        release: Some(slot),
    };
    if send.try_send(request).is_err() {
        slot.store(false, Ordering::Release);
        return false;
    }
    true
}

#[cfg(all(target_os = "linux", debug_assertions))]
pub(crate) fn lost() -> usize {
    LOST.load(Ordering::Relaxed)
}

fn enqueue(
    send: &mpsc::SyncSender<Request>,
    record: Record,
) -> Result<mpsc::Receiver<io::Result<()>>, Delivery> {
    let (done, ack) = mpsc::sync_channel(1);
    send.try_send(Request {
        record,
        done: Some(done),
        release: None,
    })
    .map_err(|e| match e {
        mpsc::TrySendError::Full(_) => Delivery::QueueFull,
        mpsc::TrySendError::Disconnected(_) => Delivery::Unavailable,
    })?;
    Ok(ack)
}

pub(crate) fn init() -> Result<(), InitFailure> {
    WRITER
        .get_or_init(|| {
            let sink = owned_stderr().map_err(|_| InitFailure::DuplicateStderr)?;
            start_writer(sink, &LOST).map_err(|_| InitFailure::SpawnWriter)
        })
        .as_ref()
        .map(|_| ())
        .map_err(|stage| *stage)
}

pub(crate) fn report(line: &'static str) -> Delivery {
    report_until(line, None)
}

/// Queue the diagnostic even when the caller has no time left to wait for it.
pub(crate) fn report_until(line: &'static str, deadline: Option<Instant>) -> Delivery {
    let send = WRITER.get().and_then(|writer| writer.as_ref().ok());
    report_using(send, line, deadline, wait)
}

fn report_using(
    send: Option<&mpsc::SyncSender<Request>>,
    line: &'static str,
    deadline: Option<Instant>,
    await_ack: impl FnOnce(mpsc::Receiver<io::Result<()>>, Duration) -> Delivery,
) -> Delivery {
    let queued = send.map_or(Err(Delivery::Unavailable), |send| {
        enqueue(send, Record::Borrowed(line))
    });
    match queued {
        Ok(ack) => {
            if line == crate::run::CHILD_EXIT_OBSERVED {
                crate::run::smoke_notice_status("setup observed owner exit queued");
            }
            let budget = acknowledgement_budget(deadline, Instant::now());
            crate::run::smoke_reveal_report(line, deadline, budget);
            await_ack(ack, budget)
        }
        Err(delivery) => {
            add_loss(&LOST, 1);
            delivery
        }
    }
}

fn acknowledgement_budget(deadline: Option<Instant>, now: Instant) -> Duration {
    deadline.map_or(ACK_WAIT, |cutoff| {
        ACK_WAIT.min(cutoff.saturating_duration_since(now))
    })
}

fn wait(ack: mpsc::Receiver<io::Result<()>>, deadline: Duration) -> Delivery {
    match ack.recv_timeout(deadline) {
        Ok(Ok(())) => Delivery::Written,
        Ok(Err(_)) => Delivery::WriteFailed,
        Err(mpsc::RecvTimeoutError::Timeout) => Delivery::AckElapsed,
        Err(mpsc::RecvTimeoutError::Disconnected) => Delivery::Unavailable,
    }
}

#[cfg(all(test, target_os = "linux"))]
pub(super) fn verify_expired_report(line: &'static str, deadline: Option<Instant>) {
    let (send, received) = mpsc::sync_channel(1);
    let delivery = report_using(Some(&send), line, deadline, |ack, budget| {
        assert_eq!(budget, Duration::ZERO);
        // The receiver still owns the queued acknowledgement sender and does not reply.
        wait(ack, budget)
    });
    assert_eq!(delivery, Delivery::AckElapsed);
    let queued = received.try_recv().unwrap();
    assert!(queued.done.is_some());
    assert!(matches!(queued.record, Record::Borrowed(queued_line) if queued_line == line));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn expired_report_queues_without_spending_ack_time() {
        verify_expired_report("test stop record\n", Some(Instant::now()));
    }

    #[test]
    fn quit_acknowledgements_spend_only_the_remaining_budget() {
        let now = Instant::now();
        let remaining = Duration::from_millis(12);
        let deadline = Some(now + remaining);
        assert_eq!(acknowledgement_budget(deadline, now), remaining);
        assert_eq!(
            acknowledgement_budget(deadline, now + remaining),
            Duration::ZERO
        );
        assert_eq!(
            acknowledgement_budget(deadline, now + ACK_WAIT),
            Duration::ZERO
        );
        assert_eq!(acknowledgement_budget(None, now), ACK_WAIT);
        assert_eq!(
            acknowledgement_budget(Some(now + ACK_WAIT * 2), now),
            ACK_WAIT
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn logger_init_status_is_secondary_to_cleanup_and_toolkit() {
        use InitFailure::{DuplicateStderr, SpawnWriter};
        assert_eq!(native_exit(0, false, false, Ok(())), 0);
        assert_eq!(native_exit(0, false, true, Ok(())), 3);
        for (failure, code) in [(DuplicateStderr, 4), (SpawnWriter, 5)] {
            assert_eq!(native_exit(0, false, false, Err(failure)), code);
            assert_eq!(native_exit(0, false, true, Err(failure)), 3);
            assert_eq!(native_exit(0, true, true, Err(failure)), 2);
            assert_eq!(native_exit(7, true, true, Err(failure)), 7);
        }
    }

    fn drain_record(output: impl Write, record: &'static str, lost: &AtomicUsize) {
        let (send, receive) = mpsc::sync_channel(1);
        send.try_send(Request {
            record: record.into(),
            done: None,
            release: None,
        })
        .unwrap();
        drop(send);
        drain(output, receive, lost);
    }

    #[test]
    fn failed_sink_does_not_stop_the_writer() {
        struct Broken;
        impl Write for Broken {
            fn write(&mut self, _: &[u8]) -> io::Result<usize> {
                Err(io::ErrorKind::BrokenPipe.into())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        static FIXTURE_LOST: AtomicUsize = AtomicUsize::new(0);
        let send = start_writer(Broken, &FIXTURE_LOST).expect("start writer");
        for _ in 0..2 {
            let ack = enqueue(&send, Record::Borrowed("fixed test line\n")).expect("enqueue");
            assert_eq!(wait(ack, Duration::from_secs(2)), Delivery::WriteFailed);
        }
        // Closing the channel lets the worker finish restoring the count; do not sample it
        // while it is reporting the loss to the broken sink.
        drain_record(Broken, "failed warning\n", &FIXTURE_LOST);
        let mut output = Vec::new();
        drain_record(&mut output, "sink recovered\n", &FIXTURE_LOST);
        assert_eq!(output, b"sink recovered\nchela-app: diagnostics lost: 3\n");
    }

    #[test]
    fn full_queue_rejects_a_request_without_waiting() {
        let (send, receive) = mpsc::sync_channel(1);
        let first = enqueue(&send, Record::Borrowed("first\n")).expect("first request fits");
        assert_eq!(
            enqueue(&send, Record::Borrowed("second\n")).unwrap_err(),
            Delivery::QueueFull
        );
        let request = receive.try_recv().expect("first request retained");
        assert!(matches!(request.record, Record::Borrowed("first\n")));
        assert_eq!(wait(first, Duration::ZERO), Delivery::AckElapsed);
        drop(receive);
        assert_eq!(
            enqueue(&send, Record::Borrowed("disconnected\n")).unwrap_err(),
            Delivery::Unavailable
        );
    }

    #[test]
    fn setup_record_and_stop_fit_with_an_ordinary_warning_already_pending() {
        use std::sync::atomic::AtomicBool;
        static ORDINARY: AtomicBool = AtomicBool::new(false);
        static SETUP: AtomicBool = AtomicBool::new(false);
        let (send, receive) = mpsc::sync_channel(3);
        assert!(enqueue_warning(&send, "already pending".into(), &ORDINARY));
        assert!(!enqueue_warning(&send, "overflow".into(), &ORDINARY));
        assert!(enqueue_warning(&send, "setup message".into(), &SETUP));
        let _ack = enqueue(&send, Record::Borrowed("stop record")).unwrap();
        assert_eq!(receive.try_recv().unwrap().record, "already pending");
        assert_eq!(receive.try_recv().unwrap().record, "setup message");
        assert_eq!(receive.try_recv().unwrap().record, "stop record");
    }
}
