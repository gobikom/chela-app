use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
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
    expires: Instant,
}
#[derive(Default)]
pub struct Map {
    pending: BTreeMap<String, Pending>,
    answered: BTreeMap<String, (String, &'static str)>,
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
    pub fn reply(&mut self, request: &str, decision: &str) -> Option<(Value, bool, &'static str)> {
        if self.gone {
            return None;
        }
        let p = self.pending.remove(request)?;
        if Instant::now() >= p.expires {
            return None;
        }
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
    pub fn correlate(&mut self, frame: String, request: String, decision: &'static str) {
        self.answered.insert(frame, (request, decision));
    }
    pub fn on_event(&mut self, v: &Value, tx: &broadcast::Sender<Value>) {
        let mut out = Vec::new();
        let id = &v["id"];
        match field(v, "type") {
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
                }
            }
            "tool_call" | "tool_result" | "policy_block" => {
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
                    }
                }
            }
            "approval_request" if !self.gone => {
                if let (Some(id), Some(hash)) = (id.as_str(), v["action_hash"].as_str()) {
                    let data = json!({"id":id,"sessionID":SID,"action":v["tool"],"resources":[v.get("action_display").unwrap_or(&v["action"])],"save":[v.get("action_display").unwrap_or(&v["action"])],"metadata":{"tier":v["tier"],"rule":v["rule"],"reason":v.get("reason_display").unwrap_or(&v["reason"])}});
                    self.pending.insert(
                        id.into(),
                        Pending {
                            hash: hash.into(),
                            data: data.clone(),
                            expires: Instant::now() + Duration::from_secs(600),
                        },
                    );
                    out.push(self.event("permission.asked", data));
                }
            }
            "input_ack" => {
                if let Some((id, decision)) = self.answered.remove(field(v, "input_id")) {
                    let rejected = v["status"] != "accepted";
                    let reason = field(v, "reason");
                    out.push(self.event("permission.replied",json!({"requestID":id,"decision":if rejected {"reject"} else {decision},"error":if rejected {Some(reason)} else {None}})));
                    if rejected && reason != "unknown_request" {
                        out.push(self.failure(reason));
                    }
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
                        } else {
                            self.event("session.execution.succeeded", json!({}))
                        });
                    }
                }
                self.active = false;
            }
            "error" => {
                out.push(self.failure(field(v, "code")));
                self.active = false;
            }
            "process_end" if !self.gone => {
                if self.active {
                    out.push(self.failure("chela child exited"));
                }
                for id in std::mem::take(&mut self.pending).into_keys() {
                    out.push(self.event(
                        "permission.replied",
                        json!({"requestID":id,"decision":"reject","error":"child exited"}),
                    ));
                }
                self.answered.clear();
                self.active = false;
                self.gone = true;
            }
            _ => {}
        }
        for event in out {
            let _ = tx.send(event);
        }
    }
    fn failure(&mut self, message: &str) -> Value {
        self.event(
            "session.execution.failed",
            json!({"error":{"type":"unknown","message":message}}),
        )
    }
}
