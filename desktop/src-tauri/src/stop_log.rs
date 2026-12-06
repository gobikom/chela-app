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
    time::Duration,
};

const ACK_WAIT: Duration = Duration::from_millis(50);
static WRITER: OnceLock<Option<mpsc::SyncSender<Request>>> = OnceLock::new();
// At most one warning in flight, leaving space for a stop record even on a blocked sink.
static WARNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static LOST: AtomicUsize = AtomicUsize::new(0);

struct Request {
    record: Record,
    done: Option<mpsc::SyncSender<io::Result<()>>>,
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

fn start_writer(sink: impl Write + Send + 'static) -> io::Result<mpsc::SyncSender<Request>> {
    let (send, receive) = mpsc::sync_channel(2);
    thread::Builder::new()
        .name("chela-stop-diagnostic".into())
        .spawn(move || drain(sink, receive))?;
    Ok(send)
}

fn drain(mut sink: impl Write, receive: mpsc::Receiver<Request>) {
    while let Ok(Request { record, done }) = receive.recv() {
        let result = sink.write_all(record.as_bytes());
        let written = result.is_ok();
        if !written {
            add_loss(1);
        }
        if done.is_none() {
            WARNING.store(false, Ordering::Release);
        }
        if written && LOST.load(Ordering::Relaxed) != 0 {
            let lost = LOST.swap(0, Ordering::Relaxed);
            if writeln!(sink, "chela-app: diagnostics lost: {lost}").is_err() {
                add_loss(lost);
            }
        }
        if let Some(done) = done {
            let _ = done.try_send(result);
        }
    }
}

fn add_loss(n: usize) {
    let mut previous = LOST.load(Ordering::Relaxed);
    loop {
        match LOST.compare_exchange_weak(
            previous,
            previous.saturating_add(n),
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            Ok(_) => return,
            Err(actual) => previous = actual,
        }
    }
}

pub(crate) fn warning(line: String) {
    if WARNING.swap(true, Ordering::Acquire) {
        add_loss(1);
        return;
    }
    let request = Request {
        record: line.into(),
        done: None,
    };
    if !WRITER
        .get()
        .and_then(Option::as_ref)
        .is_some_and(|send| send.try_send(request).is_ok())
    {
        add_loss(1);
        WARNING.store(false, Ordering::Release);
    }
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
    })
    .map_err(|e| match e {
        mpsc::TrySendError::Full(_) => Delivery::QueueFull,
        mpsc::TrySendError::Disconnected(_) => Delivery::Unavailable,
    })?;
    Ok(ack)
}

pub(crate) fn init() {
    WRITER.get_or_init(|| owned_stderr().and_then(start_writer).ok());
}

pub(crate) fn report(line: &'static str) -> Delivery {
    let Some(send) = WRITER.get().and_then(Option::as_ref) else {
        add_loss(1);
        return Delivery::Unavailable;
    };
    let ack = match enqueue(send, Record::Borrowed(line)) {
        Ok(ack) => ack,
        Err(delivery) => {
            add_loss(1);
            return delivery;
        }
    };
    // No retry, join or fallback: delivery cannot change the observed owner result.
    wait(ack, ACK_WAIT)
}

fn wait(ack: mpsc::Receiver<io::Result<()>>, deadline: Duration) -> Delivery {
    match ack.recv_timeout(deadline) {
        Ok(Ok(())) => Delivery::Written,
        Ok(Err(_)) => Delivery::WriteFailed,
        Err(mpsc::RecvTimeoutError::Timeout) => Delivery::AckElapsed,
        Err(mpsc::RecvTimeoutError::Disconnected) => Delivery::Unavailable,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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

        let send = start_writer(Broken).expect("start writer");
        for _ in 0..2 {
            let ack = enqueue(&send, Record::Borrowed("fixed test line\n")).expect("enqueue");
            assert_eq!(wait(ack, Duration::from_secs(2)), Delivery::WriteFailed);
        }
        // Closing the channel lets the worker finish restoring the count; do not sample it
        // while it is reporting the loss to the broken sink.
        let (send, receive) = mpsc::sync_channel(1);
        let request = Request {
            record: "failed warning\n".into(),
            done: None,
        };
        assert!(send.try_send(request).is_ok());
        drop(send);
        drain(Broken, receive);
        let (send, receive) = mpsc::sync_channel(1);
        let request = Request {
            record: "sink recovered\n".into(),
            done: None,
        };
        assert!(send.try_send(request).is_ok());
        drop(send);
        let mut output = Vec::new();
        drain(&mut output, receive);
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
}
