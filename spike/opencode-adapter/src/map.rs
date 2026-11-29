use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{sync::broadcast, time::Instant};

#[derive(Debug, PartialEq, Eq)]
pub enum ReplyError {
    Unknown,
    Expired,
    Gone,
}

pub const SID: &str = "ses_chela";
pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub fn field<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_default()
}
pub fn tokens(v: &Value) -> Value {
    json!({"input":v["input_tokens"].as_u64().unwrap_or_default(),"output":v["output_tokens"].as_u64().unwrap_or_default(),"reasoning":0,"cache":{"read":0,"write":0}})
}

struct Pending {
    hash: String,
    data: Value,
    expires: Instant,
}
#[derive(Clone)]
pub enum InputKind {
    Prompt(String),
    Interrupt,
}

enum Surface {
    Warning,
    Fatal,
}

#[derive(Default)]
pub struct Map {
    inputs: BTreeMap<String, (InputKind, Instant)>,
    pending: BTreeMap<String, Pending>,
    answered: BTreeMap<String, (String, &'static str, Instant)>,
    auto_denials: Vec<Value>,
    pub active: bool,
    pub gone: bool,
    pub model: String,
    pub history: Vec<Value>,
    assistant: Option<Value>,
    turn: u64,
    serial: u64,
}

impl Map {
    pub fn model_ref(&self) -> Value {
        json!({"id":self.model,"providerID":"chela"})
    }
    pub fn messages(&self) -> Vec<Value> {
        self.history
            .iter()
            .chain(&self.assistant)
            .cloned()
            .collect()
    }
    pub fn event(&mut self, kind: &str, mut data: Value) -> Value {
        self.serial += 1;
        data["sessionID"] = json!(SID);
        json!({"type":kind,"data":data,"created":now(),"id":format!("evt_chela{}",self.serial)})
    }
    pub fn pending(&self) -> Vec<&Value> {
        self.pending
            .values()
            .filter(|p| Instant::now() < p.expires)
            .map(|p| &p.data)
            .collect()
    }
    pub fn reply(
        &mut self,
        request: &str,
        decision: &str,
    ) -> Result<(Value, bool, &'static str), ReplyError> {
        if self.gone {
            return Err(ReplyError::Gone);
        }
        let p = self.pending.get(request).ok_or(ReplyError::Unknown)?;
        if Instant::now() >= p.expires {
            return Err(ReplyError::Expired);
        }
        let p = self.pending.remove(request).expect("pending entry checked");
        // The caller must send the deny even when the decision is invalid (B4).
        let decision = match decision {
            "once" => ("allow", true, "once"),
            "always" => ("allow_session", true, "always"),
            "reject" => ("deny", true, "reject"),
            _ => ("deny", false, "reject"),
        };
        Ok((
            json!({"request_id":request,"action_hash":p.hash,"decision":decision.0}),
            decision.1,
            decision.2,
        ))
    }
    pub async fn apply(
        &mut self,
        event: &Value,
        tx: &broadcast::Sender<Value>,
        input: &mut crate::wire::Input,
    ) -> std::io::Result<()> {
        self.on_event(event, tx);
        self.flush_denials(tx, async |id, body| {
            input.send("approval_answer", Some(&id), body).await
        })
        .await
    }
    pub async fn expire(
        &mut self,
        tx: &broadcast::Sender<Value>,
        input: &mut crate::wire::Input,
    ) -> std::io::Result<()> {
        self.expire_with(tx, async |id, body| {
            input.send("approval_answer", Some(&id), body).await
        })
        .await
    }
    async fn expire_with(
        &mut self,
        tx: &broadcast::Sender<Value>,
        send: impl AsyncFnMut(String, Value) -> std::io::Result<()>,
    ) -> std::io::Result<()> {
        let mut unconfirmed = Vec::new();
        self.answered.retain(|_, (request, _, sent)| {
            let keep = sent.elapsed() < Duration::from_secs(600);
            if !keep {
                unconfirmed.push(request.clone());
            }
            keep
        });
        for id in unconfirmed {
            self.permission_outcome(tx, &id, "unconfirmed", "approval acknowledgement timed out");
        }
        let mut timed_out = Vec::new();
        self.inputs.retain(|_, (kind, sent)| {
            if sent.elapsed() < Duration::from_secs(600) {
                return true;
            }
            timed_out.push(kind.clone());
            false
        });
        for input in timed_out {
            self.input_failed(tx, input, "acknowledgement timed out");
        }
        let expired: Vec<_> = self
            .pending
            .iter()
            .filter(|(_, p)| Instant::now() >= p.expires)
            .map(|(id, _)| id.clone())
            .collect();
        for id in expired {
            let p = self.pending.remove(&id).expect("expired entry exists");
            self.auto_denials
                .push(json!({"request_id":id,"action_hash":p.hash,"expired":true}));
        }
        self.flush_denials(tx, send).await
    }
    async fn flush_denials(
        &mut self,
        tx: &broadcast::Sender<Value>,
        mut send: impl AsyncFnMut(String, Value) -> std::io::Result<()>,
    ) -> std::io::Result<()> {
        let mut result = Ok(());
        while let Some(body) = self.auto_denials.last().cloned() {
            let id = field(&body, "request_id");
            let frame = format!("auto-{}", self.serial);
            self.serial += 1;
            let payload =
                json!({"request_id":id,"action_hash":body["action_hash"],"decision":"deny"});
            let outcome = send(frame.clone(), payload).await;
            self.auto_denials.pop();
            match outcome {
                Ok(()) => {
                    self.correlate(tx, frame, id.to_owned(), "reject");
                    let status = if body["expired"] == true {
                        "expired_denied"
                    } else {
                        "auto_denied"
                    };
                    self.permission_outcome(tx, id, status, "signed denial sent");
                }
                Err(err) => {
                    self.permission_outcome(
                        tx,
                        id,
                        "unconfirmed",
                        &format!("denial write failed: {err}"),
                    );
                    if result.is_ok() {
                        result = Err(err);
                    }
                }
            }
        }
        result
    }
    fn permission_outcome(
        &mut self,
        tx: &broadcast::Sender<Value>,
        id: &str,
        status: &str,
        message: &str,
    ) {
        let event = self.event(
            "permission.replied",
            json!({"requestID":id,"decision":"reject","status":status,"error":message}),
        );
        Self::surface(tx, Surface::Warning, message, "", Some(event));
    }
    pub fn correlate_input(
        &mut self,
        tx: &broadcast::Sender<Value>,
        frame: String,
        kind: InputKind,
    ) {
        if let Some((old, _)) = evict(&mut self.inputs, frame, (kind, Instant::now())) {
            self.input_failed(tx, old, "acknowledgement tracking evicted");
        }
    }
    pub fn correlate(
        &mut self,
        tx: &broadcast::Sender<Value>,
        frame: String,
        request: String,
        decision: &'static str,
    ) {
        if let Some((old, _, _)) = evict(
            &mut self.answered,
            frame,
            (request, decision, Instant::now()),
        ) {
            self.permission_outcome(
                tx,
                &old,
                "unconfirmed",
                "approval acknowledgement tracking evicted",
            );
        }
    }
    pub fn on_event(&mut self, v: &Value, tx: &broadcast::Sender<Value>) {
        let mut out = Vec::new();
        let id = &v["id"];
        let kind = field(v, "type");
        let detail = |key, fallback| {
            v[key]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(fallback)
        };
        let warn = |map: &mut Self, msg: &str| map.report(tx, Surface::Warning, msg, "", false);
        let fail = |map: &mut Self, msg: &str| map.report(tx, Surface::Warning, msg, "", true);
        match kind {
            "task_start" | "turn_start" => {
                if let Some(model) = v["model"].as_str() {
                    self.model = model.to_owned();
                }
                if !self.active {
                    self.active = true;
                    self.turn += 1;
                    let time = now();
                    let model = self.model_ref();
                    let id = format!("msg_chela_assistant_{}", self.turn);
                    self.assistant = Some(
                        json!({"id":id,"type":"assistant","agent":"chela","model":model,"time":{"created":time},"content":[]}),
                    );
                    out.push(self.event("session.execution.started", json!({})));
                    out.push(self.event("session.step.started",json!({"assistantMessageID":id,"agent":"chela","model":model,"started":time})));
                }
            }
            "thinking" | "message" => {
                let reasoning = v["type"] == "thinking";
                let kind = if reasoning { "reasoning" } else { "text" };
                let text = &v["text"];
                if let Some(a) = &mut self.assistant {
                    a["content"]
                        .as_array_mut()
                        .unwrap()
                        .push(json!({"type":kind,"text":text}));
                    let id = a["id"].clone();
                    for (phase, data) in [
                        ("started", json!({})),
                        ("delta", json!({"ordinal":0,"delta":text})),
                        ("ended", json!({"text":text})),
                    ] {
                        let mut data = data;
                        data["assistantMessageID"] = id.clone();
                        out.push(self.event(&format!("session.{kind}.{phase}"), data));
                    }
                } else {
                    warn(self, "message without an active step");
                }
            }
            "policy_block" => {
                let reason = bounded(detail("reason", "policy denied action"));
                Self::surface(tx, Surface::Warning, &reason, "", None);
                let id = format!("policy-{}", self.serial);
                if let Some(a) = &mut self.assistant {
                    let aid = a["id"].clone();
                    let error = json!({"type":"unknown","message":reason});
                    a["content"].as_array_mut().unwrap().push(json!({"type":"tool","id":id,"name":"policy","time":{"created":now(),"completed":now()},"state":{"status":"error","input":{},"error":error}}));
                    out.push(self.event(
                        "session.tool.input.started",
                        json!({"assistantMessageID":aid,"id":id,"name":"policy"}),
                    ));
                    out.push(self.event(
                        "session.tool.failed",
                        json!({"assistantMessageID":aid,"id":id,"error":error,"executed":false}),
                    ));
                } else {
                    self.report(tx, Surface::Warning, &reason, "", true);
                }
            }
            "tool_call" | "tool_result" => {
                if let Some(a) = &mut self.assistant {
                    let aid = a["id"].clone();
                    let parts = a["content"].as_array_mut().unwrap();
                    if v["type"] == "tool_call" {
                        let input: Value = serde_json::from_str(field(v, "input"))
                            .unwrap_or_else(|_| json!({"raw":v["input"]}));
                        parts.push(json!({"type":"tool","id":id,"name":v["name"],"time":{"created":now(),"ran":now()},"state":{"status":"running","input":input,"metadata":{}}}));
                        out.push(self.event(
                            "session.tool.input.started",
                            json!({"assistantMessageID":aid,"id":id,"name":v["name"]}),
                        ));
                        out.push(self.event(
                            "session.tool.called",
                            json!({"assistantMessageID":aid,"id":id,"input":input}),
                        ));
                    } else if let Some(part) =
                        parts.iter_mut().rev().find(|p| p.get("id") == Some(id))
                    {
                        let text = &v["output"];
                        let failed = v["is_error"] == true;
                        let content = json!([{"type":"text","text":text}]);
                        let input = part["state"]["input"].clone();
                        part["time"]["completed"] = json!(now());
                        part["state"] = if failed {
                            json!({"status":"error","input":input,"error":text,"metadata":{}})
                        } else {
                            json!({"status":"completed","input":input,"content":content,"metadata":{}})
                        };
                        let id = part["id"].clone();
                        out.push(self.event(if failed { "session.tool.failed" } else { "session.tool.success" },json!({"assistantMessageID":aid,"id":id,"error":if failed {text.clone()} else {Value::Null},"content":content,"metadata":{}})));
                    } else {
                        warn(self, "tool result has no matching call");
                    }
                } else {
                    warn(self, "tool event without an active step");
                }
            }
            "approval_request" if !self.gone => {
                let display = |key| v[key].as_str().filter(|s| !s.trim().is_empty());
                if let (Some(id), Some(hash)) = (display("id"), display("action_hash")) {
                    let action = v
                        .get("action_display")
                        .filter(|a| !a.is_null())
                        .unwrap_or(&v["action"]);
                    if let Some(action) = action.as_str().filter(|s| !s.trim().is_empty()) {
                        let data = json!({"id":id,"sessionID":SID,"action":v["tool"],"resources":[action],"save":[action],"metadata":{"tier":v["tier"],"rule":v["rule"],"reason":v.get("reason_display").unwrap_or(&v["reason"])}});
                        self.pending.insert(
                            id.into(),
                            Pending {
                                hash: hash.into(),
                                data: data.clone(),
                                expires: Instant::now() + Duration::from_secs(600),
                            },
                        );
                        out.push(self.event("permission.asked", data));
                    } else {
                        self.pending.remove(id);
                        self.auto_denials
                            .push(json!({"request_id":id,"action_hash":hash}));
                    }
                } else {
                    fail(self, "malformed approval: missing id or action_hash");
                }
            }
            "input_ack" => {
                if let Some((id, decision, _)) = self.answered.remove(field(v, "input_id")) {
                    let rejected = v["status"] != "accepted";
                    let reason = detail("reason", "chela rejected approval");
                    let event = self.event("permission.replied",json!({"requestID":id,"decision":if rejected {"reject"} else {decision},"error":if rejected {Some(reason)} else {None},"status":if !rejected {"confirmed"} else if reason == "unknown_request" {"no_longer_pending"} else {"unconfirmed"}}));
                    Self::publish(tx, event);
                    if rejected {
                        let message = format!("approval {id} rejected: {reason}");
                        if reason == "unknown_request" {
                            Self::surface(tx, Surface::Warning, &message, "", None);
                        } else {
                            self.report(tx, Surface::Warning, &message, "", true);
                        }
                    }
                } else if let Some((input, _)) = self.inputs.remove(field(v, "input_id")) {
                    if v["status"] != "accepted" {
                        let reason = format!("rejected: {}", detail("reason", "missing reason"));
                        self.input_failed(tx, input, &reason);
                    } else {
                        tracing::info!("chela accepted input");
                    }
                } else if v["status"] == "accepted" {
                    warn(self, "uncorrelated accepted acknowledgement");
                } else {
                    fail(self, "uncorrelated rejected acknowledgement");
                }
            }
            "turn_end" => {
                if let Some(mut a) = self.assistant.take() {
                    let finish = field(v, "stop_reason");
                    let cost = v["cost_usd"].as_f64().unwrap_or_default();
                    let tokens = tokens(&v["usage"]);
                    a["time"]["completed"] = json!(now());
                    a["cost"] = json!(cost);
                    a["tokens"] = tokens.clone();
                    out.push(self.event("session.step.ended",json!({"assistantMessageID":a["id"],"finish":finish,"cost":cost,"tokens":tokens})));
                    self.history.push(a);
                    if self.active {
                        match finish {
                            "interrupted" => {
                                out.push(self.event(
                                    "session.execution.interrupted",
                                    json!({"reason":"user"}),
                                ))
                            }
                            "done" | "assistant_stopped" => {
                                out.push(self.event("session.execution.succeeded", json!({})))
                            }
                            _ => {
                                for event in out.drain(..) {
                                    Self::publish(tx, event);
                                }
                                self.report(
                                    tx,
                                    Surface::Warning,
                                    detail("stop_reason", "missing stop reason"),
                                    "",
                                    true,
                                );
                            }
                        }
                    }
                }
                self.active = false;
            }
            "input_rejected" => fail(self, "chela rejected input"),
            "error" => {
                fail(self, detail("code", "chela reported an error"));
                self.finish_failed_step(&mut out);
                self.active = false;
            }
            "process_end" if !self.gone => {
                self.report(
                    tx,
                    Surface::Fatal,
                    detail("reason", "chela child exited"),
                    "",
                    true,
                );
                self.finish_failed_step(&mut out);
                for id in std::mem::take(&mut self.pending).into_keys() {
                    let event = self.event(
                        "permission.replied",
                        json!({"requestID":id,"decision":"reject","status":"unconfirmed","error":"child exited"}),
                    );
                    out.push(event);
                }
                for (_, (id, _, _)) in std::mem::take(&mut self.answered) {
                    self.permission_outcome(
                        tx,
                        &id,
                        "unconfirmed",
                        "child exited before acknowledging approval",
                    );
                }
                while let Some(body) = self.auto_denials.pop() {
                    self.permission_outcome(
                        tx,
                        field(&body, "request_id"),
                        "unconfirmed",
                        "child exited before denial write completed",
                    );
                }
                for (_, (input, _)) in std::mem::take(&mut self.inputs) {
                    self.input_failed(tx, input, "child exited before acknowledgement");
                }
                self.active = false;
                self.gone = true;
            }
            "process_end" => {}
            "invalid_json" => self.report(
                tx,
                Surface::Warning,
                "invalid chela JSON",
                field(v, "raw"),
                false,
            ),
            _ => warn(self, &format!("unhandled chela event: {kind:?}")),
        }
        tracing::info!(event = %bounded(kind), "chela event");
        for event in out {
            Self::publish(tx, event);
        }
    }
    fn input_failed(&mut self, tx: &broadcast::Sender<Value>, input: InputKind, reason: &str) {
        let name = match input {
            InputKind::Prompt(id) => {
                self.history.retain(|entry| entry["id"] != id);
                format!("prompt {id:?}")
            }
            InputKind::Interrupt => "interrupt".into(),
        };
        self.report(tx, Surface::Warning, &format!("{name} {reason}"), "", true);
    }
    fn publish(tx: &broadcast::Sender<Value>, event: Value) {
        if let Err(err) = tx.send(event) {
            Self::surface(
                tx,
                Surface::Warning,
                "no SSE receiver",
                field(&err.0, "type"),
                None,
            );
        }
    }
    fn report(
        &mut self,
        tx: &broadcast::Sender<Value>,
        kind: Surface,
        msg: &str,
        raw: &str,
        user_relevant: bool,
    ) {
        let event = if user_relevant {
            self.event(
                "session.execution.failed",
                json!({"error":{"type":"unknown","message":bounded(msg)}}),
            )
        } else {
            self.event(
                "chela.diagnostic",
                json!({"message":bounded(msg),"raw":bounded(raw)}),
            )
        };
        Self::surface(tx, kind, msg, raw, Some(event));
    }
    fn surface(
        tx: &broadcast::Sender<Value>,
        kind: Surface,
        msg: &str,
        raw: &str,
        event: Option<Value>,
    ) {
        let msg = bounded(msg);
        let raw = bounded(raw);
        match kind {
            Surface::Warning => tracing::warn!(?msg, ?raw, "adapter diagnostic"),
            Surface::Fatal => tracing::error!(?msg, ?raw, "adapter failure"),
        }
        if let Some(event) = event {
            Self::publish(tx, event);
        }
    }
    fn finish_failed_step(&mut self, out: &mut Vec<Value>) {
        if let Some(mut assistant) = self.assistant.take() {
            assistant["time"]["completed"] = json!(now());
            out.push(self.event(
                "session.step.ended",
                json!({"assistantMessageID":assistant["id"],"finish":"error"}),
            ));
            self.history.push(assistant);
        }
    }
}

// An echoed wire/HTTP credential can be opaque base64 or base64url. Do not
// project long token-like fields from untrusted child output into logs or SSE.
const ACK_LIMIT: usize = 256;
fn evict<T>(map: &mut BTreeMap<String, T>, id: String, value: T) -> Option<T> {
    map.insert(id, value)
        .or_else(|| (map.len() > ACK_LIMIT).then(|| map.pop_first().unwrap().1))
}

fn bounded(text: &str) -> String {
    if text.to_ascii_lowercase().contains("authorization") {
        return "[redacted authorization]".into();
    }
    let truncated = text.len() > 512;
    let mut end = text.len().min(512);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let text = &text[..end];
    let token = |c: char| c.is_ascii_alphanumeric() || "+/_=-".contains(c);
    let mut safe = String::new();
    let mut start = 0;
    for (i, c) in text.char_indices().chain(std::iter::once((end, '\0'))) {
        if !token(c) {
            if i - start >= 32 || (i == end && truncated && i > start) {
                safe.push_str("[redacted]");
            } else {
                safe.push_str(&text[start..i]);
            }
            if i != end {
                safe.push(c);
            }
            start = i + c.len_utf8();
        }
    }
    safe
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn batch(expired: bool, count: usize, fail_at: usize) {
        let (tx, mut rx) = broadcast::channel(16);
        let mut map = Map::default();
        for id in 1..=count {
            map.on_event(&json!({"type":"approval_request","id":id.to_string(),"action_hash":format!("h{id}"),"action":if expired {"visible"} else {""}}), &tx);
        }
        for pending in map.pending.values_mut() {
            pending.expires = Instant::now();
        }
        if !expired {
            assert!(rx.try_recv().is_err(), "blind denial reported before write");
        }
        while rx.try_recv().is_ok() {}
        let mut calls = 0;
        let mut another = tx.subscribe();
        let send = async |_: String, body: Value| {
            assert_eq!(
                another.len(),
                usize::from(calls > 0),
                "outcome before write"
            );
            while another.try_recv().is_ok() {}
            calls += 1;
            assert_eq!(body["decision"], "deny");
            assert_eq!(
                body["action_hash"],
                format!("h{}", field(&body, "request_id"))
            );
            if calls == fail_at {
                Err(std::io::Error::other("selected failure"))
            } else {
                Ok(())
            }
        };
        // Observe outcomes in the primary receiver; the sender checks its own receiver each call.
        let result = if expired {
            map.expire_with(&tx, send).await
        } else {
            map.flush_denials(&tx, send).await
        };
        assert_eq!(result.unwrap_err().to_string(), "selected failure");
        assert_eq!(calls, count);
        for (call, id) in (1..=count).rev().enumerate() {
            let data = &rx.try_recv().unwrap()["data"];
            assert_eq!(data["requestID"], id.to_string());
            assert_eq!(
                data["status"],
                if call + 1 == fail_at {
                    "unconfirmed"
                } else if expired {
                    "expired_denied"
                } else {
                    "auto_denied"
                }
            );
        }
        assert!(rx.try_recv().is_err() && map.pending.is_empty() && map.auto_denials.is_empty());
    }

    #[tokio::test]
    async fn expire_partial_failure_all_ids_get_outcome() {
        batch(true, 3, 2).await;
    }
    #[tokio::test]
    async fn flush_denials_failure_keeps_or_surfaces_rest() {
        batch(false, 3, 1).await;
    }
    #[tokio::test]
    async fn auto_denied_reported_after_send() {
        batch(false, 1, 1).await;
    }

    #[test]
    fn correlate_input_rejected_surfaces() {
        let (tx, mut rx) = broadcast::channel(8);
        let mut map = Map::default();
        for (id, status) in [
            ("rejected", "rejected"),
            ("accepted", "accepted"),
            ("unknown", "rejected"),
        ] {
            map.history.push(json!({"id":id}));
            if id != "unknown" {
                map.correlate_input(&tx, id.into(), InputKind::Prompt(id.into()));
            }
            map.on_event(
                &json!({"type":"input_ack","input_id":id,"status":status}),
                &tx,
            );
        }
        assert_eq!(
            map.history,
            [json!({"id":"accepted"}), json!({"id":"unknown"})]
        );
        assert!(map.inputs.is_empty());
        assert!(
            rx.try_recv().unwrap()["data"]["error"]["message"]
                .as_str()
                .unwrap()
                .contains("prompt")
        );
        assert_eq!(rx.try_recv().unwrap()["type"], "session.execution.failed");
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn correlation_bound_evicts_visibly() {
        let (tx, mut rx) = broadcast::channel(8);
        let mut map = Map::default();
        for id in 0..=ACK_LIMIT {
            map.correlate_input(&tx, id.to_string(), InputKind::Interrupt);
            map.correlate(&tx, id.to_string(), id.to_string(), "reject");
        }
        assert_eq!(
            (map.inputs.len(), map.answered.len()),
            (ACK_LIMIT, ACK_LIMIT)
        );
        assert_eq!(rx.try_recv().unwrap()["type"], "session.execution.failed");
        assert_eq!(rx.try_recv().unwrap()["data"]["status"], "unconfirmed");
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn policy_block_maps_failed_with_reason() {
        let (tx, mut rx) = broadcast::channel(16);
        let mut map = Map::default();
        for event in [
            json!({"type":"turn_start"}),
            json!({"type":"tool_call","id":"unrelated"}),
            json!({"type":"policy_block","policy_id":"policy","reason":"denied"}),
        ] {
            map.on_event(&event, &tx);
        }
        let mut failed = None;
        while let Ok(event) = rx.try_recv() {
            if event["type"] == "session.tool.failed" {
                failed = Some(event);
            }
        }
        assert_eq!(failed.unwrap()["data"]["error"]["message"], "denied");
        assert_eq!(
            map.messages()[0]["content"][0]["state"]["status"],
            "running"
        );
    }
}
