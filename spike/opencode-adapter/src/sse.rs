use axum::response::sse::{Event, KeepAlive, Sse};
use serde_json::{Value, json};
use std::{convert::Infallible, time::Duration};
use tokio::sync::broadcast;
use tokio_stream::{Stream, StreamExt, wrappers::BroadcastStream};

pub fn stream(
    rx: broadcast::Receiver<Value>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let connected = json!({"id":"evt_chela_connected","type":"server.connected","data":{}});
    let first = tokio_stream::once(Ok(Event::default().data(connected.to_string())));
    let events = BroadcastStream::new(rx)
        .filter_map(|item| item.ok().map(|v| Ok(Event::default().data(v.to_string()))));
    Sse::new(first.chain(events)).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("heartbeat"),
    )
}
