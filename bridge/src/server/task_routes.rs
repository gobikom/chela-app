use super::*;
use axum::extract::Path;
use std::{collections::BTreeMap, sync::RwLock};

#[derive(Default)]
struct Entries {
    controllers: BTreeMap<u64, Arc<Controller>>,
    initial: Option<u64>,
}

#[derive(Default)]
pub(crate) struct Routes {
    entries: RwLock<Entries>,
    closed: Arc<AtomicBool>,
}

impl Routes {
    pub(crate) fn close(&self) {
        self.closed.store(true, Ordering::Relaxed);
    }

    #[cfg(test)]
    fn install(&self, task: u64, controller: Arc<Controller>) -> bool {
        self.publish(task, false, controller, |controller| (controller, ()))
            .is_ok()
    }

    pub(crate) fn publish<T, R>(
        &self,
        task: u64,
        initial: bool,
        owned: T,
        activate: impl FnOnce(T) -> (Arc<Controller>, R),
    ) -> std::result::Result<(Arc<Controller>, R), T> {
        let mut entries = self
            .entries
            .write()
            .unwrap_or_else(|error| error.into_inner());
        // Keep the initial alias tied to this ownership lifetime even after withdrawal.
        if entries.initial == Some(task) || (initial && entries.initial.is_some()) {
            return Err(owned);
        }
        let std::collections::btree_map::Entry::Vacant(slot) = entries.controllers.entry(task)
        else {
            return Err(owned);
        };
        let (controller, driver) = activate(owned);
        slot.insert(controller.clone());
        if initial {
            entries.initial = Some(task);
        }
        Ok((controller, driver))
    }

    fn lookup(&self, task: u64) -> Option<Arc<Controller>> {
        self.entries
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .controllers
            .get(&task)
            .cloned()
    }

    fn lookup_initial(&self) -> Option<Arc<Controller>> {
        let entries = self
            .entries
            .read()
            .unwrap_or_else(|error| error.into_inner());
        entries.controllers.get(&entries.initial?).cloned()
    }

    fn has_live_controller(&self) -> bool {
        !self.closed.load(Ordering::Relaxed)
            && self
                .entries
                .read()
                .unwrap_or_else(|error| error.into_inner())
                .controllers
                .values()
                .any(|controller| !controller.managed_closed())
    }

    pub(crate) fn withdraw(&self, task: u64, owner: &Arc<Controller>) {
        let mut entries = self
            .entries
            .write()
            .unwrap_or_else(|error| error.into_inner());
        if entries
            .controllers
            .get(&task)
            .is_some_and(|current| Arc::ptr_eq(current, owner))
        {
            entries.controllers.remove(&task);
        }
    }
}

struct TaskServer {
    guard: Arc<Guard>,
    routes: Arc<Routes>,
}

pub(crate) fn router(guard: Arc<Guard>, routes: Arc<Routes>) -> Router {
    Router::new()
        .route("/task/{id}/ws", get(ws))
        .route("/ws", get(initial))
        .route("/healthz", get(health))
        .with_state(Arc::new(TaskServer { guard, routes }))
}

fn decode(id: &str) -> Option<u64> {
    if id.len() != 16
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    {
        return None;
    }
    u64::from_str_radix(id, 16).ok()
}

async fn ws(
    State(server): State<Arc<TaskServer>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    upgrade_for(
        &server,
        &headers,
        upgrade,
        ControlRoute::Managed(server.routes.closed.clone()),
        |routes| decode(&id).and_then(|task| routes.lookup(task)),
    )
}

async fn initial(
    State(server): State<Arc<TaskServer>>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    // Keep late stopped-frame replay for the original legacy controller only.
    upgrade_for(
        &server,
        &headers,
        upgrade,
        ControlRoute::Legacy,
        Routes::lookup_initial,
    )
}

async fn health(State(server): State<Arc<TaskServer>>) -> Response {
    if server.routes.has_live_controller() {
        (StatusCode::OK, "ok").into_response()
    } else {
        (StatusCode::SERVICE_UNAVAILABLE, "stopped").into_response()
    }
}

fn upgrade_for(
    server: &TaskServer,
    headers: &HeaderMap,
    upgrade: WebSocketUpgrade,
    route: ControlRoute,
    lookup: impl FnOnce(&Routes) -> Option<Arc<Controller>>,
) -> Response {
    let protocol = match server.guard.check(headers) {
        Ok(protocol) => protocol,
        Err(status) => return status.into_response(),
    };
    let Some(controller) = lookup(&server.routes) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if route.rejects(&controller) {
        return StatusCode::NOT_FOUND.into_response();
    }
    controller_upgrade(controller, protocol, upgrade, route)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::child_owner::{Owner, Policy, State as ChildState, Supervisor, Terminal, pair};
    use futures_util::{SinkExt, StreamExt};
    use std::{
        pin::Pin,
        task::{Context, Poll},
        time::Duration,
    };
    use tokio::{net::TcpListener, sync::oneshot, time::timeout};
    use tokio_tungstenite::{
        MaybeTlsStream, WebSocketStream, connect_async,
        tungstenite::{Error, Message as ClientMessage, client::IntoClientRequest},
    };

    type Client = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
    const LIMIT: Duration = Duration::from_secs(5);
    const TOKEN: &str = "private-fixture-token";

    struct Fixture {
        _owner: Owner,
        supervisor: Supervisor,
        controller: Arc<Controller>,
        received: mpsc::Receiver<UiCommand>,
        closing: Arc<AtomicBool>,
    }

    fn fixture() -> Fixture {
        let (owner, supervisor) = pair(Policy::default()).unwrap();
        let child = owner.observer();
        let (commands, received) = mpsc::channel(4);
        let (events, _) = broadcast::channel(4);
        let (stopped, _) = watch::channel(None);
        let (approval, _) = watch::channel(false);
        let closing = Arc::new(AtomicBool::new(false));
        Fixture {
            _owner: owner,
            supervisor,
            controller: Arc::new(Controller {
                child,
                busy: AtomicBool::new(false),
                commands,
                events,
                stopped,
                approval,
                closing: closing.clone(),
                managed_stopping: AtomicBool::new(false),
                managed_active: watch::channel(false).0,
            }),
            received,
            closing,
        }
    }

    async fn connect(port: u16, id: &str, authenticate: bool) -> Result<Client> {
        let endpoint = format!("ws://127.0.0.1:{port}/task/{id}/ws");
        let mut request = endpoint.into_client_request()?;
        request
            .headers_mut()
            .insert("origin", format!("http://127.0.0.1:{port}").parse()?);
        if authenticate {
            request.headers_mut().insert(
                "sec-websocket-protocol",
                format!("chela.v1.{TOKEN}").parse()?,
            );
        }
        let (socket, _) = timeout(LIMIT, connect_async(request)).await??;
        Ok(socket)
    }

    fn status(outcome: Result<Client>) -> u16 {
        let failure = outcome.expect_err("refused upgrade");
        match failure.downcast_ref::<Error>() {
            Some(Error::Http(response)) => response.status().as_u16(),
            other => panic!("unexpected upgrade outcome: {other:?}"),
        }
    }

    // Polling the sink proves the controller attached. A permanently blocked
    // write makes successful completion impossible and the cutoff observable.
    struct NonReader(Option<oneshot::Sender<()>>);

    impl Stream for NonReader {
        type Item = std::result::Result<Message, std::io::Error>;

        fn poll_next(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Option<Self::Item>> {
            Poll::Pending
        }
    }

    impl Sink<Message> for NonReader {
        type Error = std::io::Error;

        fn poll_ready(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            if let Some(started) = self.0.take() {
                let _ = started.send(());
            }
            Poll::Pending
        }

        fn start_send(self: Pin<&mut Self>, _: Message) -> std::io::Result<()> {
            unreachable!("non-reader never admits a frame")
        }

        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Pending
        }

        fn poll_close(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Pending
        }
    }

    #[tokio::test(start_paused = true)]
    async fn managed_non_reader_cannot_extend_the_os_anchored_deadline() {
        let fixture = fixture();
        let controller = fixture.controller.clone();
        let (start, started) = oneshot::channel();
        let task = tokio::spawn(control(
            NonReader(Some(start)),
            Slot::new(controller.clone(), true),
            ControlRoute::Managed(Arc::default()),
        ));
        timeout(LIMIT, started).await.unwrap().unwrap();
        assert!(
            fixture
                .supervisor
                .publish(ChildState::Terminal(Terminal::Exited {
                    status: std::process::ExitStatus::default(),
                    stop: None,
                    recovered: false,
                }))
        );
        let deadline = controller.drain_deadline().unwrap();
        // Start this observer after part of the budget has already elapsed.
        tokio::time::sleep_until(deadline - Duration::from_millis(50)).await;
        assert!(!task.is_finished());
        let observer = controller.clone();
        let cutoff = deadline + Duration::from_millis(5);
        tokio::time::timeout_at(cutoff, async {
            let (ended, ()) = tokio::join!(task, observer.wait_for_managed_output());
            ended.unwrap();
        })
        .await
        .expect("the stalled writer and its observation share the original deadline");
        assert!(!*controller.managed_active.borrow());
    }

    #[tokio::test(start_paused = true)]
    async fn managed_explicit_stop_listener_close_and_unconfirmed_exit_skip_the_drain() {
        for action in 0..3 {
            let fixture = fixture();
            let controller = fixture.controller.clone();
            let listener = Arc::<AtomicBool>::default();
            let (start, started) = oneshot::channel();
            let task = tokio::spawn(control(
                NonReader(Some(start)),
                Slot::new(controller.clone(), true),
                ControlRoute::Managed(listener.clone()),
            ));
            timeout(LIMIT, started).await.unwrap().unwrap();
            let terminal = if action == 2 {
                Terminal::Unconfirmed {
                    stop: None,
                    last: crate::child_owner::Failure::SupervisorEnded,
                    recovered: false,
                }
            } else {
                Terminal::Exited {
                    status: std::process::ExitStatus::default(),
                    stop: None,
                    recovered: false,
                }
            };
            assert!(fixture.supervisor.publish(ChildState::Terminal(terminal)));
            match action {
                0 => controller.stop_managed_output(),
                1 => listener.store(true, Ordering::Relaxed),
                _ => {}
            }
            timeout(FENCE_POLL * 2, task)
                .await
                .expect("hard fence left the stalled writer in its drain window")
                .unwrap();
        }
    }

    #[tokio::test]
    async fn guarded_task_routes_isolate_controller_slots_and_retire_exact_owner() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let routes = Arc::new(Routes::default());
        let a = fixture();
        let mut b = fixture();
        let foreign = fixture();
        assert!(
            routes
                .publish(1, true, a.controller.clone(), |controller| (controller, ()))
                .is_ok()
        );
        assert!(routes.install(2, b.controller.clone()));
        assert!(!routes.install(2, foreign.controller.clone()));
        let app = router(Arc::new(Guard::new(TOKEN.into(), port)), routes.clone());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        assert_eq!(status(connect(port, "0000000000000003", false).await), 401);
        assert_eq!(status(connect(port, "0000000000000003", true).await), 404);
        let mut a_socket = connect(port, "0000000000000001", true).await.unwrap();
        let mut b_socket = connect(port, "0000000000000002", true).await.unwrap();
        assert_eq!(status(connect(port, "0000000000000002", true).await), 409);
        routes.withdraw(2, &foreign.controller);
        assert!(Arc::ptr_eq(&routes.lookup(2).unwrap(), &b.controller));
        assert!(matches!(
            timeout(LIMIT, a_socket.next()).await,
            Ok(Some(Ok(ClientMessage::Text(_))))
        ));

        assert!(a.supervisor.publish(ChildState::Terminal(Terminal::Exited {
            status: std::process::ExitStatus::default(),
            stop: None,
            recovered: false,
        })));
        assert!(a.controller.stopped.borrow().is_none());
        assert_eq!(status(connect(port, "0000000000000001", true).await), 404);
        assert!(routes.has_live_controller());
        let lone = Routes::default();
        assert!(lone.install(1, a.controller.clone()));
        assert!(!lone.has_live_controller());
        a_socket
            .send(ClientMessage::text(r#"{"type":"prompt","text":"late A"}"#))
            .await
            .unwrap();
        a_socket
            .send(ClientMessage::Ping(Vec::new().into()))
            .await
            .unwrap();
        assert!(matches!(
            timeout(LIMIT, a_socket.next()).await,
            Ok(Some(Ok(ClientMessage::Pong(_))))
        ));
        b_socket
            .send(ClientMessage::text(r#"{"type":"prompt","text":"only B"}"#))
            .await
            .unwrap();
        assert!(matches!(
            timeout(LIMIT, b.received.recv()).await.unwrap(),
            Some(UiCommand::Prompt { text }) if text == "only B"
        ));
        assert!(
            a.controller
                .events
                .send(UiEvent::AgentStopped {
                    reason: "fixture ended".into()
                })
                .is_ok()
        );
        timeout(LIMIT, async {
            while let Some(Ok(_)) = a_socket.next().await {}
        })
        .await
        .expect("managed socket survived owner terminal");

        routes.withdraw(1, &a.controller);
        a.closing.store(true, Ordering::Relaxed);
        assert!(!routes.install(1, foreign.controller.clone()));
        assert!(routes.lookup_initial().is_none());
        assert_eq!(status(connect(port, "0000000000000001", true).await), 404);
        let mut a = a;
        assert!(a.received.try_recv().is_err());
        b.controller.stopped.send_replace(Some("ended".into()));
        assert!(!routes.has_live_controller());
        assert_eq!(status(connect(port, "0000000000000002", true).await), 404);
        b.controller.stopped.send_replace(None);
        drop(b.received);
        assert!(!routes.has_live_controller());
        assert_eq!(status(connect(port, "0000000000000002", true).await), 404);
        server.abort();
    }
}
