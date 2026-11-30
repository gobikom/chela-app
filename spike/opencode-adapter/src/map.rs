use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::broadcast;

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
}

pub enum Frame {
    Approval {
        request: String,
        reply: &'static str,
    },
    Prompt {
        inbox: String,
    },
    Interrupt,
}

#[derive(Default)]
pub struct Map {
    pending: BTreeMap<String, Pending>,
    inflight: BTreeMap<String, Frame>,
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
        self.pending.values().map(|p| &p.data).collect()
    }
    pub fn reply(&mut self, request: &str, decision: &str) -> Option<(Value, bool, &'static str)> {
        if self.gone {
            return None;
        }
        let p = self.pending.remove(request)?;
        // The caller must send the deny even when the decision is invalid (B4).
        let decision = match decision {
            "once" => ("allow", true, "once"),
            "always" => ("allow_session", true, "always"),
            "reject" => ("deny", true, "reject"),
            _ => ("deny", false, "reject"),
        };
        Some((
            json!({"request_id":request,"action_hash":p.hash,"decision":decision.0}),
            decision.1,
            decision.2,
        ))
    }
    pub async fn send(
        &mut self,
        frame: Frame,
        body: Value,
        tx: &broadcast::Sender<Value>,
        input: &mut crate::wire::Input,
    ) -> std::io::Result<()> {
        if self.gone {
            return Err(std::io::Error::other("chela has exited"));
        }
        let kind = match &frame {
            Frame::Approval { .. } => "approval_answer",
            Frame::Prompt { .. } => "prompt",
            Frame::Interrupt => "interrupt",
        };
        self.serial += 1;
        let id = format!("relay-{}", self.serial);
        self.inflight.insert(id.clone(), frame);
        let result = input.send(kind, Some(&id), body).await;
        if result.is_err() {
            tx.send(self.settle(&id, Some("write_error")).unwrap()).ok();
        }
        result
    }
    fn settle(&mut self, id: &str, error: Option<&str>) -> Option<Value> {
        let frame = self.inflight.remove(id)?;
        if let Some(reason) = error {
            eprintln!("chela input {id}: {reason}");
        }
        let (kind, mut data) = match frame {
            Frame::Approval { request, reply } => (
                "permission.replied",
                json!({"requestID":request,"reply":if error.is_some() {"reject"} else {reply}}),
            ),
            Frame::Prompt { inbox } if error.is_some() => {
                ("session.inbox.cancelled", json!({"inboxID":inbox}))
            }
            _ => ("chela.input.outcome", json!({})),
        };
        data["inputID"] = json!(id);
        data["error"] = json!(error);
        Some(self.event(kind, data))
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
                let policy = kind == "policy_block";
                let synthetic = json!(format!("policy-{}", self.serial));
                let id = if policy { &synthetic } else { id };
                if let Some(mut a) = self.assistant.take() {
                    let aid = a["id"].clone();
                    if kind == "tool_call" || policy {
                        let input: Value =
                            serde_json::from_str(field(v, "input")).unwrap_or_else(|_| json!({}));
                        let name = if policy {
                            json!("policy")
                        } else {
                            v["name"].clone()
                        };
                        a["content"].as_array_mut().unwrap().push(json!({"type":"tool","id":id,"name":name,"time":{"created":now(),"ran":now()},"state":{"status":"running","input":input,"metadata":{}}}));
                        out.push(self.event(
                            "session.tool.input.started",
                            json!({"assistantMessageID":aid,"id":id,"name":name}),
                        ));
                        out.push(self.event(
                            "session.tool.called",
                            json!({"assistantMessageID":aid,"id":id,"input":input}),
                        ));
                    }
                    if kind != "tool_call" {
                        if let Some(part) = a["content"]
                            .as_array_mut()
                            .unwrap()
                            .iter_mut()
                            .rev()
                            .find(|p| p.get("id") == Some(id))
                        {
                            let text = if policy {
                                field(v, "reason")
                            } else {
                                field(v, "output")
                            };
                            let failed = policy || v["is_error"] == true;
                            let content = json!([{"type":"text","text":text}]);
                            let input = part["state"]["input"].clone();
                            let error = json!({"type":"unknown","message":text});
                            part["time"]["completed"] = json!(now());
                            part["state"] = if failed {
                                json!({"status":"error","input":input,"error":error,"metadata":{}})
                            } else {
                                json!({"status":"completed","input":input,"content":content,"metadata":{}})
                            };
                            // The wire does not attest execution on failure.
                            let (event, data) = if failed {
                                (
                                    "session.tool.failed",
                                    json!({"assistantMessageID":aid,"id":id,"error":error,"executed":false}),
                                )
                            } else {
                                (
                                    "session.tool.success",
                                    json!({"assistantMessageID":aid,"id":id,"content":content,"executed":true}),
                                )
                            };
                            out.push(self.event(event, data));
                        } else {
                            out.push(self.diagnostic("tool result has no matching call"));
                        }
                    }
                    self.assistant = Some(a);
                } else {
                    out.push(
                        self.diagnostic(reason.unwrap_or("tool event without an active step")),
                    );
                }
            }
            "approval_request" if !self.gone => {
                let id = field(v, "id");
                let hash = field(v, "action_hash");
                let action = field(v, "action_display");
                if id.trim().is_empty() || hash.trim().is_empty() || action.trim().is_empty() {
                    out.push(
                        self.diagnostic("approval withheld: missing id, hash or display copy"),
                    );
                } else {
                    let data = json!({"id":id,"sessionID":SID,"action":v["tool"],"resources":[action],"save":[action],"metadata":{"reason":field(v,"reason_display"),"hidden_parts":v["hidden_parts"].as_u64()}});
                    self.pending.insert(
                        id.into(),
                        Pending {
                            hash: hash.into(),
                            data: data.clone(),
                        },
                    );
                    out.push(self.event("permission.asked", data));
                }
            }
            "input_ack" => {
                let reason = match (field(v, "status"), field(v, "reason")) {
                    ("accepted", _) => None,
                    ("unknown_request", _) | (_, "unknown_request") => Some("unknown_request"),
                    _ => Some("rejected"),
                };
                out.extend(self.settle(field(v, "input_id"), reason));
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
            "input_rejected" => out.push(self.diagnostic("chela rejected input")),
            "error" => out.push(self.diagnostic(detail("code", "chela reported an error"))),
            "invalid_json" => {}
            "process_end" if !self.gone => {
                out.push(self.failure(detail("reason", "chela child exited")));
                self.finish_failed_step(&mut out);
                while let Some(id) = self.inflight.keys().next().cloned() {
                    out.extend(self.settle(&id, Some("child_exit")));
                }
                self.pending.clear();
                self.active = false;
                self.gone = true;
            }
            "process_end" => {} // A transport close after process_end is idempotent.
            _ => out.push(self.diagnostic(&format!("unhandled chela event: {kind:?}"))),
        }
        for event in out {
            let _ = tx.send(event);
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
