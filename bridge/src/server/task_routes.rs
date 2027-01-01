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
    use super::super::parse_controller_command;
    use super::*;
    use crate::child_owner::{
        Owner, Policy, State as ChildState, StopCause, Supervisor, Terminal, pair,
    };
    use futures_util::{SinkExt, StreamExt};
    use std::{
        collections::VecDeque,
        pin::Pin,
        sync::{Mutex, atomic::AtomicUsize},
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

    impl Fixture {
        fn publish_natural_exit(&self) {
            let terminal = Terminal::Exited {
                status: std::process::ExitStatus::default(),
                stop: None,
                recovered: false,
            };
            assert!(self.supervisor.publish(ChildState::Terminal(terminal)));
        }
    }

    fn fixture() -> Fixture {
        fixture_with(true)
    }

    const TASK_INFO: &str = r#"{"type":"task_info","folder":"/w","sandbox":null}"#;

    fn info() -> serde_json::Value {
        serde_json::from_str(TASK_INFO).unwrap()
    }

    /// The attach snapshot of an empty changed-files list (item 5), right after `task_info`.
    fn no_changes() -> serde_json::Value {
        serde_json::json!({"type":"changed_files","files":[],"more":0,"outside":0,"unshown":0,"unlisted":false})
    }

    fn fixture_with(approval_channel: bool) -> Fixture {
        let (owner, supervisor) = pair(Policy::default()).unwrap();
        let child = crate::child_owner::Watched::of(owner.observer());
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
                sandbox_unavailable: watch::channel(false).0,
                changes: watch::channel(Default::default()).0,
                usage: watch::channel(Default::default()).0,
                turn: watch::channel(Default::default()).0,
                published: watch::channel(crate::lifecycle::Published {
                    info: TASK_INFO.into(),
                    no_approval_notice: !approval_channel,
                    switch_from: None,
                    can_compact: false,
                    can_goal: false,
                    can_bg: false,
                    can_bg_stop: false,
                    can_steer: false,
                    compact_generation: 0,
                })
                .1,
                safety: watch::channel(None).1,
                offered: None,
                closing: closing.clone(),
                prompt_admission: Arc::default(),
                managed_close_by: std::sync::OnceLock::new(),
                managed_active: watch::channel(false).0,
            }),
            received,
            closing,
        }
    }

    async fn connect(port: u16, id: &str, authenticate: bool) -> Result<Client> {
        connect_path(port, &format!("task/{id}/ws"), authenticate).await
    }

    async fn connect_path(port: u16, path: &str, authenticate: bool) -> Result<Client> {
        let endpoint = format!("ws://127.0.0.1:{port}/{path}");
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

    #[test]
    fn managed_prompt_parser_checks_route_id_fields_and_bytes() {
        let managed = ControlRoute::Managed(Arc::default());
        let envelope = |id, text: &str| {
            serde_json::json!({"type":"managed_prompt","id":id,"text":text}).to_string()
        };
        let at_limit = "ก".repeat(21_674) + "aa"; // MAX_TEXT bytes
        let allowed = envelope(1, &at_limit);
        assert!(
            matches!(parse_controller_command(&allowed, &managed), Ok((_, Some(id))) if id.get() == 1)
        );
        assert_eq!(
            parse_controller_command(&allowed, &ControlRoute::Legacy),
            Err("bad_command")
        );
        for rejected in [
            envelope(0, "fixture"),
            envelope(1, &(at_limit + "b")),
            r#"{"type":"managed_prompt","id":1,"text":"fixture","extra":true}"#.into(),
        ] {
            assert!(matches!(
                parse_controller_command(&rejected, &managed),
                Err("bad_command")
            ));
        }
    }

    /// #488: a managed prompt may say what the person sees of it, bounded; anything else in `shown` is refused.
    #[test]
    fn managed_prompt_may_carry_a_bounded_shown_with_a_known_note() {
        let managed = ControlRoute::Managed(Arc::default());
        let frame = |shown: serde_json::Value| {
            serde_json::json!({"type":"managed_prompt","id":3,"text":"ctx + typed","shown":shown})
                .to_string()
        };
        match parse_controller_command(
            &frame(serde_json::json!({"text":"typed","note":"codex"})),
            &managed,
        ) {
            Ok((
                UiCommand::Prompt {
                    text,
                    shown: Some(shown),
                    ..
                },
                Some(id),
            )) => {
                assert_eq!(
                    (text.as_str(), shown.text.as_str(), id.get()),
                    ("ctx + typed", "typed", 3)
                );
                assert_eq!(shown.note, Some(crate::journal::Note::Codex));
            }
            other => panic!("{other:?}"),
        }
        for bad in [
            serde_json::json!({"text":"t","note":"closed"}),
            serde_json::json!({"text":"t","extra":1}),
            serde_json::json!({"note":"codex"}),
            serde_json::json!({"text":"x".repeat(crate::journal::SHOWN_MAX + 1)}),
        ] {
            assert!(
                matches!(
                    parse_controller_command(&frame(bad), &managed),
                    Err("bad_command")
                ),
                "a bad shown was accepted"
            );
        }
    }

    /// #568: the envelope may say the loosest level the prompt may be written at, and nothing else.
    #[test]
    fn managed_prompt_may_carry_a_whole_and_known_limit() {
        let managed = ControlRoute::Managed(Arc::default());
        let frame = |limit: serde_json::Value| {
            serde_json::json!({"type":"managed_prompt","id":3,"text":"t","limit":limit}).to_string()
        };
        assert!(matches!(
            parse_controller_command(
                &frame(serde_json::json!({"sandbox":"read-only","ask":true})),
                &managed,
            ),
            Ok((
                UiCommand::Prompt {
                    limit: Some(crate::protocol::SafetyLevel {
                        sandbox: crate::wire::SandboxPreset::ReadOnly,
                        ask: true,
                    }),
                    ..
                },
                Some(_),
            ))
        ));
        for bad in [
            serde_json::json!({"sandbox":"read-only"}),
            serde_json::json!({"ask":false}),
            serde_json::json!({"sandbox":"danger-full-access","ask":false}),
            serde_json::json!({"sandbox":"anything","ask":false}),
            serde_json::json!({"sandbox":"read-only","ask":"yes"}),
            serde_json::json!({"sandbox":"read-only","ask":false,"extra":1}),
            serde_json::json!("read-only"),
        ] {
            assert!(
                matches!(
                    parse_controller_command(&frame(bad.clone()), &managed),
                    Err("bad_command")
                ),
                "{bad} was accepted"
            );
        }
    }

    #[test]
    fn managed_prompt_with_a_skill_is_checked_like_a_skill_prompt() {
        let managed = ControlRoute::Managed(Arc::default());
        let envelope = |text: &str, skill: serde_json::Value| {
            serde_json::json!({"type":"managed_prompt","id":7,"text":text,"skill":skill})
                .to_string()
        };
        // A listed-shape name with arguments, and with none (chela's `$ARGUMENTS` may be empty).
        for text in ["src/app", "", "  "] {
            match parse_controller_command(&envelope(text, "review:quick".into()), &managed) {
                Ok((
                    UiCommand::Prompt {
                        text: sent, skill, ..
                    },
                    Some(id),
                )) => {
                    assert_eq!(
                        (sent.as_str(), skill.as_deref(), id.get()),
                        (text, Some("review:quick"), 7)
                    );
                }
                other => panic!("{other:?}"),
            }
        }
        // No `skill` member is the old frame: blank text is still refused.
        assert!(matches!(
            parse_controller_command(r#"{"type":"managed_prompt","id":7,"text":""}"#, &managed),
            Err("bad_command")
        ));
        for bad in ["Bad Name", "", "../x", "a b", &"a".repeat(65)] {
            assert!(
                matches!(
                    parse_controller_command(&envelope("x", bad.into()), &managed),
                    Err("bad_command")
                ),
                "{bad}"
            );
        }
        assert!(matches!(
            parse_controller_command(&envelope("x", 3.into()), &managed),
            Err("bad_command")
        ));
        // The size limit holds for a skill's arguments too.
        let over = "a".repeat(crate::protocol::MAX_TEXT + 1);
        assert!(matches!(
            parse_controller_command(&envelope(&over, "deploy".into()), &managed),
            Err("bad_command")
        ));
    }

    #[tokio::test]
    async fn managed_prompt_receipt_tracks_queue_admission_across_natural_exit() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let routes = Arc::new(Routes::default());
        let mut task = fixture();
        assert!(routes.install(1, task.controller.clone()));
        let app = router(Arc::new(Guard::new(TOKEN.into(), port)), routes);
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut socket = connect(port, "0000000000000001", true).await.unwrap();
        let next = |message: Option<std::result::Result<ClientMessage, Error>>| {
            serde_json::from_str::<serde_json::Value>(message.unwrap().unwrap().to_text().unwrap())
                .unwrap()
        };
        assert_eq!(
            next(timeout(LIMIT, socket.next()).await.unwrap())["type"],
            "approval_status"
        );
        assert_eq!(next(timeout(LIMIT, socket.next()).await.unwrap()), info());
        assert_eq!(
            next(timeout(LIMIT, socket.next()).await.unwrap()),
            no_changes()
        );
        socket
            .send(ClientMessage::text(
                r#"{"type":"managed_prompt","id":1,"text":"live"}"#,
            ))
            .await
            .unwrap();
        assert_eq!(
            next(timeout(LIMIT, socket.next()).await.unwrap()),
            serde_json::json!({"type":"managed_prompt_queued","id":1})
        );
        // The managed envelope's own number goes with it, for what may be said about it later.
        assert!(matches!(
            task.received.try_recv(),
            Ok(UiCommand::Prompt { text, skill: None, shown: None, limit: None, ticket: Some(t), .. })
                if text == "live" && t.id == 1 && t.socket != 0
        ));

        // Seal independently of the other retirement checks, so the socket must reach the
        // admission lock. The fixture's receiver is the driver's end of the queue.
        *task.controller.prompt_admission.lock().unwrap() = true;
        socket
            .send(ClientMessage::text(
                r#"{"type":"managed_prompt","id":2,"text":"sealed"}"#,
            ))
            .await
            .unwrap();
        // No admission receipt may precede the Pong for the refused prompt.
        barrier(&mut socket).await;
        assert_eq!(
            task.received.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        );

        task.publish_natural_exit();
        assert!(task.controller.child.try_terminal().is_some());
        socket
            .send(ClientMessage::text(
                r#"{"type":"managed_prompt","id":3,"text":"racing"}"#,
            ))
            .await
            .unwrap();
        // Pong follows input consumption on this same socket, without relying on a delay.
        socket
            .send(ClientMessage::Ping(Vec::new().into()))
            .await
            .unwrap();
        assert!(matches!(
            timeout(LIMIT, socket.next()).await.unwrap(),
            Some(Ok(ClientMessage::Pong(_)))
        ));
        assert_eq!(
            task.received.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        );
        task.controller
            .events
            .send(UiEvent::AgentStopped {
                reason: crate::protocol::StopReason::ChelaEnded,
            })
            .unwrap();
        assert_eq!(
            next(timeout(LIMIT, socket.next()).await.unwrap())["type"],
            "agent_stopped"
        );
        // The socket stays open after the tail (read-only); the task's close ends it.
        barrier(&mut socket).await;
        task.closing.store(true, Ordering::Relaxed);
        assert!(matches!(
            timeout(LIMIT, socket.next()).await.unwrap(),
            Some(Ok(ClientMessage::Close(_)))
        ));
        assert_eq!(
            task.received.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        );
        server.abort();
    }

    async fn legacy_fixture() -> (Fixture, u16, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let routes = Arc::new(Routes::default());
        let task = fixture();
        assert!(
            routes
                .publish(1, true, task.controller.clone(), |c| (c, ()))
                .is_ok()
        );
        let app = router(Arc::new(Guard::new(TOKEN.into(), port)), routes);
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (task, port, server)
    }

    async fn frame(socket: &mut Client) -> serde_json::Value {
        let message = timeout(LIMIT, socket.next()).await.unwrap();
        serde_json::from_str(message.unwrap().unwrap().to_text().unwrap()).unwrap()
    }

    /// Ping to Pong on one socket proves earlier frames were consumed, without a delay.
    async fn barrier(socket: &mut Client) {
        socket
            .send(ClientMessage::Ping(Vec::new().into()))
            .await
            .unwrap();
        assert!(matches!(
            timeout(LIMIT, socket.next()).await.unwrap(),
            Some(Ok(ClientMessage::Pong(_)))
        ));
    }

    #[tokio::test]
    async fn attach_sends_the_unavailable_notice_only_without_the_channel() {
        for channel in [true, false] {
            for legacy in [true, false] {
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let port = listener.local_addr().unwrap().port();
                let routes = Arc::new(Routes::default());
                let task = fixture_with(channel);
                if legacy {
                    assert!(
                        routes
                            .publish(1, true, task.controller.clone(), |c| (c, ()))
                            .is_ok()
                    );
                } else {
                    assert!(routes.install(1, task.controller.clone()));
                }
                let app = router(Arc::new(Guard::new(TOKEN.into(), port)), routes);
                let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
                let path = if legacy {
                    "ws"
                } else {
                    "task/0000000000000001/ws"
                };
                let mut socket = connect_path(port, path, true).await.unwrap();
                assert_eq!(
                    frame(&mut socket).await,
                    serde_json::json!({"type":"approval_status","waiting":false}),
                    "channel={channel} legacy={legacy}"
                );
                // Exactly one task_info, right after approval_status (AC8).
                assert_eq!(frame(&mut socket).await, info(), "legacy={legacy}");
                assert_eq!(frame(&mut socket).await, no_changes(), "legacy={legacy}");
                if !channel {
                    assert_eq!(
                        frame(&mut socket).await,
                        serde_json::json!({"type":"activity","category":"approval_channel_unavailable"}),
                        "legacy={legacy}"
                    );
                }
                // Nothing else was queued before the Pong.
                barrier(&mut socket).await;
                server.abort();
            }
        }
    }

    /// chela reports the downgrade at startup, before any socket: a late joiner still sees the
    /// notice once, and a socket that saw it live does not get it twice.
    #[tokio::test]
    async fn sandbox_notice_reaches_each_socket_once() {
        let notice = serde_json::json!({"type":"activity","category":"sandbox_unavailable"});
        for legacy in [true, false] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let routes = Arc::new(Routes::default());
            let task = fixture();
            if legacy {
                assert!(
                    routes
                        .publish(1, true, task.controller.clone(), |c| (c, ()))
                        .is_ok()
                );
            } else {
                assert!(routes.install(1, task.controller.clone()));
            }
            let app = router(Arc::new(Guard::new(TOKEN.into(), port)), routes);
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let path = if legacy {
                "ws"
            } else {
                "task/0000000000000001/ws"
            };
            // Live: published to the flag first, then broadcast (as the driver does).
            let mut live = connect_path(port, path, true).await.unwrap();
            assert_eq!(frame(&mut live).await["type"], "approval_status");
            assert_eq!(frame(&mut live).await, info());
            assert_eq!(frame(&mut live).await, no_changes());
            barrier(&mut live).await;
            task.controller.sandbox_unavailable.send_replace(true);
            task.controller.events.send(SANDBOX_NOTICE).unwrap();
            assert_eq!(frame(&mut live).await, notice, "legacy={legacy}");
            task.controller.events.send(SANDBOX_NOTICE).unwrap();
            barrier(&mut live).await; // the repeat was skipped
            drop(live);
            // Late joiner: the flag alone replays it once on attach.
            let mut late = connect_path(port, path, true).await.unwrap();
            assert_eq!(frame(&mut late).await["type"], "approval_status");
            assert_eq!(frame(&mut late).await, info());
            assert_eq!(frame(&mut late).await, no_changes());
            assert_eq!(frame(&mut late).await, notice, "legacy={legacy}");
            task.controller.events.send(SANDBOX_NOTICE).unwrap();
            barrier(&mut late).await; // a queued broadcast copy is skipped too
            server.abort();
        }
    }

    #[tokio::test]
    async fn token_usage_is_sent_live_and_snapshotted_for_a_late_socket() {
        let (task, port, server) = legacy_fixture().await;
        let task_path = "task/0000000000000001/ws";
        let mut live = connect_path(port, task_path, true).await.unwrap();
        let attach = async |socket: &mut Client| {
            assert_eq!(frame(socket).await["type"], "approval_status");
            assert_eq!(frame(socket).await, info());
            assert_eq!(frame(socket).await, no_changes());
        };
        attach(&mut live).await;
        barrier(&mut live).await;
        let call = serde_json::json!({"type":"provider_usage","input_tokens":12,"output_tokens":3});
        task.controller
            .usage
            .send_if_modified(|totals| totals.observe(&call));
        let usage = serde_json::json!({"type":"task_usage","read":12,"written":3,"missing":false,"helpers":false,"continued":false});
        assert_eq!(frame(&mut live).await, usage);
        // The task route admits one controller. Wait for this socket to release it before reattaching.
        live.close(None).await.unwrap();
        timeout(LIMIT, async {
            while task.controller.busy.load(Ordering::SeqCst) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let mut late = connect_path(port, task_path, true).await.unwrap();
        attach(&mut late).await;
        assert_eq!(frame(&mut late).await, usage);
        barrier(&mut late).await;
        server.abort();
    }

    /// The host checks a `set_model` itself: only a model of the catalog that this task's chela
    /// can run is queued for chela, whatever the page sends.
    #[tokio::test]
    async fn set_model_is_checked_by_the_host() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let routes = Arc::new(Routes::default());
        let mut task = fixture();
        let offered = [
            "glm-5.2",
            "glm-5.3",
            "moonshot/kimi-k3",
            "chatgpt-codex/gpt-6.2",
            "agent/claude-sonnet-5",
        ];
        let controller = Arc::get_mut(&mut task.controller).unwrap();
        let mut published = controller.published.borrow().clone();
        published.switch_from = Some("glm-5.2".into());
        controller.published = watch::channel(published).1;
        controller.offered = Some(Arc::new(move |model: &str| offered.contains(&model)));
        assert!(
            routes
                .publish(1, true, task.controller.clone(), |c| (c, ()))
                .is_ok()
        );
        let app = router(Arc::new(Guard::new(TOKEN.into(), port)), routes);
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut socket = connect_path(port, "ws", true).await.unwrap();
        for _ in 0..3 {
            frame(&mut socket).await;
        }
        let set = |model: &str| {
            let request = model.replace(['/', '.'], "-");
            ClientMessage::text(
                serde_json::json!({"type":"set_model","model":model,"request":request}).to_string(),
            )
        };
        for (model, code) in [
            // Another service that needs its own API key: chela was given only the start one.
            ("moonshot/kimi-k3", "restart_required"),
            ("agent/claude-sonnet-5", "restart_required"),
            ("not-in-the-catalog", "invalid_model"),
        ] {
            socket.send(set(model)).await.unwrap();
            assert_eq!(
                frame(&mut socket).await,
                serde_json::json!({"type":"model_switch_result","code":code,
                    "request":model.replace(['/', '.'], "-")}),
                "{model}"
            );
        }
        barrier(&mut socket).await;
        assert!(task.received.try_recv().is_err(), "nothing reaches chela");
        for model in ["glm-5.3", "chatgpt-codex/gpt-6.2", "glm-5.2"] {
            socket.send(set(model)).await.unwrap();
            barrier(&mut socket).await;
            assert_eq!(
                timeout(LIMIT, task.received.recv()).await.unwrap(),
                Some(UiCommand::SetModel {
                    model: model.into(),
                    request: model.replace(['/', '.'], "-"),
                })
            );
        }
        // The model in use is always a way back, also when it is no longer offered.
        task.controller
            .turn
            .send_replace(crate::turn_view::TurnView {
                model: Some((
                    "turned-off".into(),
                    crate::models::Provider::for_id("glm-5.2"),
                )),
                ..Default::default()
            });
        socket.send(set("turned-off")).await.unwrap();
        barrier(&mut socket).await;
        assert!(matches!(
            timeout(LIMIT, task.received.recv()).await.unwrap(),
            Some(UiCommand::SetModel { model, .. }) if model == "turned-off"
        ));
        server.abort();
    }

    /// A socket that lags loses `model_switched` for good. What follows `events_lost` names the
    /// model in use and what is still pending, from the turn state. One thread and no await
    /// between the sends: the socket cannot read before the 4-event channel dropped the first.
    #[tokio::test(flavor = "current_thread")]
    async fn a_dropped_model_switch_is_told_again_after_events_lost() {
        let (task, port, server) = legacy_fixture().await;
        let mut socket = connect_path(port, "ws", true).await.unwrap();
        for _ in 0..3 {
            frame(&mut socket).await;
        }
        barrier(&mut socket).await;
        let (model, provider) = (
            "chatgpt-codex/gpt-6.2".to_owned(),
            crate::models::Provider::for_id("chatgpt-codex/gpt-6.2"),
        );
        task.controller
            .turn
            .send_replace(crate::turn_view::TurnView {
                model: Some((model.clone(), provider)),
                switches: vec![crate::protocol::PendingSwitch {
                    request: "next".into(),
                    model: "glm-5.3".into(),
                }],
                ..Default::default()
            });
        let events = &task.controller.events;
        events
            .send(UiEvent::ModelSwitched {
                model: model.clone(),
                provider,
            })
            .unwrap();
        for _ in 0..4 {
            events.send(UiEvent::TurnStarted).unwrap();
        }
        assert_eq!(
            frame(&mut socket).await,
            serde_json::json!({"type":"error","code":"events_lost"})
        );
        let mut seen = Vec::new();
        for _ in 0..7 {
            seen.push(frame(&mut socket).await);
        }
        barrier(&mut socket).await;
        assert!(
            seen.iter().all(|f| f["type"] != "model_switched"),
            "really dropped: {seen:?}"
        );
        let info = seen.iter().find(|f| f["type"] == "task_info").unwrap();
        assert_eq!(info["model"], model);
        assert_eq!(info["provider"], serde_json::to_value(provider).unwrap());
        assert_eq!(
            info["switch_pending"],
            serde_json::json!([{"request":"next","model":"glm-5.3"}])
        );
        server.abort();
    }

    #[tokio::test]
    async fn legacy_alias_ignores_the_managed_tail_and_still_queues() {
        let (mut task, port, server) = legacy_fixture().await;
        let mut socket = connect_path(port, "ws", true).await.unwrap();
        assert_eq!(frame(&mut socket).await["type"], "approval_status");
        assert_eq!(frame(&mut socket).await, info());
        assert_eq!(frame(&mut socket).await, no_changes());
        // Both events share a FIFO broadcast: receiving the marker first proves the tail
        // was skipped, not merely still waiting to be read.
        task.controller
            .events
            .send(UiEvent::ManagedPromptTail)
            .unwrap();
        let marker = UiEvent::Text {
            text: "still live".into(),
        };
        task.controller.events.send(marker.clone()).unwrap();
        assert_eq!(
            frame(&mut socket).await,
            serde_json::to_value(marker).unwrap()
        );
        socket
            .send(ClientMessage::text(r#"{"type":"prompt","text":"live"}"#))
            .await
            .unwrap();
        barrier(&mut socket).await;
        assert_eq!(
            task.received.try_recv(),
            Ok(UiCommand::Prompt {
                ticket: None,
                shown: None,
                text: "live".into(),
                skill: None,
                file_ids: vec![],
                limit: None,
            })
        );
        server.abort();
    }

    #[tokio::test]
    async fn legacy_alias_refuses_commands_after_retirement_and_keeps_replay() {
        let (mut task, port, server) = legacy_fixture().await;
        let mut socket = connect_path(port, "ws", true).await.unwrap();
        assert_eq!(frame(&mut socket).await["type"], "approval_status");
        assert_eq!(frame(&mut socket).await, info());
        assert_eq!(frame(&mut socket).await, no_changes());
        task.publish_natural_exit();
        assert!(task.controller.child.try_terminal().is_some());
        socket
            .send(ClientMessage::text(r#"{"type":"prompt","text":"late"}"#))
            .await
            .unwrap();
        assert_eq!(
            frame(&mut socket).await,
            serde_json::json!({"type":"error","code":"agent_stopped"})
        );
        // The socket stays open and readable.
        barrier(&mut socket).await;
        assert_eq!(
            task.received.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        );
        // A reconnect after retirement still replays the stop frame first.
        task.controller
            .stopped
            .send_replace(Some(crate::protocol::StopReason::ChelaEnded));
        socket.close(None).await.unwrap();
        while timeout(LIMIT, socket.next()).await.unwrap().is_some() {}
        // The slot frees when the server side finishes; poll the upgrade, bounded.
        let mut again = timeout(LIMIT, async {
            loop {
                match connect_path(port, "ws", true).await {
                    Ok(socket) => break socket,
                    Err(_) => tokio::task::yield_now().await,
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(frame(&mut again).await["type"], "agent_stopped");
        server.abort();
    }

    /// Reads frames until the `agent_stopped` error reply to a refused command. Any other
    /// frame must be the stop replay itself; the whole read is bounded by `LIMIT`.
    async fn refusal(socket: &mut Client) {
        for _ in 0..3 {
            let reply = frame(socket).await;
            if reply == serde_json::json!({"type":"error","code":"agent_stopped"}) {
                return;
            }
            assert_eq!(reply["type"], "agent_stopped", "{reply}");
        }
        panic!("no agent_stopped error reply to the refused command");
    }

    /// The other two arms of `retired_for_commands`, with no terminal observed: a stop that
    /// was selected (`claim_command` is `None`) and a published `stopped` reason.
    #[tokio::test]
    async fn legacy_alias_refuses_commands_after_stop_selected() {
        // (a) A stop is selected but the child has not reached a terminal.
        let (mut task, port, server) = legacy_fixture().await;
        let mut socket = connect_path(port, "ws", true).await.unwrap();
        assert_eq!(frame(&mut socket).await["type"], "approval_status");
        assert_eq!(frame(&mut socket).await, info());
        assert_eq!(frame(&mut socket).await, no_changes());
        // `Requested` takes the supervisor stop, which closes `claim_command`.
        task.supervisor.select_stop(StopCause::Requested);
        assert!(task.controller.child.try_terminal().is_none());
        assert!(task.controller.child.claim_command().is_none());
        socket
            .send(ClientMessage::text(r#"{"type":"prompt","text":"late"}"#))
            .await
            .unwrap();
        refusal(&mut socket).await;
        barrier(&mut socket).await;
        assert_eq!(
            task.received.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        );
        server.abort();

        // (b) The stop reason is published, with no terminal and no selected stop.
        let (mut task, port, server) = legacy_fixture().await;
        let mut socket = connect_path(port, "ws", true).await.unwrap();
        assert_eq!(frame(&mut socket).await["type"], "approval_status");
        assert_eq!(frame(&mut socket).await, info());
        assert_eq!(frame(&mut socket).await, no_changes());
        task.controller
            .stopped
            .send_replace(Some(crate::protocol::StopReason::ChelaEnded));
        assert!(task.controller.child.try_terminal().is_none());
        assert!(task.controller.child.claim_command().is_some());
        socket
            .send(ClientMessage::text(r#"{"type":"prompt","text":"late"}"#))
            .await
            .unwrap();
        refusal(&mut socket).await;
        barrier(&mut socket).await;
        assert_eq!(
            task.received.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        );
        server.abort();
    }

    // A non-reader blocks every write, making the cutoff observable.
    enum TestSocket<'a> {
        NonReader(Option<oneshot::Sender<()>>),
        Writable(&'a AtomicUsize, &'a Mutex<Vec<Message>>, bool),
        Scripted(&'a Mutex<VecDeque<Message>>, &'a Mutex<Vec<Message>>),
    }

    impl Stream for TestSocket<'_> {
        type Item = std::result::Result<Message, std::io::Error>;

        fn poll_next(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Option<Self::Item>> {
            if let Self::Scripted(reads, _) = *self
                && let Some(message) = reads.lock().unwrap().pop_front()
            {
                return Poll::Ready(Some(Ok(message)));
            }
            if let Self::Writable(reads, writes, acknowledge_close) = *self {
                if reads.fetch_add(1, Ordering::Relaxed) == 0 {
                    return Poll::Ready(Some(Ok(Message::text(
                        r#"{"type":"managed_prompt","id":3,"text":"cannot enqueue"}"#,
                    ))));
                }
                if acknowledge_close
                    && let Some(Message::Close(close)) = writes.lock().unwrap().last()
                {
                    return Poll::Ready(Some(Ok(Message::Close(close.clone()))));
                }
            }
            Poll::Pending
        }
    }

    impl Sink<Message> for TestSocket<'_> {
        type Error = std::io::Error;

        fn poll_ready(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            let Self::NonReader(started) = &mut *self else {
                return Poll::Ready(Ok(()));
            };
            if let Some(started) = started.take() {
                let _ = started.send(());
            }
            Poll::Pending
        }

        fn start_send(self: Pin<&mut Self>, message: Message) -> std::io::Result<()> {
            let writes = match *self {
                Self::Writable(_, writes, _) | Self::Scripted(_, writes) => writes,
                Self::NonReader(_) => unreachable!("non-reader"),
            };
            writes.lock().unwrap().push(message);
            Ok(())
        }

        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            match *self {
                Self::Writable(..) | Self::Scripted(..) => Poll::Ready(Ok(())),
                Self::NonReader(_) => Poll::Pending,
            }
        }

        fn poll_close(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            self.poll_flush(cx)
        }
    }

    #[tokio::test(start_paused = true)]
    async fn managed_non_reader_cannot_extend_the_os_anchored_deadline() {
        let fixture = fixture();
        let controller = fixture.controller.clone();
        let (start, started) = oneshot::channel();
        let task = tokio::spawn(control(
            TestSocket::NonReader(Some(start)),
            Slot::new(controller.clone(), true),
            ControlRoute::Managed(Arc::default()),
        ));
        timeout(LIMIT, started).await.unwrap().unwrap();
        fixture.publish_natural_exit();
        let deadline = controller.drain_deadline().unwrap();
        // Start this observer after part of the budget has already elapsed.
        tokio::time::sleep_until(deadline - Duration::from_millis(50)).await;
        assert!(!task.is_finished());
        let observer = controller.clone();
        let cutoff = deadline + Duration::from_millis(5);
        tokio::time::timeout_at(cutoff, observer.wait_for_managed_output())
            .await
            .expect("the observation ends at the original deadline despite the stalled writer");
        // The socket outlives the stop (preview); only the task's close ends it, stalled writer or not.
        assert!(!task.is_finished());
        fixture.closing.store(true, Ordering::Relaxed);
        task.await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn managed_pending_reservation_yields_to_the_ordered_tail() {
        let mut fixture = fixture();
        let controller = fixture.controller.clone();
        let controller = &controller;
        let queued = UiCommand::Prompt {
            ticket: None,
            shown: None,
            text: "already queued".into(),
            skill: None,
            file_ids: vec![],
            limit: None,
        };
        let capacity = controller.commands.max_capacity();
        for _ in 0..capacity {
            controller.commands.try_send(queued.clone()).unwrap();
        }
        let (reads, writes) = (AtomicUsize::new(0), Mutex::new(Vec::new()));
        let mut active = std::pin::pin!(control(
            TestSocket::Writable(&reads, &writes, true),
            Slot::new(controller.clone(), true),
            ControlRoute::Managed(Arc::default()),
        ));
        assert!(futures_util::poll!(&mut active).is_pending());
        // The frame was read once and the loop is pending on the full queue.
        assert_eq!(reads.load(Ordering::Relaxed), 1);
        // The attach frames: approval_status, task_info and changed_files.
        assert_eq!(writes.lock().unwrap().len(), 3);
        assert_eq!(controller.commands.capacity(), 0);
        assert!(controller.child.try_terminal().is_none());
        fixture.publish_natural_exit();
        let expected = [
            UiEvent::TurnStarted,
            UiEvent::Text {
                text: "last reply".into(),
            },
            UiEvent::TurnEnded {
                stop_reason: "done".into(),
            },
            UiEvent::AgentStopped {
                reason: crate::protocol::StopReason::ChelaEnded,
            },
        ]
        .into_iter()
        .map(|event| {
            let json = to_json(&event);
            controller.events.send(event).unwrap();
            Message::text(json)
        })
        .collect::<Vec<_>>();
        let early = controller.drain_deadline().unwrap() - FENCE_POLL;
        // The tail is flushed ahead of the deadline: the observation resolves, the socket stays open.
        tokio::select! {
            biased;
            observed = tokio::time::timeout_at(early, controller.wait_for_managed_output()) => {
                observed.expect("full queue held the tail until the deadline");
            }
            () = &mut active => panic!("the socket ended before the task closed"),
        }
        assert_eq!(&writes.lock().unwrap()[3..], expected);
        fixture.closing.store(true, Ordering::Relaxed);
        active.await;
        assert!(matches!(
            writes.lock().unwrap().last(),
            Some(Message::Close(Some(frame))) if frame.code == 4001
        ));
        assert_eq!(fixture.received.len(), capacity);
        for _ in 0..capacity {
            assert_eq!(fixture.received.try_recv().unwrap(), queued);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn managed_drain_deadline_resolves_without_agent_event_and_socket_stays_open() {
        let fixture = fixture();
        let controller = &fixture.controller;
        let (reads, writes) = (AtomicUsize::new(0), Mutex::new(Vec::new()));
        let mut active = std::pin::pin!(control(
            TestSocket::Writable(&reads, &writes, false),
            Slot::new(controller.clone(), true),
            ControlRoute::Managed(Arc::default()),
        ));
        assert!(futures_util::poll!(&mut active).is_pending());
        fixture.publish_natural_exit();
        let deadline = controller.drain_deadline().unwrap() + FENCE_POLL;
        tokio::select! {
            biased;
            observed = tokio::time::timeout_at(deadline, controller.wait_for_managed_output()) => {
                observed.expect("the drain observation ends at its deadline");
            }
            () = &mut active => panic!("the socket ended before the task closed"),
        }
        assert!(
            !writes
                .lock()
                .unwrap()
                .iter()
                .any(|m| matches!(m, Message::Close(_)))
        );
        fixture.closing.store(true, Ordering::Relaxed);
        active.await;
        assert!(matches!(
            writes.lock().unwrap().last(),
            Some(Message::Close(Some(frame))) if frame.code == 4001
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn managed_tail_flush_releases_the_drain_without_closing_the_socket() {
        let fixture = fixture();
        let controller = &fixture.controller;
        let (reads, writes) = (AtomicUsize::new(0), Mutex::new(Vec::new()));
        let mut active = std::pin::pin!(control(
            TestSocket::Writable(&reads, &writes, false),
            Slot::new(controller.clone(), true),
            ControlRoute::Managed(Arc::default()),
        ));
        assert!(futures_util::poll!(&mut active).is_pending());
        fixture.publish_natural_exit();
        controller
            .events
            .send(UiEvent::AgentStopped {
                reason: crate::protocol::StopReason::ChelaEnded,
            })
            .unwrap();
        assert!(futures_util::poll!(&mut active).is_pending());
        // The terminal frame is flushed: the tail signal is raised, with no close handshake.
        assert!(matches!(
            writes.lock().unwrap().last(),
            Some(Message::Text(text)) if text.as_str().contains("agent_stopped")
        ));
        assert!(!*controller.managed_active.borrow());
        assert!(
            !writes
                .lock()
                .unwrap()
                .iter()
                .any(|m| matches!(m, Message::Close(_)))
        );
        fixture.closing.store(true, Ordering::Relaxed);
        active.await;
        assert_eq!(
            writes
                .lock()
                .unwrap()
                .iter()
                .filter(|frame| matches!(frame, Message::Close(_)))
                .count(),
            1
        );
    }

    #[tokio::test(start_paused = true)]
    async fn managed_close_flushes_its_prompt_tail_and_retires_the_socket() {
        let mut fixture = fixture();
        let controller = &fixture.controller;
        let (reads, writes) = (AtomicUsize::new(0), Mutex::new(Vec::new()));
        let mut active = std::pin::pin!(control(
            TestSocket::Writable(&reads, &writes, false),
            Slot::new(controller.clone(), true),
            ControlRoute::Managed(Arc::default()),
        ));
        assert!(futures_util::poll!(&mut active).is_pending());
        let UiCommand::Prompt {
            ticket: Some(ticket),
            ..
        } = fixture.received.try_recv().unwrap()
        else {
            panic!("the managed prompt was not admitted");
        };
        controller
            .managed_close_by
            .set(Instant::now() + LIMIT)
            .unwrap();
        assert!(controller.managed_closed());
        // Give the fence a poll under paused time while the driver's tail is still gated.
        assert!(timeout(FENCE_POLL * 2, &mut active).await.is_err());
        controller
            .events
            .send(UiEvent::ManagedPromptState {
                socket: ticket.socket,
                id: ticket.id,
                prompt_id: None,
                state: crate::protocol::PromptFate::NotSent,
            })
            .unwrap();
        controller.events.send(UiEvent::ManagedPromptTail).unwrap();
        assert!(futures_util::poll!(&mut active).is_ready());
        let writes = writes.lock().unwrap();
        assert!(matches!(
            &writes[writes.len() - 4..],
            [Message::Text(queued), Message::Text(fate), Message::Text(tail), Message::Close(_)]
                if queued.as_str().contains("managed_prompt_queued")
                    && fate.as_str() == r#"{"type":"managed_prompt_state","id":3,"state":"not_sent"}"#
                    && tail.as_str() == r#"{"type":"managed_prompt_tail"}"#
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn managed_explicit_stop_listener_close_and_task_close_end_the_socket() {
        for action in 0..3 {
            let fixture = fixture();
            let controller = fixture.controller.clone();
            let listener = Arc::<AtomicBool>::default();
            let (start, started) = oneshot::channel();
            let task = tokio::spawn(control(
                TestSocket::NonReader(Some(start)),
                Slot::new(controller.clone(), true),
                ControlRoute::Managed(listener.clone()),
            ));
            timeout(LIMIT, started).await.unwrap().unwrap();
            let terminal = Terminal::Exited {
                status: std::process::ExitStatus::default(),
                stop: None,
                recovered: false,
            };
            assert!(fixture.supervisor.publish(ChildState::Terminal(terminal)));
            match action {
                0 => controller.begin_managed_close(),
                1 => listener.store(true, Ordering::Relaxed),
                _ => fixture.closing.store(true, Ordering::Relaxed),
            }
            let budget = controller.managed_close_by.get().map_or(FENCE_POLL, |by| {
                by.saturating_duration_since(Instant::now())
            });
            timeout(budget + FENCE_POLL * 2, task)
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
        for _attach_frame in ["approval_status", "task_info", "changed_files"] {
            assert!(matches!(
                timeout(LIMIT, a_socket.next()).await,
                Ok(Some(Ok(ClientMessage::Text(_))))
            ));
        }

        a.publish_natural_exit();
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
            Some(UiCommand::Prompt { text, .. }) if text == "only B"
        ));
        assert!(
            a.controller
                .events
                .send(UiEvent::AgentStopped {
                    reason: crate::protocol::StopReason::ChelaEnded
                })
                .is_ok()
        );
        // The terminal frame arrives, the socket stays open; the task's close ends it (4001).
        assert_eq!(frame(&mut a_socket).await["type"], "agent_stopped");
        barrier(&mut a_socket).await;
        a.closing.store(true, Ordering::Relaxed);
        let close_code = timeout(LIMIT, async {
            while let Some(Ok(message)) = a_socket.next().await {
                if let ClientMessage::Close(Some(frame)) = message {
                    return Some(u16::from(frame.code));
                }
            }
            None
        })
        .await
        .expect("managed socket survived owner terminal");
        assert_eq!(close_code, Some(4001));

        routes.withdraw(1, &a.controller);
        a.closing.store(true, Ordering::Relaxed);
        assert!(!routes.install(1, foreign.controller.clone()));
        assert!(routes.lookup_initial().is_none());
        assert_eq!(status(connect(port, "0000000000000001", true).await), 404);
        let mut a = a;
        assert!(a.received.try_recv().is_err());
        b.controller
            .stopped
            .send_replace(Some(crate::protocol::StopReason::ChelaEnded));
        assert!(!routes.has_live_controller());
        assert_eq!(status(connect(port, "0000000000000002", true).await), 404);
        b.controller.stopped.send_replace(None);
        drop(b.received);
        assert!(!routes.has_live_controller());
        assert_eq!(status(connect(port, "0000000000000002", true).await), 404);
        server.abort();
    }

    /// #268: after chela's natural exit the managed socket stays open and read-only: a
    /// `preview` is forwarded, every write is dropped without a receipt, and the task's
    /// close ends the socket with 4001.
    #[tokio::test]
    async fn managed_socket_stays_open_after_natural_exit_for_preview_only() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let routes = Arc::new(Routes::default());
        let mut task = fixture();
        assert!(routes.install(1, task.controller.clone()));
        let app = router(Arc::new(Guard::new(TOKEN.into(), port)), routes);
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut socket = connect(port, "0000000000000001", true).await.unwrap();
        assert_eq!(frame(&mut socket).await["type"], "approval_status");
        assert_eq!(frame(&mut socket).await, info());
        assert_eq!(frame(&mut socket).await, no_changes());
        task.publish_natural_exit();
        task.controller
            .events
            .send(UiEvent::AgentStopped {
                reason: crate::protocol::StopReason::ChelaEnded,
            })
            .unwrap();
        assert_eq!(frame(&mut socket).await["type"], "agent_stopped");
        for write in [
            r#"{"type":"prompt","text":"late"}"#,
            r#"{"type":"managed_prompt","id":7,"text":"late"}"#,
            r#"{"type":"interrupt"}"#,
            r#"{"type":"approval_reply","id":"i","nonce":"n","decision":"approve"}"#,
        ] {
            socket.send(ClientMessage::text(write)).await.unwrap();
        }
        socket
            .send(ClientMessage::text(
                r#"{"type":"preview","id":"p1","path":"a.txt"}"#,
            ))
            .await
            .unwrap();
        // Pong comes next: no receipt, no error frame answered a dropped write.
        barrier(&mut socket).await;
        assert_eq!(
            task.received.try_recv(),
            Ok(UiCommand::Preview {
                id: "p1".into(),
                path: "a.txt".into()
            })
        );
        assert_eq!(
            task.received.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        );
        // The task's close ends the socket.
        task.closing.store(true, Ordering::Relaxed);
        let close = timeout(LIMIT, async {
            while let Some(Ok(message)) = socket.next().await {
                if let ClientMessage::Close(Some(frame)) = message {
                    return Some(u16::from(frame.code));
                }
            }
            None
        })
        .await
        .unwrap();
        assert_eq!(close, Some(4001));
        server.abort();
    }

    /// #268: on the legacy socket only `preview` is forwarded after the stop; the task's close
    /// ends the socket (the refusal of a preview at close is proven in
    /// `legacy_preview_after_close_is_refused_with_its_id`).
    #[tokio::test]
    async fn legacy_admission_after_stop_forwards_only_preview() {
        let (mut task, port, server) = legacy_fixture().await;
        let mut socket = connect_path(port, "ws", true).await.unwrap();
        assert_eq!(frame(&mut socket).await["type"], "approval_status");
        assert_eq!(frame(&mut socket).await, info());
        assert_eq!(frame(&mut socket).await, no_changes());
        task.publish_natural_exit();
        assert!(task.controller.child.try_terminal().is_some());
        let stopped = serde_json::json!({"type":"error","code":"agent_stopped"});
        for write in [
            r#"{"type":"prompt","text":"late"}"#,
            r#"{"type":"interrupt"}"#,
            r#"{"type":"approval_reply","id":"i","nonce":"n","decision":"approve"}"#,
        ] {
            socket.send(ClientMessage::text(write)).await.unwrap();
            assert_eq!(frame(&mut socket).await, stopped, "{write}");
        }
        socket
            .send(ClientMessage::text(
                r#"{"type":"preview","id":"p1","path":"a.txt"}"#,
            ))
            .await
            .unwrap();
        barrier(&mut socket).await;
        assert_eq!(
            task.received.try_recv(),
            Ok(UiCommand::Preview {
                id: "p1".into(),
                path: "a.txt".into()
            })
        );
        assert_eq!(
            task.received.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        );
        task.closing.store(true, Ordering::Relaxed);
        timeout(LIMIT, async {
            loop {
                match socket.next().await {
                    Some(Ok(ClientMessage::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(ClientMessage::Ping(_) | ClientMessage::Pong(_))) => continue,
                    Some(Ok(_)) => panic!("no frame after the task's close"),
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(
            task.received.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        );
        server.abort();
    }

    /// #268: once the task closes, a preview reply that still carries file text is not written.
    /// Driven through `serve_controller` itself with polls only: no clock, no race with the fence.
    #[tokio::test]
    async fn queued_preview_content_is_not_written_after_close_begins() {
        let fixture = fixture();
        let controller = &fixture.controller;
        let slot = Slot::new(controller.clone(), false);
        let (reads, writes) = (AtomicUsize::new(0), Mutex::new(Vec::new()));
        let mut socket = TestSocket::Writable(&reads, &writes, false);
        let events = controller.events.subscribe();
        let mut serving = std::pin::pin!(serve_controller(
            &mut socket,
            &slot,
            &ControlRoute::Legacy,
            events
        ));
        // Attach frames (3) and the answer to the fixture's first read; then it waits.
        assert!(futures_util::poll!(&mut serving).is_pending());
        let before = writes.lock().unwrap().len();
        // The reply was queued before the close fence was set; the fence is read at the write.
        controller
            .events
            .send(UiEvent::Preview {
                id: "p1".into(),
                path: "a.txt".into(),
                text: Some("SECRET-BODY".into()),
                refused: None,
            })
            .unwrap();
        fixture.closing.store(true, Ordering::Relaxed);
        assert!(futures_util::poll!(&mut serving).is_pending());
        let writes = writes.lock().unwrap();
        assert_eq!(writes.len(), before + 1);
        let Message::Text(text) = &writes[before] else {
            panic!("a text frame")
        };
        assert!(!text.as_str().contains("SECRET-BODY"));
        let reply: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
        assert_eq!(
            reply,
            serde_json::json!({"type":"preview","id":"p1","path":"","refused":"unavailable"})
        );
    }

    /// Driven through `serve_controller` itself with polls only: no clock, no race with the fence (#294).
    #[tokio::test]
    async fn legacy_preview_after_close_is_refused_with_its_id() {
        let mut fixture = fixture();
        let slot = Slot::new(fixture.controller.clone(), false);
        let events = fixture.controller.events.subscribe();
        let (reads, writes) = (Mutex::new(VecDeque::new()), Mutex::new(Vec::new()));
        let mut socket = TestSocket::Scripted(&reads, &writes);
        let mut serving = std::pin::pin!(serve_controller(
            &mut socket,
            &slot,
            &ControlRoute::Legacy,
            events
        ));
        assert!(futures_util::poll!(&mut serving).is_pending());
        assert_eq!(writes.lock().unwrap().len(), 3);

        fixture.publish_natural_exit();
        reads.lock().unwrap().push_back(Message::text(
            r#"{"type":"preview","id":"p1","path":"a.txt"}"#,
        ));
        assert!(futures_util::poll!(&mut serving).is_pending());
        assert!(
            matches!(fixture.received.try_recv(), Ok(UiCommand::Preview { id, path })
            if id == "p1" && path == "a.txt")
        );
        assert_eq!(writes.lock().unwrap().len(), 3);

        fixture.closing.store(true, Ordering::Relaxed);
        reads.lock().unwrap().push_back(Message::text(
            r#"{"type":"preview","id":"p2","path":"a.txt"}"#,
        ));
        assert!(futures_util::poll!(&mut serving).is_pending());
        let writes = writes.lock().unwrap();
        assert_eq!(writes.len(), 4);
        assert!(matches!(writes.last(), Some(Message::Text(text))
            if serde_json::from_str::<serde_json::Value>(text.as_str()).ok()
                == Some(serde_json::json!({"type":"error","code":"agent_stopped","id":"p2"}))));
        assert!(matches!(
            fixture.received.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        ));
    }

    const PREVIEW_BODY: &str = "PREVIEW-BODY";

    fn listed_files(files: &[&str]) -> ChangedFiles {
        ChangedFiles {
            files: files.iter().map(|path| (*path).into()).collect(),
            ..Default::default()
        }
    }

    fn queued_preview_text() -> UiEvent {
        UiEvent::Preview {
            id: "p1".into(),
            path: "a.txt".into(),
            text: Some(PREVIEW_BODY.into()),
            refused: None,
        }
    }

    async fn write_queued_preview(
        route: ControlRoute,
        event: UiEvent,
        after_queue: impl FnOnce(&Fixture),
        expect_text: bool,
    ) -> Vec<serde_json::Value> {
        let fixture = fixture();
        let controller = &fixture.controller;
        controller.changes.send_replace(listed_files(&["a.txt"]));
        let slot = Slot::new(controller.clone(), route.managed());
        let (reads, writes) = (AtomicUsize::new(0), Mutex::new(Vec::new()));
        let mut socket = TestSocket::Writable(&reads, &writes, false);
        let events = controller.events.subscribe();
        let mut serving = std::pin::pin!(serve_controller(&mut socket, &slot, &route, events));
        assert!(futures_util::poll!(&mut serving).is_pending());
        let before = writes.lock().unwrap().len();
        if route.managed() {
            // This managed socket was already attached when the child stopped.
            fixture.publish_natural_exit();
        }
        controller.events.send(event).unwrap();
        after_queue(&fixture);
        assert!(futures_util::poll!(&mut serving).is_pending());

        text_frames(&writes.lock().unwrap()[before..], expect_text)
    }

    /// The written frames as JSON; unless `expect_text`, none may carry the preview body.
    fn text_frames(written: &[Message], expect_text: bool) -> Vec<serde_json::Value> {
        written
            .iter()
            .map(|frame| {
                let Message::Text(text) = frame else {
                    panic!("expected a text frame");
                };
                if !expect_text {
                    assert!(!text.as_str().contains(PREVIEW_BODY));
                }
                serde_json::from_str(text.as_str()).unwrap()
            })
            .collect()
    }

    fn evict_preview_row(fixture: &Fixture) {
        fixture.controller.changes.send_replace(Default::default());
    }

    fn preview_frame(frames: &[serde_json::Value]) -> &serde_json::Value {
        let mut previews = frames.iter().filter(|frame| frame["type"] == "preview");
        let reply = previews.next().expect("expected a preview frame");
        assert!(previews.next().is_none());
        reply
    }

    /// #286 (T1): the queued reply is written while the loop's own ChangeSet receiver has not
    /// consumed the eviction. The eviction is stored in the watch value through
    /// `send_if_modified(false)`, which does not notify, so that receiver is not woken and its
    /// `changed()` branch cannot be ready: the select can only take the queued reply, and only the
    /// delivery-time read can refuse it. A later `send_modify` notifies, and the loop then writes
    /// its own update after the refusal.
    #[tokio::test]
    async fn queued_preview_text_is_withheld_when_the_row_is_evicted_before_the_write() {
        let fixture = fixture();
        let controller = &fixture.controller;
        controller.changes.send_replace(listed_files(&["a.txt"]));
        let slot = Slot::new(controller.clone(), false);
        let (reads, writes) = (AtomicUsize::new(0), Mutex::new(Vec::new()));
        let mut socket = TestSocket::Writable(&reads, &writes, false);
        let events = controller.events.subscribe();
        let mut serving = std::pin::pin!(serve_controller(
            &mut socket,
            &slot,
            &ControlRoute::Legacy,
            events
        ));
        assert!(futures_util::poll!(&mut serving).is_pending());
        let before = writes.lock().unwrap().len();
        controller.events.send(queued_preview_text()).unwrap();
        // Evicted, but not yet published to the loop's receiver.
        assert!(!controller.changes.send_if_modified(|listed| {
            *listed = ChangedFiles::default();
            false
        }));
        assert!(futures_util::poll!(&mut serving).is_pending());
        // Now the loop may consume the update: its frame follows the refusal.
        controller.changes.send_modify(|_| {});
        assert!(futures_util::poll!(&mut serving).is_pending());

        let frames = text_frames(&writes.lock().unwrap()[before..], false);
        assert_eq!(
            frames,
            [
                serde_json::json!({"type":"preview","id":"p1","path":"","refused":"not_listed"}),
                no_changes(),
            ]
        );
    }

    #[tokio::test]
    async fn queued_preview_text_is_written_while_the_path_is_still_listed() {
        let frames =
            write_queued_preview(ControlRoute::Legacy, queued_preview_text(), |_| {}, true).await;
        assert_eq!(
            *preview_frame(&frames),
            serde_json::json!({"type":"preview","id":"p1","path":"a.txt","text":PREVIEW_BODY})
        );
    }

    #[tokio::test]
    async fn an_unrelated_row_change_does_not_withhold_a_listed_preview() {
        let frames = write_queued_preview(
            ControlRoute::Legacy,
            queued_preview_text(),
            |fixture| {
                fixture
                    .controller
                    .changes
                    .send_replace(listed_files(&["b.txt", "a.txt"]));
            },
            true,
        )
        .await;
        assert_eq!(
            *preview_frame(&frames),
            serde_json::json!({"type":"preview","id":"p1","path":"a.txt","text":PREVIEW_BODY})
        );
    }

    #[tokio::test]
    async fn managed_socket_after_stop_withholds_evicted_preview_text() {
        let frames = write_queued_preview(
            ControlRoute::Managed(Arc::default()),
            queued_preview_text(),
            evict_preview_row,
            false,
        )
        .await;
        assert_eq!(
            *preview_frame(&frames),
            serde_json::json!({"type":"preview","id":"p1","path":"","refused":"not_listed"})
        );
    }

    /// #286 (T4): the managed loop has already processed `agent_stopped` (its tail flush is
    /// observed) when a reply for an evicted row is written: still no file text. Without a close
    /// the row's refusal goes out; once the close begins it wins (`unavailable`).
    #[tokio::test]
    async fn managed_socket_after_agent_stopped_withholds_evicted_preview_text() {
        for (closing, refused) in [(false, "not_listed"), (true, "unavailable")] {
            let fixture = fixture();
            let controller = &fixture.controller;
            controller.changes.send_replace(listed_files(&["a.txt"]));
            let route = ControlRoute::Managed(Arc::default());
            let slot = Slot::new(controller.clone(), true);
            let (reads, writes) = (AtomicUsize::new(0), Mutex::new(Vec::new()));
            let mut socket = TestSocket::Writable(&reads, &writes, false);
            let events = controller.events.subscribe();
            let mut serving = std::pin::pin!(serve_controller(&mut socket, &slot, &route, events));
            assert!(futures_util::poll!(&mut serving).is_pending());
            assert!(!controller.managed_tail_flushed());
            fixture.publish_natural_exit();
            controller
                .events
                .send(UiEvent::AgentStopped {
                    reason: crate::protocol::StopReason::ChelaEnded,
                })
                .unwrap();
            assert!(futures_util::poll!(&mut serving).is_pending());
            // The loop wrote the terminal frame and raised its tail signal.
            assert!(controller.managed_tail_flushed());

            let before = writes.lock().unwrap().len();
            controller.events.send(queued_preview_text()).unwrap();
            evict_preview_row(&fixture);
            if closing {
                fixture.closing.store(true, Ordering::Relaxed);
            }
            assert!(futures_util::poll!(&mut serving).is_pending());
            let frames = text_frames(&writes.lock().unwrap()[before..], false);
            assert_eq!(
                *preview_frame(&frames),
                serde_json::json!({"type":"preview","id":"p1","path":"","refused":refused}),
                "closing: {closing}"
            );
        }
    }

    #[tokio::test]
    async fn close_takes_precedence_over_eviction_at_the_write() {
        let frames = write_queued_preview(
            ControlRoute::Legacy,
            queued_preview_text(),
            |fixture| {
                evict_preview_row(fixture);
                fixture.closing.store(true, Ordering::Relaxed);
            },
            false,
        )
        .await;
        assert_eq!(
            *preview_frame(&frames),
            serde_json::json!({"type":"preview","id":"p1","path":"","refused":"unavailable"})
        );
    }

    #[tokio::test]
    async fn a_queued_preview_refusal_is_written_unchanged_after_eviction() {
        let frames = write_queued_preview(
            ControlRoute::Legacy,
            UiEvent::Preview {
                id: "p2".into(),
                path: "a.txt".into(),
                text: None,
                refused: Some("not_found"),
            },
            evict_preview_row,
            false,
        )
        .await;
        assert_eq!(
            *preview_frame(&frames),
            serde_json::json!({"type":"preview","id":"p2","path":"a.txt","refused":"not_found"})
        );
    }

    /// #268 S15: a legacy socket attached after the stop is told the stop and is not offered a preview.
    #[tokio::test]
    async fn legacy_reattach_after_stop_refuses_preview_with_its_id() {
        let (mut task, port, server) = legacy_fixture().await;
        task.controller
            .stopped
            .send_replace(Some(crate::protocol::StopReason::ChelaEnded));
        let mut socket = connect_path(port, "ws", true).await.unwrap();
        assert_eq!(frame(&mut socket).await["type"], "agent_stopped");
        assert_eq!(frame(&mut socket).await["type"], "approval_status");
        assert_eq!(frame(&mut socket).await, info());
        assert_eq!(frame(&mut socket).await, no_changes());
        socket
            .send(ClientMessage::text(
                r#"{"type":"preview","id":"p9","path":"a.txt"}"#,
            ))
            .await
            .unwrap();
        assert_eq!(
            frame(&mut socket).await,
            serde_json::json!({"type":"error","code":"agent_stopped","id":"p9"})
        );
        barrier(&mut socket).await;
        assert_eq!(
            task.received.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        );
        server.abort();
    }

    /// #268: a managed socket ends (4001) once the driver is gone, so a stopped task's socket does not linger.
    #[tokio::test]
    async fn managed_socket_ends_when_the_driver_is_gone() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let routes = Arc::new(Routes::default());
        let task = fixture();
        assert!(routes.install(1, task.controller.clone()));
        let app = router(Arc::new(Guard::new(TOKEN.into(), port)), routes);
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut socket = connect(port, "0000000000000001", true).await.unwrap();
        assert_eq!(frame(&mut socket).await["type"], "approval_status");
        assert_eq!(frame(&mut socket).await, info());
        assert_eq!(frame(&mut socket).await, no_changes());
        drop(task.received);
        let close = timeout(LIMIT, async {
            while let Some(Ok(message)) = socket.next().await {
                if let ClientMessage::Close(Some(frame)) = message {
                    return Some(u16::from(frame.code));
                }
            }
            None
        })
        .await
        .unwrap();
        assert_eq!(close, Some(4001));
        server.abort();
    }

    /// #268 (A): the child is OS-retired but the driver has not published `stopped`: a socket
    /// attaching in that window is not offered a preview either.
    #[tokio::test]
    async fn legacy_attach_in_the_retired_but_unpublished_window_refuses_preview() {
        let (mut task, port, server) = legacy_fixture().await;
        task.publish_natural_exit();
        assert!(task.controller.stopped.borrow().is_none());
        let mut socket = connect_path(port, "ws", true).await.unwrap();
        assert_eq!(frame(&mut socket).await["type"], "approval_status");
        assert_eq!(frame(&mut socket).await, info());
        assert_eq!(frame(&mut socket).await, no_changes());
        socket
            .send(ClientMessage::text(
                r#"{"type":"preview","id":"p8","path":"a.txt"}"#,
            ))
            .await
            .unwrap();
        assert_eq!(
            frame(&mut socket).await,
            serde_json::json!({"type":"error","code":"agent_stopped","id":"p8"})
        );
        barrier(&mut socket).await;
        assert_eq!(
            task.received.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        );
        server.abort();
    }

    /// #268 (B): a socket attached after the stop forwards no preview reply from the task-wide
    /// broadcast (those answer the old socket's requests).
    #[tokio::test]
    async fn socket_attached_after_stop_forwards_no_preview_frame() {
        let fixture = fixture();
        let controller = &fixture.controller;
        fixture.publish_natural_exit();
        let slot = Slot::new(controller.clone(), false);
        let (reads, writes) = (AtomicUsize::new(0), Mutex::new(Vec::new()));
        let mut socket = TestSocket::Writable(&reads, &writes, false);
        let events = controller.events.subscribe();
        let mut serving = std::pin::pin!(serve_controller(
            &mut socket,
            &slot,
            &ControlRoute::Legacy,
            events
        ));
        assert!(futures_util::poll!(&mut serving).is_pending());
        let before = writes.lock().unwrap().len();
        for reply in [
            UiEvent::Preview {
                id: "old".into(),
                path: "a.txt".into(),
                text: Some("BODY".into()),
                refused: None,
            },
            UiEvent::Preview {
                id: "old2".into(),
                path: String::new(),
                text: None,
                refused: Some("not_listed"),
            },
        ] {
            controller.events.send(reply).unwrap();
        }
        // A marker event after them proves they were consumed (in order) and not written.
        controller.events.send(UiEvent::TurnStarted).unwrap();
        assert!(futures_util::poll!(&mut serving).is_pending());
        let writes = writes.lock().unwrap();
        assert_eq!(writes.len(), before + 1);
        assert!(matches!(&writes[before], Message::Text(t) if t.as_str().contains("turn_started")));
    }
}
