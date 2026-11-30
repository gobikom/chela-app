use axum::response::sse::{Event, KeepAlive, Sse};
use serde_json::{Value, json};
use std::{convert::Infallible, time::Duration};
use tokio::sync::broadcast;
use tokio_stream::{
    Stream, StreamExt,
    wrappers::{BroadcastStream, errors::BroadcastStreamRecvError},
};

fn events(rx: broadcast::Receiver<Value>) -> impl Stream<Item = Result<Event, Infallible>> {
    BroadcastStream::new(rx)
        .map_while(|item| match item {
            Ok(v) => Some(Ok(Event::default().data(v.to_string()))),
            Err(BroadcastStreamRecvError::Lagged(n)) => {
                tracing::warn!(
                    dropped = n,
                    "SSE client lagged; closing stream for reconnect"
                );
                None
            }
        })
        .fuse()
}

pub fn stream(
    rx: broadcast::Receiver<Value>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let connected = json!({"id":"evt_chela_connected","type":"server.connected","data":{}});
    let first = tokio_stream::once(Ok(Event::default().data(connected.to_string())));
    Sse::new(first.chain(events(rx))).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("heartbeat"),
    )
}

#[tokio::test]
async fn sse_lag_closes_stream() {
    let (tx, rx) = broadcast::channel(1);
    let mut stream = events(rx);
    tx.send(json!(1)).unwrap();
    assert!(stream.next().await.unwrap().is_ok());
    tx.send(json!(2)).unwrap();
    tx.send(json!(3)).unwrap();
    assert!(stream.next().await.is_none());
    assert!(stream.next().await.is_none());
}
