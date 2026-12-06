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
    done: mpsc::SyncSender<()>,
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
        let _ = writeln!(sink, "{line}");
        // Acknowledge completion, including errors; the owner may already have stopped waiting.
        let _ = done.try_send(());
    }
}

fn enqueue(send: &mpsc::SyncSender<Request>, line: &'static str) -> Option<mpsc::Receiver<()>> {
    let (done, ack) = mpsc::sync_channel(1);
    send.try_send(Request { line, done }).ok()?;
    Some(ack)
}

pub(crate) fn report(line: &'static str) {
    let writer = WRITER.get_or_init(|| owned_stderr().and_then(start_writer).ok());
    if let Some(ack) = writer.as_ref().and_then(|send| enqueue(send, line)) {
        // Never retry or join: a single writer and a single queued request bound stalled work.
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
            enqueue(&send, "fixed test line")
                .expect("enqueue")
                .recv_timeout(Duration::from_secs(2))
                .expect("ack after failed write");
        }
    }

    #[test]
    fn full_queue_rejects_a_request_without_waiting() {
        let (send, receive) = mpsc::sync_channel(1);
        let first = enqueue(&send, "first").expect("first request fits");
        assert!(enqueue(&send, "second").is_none());
        let request = receive.try_recv().expect("first request retained");
        assert_eq!(request.line, "first");
        assert_eq!(first.try_recv(), Err(mpsc::TryRecvError::Empty));
        drop(receive);
        assert!(enqueue(&send, "disconnected").is_none());
    }
}
