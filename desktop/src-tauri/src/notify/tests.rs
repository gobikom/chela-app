use super::*;
use std::cell::{Cell, RefCell};

/// A shell that records what would reach the OS.
struct Fake {
    enabled: bool,
    focused: Result<bool, ()>,
    fails: bool,
    posted: RefCell<Vec<(&'static str, String, Option<u32>)>>,
    /// Slots the fake keeps, as a waiting thread would until its banner closes.
    held: RefCell<Vec<Tracked>>,
}

impl Fake {
    fn new(enabled: bool, focused: Result<bool, ()>) -> Self {
        Fake {
            enabled,
            focused,
            fails: false,
            posted: RefCell::new(Vec::new()),
            held: RefCell::new(Vec::new()),
        }
    }
}

impl Shell for Fake {
    fn enabled(&self) -> bool {
        self.enabled
    }
    fn focused(&self) -> Result<bool, ()> {
        self.focused
    }
    fn post(&self, title: &'static str, body: String, tap: Option<Tracked>) -> Result<(), ()> {
        if self.fails {
            return Err(());
        }
        self.posted
            .borrow_mut()
            .push((title, body, tap.as_ref().map(Tracked::id)));
        if let Some(tap) = tap {
            self.held.borrow_mut().push(tap);
        }
        Ok(())
    }
}

fn slots() -> &'static Slots {
    Box::leak(Box::new(Slots::new()))
}

#[test]
fn text_is_fixed_per_kind_and_lang() {
    let table = [
        (Kind::Approval, Lang::En, "Task 2 needs your OK."),
        (Kind::Approval, Lang::Th, "งาน 2 รอคุณอนุญาต"),
        (Kind::Reply, Lang::En, "Task 2 has a new reply."),
        (Kind::Reply, Lang::Th, "งาน 2 มีคำตอบใหม่"),
        (
            Kind::Problem,
            Lang::En,
            "Task 2 stopped before it finished.",
        ),
        (Kind::Problem, Lang::Th, "งาน 2 หยุดก่อนทำเสร็จ"),
        (Kind::Approval, Lang::Ja, "タスク 2 は許可を待っています。"),
        (Kind::Reply, Lang::Ja, "タスク 2 に新しい返信があります。"),
        (Kind::Problem, Lang::Ja, "タスク 2 は完了前に止まりました。"),
        (
            Kind::Approval,
            Lang::ZhHans,
            "任务 2 正在等待您确认是否允许继续。",
        ),
        (Kind::Reply, Lang::ZhHans, "任务 2 有新回复。"),
        (Kind::Problem, Lang::ZhHans, "任务 2 尚未完成就停止了。"),
    ];
    for (kind, lang, body) in table {
        assert_eq!(text(kind, lang, 2), ("Chela App", body.to_string()));
    }
    // Only the number changes.
    assert_eq!(
        text(Kind::Reply, Lang::En, 99).1,
        "Task 99 has a new reply."
    );
}

#[test]
fn shown_when_on_and_unfocused_with_the_fixed_text() {
    let shell = Fake::new(true, Ok(false));
    let next = AtomicU32::new(7);
    let got = decide(&shell, slots(), &next, Kind::Reply, 2, Lang::Th);
    assert_eq!(got, Ok(Some(7)));
    assert_eq!(
        *shell.posted.borrow(),
        vec![("Chela App", "งาน 2 มีคำตอบใหม่".to_string(), Some(7))]
    );
    // Each notification gets its own id.
    let got = decide(&shell, slots(), &next, Kind::Approval, 3, Lang::En);
    assert_eq!(got, Ok(Some(8)));
}

#[test]
fn refuses_when_off() {
    let shell = Fake::new(false, Ok(false));
    let got = decide(
        &shell,
        slots(),
        &AtomicU32::new(1),
        Kind::Reply,
        1,
        Lang::En,
    );
    assert_eq!(got, Err(NOT_SHOWN));
    assert!(shell.posted.borrow().is_empty());
}

#[test]
fn refuses_when_focused_or_focus_is_unknown() {
    for focused in [Ok(true), Err(())] {
        let shell = Fake::new(true, focused);
        let got = decide(
            &shell,
            slots(),
            &AtomicU32::new(1),
            Kind::Problem,
            1,
            Lang::En,
        );
        assert_eq!(got, Err(NOT_SHOWN), "{focused:?}");
        assert!(shell.posted.borrow().is_empty());
    }
}

#[test]
fn number_out_of_range_is_refused() {
    let shell = Fake::new(true, Ok(false));
    for n in [0, MAX_TAB + 1, u8::MAX] {
        let got = decide(
            &shell,
            slots(),
            &AtomicU32::new(1),
            Kind::Reply,
            n,
            Lang::En,
        );
        assert_eq!(got, Err(FAILED), "{n}");
    }
    assert!(shell.posted.borrow().is_empty());
    for n in [1, MAX_TAB] {
        assert!(
            decide(
                &shell,
                slots(),
                &AtomicU32::new(1),
                Kind::Reply,
                n,
                Lang::En
            )
            .is_ok()
        );
    }
}

#[test]
fn unknown_kind_or_lang_fails_to_deserialize() {
    for ok in ["\"approval\"", "\"reply\"", "\"problem\""] {
        assert!(serde_json::from_str::<Kind>(ok).is_ok(), "{ok}");
    }
    for bad in ["\"Approval\"", "\"done\"", "\"\"", "1", "null"] {
        assert!(serde_json::from_str::<Kind>(bad).is_err(), "{bad}");
    }
    for ok in ["\"en\"", "\"th\"", "\"ja\"", "\"zh_hans\""] {
        assert!(serde_json::from_str::<Lang>(ok).is_ok(), "{ok}");
    }
    for bad in ["\"fr\"", "\"EN\"", "\"zh-Hans\"", "\"zh\"", "0"] {
        assert!(serde_json::from_str::<Lang>(bad).is_err(), "{bad}");
    }
    // The number is a u8: anything larger or negative never reaches the range check.
    for bad in ["256", "-1", "1.5", "\"2\""] {
        assert!(serde_json::from_str::<u8>(bad).is_err(), "{bad}");
    }
}

#[test]
fn tracked_cap() {
    let shell = Fake::new(true, Ok(false));
    let slots = slots();
    let next = AtomicU32::new(1);
    for i in 1..=MAX_TRACKED as u32 {
        assert_eq!(
            decide(&shell, slots, &next, Kind::Reply, 1, Lang::En),
            Ok(Some(i))
        );
    }
    assert_eq!(slots.live(), MAX_TRACKED);
    // The ninth is still shown, but untracked: no id comes back and no thread waits on it.
    assert_eq!(
        decide(&shell, slots, &next, Kind::Reply, 1, Lang::En),
        Ok(None)
    );
    assert_eq!(shell.posted.borrow().last().unwrap().2, None);
    assert_eq!(slots.live(), MAX_TRACKED);
    // A banner closes: its slot is free again.
    shell.held.borrow_mut().pop();
    assert_eq!(slots.live(), MAX_TRACKED - 1);
    assert!(matches!(
        decide(&shell, slots, &next, Kind::Reply, 1, Lang::En),
        Ok(Some(_))
    ));
}

#[test]
fn show_error_is_a_fixed_code() {
    let mut shell = Fake::new(true, Ok(false));
    shell.fails = true;
    let slots = slots();
    let got = decide(
        &shell,
        slots,
        &AtomicU32::new(1),
        Kind::Approval,
        1,
        Lang::En,
    );
    assert_eq!(got, Err(FAILED));
    // The slot taken for the failed post is released with it.
    assert_eq!(slots.live(), 0);
}

#[test]
fn the_codes_are_fixed() {
    for code in [NOT_SHOWN, FAILED] {
        assert!(
            code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'),
            "{code}"
        );
    }
}

/// Records the window calls a click makes, in order.
#[derive(Default)]
struct Window {
    calls: RefCell<Vec<String>>,
    evals: Cell<usize>,
}

impl Front for Window {
    fn unminimize(&self) {
        self.calls.borrow_mut().push("unminimize".into());
    }
    fn show(&self) {
        self.calls.borrow_mut().push("show".into());
    }
    fn set_focus(&self) {
        self.calls.borrow_mut().push("set_focus".into());
    }
    fn eval(&self, script: &str) {
        self.evals.set(self.evals.get() + 1);
        self.calls.borrow_mut().push(script.into());
    }
}

#[test]
fn on_tap_focuses_and_dispatches() {
    let window = Window::default();
    on_tap(&window, 42);
    assert_eq!(
        *window.calls.borrow(),
        vec![
            "unminimize".to_string(),
            "show".into(),
            "set_focus".into(),
            "window.dispatchEvent(new CustomEvent(\"chela-notification\",{detail:42}))".into(),
        ]
    );
    assert_eq!(window.evals.get(), 1);
    assert_eq!(
        click_script(u32::MAX),
        "window.dispatchEvent(new CustomEvent(\"chela-notification\",{detail:4294967295}))"
    );
}

// ---- #366: the test notice ----

#[test]
fn the_test_text_is_fixed_in_every_language() {
    for lang in [Lang::En, Lang::Th, Lang::Ja, Lang::ZhHans] {
        let (title, body) = test_text(lang);
        assert_eq!(title, TITLE);
        assert!(!body.is_empty() && !body.contains('{'));
    }
}

#[test]
fn the_test_notice_posts_once_and_a_cooldown_refuses_the_next() {
    // Neither the saved toggle nor the focus matters: it is an explicit user action.
    let shell = Fake::new(false, Ok(true));
    let last = Mutex::new(None);
    let now = Instant::now();
    assert_eq!(
        decide_test(&shell, &last, now, Lang::En),
        Ok(if cfg!(target_os = "macos") {
            TestOutcome::AttemptedSettings
        } else {
            TestOutcome::Attempted
        })
    );
    assert_eq!(decide_test(&shell, &last, now, Lang::En), Err(NOT_SHOWN));
    assert_eq!(shell.posted.borrow().len(), 1);
    // The injected clock moves; nothing sleeps.
    assert!(decide_test(&shell, &last, now + TEST_COOLDOWN, Lang::Th).is_ok());
    let posted = shell.posted.borrow();
    assert_eq!(posted.len(), 2);
    assert_eq!(posted[1].1, test_text(Lang::Th).1);
    assert_eq!(posted[1].2, None);
}

#[test]
fn a_refused_test_notice_is_the_unavailable_word() {
    let mut shell = Fake::new(true, Ok(false));
    shell.fails = true;
    let last = Mutex::new(None);
    assert_eq!(
        decide_test(&shell, &last, Instant::now(), Lang::Ja),
        Ok(TestOutcome::Unavailable)
    );
    assert!(shell.posted.borrow().is_empty());
}

#[test]
fn the_test_outcomes_are_fixed_words() {
    let words: Vec<_> = [
        TestOutcome::Attempted,
        TestOutcome::AttemptedSettings,
        TestOutcome::Unavailable,
    ]
    .iter()
    .map(|o| serde_json::to_string(o).unwrap())
    .collect();
    assert_eq!(
        words,
        ["\"attempted\"", "\"attempted_settings\"", "\"unavailable\""]
    );
}

#[test]
fn a_hidden_window_is_background_even_if_it_still_reports_focus() {
    assert_eq!(foreground(Ok(true), Ok(false)), Ok(false));
    assert_eq!(foreground(Ok(false), Ok(false)), Ok(false));
    assert_eq!(foreground(Ok(false), Ok(true)), Ok(false));
    assert_eq!(foreground(Ok(true), Ok(true)), Ok(true));
    assert_eq!(foreground(Ok(true), Err(())), Err(()));
    assert_eq!(foreground(Err(()), Ok(true)), Err(()));
    assert_eq!(foreground(Ok(false), Err(())), Err(()));
    assert_eq!(foreground(Err(()), Ok(false)), Err(()));
}

#[test]
fn a_hidden_window_gets_the_reply_notice() {
    let shell = Fake::new(true, foreground(Ok(true), Ok(false)));
    let got = decide(
        &shell,
        slots(),
        &AtomicU32::new(4),
        Kind::Reply,
        1,
        Lang::En,
    );
    assert_eq!(got, Ok(Some(4)));
    assert_eq!(shell.posted.borrow().len(), 1);
}
