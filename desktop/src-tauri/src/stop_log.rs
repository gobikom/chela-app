//! Best-effort delivery of fixed teardown diagnostics, outside the native event loop.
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
    line: &'static str,
    done: mpsc::SyncSender<io::Result<()>>,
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
    while let Ok(Request { line, done }) = receive.recv() {
        // The static line includes its newline: do not split a record across writes.
        let result = sink.write_all(line.as_bytes());
        let _ = done.try_send(result);
    }
}

fn enqueue(
    send: &mpsc::SyncSender<Request>,
    line: &'static str,
) -> Option<mpsc::Receiver<io::Result<()>>> {
    let (done, ack) = mpsc::sync_channel(1);
    send.try_send(Request { line, done }).ok()?;
    Some(ack)
}

pub(crate) fn init() {
    WRITER.get_or_init(|| owned_stderr().and_then(start_writer).ok());
}

pub(crate) fn report(line: &'static str) {
    if let Some(ack) = WRITER
        .get()
        .and_then(Option::as_ref)
        .and_then(|send| enqueue(send, line))
    {
        // No retry, join or fallback: delivery cannot change the observed owner result.
        let _ = ack.recv_timeout(ACK_WAIT);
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
            let failure = enqueue(&send, "fixed test line\n")
                .expect("enqueue")
                .recv_timeout(Duration::from_secs(2))
                .expect("ack after failed write")
                .expect_err("failed write must not acknowledge success");
            assert_eq!(failure.kind(), io::ErrorKind::BrokenPipe);
        }
    }

    #[test]
    fn full_queue_rejects_a_request_without_waiting() {
        let (send, receive) = mpsc::sync_channel(1);
        let first = enqueue(&send, "first").expect("first request fits");
        assert!(enqueue(&send, "second").is_none());
        let request = receive.try_recv().expect("first request retained");
        assert_eq!(request.line, "first");
        assert!(matches!(first.try_recv(), Err(mpsc::TryRecvError::Empty)));
        drop(receive);
        assert!(enqueue(&send, "disconnected").is_none());
    }
}
