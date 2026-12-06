//! Best-effort delivery of desktop diagnostics, outside the native event loop.
use std::{
    fs::File,
    io::{self, Write},
    sync::{OnceLock, mpsc},
    thread,
    time::Duration,
};

const ACK_WAIT: Duration = Duration::from_millis(50);
static WRITER: OnceLock<Option<mpsc::SyncSender<Request>>> = OnceLock::new();

struct Request {
    record: Record,
    done: mpsc::SyncSender<io::Result<()>>,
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

enum Record {
    Stop(&'static str),
    Setup(String),
}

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
    let (send, receive) = mpsc::sync_channel(1);
    thread::Builder::new()
        .name("chela-stop-diagnostic".into())
        .spawn(move || drain(sink, receive))?;
    Ok(send)
}

fn drain(mut sink: impl Write, receive: mpsc::Receiver<Request>) {
    while let Ok(Request { record, done }) = receive.recv() {
        // Both variants already include the newline; never split a record across write calls.
        let line: &str = match &record {
            Record::Stop(line) => line,
            Record::Setup(line) => line.as_str(),
        };
        let _ = done.try_send(sink.write_all(line.as_bytes()));
    }
}

fn enqueue(
    send: &mpsc::SyncSender<Request>,
    record: Record,
) -> Result<mpsc::Receiver<io::Result<()>>, Delivery> {
    let (done, ack) = mpsc::sync_channel(1);
    send.try_send(Request { record, done })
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
    publish(Record::Stop(line))
}

pub(crate) fn report_setup(message: &str) -> Delivery {
    publish(Record::Setup(format!(
        "chela-app: {}\n",
        crate::diag::scrub(message)
    )))
}

fn publish(record: Record) -> Delivery {
    let Some(send) = WRITER.get().and_then(Option::as_ref) else {
        return Delivery::Unavailable;
    };
    let ack = match enqueue(send, record) {
        Ok(ack) => ack,
        Err(delivery) => return delivery,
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
            let ack = enqueue(&send, Record::Stop("fixed test line\n")).expect("enqueue");
            assert_eq!(wait(ack, Duration::from_secs(2)), Delivery::WriteFailed);
        }
    }

    #[test]
    fn full_queue_rejects_a_request_without_waiting() {
        let (send, receive) = mpsc::sync_channel(1);
        let first = enqueue(&send, Record::Stop("first\n")).expect("first request fits");
        assert_eq!(
            enqueue(&send, Record::Stop("second\n")).unwrap_err(),
            Delivery::QueueFull
        );
        let request = receive.try_recv().expect("first request retained");
        assert!(matches!(request.record, Record::Stop("first\n")));
        assert_eq!(wait(first, Duration::ZERO), Delivery::AckElapsed);
        drop(receive);
        assert_eq!(
            enqueue(&send, Record::Stop("disconnected\n")).unwrap_err(),
            Delivery::Unavailable
        );
    }
}
