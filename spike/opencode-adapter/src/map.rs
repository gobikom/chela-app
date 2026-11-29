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
#[derive(Default)]
pub struct Map {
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
    ) -> crate::Result<()> {
        self.on_event(event, tx);
        self.flush_denials(input).await
    }
    pub async fn expire(&mut self, input: &mut crate::wire::Input) -> crate::Result<()> {
        self.answered
            .retain(|_, (_, _, sent)| sent.elapsed() < Duration::from_secs(600));
        let expired: Vec<_> = self
            .pending
            .iter()
            .filter(|(_, p)| Instant::now() >= p.expires)
            .map(|(id, _)| id.clone())
            .collect();
        for id in expired {
            let p = self.pending.remove(&id).expect("expired entry exists");
            self.auto_denials
                .push(json!({"request_id":id,"action_hash":p.hash,"decision":"deny"}));
        }
        self.flush_denials(input).await
    }
    async fn flush_denials(&mut self, input: &mut crate::wire::Input) -> crate::Result<()> {
        for body in std::mem::take(&mut self.auto_denials) {
            let request = field(&body, "request_id").to_owned();
            let frame = format!("auto-{}", self.serial);
            self.serial += 1;
            input.send("approval_answer", Some(&frame), body).await?;
            self.correlate(frame, request, "reject");
        }
        Ok(())
    }
    pub fn correlate(&mut self, frame: String, request: String, decision: &'static str) {
        self.answered
            .insert(frame, (request, decision, Instant::now()));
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
                    out.push(self.diagnostic("message without an active step"));
                }
            }
            "tool_call" | "tool_result" | "policy_block" => {
                let reason = v["reason"].as_str();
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
                    } else if let Some(part) = parts.iter_mut().rev().find(|p| {
                        if v["type"] == "policy_block" {
                            p["type"] == "tool" && p["state"]["status"] == "running"
                        } else {
                            p.get("id") == Some(id)
                        }
                    }) {
                        let text = if v["type"] == "policy_block" {
                            &v["reason"]
                        } else {
                            &v["output"]
                        };
                        let failed = v["type"] == "policy_block"
                            || v["is_error"] == true
                            || part["state"]["status"] == "error";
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
                        out.push(
                            self.diagnostic(reason.unwrap_or("tool result has no matching call")),
                        );
                    }
                } else {
                    out.push(
                        self.diagnostic(reason.unwrap_or("tool event without an active step")),
                    );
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
                            .push(json!({"request_id":id,"action_hash":hash,"decision":"deny"}));
                        out.push(self.failure("approval auto-denied: no displayable action"));
                    }
                } else {
                    out.push(self.failure("malformed approval: missing id or action_hash"));
                }
            }
            "input_ack" => {
                if let Some((id, decision, _)) = self.answered.remove(field(v, "input_id")) {
                    let rejected = v["status"] != "accepted";
                    let reason = detail("reason", "chela rejected approval");
                    out.push(self.event("permission.replied",json!({"requestID":id,"decision":if rejected {"reject"} else {decision},"error":if rejected {Some(reason)} else {None},"status":if !rejected {"confirmed"} else if reason == "unknown_request" {"no_longer_pending"} else {"unconfirmed"}})));
                    if rejected && reason != "unknown_request" {
                        out.push(self.failure(reason));
                        // An approval's delivery failure does not itself end the turn.
                    }
                } else if v["status"] != "accepted" {
                    out.push(
                        self.diagnostic(v["reason"].as_str().unwrap_or("chela rejected input")),
                    );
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
                        out.push(if finish == "interrupted" {
                            self.event("session.execution.interrupted", json!({"reason":"user"}))
                        } else if matches!(finish, "done" | "assistant_stopped") {
                            self.event("session.execution.succeeded", json!({}))
                        } else {
                            self.failure(detail("stop_reason", "missing stop reason"))
                        });
                    }
                }
                self.active = false;
            }
            "input_rejected" => out.push(self.failure("chela rejected input")),
            "error" => {
                out.push(self.failure(detail("code", "chela reported an error")));
                self.finish_failed_step(&mut out);
                self.active = false;
            }
            "process_end" if !self.gone => {
                out.push(self.failure(detail("reason", "chela child exited")));
                self.finish_failed_step(&mut out);
                for id in std::mem::take(&mut self.pending).into_keys() {
                    out.push(self.event(
                        "permission.replied",
                        json!({"requestID":id,"decision":"reject","error":"child exited"}),
                    ));
                }
                self.answered.clear();
                self.auto_denials.clear();
                self.active = false;
                self.gone = true;
            }
            "process_end" => {}
            "invalid_json" => out.push(self.event(
                "chela.diagnostic",
                json!({"message":v["error"],"raw":v["raw"]}),
            )),
            _ => out.push(self.diagnostic(&format!("unhandled chela event: {kind:?}"))),
        }
        for event in out {
            if let Err(err) = tx.send(event) {
                tracing::debug!(kind = err.0["type"].as_str(), "no SSE receiver");
            }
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
    fn diagnostic(&mut self, message: &str) -> Value {
        self.event("chela.diagnostic", json!({"message":message}))
    }
    fn failure(&mut self, message: &str) -> Value {
        self.event(
            "session.execution.failed",
            json!({"error":{"type":"unknown","message":message}}),
        )
    }
}
