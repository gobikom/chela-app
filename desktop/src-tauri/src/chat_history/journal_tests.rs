//! The open-chat journal (#488): the writer, the way back, and every failure in between. No sleeps: a "process" is a
//! `Core` driven directly, and the writer thread's barrier is an explicit message.
use super::*;

const MARK: &str = "MARKER-ก-𝔘";

fn id(n: u32) -> String {
    format!("{n:032x}")
}

fn tmp() -> (tempfile::TempDir, Store) {
    let tmp = tempfile::tempdir().unwrap();
    let store = Store::new(tmp.path().join("data"));
    (tmp, store)
}

fn core(store: &Store) -> Core<RealDisk> {
    Core::new(Store::new(store.data.clone()), RealDisk)
}

fn line(k: Kind, t: i64) -> Line {
    Line::new(k, t)
}

fn user(text: &str, t: i64) -> Line {
    let mut l = line(Kind::User, t);
    l.text = Some(text.into());
    l
}

fn identified(mut line: Line, n: u32) -> Line {
    line.id = Some(id(n));
    line
}

fn steer(text: &str, request: u32, t: i64) -> Line {
    let mut l = identified(line(Kind::Steer, t), request);
    l.text = Some(text.into());
    l
}

fn reply(text: &str, t: i64) -> Line {
    let mut l = line(Kind::Reply, t);
    l.text = Some(text.into());
    l
}

fn turn(end: End, t: i64) -> Line {
    let mut l = line(Kind::Turn, t);
    l.end = Some(end);
    l
}

fn label(number: u32, name: Option<&str>, t: i64) -> Line {
    let mut l = line(Kind::Label, t);
    l.number = Some(number);
    l.name = name.map(Into::into);
    l
}

fn open(core: &mut Core<impl Disk>, n: u32) -> Option<Failure> {
    core.apply(Cmd::Open {
        id: id(n),
        folder: Some("~/proj".into()),
        dead: Arc::default(),
    })
}

fn put(core: &mut Core<impl Disk>, n: u32, l: Line, sync: bool) -> Option<Failure> {
    core.apply(Cmd::Line {
        id: id(n),
        line: l,
        sync,
    })
}

fn journal_path(store: &Store, n: u32) -> PathBuf {
    store.open_path(&id(n))
}

/// A journal with one finished turn and a second prompt whose reply was cut.
fn write_chat(core: &mut Core<impl Disk>, n: u32) {
    assert_eq!(open(core, n), None);
    for l in [
        label(2, Some("Invoices"), 1_000),
        user("first question", 1_001),
        reply("part one, ", 1_002),
        reply("part two", 1_003),
        turn(End::Clean, 1_004),
        user("second question", 1_005),
        reply("half of an ans", 1_006),
    ] {
        assert_eq!(put(core, n, l, false), None);
    }
}

fn recover(store: &Store) -> (State, Recovery) {
    let mut st = State::new();
    let done = store.recover(&mut st);
    (st, done)
}

fn kept(store: &Store, n: u32) -> Entry {
    store.get(&id(n)).unwrap()
}

#[test]
fn page_text_can_only_extend_the_incomplete_reply_for_the_same_prompt() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    let n = 587;
    assert_eq!(open(&mut writer, n), None);
    let mut prompt = user("same words", 1_001);
    prompt.id = Some(id(1));
    assert_eq!(put(&mut writer, n, prompt, false), None);
    assert_eq!(put(&mut writer, n, reply("เริ่ม", 1_002), false), None);
    assert_eq!(
        put(&mut writer, n, turn(End::Interrupted, 1_003), false),
        None
    );
    let mut whole = user("same words", 1_004);
    whole.id = Some(id(2));
    assert_eq!(put(&mut writer, n, whole, false), None);
    assert_eq!(put(&mut writer, n, reply("เสร็จ", 1_005), false), None);
    assert_eq!(put(&mut writer, n, turn(End::Clean, 1_006), false), None);
    let mut open_prompt = user("open prompt", 1_007);
    open_prompt.id = Some(id(3));
    assert_eq!(put(&mut writer, n, open_prompt, false), None);
    let replayed = || read(&journal_path(&store, n), &id(n)).unwrap();
    let before = replayed();
    assert_eq!(before.messages[5].text, "");
    assert!(before.messages[5].incomplete);

    let mut page = chat(n, 2_000);
    page.messages = vec![
        user_message("same words".into(), None),
        assistant_message(String::new(), true),
    ];
    let merge = |page: &Entry, prompt_id| {
        replayed().with_page(
            page,
            &resume::PagePart {
                whole: false,
                prompt_ids: vec![prompt_id, None],
                unsure_prompt_ids: Default::default(),
                name_reset: false,
            },
        )
    };
    for (prompt_id, text, incomplete, at, expected) in [
        (Some(id(1)), "เริ่มแล้ว", true, 1, "เริ่มแล้ว"),
        (Some(id(1)), "ต่างออกไป", true, 1, "เริ่ม"),
        (Some(id(1)), "เริ่ม", true, 1, "เริ่ม"),
        (Some(id(1)), "เริ่มแล้ว", false, 1, "เริ่ม"),
        (Some(id(2)), "เสร็จแล้ว", true, 3, "เสร็จ"),
        (Some(id(99)), "เริ่มแล้ว", true, 1, "เริ่ม"),
        (None, "เริ่มแล้ว", true, 1, "เริ่ม"),
    ] {
        page.messages[1] = assistant_message(text.into(), incomplete);
        let merged = merge(&page, prompt_id);
        assert_eq!(merged[at].text, expected);
        assert_eq!(merged[at].incomplete, at == 1);
        assert_eq!(
            merged.iter().filter(|m| m.role == Role::Assistant).count(),
            3
        );
    }
    // The journal says the turn failed; the page may not have heard it yet.
    let mut failed = replayed();
    failed.failed.insert(1);
    page.messages[1] = assistant_message("เริ่มแล้ว".into(), true);
    let merged = failed.with_page(
        &page,
        &resume::PagePart {
            whole: false,
            prompt_ids: vec![Some(id(1)), None],
            unsure_prompt_ids: Default::default(),
            name_reset: false,
        },
    );
    assert_eq!(merged[1].text, "เริ่ม");
    // Two replies to one prompt: neither is lengthened.
    page.messages[1] = assistant_message("เริ่มแล้ว".into(), true);
    let mut twice = replayed();
    twice
        .messages
        .insert(2, assistant_message("เริ่ม".into(), true));
    let merged = twice.with_page(
        &page,
        &resume::PagePart {
            whole: false,
            prompt_ids: vec![Some(id(1)), None],
            unsure_prompt_ids: Default::default(),
            name_reset: false,
        },
    );
    assert_eq!(merged[1].text, "เริ่ม");
    assert_eq!(merged[2].text, "เริ่ม");
    page.messages = vec![
        user_message("open prompt".into(), None),
        assistant_message("กำลังตอบ".into(), true),
    ];
    assert!(
        store
            .put_part(
                &mut State::new(),
                &page,
                &resume::PagePart {
                    whole: false,
                    prompt_ids: vec![Some(id(3)), None],
                    unsure_prompt_ids: Default::default(),
                    name_reset: false,
                },
                |_| None,
            )
            .is_ok()
    );
    let saved = kept(&store, n);
    assert_eq!(saved.messages[5].text, "กำลังตอบ");
    assert!(saved.messages[5].incomplete);
}

#[test]
fn applied_steers_replay_before_one_reply_in_application_order() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    let n = 589;
    assert_eq!(open(&mut writer, n), None);
    for line in [
        identified(user("question", 1), 1),
        steer("first addition", 8, 2),
        reply("one ", 3),
        steer("second addition", 2, 4),
        reply("answer", 5),
        turn(End::Clean, 6),
        identified(user("next", 7), 3),
        reply("cut", 8),
    ] {
        assert_eq!(put(&mut writer, n, line, false), None);
    }
    drop(writer);
    let replayed = read(&journal_path(&store, n), &id(n)).unwrap();
    assert_eq!(
        replayed.prompts,
        BTreeMap::from([(id(1), 0), (id(8), 1), (id(2), 2), (id(3), 4)])
    );
    recover(&store);
    let saved = kept(&store, n);
    assert_eq!(
        serde_json::to_value(&saved.messages).unwrap(),
        serde_json::json!([
            {"role":"user", "text":"question"},
            {"role":"user", "text":"first addition"},
            {"role":"user", "text":"second addition"},
            {"role":"assistant", "text":"one answer"},
            {"role":"user", "text":"next"},
            {"role":"assistant", "text":"cut", "incomplete":true}
        ])
    );
}

#[test]
fn a_whole_close_keeps_the_page_and_a_partial_close_matches_applied_steers_by_id() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    for whole in [true, false] {
        let n = if whole { 590 } else { 591 };
        assert_eq!(open(&mut writer, n), None);
        for line in [
            identified(user("question", 1), 1),
            reply("begin", 2),
            steer("same words", 2, 3),
            steer("same words", 3, 4),
            turn(End::Interrupted, 5),
        ] {
            assert_eq!(put(&mut writer, n, line, false), None);
        }
        let mut page = chat(n, 2_000);
        // A partial page saw the final steer but missed the first one and the original prompt.
        let mut ids = if whole {
            page.messages = vec![
                user_message("question".into(), None),
                user_message("same words".into(), None),
                user_message("same words".into(), None),
            ];
            vec![Some(id(1)), Some(id(2)), Some(id(3))]
        } else {
            page.messages = vec![user_message("same words".into(), None)];
            vec![Some(id(3))]
        };
        // The whole page is used as given; the partial page must keep the journal's prefix.
        let page_reply = if whole { "page answer" } else { "begin again" };
        page.messages
            .push(assistant_message(page_reply.into(), true));
        let mut waiting = user_message("same words".into(), None);
        waiting.incomplete = true;
        waiting.prompt_status = Some(super::super::PromptStatus::Pending);
        page.messages.push(waiting);
        ids.extend([None, Some(id(4))]);
        let part = resume::PagePart {
            whole,
            prompt_ids: ids,
            unsure_prompt_ids: Default::default(),
            name_reset: false,
        };
        store
            .put_part(&mut State::new(), &page, &part, |_| Some(true))
            .unwrap();
        let saved = kept(&store, n);
        assert_eq!(
            serde_json::to_value(&saved.messages).unwrap(),
            serde_json::json!([
                {"role":"user", "text":"question"},
                {"role":"user", "text":"same words"},
                {"role":"user", "text":"same words"},
                {"role":"assistant", "text":page_reply, "incomplete":true},
                {"role":"user", "text":"same words", "incomplete":true, "promptStatus":"pending"}
            ])
        );
    }
}

/// The journal says the steer was applied, so a page that did not hear it cannot make the row uncertain again.
#[test]
fn an_applied_steer_is_never_marked_uncertain_by_the_page() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    assert_eq!(open(&mut writer, 596), None);
    for line in [
        identified(user("question", 1), 1),
        steer("addition", 2, 2),
        reply("answer", 3),
    ] {
        assert_eq!(put(&mut writer, 596, line, false), None);
    }
    let merged = read(&journal_path(&store, 596), &id(596))
        .unwrap()
        .with_page(
            &chat(596, 2_000),
            &resume::PagePart {
                whole: false,
                prompt_ids: Vec::new(),
                unsure_prompt_ids: [id(1), id(2)].into_iter().collect(),
                name_reset: false,
            },
        );
    // The ordinary prompt shows that the page's word is still taken for other rows.
    assert!(merged[0].prompt_status == Some(super::super::PromptStatus::Unknown));
    assert_eq!(merged[1].text, "addition");
    assert!(merged[1].prompt_status.is_none());
}

/// A steer is a message of the chat, so it counts toward the most a chat may hold.
#[test]
fn steers_count_toward_the_message_cap() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    assert_eq!(open(&mut writer, 597), None);
    for n in 0..MESSAGES_MAX as i64 {
        assert_eq!(put(&mut writer, 597, steer("s", 2, n), false), None);
    }
    assert!(!writer.stopped.contains(&id(597)));
    assert_eq!(put(&mut writer, 597, steer("too many", 2, 0), false), None);
    assert!(writer.stopped.contains(&id(597)));
}

#[test]
fn a_shared_reply_can_be_extended_from_the_original_prompt_but_not_after_failure() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    for (n, end, expected) in [
        (592, None, "continued"),
        (593, Some(End::Interrupted), "continued"),
        (594, Some(End::Failed), "con"),
        (595, Some(End::Clean), "con"),
    ] {
        assert_eq!(open(&mut writer, n), None);
        for line in [
            identified(user("question", 1), 1),
            reply("con", 2),
            steer("addition", 2, 3),
        ] {
            assert_eq!(put(&mut writer, n, line, false), None);
        }
        if let Some(end) = end {
            assert_eq!(put(&mut writer, n, turn(end, 4), false), None);
        }
        let mut page = chat(n, 2_000);
        page.messages = vec![
            user_message("question".into(), None),
            assistant_message("continued".into(), true),
        ];
        let merged = read(&journal_path(&store, n), &id(n)).unwrap().with_page(
            &page,
            &resume::PagePart {
                whole: false,
                prompt_ids: vec![Some(id(1)), None],
                unsure_prompt_ids: Default::default(),
                name_reset: false,
            },
        );
        assert_eq!(merged.len(), 3);
        assert_eq!(merged[1].text, "addition");
        assert_eq!(merged[2].text, expected);
        assert_eq!(merged[2].incomplete, end != Some(End::Clean));
    }
}

/// A steer that opens its own turn has its own reply: the page's text for the prompt before it stays out of that reply.
#[test]
fn a_reply_after_a_steer_in_a_new_turn_is_not_the_earlier_prompts() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    assert_eq!(open(&mut writer, 598), None);
    for line in [
        identified(user("question", 1), 1),
        turn(End::Clean, 2),
        steer("addition", 2, 3),
        reply("con", 4),
    ] {
        assert_eq!(put(&mut writer, 598, line, false), None);
    }
    let mut page = chat(598, 2_000);
    page.messages = vec![
        user_message("question".into(), None),
        assistant_message("continued".into(), true),
    ];
    let merged = read(&journal_path(&store, 598), &id(598))
        .unwrap()
        .with_page(
            &page,
            &resume::PagePart {
                whole: false,
                prompt_ids: vec![Some(id(1)), None],
                unsure_prompt_ids: Default::default(),
                name_reset: false,
            },
        );
    assert_eq!(merged.last().unwrap().text, "con");
}

#[test]
fn only_a_failed_turn_marks_its_reply_as_failed() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    let n = 588;
    assert_eq!(open(&mut writer, n), None);
    for line in [
        user("q1", 1),
        reply("part", 2),
        turn(End::Interrupted, 3),
        user("q2", 4),
        reply("part", 5),
        turn(End::Failed, 6),
        user("q3", 7),
        turn(End::Failed, 8),
        user("q4", 9),
        reply("whole", 10),
        turn(End::Clean, 11),
    ] {
        assert_eq!(put(&mut writer, n, line, false), None);
    }
    let replayed = read(&journal_path(&store, n), &id(n)).unwrap();
    assert_eq!(replayed.failed.into_iter().collect::<Vec<_>>(), [3, 5]);
}

#[test]
fn a_chat_still_open_when_the_process_died_comes_back_as_a_kept_chat() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    write_chat(&mut writer, 1);
    drop(writer); // the process is gone: no close, no save
    let (mut st, done) = recover(&store);
    assert_eq!(
        done,
        Recovery {
            restored: 1,
            failed: 0
        }
    );
    let chat = kept(&store, 1);
    assert!(chat.recovered && chat.source == Source::Closed);
    assert_eq!((chat.number, chat.name.as_deref()), (2, Some("Invoices")));
    assert_eq!(chat.folder.as_deref(), Some("~/proj"));
    // The last write is "Last active": it is the time of the last journaled record.
    assert_eq!(chat.closed_at, 1_006);
    let texts: Vec<_> = chat
        .messages
        .iter()
        .map(|m| (m.role == Role::User, m.text.as_str(), m.incomplete))
        .collect();
    assert_eq!(
        texts,
        [
            (true, "first question", false),
            (false, "part one, part two", false),
            (true, "second question", false),
            (false, "half of an ans", true),
        ]
    );
    // The journal is gone once the chat is kept, and the list reports it as restored.
    assert!(!journal_path(&store, 1).exists());
    store.list(&mut st).unwrap();
    assert_eq!(st.restored(), [id(1)]);
    assert!(store.list(&mut st).unwrap().entries[0].summary().recovered);
}

#[test]
fn a_prompt_with_no_reply_is_kept_with_an_empty_incomplete_reply() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    assert_eq!(open(&mut writer, 1), None);
    assert_eq!(put(&mut writer, 1, user("hello", 5), true), None);
    drop(writer);
    recover(&store);
    let chat = kept(&store, 1);
    assert_eq!(chat.messages.len(), 2);
    assert!(chat.messages[1].incomplete && chat.messages[1].text.is_empty());
    assert_eq!(chat.number, 0, "no label arrived");
}

#[test]
fn an_interrupted_or_failed_turn_marks_its_reply_and_a_later_stop_does_not_mark_a_clean_one() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    assert_eq!(open(&mut writer, 1), None);
    for l in [
        user("a", 1),
        reply("one", 2),
        turn(End::Interrupted, 3),
        user("b", 4),
        reply("two", 5),
        turn(End::Clean, 6),
        // A stray end with no turn open changes nothing.
        turn(End::Interrupted, 7),
    ] {
        assert_eq!(put(&mut writer, 1, l, false), None);
    }
    drop(writer);
    recover(&store);
    let flags: Vec<_> = kept(&store, 1)
        .messages
        .iter()
        .map(|m| m.incomplete)
        .collect();
    assert_eq!(flags, [false, true, false, false]);
}

#[test]
fn a_journal_cut_anywhere_in_its_last_record_keeps_everything_before_it() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    write_chat(&mut writer, 1);
    drop(writer);
    let bytes = std::fs::read(journal_path(&store, 1)).unwrap();
    let last_start = bytes[..bytes.len() - 1]
        .iter()
        .rposition(|b| *b == b'\n')
        .unwrap()
        + 1;
    for cut in last_start..bytes.len() {
        let replayed = replay(&bytes[..cut], &id(1)).expect("the header is intact");
        assert_eq!(
            replayed.last_t, 1_005,
            "cut at {cut}: the torn line is dropped"
        );
        let last = replayed.messages.last().unwrap();
        // The second prompt has no finished reply: it gets an empty one, marked incomplete.
        assert_eq!(replayed.messages.len(), 4, "cut at {cut}");
        assert!(last.incomplete && last.text.is_empty());
    }
    // Whole, the last reply is there; it is incomplete only because no turn ended.
    let whole = replay(&bytes, &id(1)).unwrap();
    assert_eq!(whole.messages.len(), 4);
}

#[test]
fn a_corrupt_line_in_the_middle_ends_the_chat_there() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    write_chat(&mut writer, 1);
    drop(writer);
    let text = std::fs::read_to_string(journal_path(&store, 1)).unwrap();
    let mut lines: Vec<&str> = text.lines().collect();
    lines[4] = "{not json"; // the second reply segment
    let damaged = format!("{}\n", lines.join("\n"));
    let replayed = replay(damaged.as_bytes(), &id(1)).unwrap();
    // The records after the bad line are not read, even though they are fine: half a chat is never the chat.
    assert_eq!(
        replayed
            .messages
            .iter()
            .map(|m| m.text.as_str())
            .collect::<Vec<_>>(),
        ["first question", "part one, "]
    );
    assert!(replayed.messages[1].incomplete);
}

#[test]
fn a_line_that_is_not_exactly_an_allowed_record_ends_the_chat() {
    let head = format!(r#"{{"v":1,"k":"open","t":1,"id":"{}"}}"#, id(1));
    for bad in [
        r#"{"k":"user","t":2,"text":"x","extra":1}"#,
        r#"{"k":"user","t":2}"#,
        r#"{"k":"reply","t":2,"text":"x","note":"codex"}"#,
        r#"{"k":"tool","t":2,"text":"x"}"#,
        r#"{"k":"turn","t":2,"end":"maybe"}"#,
        r#"{"k":"user","t":-1,"text":"x"}"#,
        r#"{"k":"user","t":9999999999999999999,"text":"x"}"#,
        r#"{"k":"gap","t":2,"text":"x"}"#,
    ] {
        let file = format!("{head}\n{bad}\n{{\"k\":\"reply\",\"t\":3,\"text\":\"after\"}}\n");
        let replayed = replay(file.as_bytes(), &id(1)).unwrap();
        assert!(replayed.messages.is_empty(), "{bad}");
    }
}

#[test]
fn a_journal_without_a_valid_header_or_with_another_id_is_set_aside() {
    let (_tmp, store) = tmp();
    let dir = store.dir();
    crate::keys::create_folder(&store.data).unwrap();
    crate::keys::create_folder(&dir).unwrap();
    let wrong = format!(r#"{{"v":1,"k":"open","t":1,"id":"{}"}}"#, id(99));
    let no_head = r#"{"k":"user","t":1,"text":"x"}"#;
    std::fs::write(store.open_path(&id(1)), format!("{wrong}\n")).unwrap();
    std::fs::write(store.open_path(&id(2)), format!("{no_head}\n")).unwrap();
    std::fs::write(store.open_path(&id(3)), "").unwrap();
    // Odd names are never touched.
    std::fs::write(dir.join("open-xyz.jsonl"), "x").unwrap();
    let (st, done) = recover(&store);
    assert_eq!(done.restored, 0);
    assert_eq!(st.notice(), Some(super::super::Notice::SetAside));
    for n in 1..=3 {
        assert!(!journal_path(&store, n).exists());
        assert!(dir.join(format!("open-{}.jsonl.bad", id(n))).exists());
    }
    assert!(dir.join("open-xyz.jsonl").exists());
}

#[test]
fn a_write_error_stops_that_journal_with_a_gap_and_never_skips_ahead() {
    struct Full {
        left: usize,
    }
    impl Disk for Full {
        fn create(&mut self, path: &Path) -> io::Result<File> {
            RealDisk.create(path)
        }
        fn append(&mut self, file: &mut File, bytes: &[u8]) -> io::Result<()> {
            if self.left == 0 {
                return Err(io::Error::other("full"));
            }
            self.left -= 1;
            RealDisk.append(file, bytes)
        }
        fn sync(&mut self, file: &File) -> io::Result<()> {
            RealDisk.sync(file)
        }
        fn sync_dir(&mut self, dir: &Path) -> io::Result<()> {
            RealDisk.sync_dir(dir)
        }
    }
    let (_tmp, store) = tmp();
    // open + user + first reply fit; the disk is "full" from the next record on, and also for the gap itself.
    let mut writer = Core::new(Store::new(store.data.clone()), Full { left: 3 });
    assert_eq!(open(&mut writer, 1), None);
    assert_eq!(put(&mut writer, 1, user("hi", 2), true), None);
    assert_eq!(put(&mut writer, 1, reply("kept", 3), false), None);
    assert_eq!(
        put(&mut writer, 1, reply("lost", 4), false),
        Some(Failure::Write)
    );
    // Later records are dropped, not written after the hole.
    assert_eq!(put(&mut writer, 1, reply("later", 5), false), None);
    assert_eq!(put(&mut writer, 1, turn(End::Clean, 6), true), None);
    drop(writer);
    let text = std::fs::read_to_string(journal_path(&store, 1)).unwrap();
    assert!(text.contains("kept") && !text.contains("lost") && !text.contains("later"));
    recover(&store);
    let chat = kept(&store, 1);
    assert_eq!(chat.messages.len(), 2);
    assert!(
        chat.messages[1].incomplete,
        "ends where saving stopped, marked incomplete"
    );
    assert_eq!(chat.messages[1].text, "kept");
}

#[test]
fn a_gap_marker_ends_the_chat_where_saving_stopped() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    assert_eq!(open(&mut writer, 1), None);
    assert_eq!(put(&mut writer, 1, user("hi", 2), true), None);
    assert_eq!(put(&mut writer, 1, line(Kind::Gap, 3), false), None);
    assert_eq!(put(&mut writer, 1, reply("after the gap", 4), false), None);
    drop(writer);
    let bytes = std::fs::read(journal_path(&store, 1)).unwrap();
    let replayed = replay(&bytes, &id(1)).unwrap();
    assert_eq!(replayed.messages.len(), 2);
    assert!(replayed.messages[1].incomplete);
}

#[test]
fn a_folder_that_cannot_hold_the_journal_is_a_fixed_failure_and_that_task_goes_on() {
    let (_tmp, store) = tmp();
    // The data folder is a file: nothing can be created under it.
    std::fs::write(&store.data, "x").unwrap();
    let mut writer = core(&store);
    assert_eq!(open(&mut writer, 1), Some(Failure::Create));
    assert_eq!(put(&mut writer, 1, user("hi", 2), true), None);
    // The same for a create that the disk refuses.
    let (_tmp2, store2) = tmp();
    struct NoCreate;
    impl Disk for NoCreate {
        fn create(&mut self, _: &Path) -> io::Result<File> {
            Err(io::Error::other("no"))
        }
        fn append(&mut self, f: &mut File, b: &[u8]) -> io::Result<()> {
            RealDisk.append(f, b)
        }
        fn sync(&mut self, f: &File) -> io::Result<()> {
            RealDisk.sync(f)
        }
        fn sync_dir(&mut self, d: &Path) -> io::Result<()> {
            RealDisk.sync_dir(d)
        }
    }
    let mut writer = Core::new(Store::new(store2.data.clone()), NoCreate);
    assert_eq!(open(&mut writer, 1), Some(Failure::Create));
}

#[test]
fn a_queue_that_overflowed_stops_the_task_at_its_next_record() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    let dead = Arc::new(AtomicBool::new(false));
    assert_eq!(
        writer.apply(Cmd::Open {
            id: id(1),
            folder: None,
            dead: dead.clone()
        }),
        None
    );
    assert_eq!(put(&mut writer, 1, user("hi", 2), true), None);
    dead.store(true, Ordering::Relaxed); // `TaskJournal::push` could not queue a record
    assert_eq!(
        put(&mut writer, 1, reply("after the hole", 3), false),
        Some(Failure::Write)
    );
    assert_eq!(put(&mut writer, 1, reply("and later", 4), false), None);
    drop(writer);
    let text = std::fs::read_to_string(journal_path(&store, 1)).unwrap();
    assert!(!text.contains("after the hole") && text.contains(r#""k":"gap""#));
}

#[test]
fn a_journal_over_the_size_a_closed_chat_may_hold_stops_with_a_cap_and_comes_back_too_long() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    assert_eq!(open(&mut writer, 1), None);
    assert_eq!(put(&mut writer, 1, user("hi", 2), true), None);
    let chunk = "x".repeat(1024 * 1024);
    assert_eq!(put(&mut writer, 1, reply(&chunk, 3), false), None);
    assert_eq!(put(&mut writer, 1, reply(&chunk, 4), false), None);
    // The text cap is reached (2 MiB): this one is refused and the journal says so.
    assert_eq!(put(&mut writer, 1, reply("one more", 5), false), None);
    assert_eq!(put(&mut writer, 1, reply("after", 6), false), None);
    drop(writer);
    let bytes = std::fs::read(journal_path(&store, 1)).unwrap();
    assert!(bytes.len() as u64 <= FILE_MAX);
    recover(&store);
    let chat = kept(&store, 1);
    assert!(chat.too_long && chat.messages.is_empty());
}

#[test]
fn a_flood_of_tiny_records_is_capped_by_file_size_not_just_text() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    assert_eq!(open(&mut writer, 1), None);
    // Each record is a few dozen bytes of framing around one byte of text.
    let mut capped = false;
    for t in 0..600_000 {
        put(&mut writer, 1, reply("y", 2 + t), false);
        if !writer.live.contains_key(&id(1)) {
            capped = true;
            break;
        }
    }
    assert!(capped, "the writer never stopped");
    drop(writer);
    assert!(std::fs::metadata(journal_path(&store, 1)).unwrap().len() <= FILE_MAX);
}

#[cfg(unix)]
#[test]
fn the_journal_and_its_folder_are_owner_only_from_creation() {
    use std::os::unix::fs::PermissionsExt;
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    assert_eq!(open(&mut writer, 1), None);
    let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&journal_path(&store, 1)), 0o600);
    assert_eq!(mode(&store.dir()), 0o700);
    assert_eq!(mode(&store.data), 0o700);
}

#[cfg(unix)]
#[test]
fn no_link_is_followed_when_a_journal_is_created_or_read() {
    let (tmp, store) = tmp();
    let outside = tmp.path().join("outside.txt");
    std::fs::write(&outside, "UNTOUCHED").unwrap();
    crate::keys::create_folder(&store.data).unwrap();
    crate::keys::create_folder(&store.dir()).unwrap();
    // A link already sits where the journal would be created: create refuses (O_EXCL / O_NOFOLLOW).
    std::os::unix::fs::symlink(&outside, journal_path(&store, 1)).unwrap();
    let mut writer = core(&store);
    assert_eq!(open(&mut writer, 1), Some(Failure::Create));
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "UNTOUCHED");
    // A link named like a journal is not read: recovery sets it aside (the link itself) and never opens the target.
    std::fs::write(
        &outside,
        format!("{{\"v\":1,\"k\":\"open\",\"t\":1,\"id\":\"{}\"}}\n{{\"k\":\"user\",\"t\":2,\"text\":\"{MARK}\"}}\n", id(1)),
    )
    .unwrap();
    let (_st, done) = recover(&store);
    assert_eq!(done.restored, 0);
    assert!(store.get(&id(1)).is_err());
    assert!(
        std::fs::symlink_metadata(store.dir().join(format!("open-{}.jsonl.bad", id(1))))
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert!(outside.exists());
}

#[cfg(unix)]
#[test]
fn a_pipe_or_a_folder_named_like_a_journal_is_set_aside_without_blocking() {
    let (_tmp, store) = tmp();
    crate::keys::create_folder(&store.data).unwrap();
    crate::keys::create_folder(&store.dir()).unwrap();
    let fifo = std::ffi::CString::new(journal_path(&store, 1).to_str().unwrap()).unwrap();
    // SAFETY: a valid NUL-terminated path.
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    std::fs::create_dir(journal_path(&store, 2)).unwrap();
    let (st, done) = recover(&store);
    assert_eq!(done.restored, 0);
    assert_eq!(st.notice(), Some(super::super::Notice::SetAside));
}

#[test]
fn a_chat_that_was_already_saved_wins_over_its_journal() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    write_chat(&mut writer, 1);
    drop(writer);
    // The crash came between "chat file written" and "journal deleted".
    let mut saved = Entry {
        version: 1,
        id: id(1),
        source: Source::Closed,
        number: 7,
        name: Some("The saved one".into()),
        folder: None,
        closed_at: 50,
        truncated: false,
        too_long: false,
        messages: vec![StoredMessage {
            role: Role::User,
            text: "from the normal close".into(),
            incomplete: false,
            prompt_status: None,
            note: None,
        }],
        origin: None,
        recovered: false,
    };
    let mut st = State::new();
    store.put(&mut st, &saved).unwrap();
    // `put` removes the journal itself; put it back as the crash would have left it.
    let mut again = core(&store);
    write_chat(&mut again, 1);
    drop(again);
    assert!(journal_path(&store, 1).exists());
    let (_st, done) = recover(&store);
    assert_eq!(done.restored, 0);
    saved.recovered = false;
    assert!(
        store.get(&id(1)).unwrap() == saved,
        "the saved chat was kept as it was"
    );
    assert!(!journal_path(&store, 1).exists());
}

#[test]
fn saving_a_chat_deletes_its_journal_after_the_chat_file_is_named() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    write_chat(&mut writer, 1);
    assert!(journal_path(&store, 1).exists());
    let entry = Entry {
        version: 1,
        id: id(1),
        source: Source::Closed,
        number: 2,
        name: None,
        folder: None,
        closed_at: 9,
        truncated: false,
        too_long: false,
        messages: Vec::new(),
        origin: None,
        recovered: false,
    };
    let mut st = State::new();
    // A save that fails leaves the journal where it is.
    let failing = store.put_with(
        &mut st,
        &entry,
        |_, _| Err(io::Error::other("full")),
        |_| Ok(()),
        |staged, path| staged.persist(path).map(drop).map_err(|f| f.file),
    );
    assert_eq!(failing, Err(HistoryError::NotSaved));
    assert!(journal_path(&store, 1).exists());
    store.put(&mut st, &entry).unwrap();
    assert!(store.path(&id(1)).exists() && !journal_path(&store, 1).exists());
}

#[test]
fn a_journal_with_no_text_is_dropped_silently() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    assert_eq!(open(&mut writer, 1), None);
    assert_eq!(put(&mut writer, 1, label(1, Some("x"), 2), false), None);
    drop(writer);
    let (st, done) = recover(&store);
    assert_eq!(done, Recovery::default());
    assert!(!journal_path(&store, 1).exists() && st.notice().is_none());
    assert!(store.get(&id(1)).is_err());
}

#[test]
fn recovery_keeps_the_newest_up_to_the_cap_and_deletes_the_rest() {
    let (_tmp, store) = tmp();
    let total = CLOSED_LIMIT as u32 + 3;
    for n in 1..=total {
        let mut writer = core(&store);
        assert_eq!(open(&mut writer, n), None);
        assert_eq!(
            put(&mut writer, n, user("q", 1_000 + i64::from(n)), false),
            None
        );
    }
    let (st, done) = recover(&store);
    assert_eq!(done.restored, CLOSED_LIMIT);
    let mut st = st;
    let listed = store.list(&mut st).unwrap().entries;
    assert_eq!(listed.len(), CLOSED_LIMIT);
    // The three oldest were not kept, and none of the journals is left.
    for n in 1..=3 {
        assert!(store.get(&id(n)).is_err());
    }
    for n in 1..=total {
        assert!(!journal_path(&store, n).exists());
    }
    assert_eq!(st.restored().len(), CLOSED_LIMIT);
}

#[test]
fn a_disk_that_refuses_the_recovered_chat_leaves_the_journal_for_the_next_launch() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    write_chat(&mut writer, 1);
    drop(writer);
    // The history folder cannot be written: stage it read-only.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let dir = store.dir();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let (st, done) = recover(&store);
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        // Running as root ignores the mode; only assert the failure path where it applies.
        if done.failed == 1 {
            assert!(journal_path(&store, 1).exists());
            assert!(st.restored().is_empty() && st.notice().is_none());
            assert_eq!(recover(&store).1.restored, 1, "the next launch restores it");
        }
    }
}

#[test]
fn remove_and_clear_delete_journals_and_their_set_aside_copies_and_nothing_else() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    write_chat(&mut writer, 1);
    write_chat(&mut writer, 2);
    let dir = store.dir();
    let bad = dir.join(format!("open-{}.jsonl.bad", id(3)));
    std::fs::write(&bad, "x").unwrap();
    let odd = dir.join("open-notahexid.jsonl");
    std::fs::write(&odd, "keep").unwrap();
    let mut st = State::new();
    // Remove: this chat's journal goes, the other stays, and the id can no longer be written.
    store.remove(&mut st, &id(1)).unwrap();
    assert!(!journal_path(&store, 1).exists() && journal_path(&store, 2).exists());
    // Clear: every journal (live or left over) and `.bad` copy goes; an odd name is not ours.
    store.clear(&mut st).unwrap();
    assert!(!journal_path(&store, 2).exists() && !bad.exists());
    assert!(odd.exists());
    assert!(st.restored().is_empty());
}

#[test]
fn clear_stops_live_journals_so_nothing_is_written_after_it() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    write_chat(&mut writer, 1);
    let (done, answer) = std::sync::mpsc::channel();
    writer.apply(Cmd::StopAll(done));
    // The writer let go of the file itself (not only the walk deleting it) and removed every journal file.
    assert!(writer.live.is_empty(), "StopAll closes every live journal");
    assert_eq!(answer.recv(), Ok(true));
    assert!(!journal_path(&store, 1).exists());
    assert_eq!(put(&mut writer, 1, reply("after clear", 9), false), None);
    assert!(
        !journal_path(&store, 1).exists(),
        "no journal is created or revived after Clear"
    );
    // A task that starts during Clear, after the writer's part and before the store's walk, keeps its journal: the walk
    // leaves journal names to the writer.
    assert_eq!(open(&mut writer, 4), None);
    let mut st = State::new();
    let walk = std::fs::read_dir(store.dir())
        .unwrap()
        .map(|e| e.map(|e| e.file_name()));
    store.clear_walk(&mut st, Vec::new(), walk, false).unwrap();
    assert!(journal_path(&store, 4).exists());
    assert_eq!(
        put(&mut writer, 4, user("typed during clear", 5), true),
        None
    );
    assert!(
        std::fs::read_to_string(journal_path(&store, 4))
            .unwrap()
            .contains("typed during clear")
    );
}

/// Every journal stops being written the moment a task closes, so the writer's open files do not grow with the number of
/// tasks that have ended; a journal with no text is not left behind, one with text stays for recovery.
#[test]
fn an_ended_task_closes_its_file_and_an_empty_journal_is_removed() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    for n in 1..=300 {
        assert_eq!(open(&mut writer, n), None);
        writer.apply(Cmd::Close { id: id(n) });
        assert!(writer.live.len() <= 1, "files do not pile up");
    }
    assert!(writer.live.is_empty());
    assert!(
        (1..=300).all(|n| !journal_path(&store, n).exists()),
        "an empty journal is removed"
    );
    // One with a prompt stays, is closed, and comes back at the next launch.
    write_chat(&mut writer, 301);
    writer.apply(Cmd::Close { id: id(301) });
    assert!(writer.live.is_empty() && journal_path(&store, 301).exists());
    assert_eq!(put(&mut writer, 301, reply("after close", 9), false), None);
    assert!(
        !std::fs::read_to_string(journal_path(&store, 301))
            .unwrap()
            .contains("after close")
    );
    drop(writer);
    recover(&store);
    assert_eq!(kept(&store, 301).name.as_deref(), Some("Invoices"));
    // A label alone is not text: the journal goes.
    let mut writer = core(&store);
    assert_eq!(open(&mut writer, 302), None);
    assert_eq!(put(&mut writer, 302, label(3, Some("n"), 2), false), None);
    writer.apply(Cmd::Close { id: id(302) });
    assert!(!journal_path(&store, 302).exists());
}

/// The records that must reach the disk before the next one: the file's name, the prompt and a turn's end (a reply's text
/// may wait for the next sync).
#[derive(Clone, Default)]
struct Spy(Arc<std::sync::Mutex<Vec<&'static str>>>);

impl Disk for Spy {
    fn create(&mut self, path: &Path) -> io::Result<File> {
        self.0.lock().unwrap().push("create");
        RealDisk.create(path)
    }
    fn append(&mut self, file: &mut File, bytes: &[u8]) -> io::Result<()> {
        let kind = if bytes.windows(11).any(|w| w == br#""k":"steer""#) {
            "append steer"
        } else if bytes.starts_with(br#"{"k":"user""#)
            || bytes.windows(10).any(|w| w == br#""k":"user""#)
        {
            "append user"
        } else if bytes.windows(10).any(|w| w == br#""k":"turn""#) {
            "append turn"
        } else if bytes.windows(11).any(|w| w == br#""k":"reply""#) {
            "append reply"
        } else {
            "append"
        };
        self.0.lock().unwrap().push(kind);
        RealDisk.append(file, bytes)
    }
    fn sync(&mut self, file: &File) -> io::Result<()> {
        self.0.lock().unwrap().push("sync");
        RealDisk.sync(file)
    }
    fn sync_dir(&mut self, dir: &Path) -> io::Result<()> {
        self.0.lock().unwrap().push("sync dir");
        RealDisk.sync_dir(dir)
    }
}

#[test]
fn the_name_prompt_applied_steer_and_turn_end_are_synced_but_a_reply_is_not() {
    use chela_bridge::journal::{Task, TurnEnd};
    let (_tmp, store) = tmp();
    let spy = Spy::default();
    let mut writer = Core::new(Store::new(store.data.clone()), spy.clone());
    let (tx, rx) = sync_channel(16);
    let dead = Arc::new(AtomicBool::new(false));
    let task = TaskJournal {
        id: id(1),
        dead: dead.clone(),
        tx,
    };
    assert_eq!(
        writer.apply(Cmd::Open {
            id: id(1),
            folder: None,
            dead
        }),
        None
    );
    task.user("q", None, None);
    task.reply("a");
    task.steer(&id(2), "addition");
    task.turn(TurnEnd::Clean);
    while let Ok(cmd) = rx.try_recv() {
        writer.apply(cmd);
    }
    let seen = spy.0.lock().unwrap().clone();
    assert_eq!(
        seen,
        [
            "create",
            "append",
            "sync",
            "sync dir", // the header, then the new name
            "append user",
            "sync",
            "append reply",
            "append steer",
            "sync",
            "append turn",
            "sync",
        ]
    );
}

#[test]
fn forget_closes_and_deletes_the_journal_and_it_is_not_written_again() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    write_chat(&mut writer, 1);
    writer.apply(Cmd::Forget { id: id(1) });
    assert!(!journal_path(&store, 1).exists());
    assert_eq!(put(&mut writer, 1, reply("late", 9), false), None);
    assert_eq!(
        open(&mut writer, 1),
        None,
        "a forgotten id is never reopened"
    );
    assert!(!journal_path(&store, 1).exists());
}

#[test]
fn forget_prunes_a_broken_journal_so_a_flush_does_not_report_a_hole() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    write_chat(&mut writer, 1);
    assert!(writer.fail(&id(1)).is_some());
    assert!(writer.broken.contains(&id(1)));
    writer.apply(Cmd::Forget { id: id(1) });
    assert!(writer.broken.is_empty(), "Forget drops the broken mark");
    let (done, wait) = std::sync::mpsc::channel();
    writer.apply(Cmd::Flush { id: id(1), done });
    assert_eq!(wait.recv(), Ok(true), "no hole is reported after Forget");
}

#[test]
fn stop_all_prunes_every_broken_journal() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    write_chat(&mut writer, 1);
    write_chat(&mut writer, 2);
    assert!(writer.fail(&id(1)).is_some());
    assert!(writer.fail(&id(2)).is_some());
    assert_eq!(writer.broken.len(), 2);
    let (done, answer) = std::sync::mpsc::channel();
    writer.apply(Cmd::StopAll(done));
    assert_eq!(answer.recv(), Ok(true));
    assert!(writer.broken.is_empty(), "StopAll drops every broken mark");
    for n in [1, 2] {
        let (done, wait) = std::sync::mpsc::channel();
        writer.apply(Cmd::Flush { id: id(n), done });
        assert_eq!(wait.recv(), Ok(true), "no hole after StopAll, journal {n}");
    }
}

#[test]
fn the_last_label_wins_and_a_label_can_clear_the_name() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    assert_eq!(open(&mut writer, 1), None);
    for l in [label(1, Some("first"), 2), user("hi", 3), label(4, None, 4)] {
        assert_eq!(put(&mut writer, 1, l, false), None);
    }
    drop(writer);
    recover(&store);
    let chat = kept(&store, 1);
    assert_eq!((chat.number, chat.name), (4, None));
}

#[test]
fn a_task_whose_folder_cannot_be_kept_is_journaled_without_it() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    assert_eq!(
        writer.apply(Cmd::Open {
            id: id(1),
            folder: Some("a\u{202e}b".into()),
            dead: Arc::default()
        }),
        None
    );
    assert_eq!(put(&mut writer, 1, user("hi", 2), false), None);
    drop(writer);
    recover(&store);
    assert_eq!(kept(&store, 1).folder, None);
}

#[test]
fn without_the_profile_lock_nothing_is_recovered() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    write_chat(&mut writer, 1);
    drop(writer);
    // `Unavailable` / `Busy`: another process may own these journals, so a launch without the lock reads none.
    // A local state: the process-wide one is shared by every test and must not learn this folder.
    let mut st = State::new();
    assert_eq!(
        super::super::recover_if_held(&mut st, &store.data, false),
        Recovery::default()
    );
    assert!(journal_path(&store, 1).exists());
    let done = super::super::recover_if_held(&mut st, &store.data, true);
    assert_eq!(done.restored, 1);
    assert!(!journal_path(&store, 1).exists());
}

#[test]
fn the_fixed_log_lines_carry_no_chat_text_and_the_records_hold_no_debug() {
    for failure in [Failure::Create, Failure::Write] {
        let text = failure.line();
        assert!(text.is_ascii() && text.ends_with('\n') && !text.contains(MARK));
    }
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    assert_eq!(open(&mut writer, 1), None);
    assert_eq!(put(&mut writer, 1, user(MARK, 2), true), None);
    drop(writer);
    recover(&store);
    let shown = format!("{:?}", kept(&store, 1));
    assert!(!shown.contains(MARK), "{shown}");
}

#[test]
fn ids_are_32_lowercase_hex_and_do_not_repeat() {
    let ids: BTreeSet<String> = (0..64).map(|_| new_id()).collect();
    assert_eq!(ids.len(), 64);
    assert!(ids.iter().all(|i| valid_id(i)));
}

/// The whole path from the bridge's hook to the file: `TaskJournal` queues, the writer applies, recovery reads. A queue
/// with no room marks the task dead instead of waiting or dropping silently, so the file never has a hole.
#[test]
fn the_hook_queues_and_a_full_queue_stops_the_task_at_the_hole() {
    use chela_bridge::journal::{Note as HookNote, Task, TurnEnd};
    let (_tmp, store) = tmp();
    let (tx, rx) = sync_channel(5);
    let dead = Arc::new(AtomicBool::new(false));
    tx.send(Cmd::Open {
        id: id(1),
        folder: None,
        dead: dead.clone(),
    })
    .unwrap();
    let task = TaskJournal {
        id: id(1),
        dead: dead.clone(),
        tx,
    };
    task.user("question", Some(HookNote::Codex), None); // 2
    task.reply("answer"); // 3
    task.turn(TurnEnd::Clean); // 4
    task.reply("fits"); // 5
    assert!(!dead.load(Ordering::Relaxed));
    task.steer(&id(2), "no room"); // the queue is full: nothing waits
    assert!(dead.load(Ordering::Relaxed));
    // The writer checks the flag before each record: once it is set, nothing more is written after the hole (what was
    // already queued before it may be dropped too, never the other way round), and the file says where saving stopped.
    let mut writer = core(&store);
    while let Ok(cmd) = rx.try_recv() {
        writer.apply(cmd);
    }
    put(&mut writer, 1, reply("after the hole", 99), false);
    drop(writer);
    let text = std::fs::read_to_string(journal_path(&store, 1)).unwrap();
    assert!(!text.contains("no room") && !text.contains("after the hole"));
    assert!(text.contains(r#""k":"gap""#));
}

/// The page's two new requests are closed and answer with fixed words; the list says which chats were restored.
#[test]
fn label_and_dismiss_restored_are_closed_requests_and_the_list_names_the_restored_chats() {
    use super::super::command::{Reply, decode, handle};
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    write_chat(&mut writer, 1);
    drop(writer);
    let mut st = State::new();
    store.recover(&mut st);
    let ask = |st: &mut State, value: serde_json::Value| handle(&store, st, decode(value).unwrap());
    match ask(&mut st, serde_json::json!({"action": "list"})) {
        Reply::Ok {
            restored, entries, ..
        } => {
            assert_eq!((restored, entries.len()), (vec![id(1)], 1));
        }
        other => panic!("{other:?}"),
    }
    let label = |id: &str, number: u32, name: &str| serde_json::json!({"action": "label", "id": id, "number": number, "name": name});
    assert!(matches!(
        ask(&mut st, label(&id(1), 2, "Name")),
        Reply::Saved
    ));
    assert!(matches!(
        ask(&mut st, label("../x", 2, "Name")),
        Reply::Invalid
    ));
    assert!(matches!(
        ask(&mut st, label(&id(1), NUMBER_MAX + 1, "Name")),
        Reply::Invalid
    ));
    assert!(matches!(
        ask(&mut st, label(&id(1), 2, &"x".repeat(NAME_MAX + 1))),
        Reply::Invalid
    ));
    // Extra fields are refused like on every request.
    assert!(
        decode(serde_json::json!({"action": "label", "id": id(1), "number": 1, "text": "x"}))
            .is_err()
    );
    assert!(matches!(
        ask(&mut st, serde_json::json!({"action": "dismiss_restored"})),
        Reply::Dismissed
    ));
    match ask(&mut st, serde_json::json!({"action": "list"})) {
        Reply::Ok {
            restored, entries, ..
        } => assert_eq!((restored.len(), entries.len()), (0, 1)),
        other => panic!("{other:?}"),
    }
}

/// A journal whose replay makes more messages than a chat may hold (a prompt and its reply are two messages, the journal
/// counts only prompts) is "too long to keep", the same row a capped journal gets, not an unreadable file.
#[test]
fn a_replay_with_more_messages_than_a_chat_may_hold_is_too_long_not_unreadable() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    assert_eq!(open(&mut writer, 1), None);
    for n in 0..=(MESSAGES_MAX / 2) as i64 {
        for l in [user("q", n), reply("a", n), turn(End::Clean, n)] {
            assert_eq!(put(&mut writer, 1, l, false), None);
        }
    }
    drop(writer);
    let (_st, done) = recover(&store);
    assert_eq!(
        done,
        Recovery {
            restored: 1,
            failed: 0
        }
    );
    let chat = kept(&store, 1);
    assert!(chat.messages.is_empty() && chat.too_long);
    assert!(!journal_path(&store, 1).exists());
}

/// Opening one restored chat takes only it off the list; the list stays right across a reload of the page.
#[test]
fn dismissing_one_restored_chat_leaves_the_others_listed() {
    use super::super::command::{Reply, decode, handle};
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    write_chat(&mut writer, 1);
    write_chat(&mut writer, 2);
    drop(writer);
    let mut st = State::new();
    store.recover(&mut st);
    let ask = |st: &mut State, value: serde_json::Value| handle(&store, st, decode(value).unwrap());
    assert!(matches!(
        ask(
            &mut st,
            serde_json::json!({"action": "dismiss_restored", "id": id(1)})
        ),
        Reply::Dismissed
    ));
    assert!(matches!(
        ask(
            &mut st,
            serde_json::json!({"action": "dismiss_restored", "id": "../x"})
        ),
        Reply::Invalid
    ));
    match ask(&mut st, serde_json::json!({"action": "list"})) {
        Reply::Ok { restored, .. } => assert_eq!(restored, vec![id(2)]),
        other => panic!("{other:?}"),
    }
}

// What continues a chat in chela (`engine-<id>.id`).

use super::super::engine::FILE_MAX as ENGINE_MAX;

const SESSION: &str = "1700000000-abc_DEF";

fn engine(core: &mut Core<impl Disk>, n: u32, session: &str) -> Option<Failure> {
    core.apply(Cmd::Engine {
        id: id(n),
        engine: Engine::new(session, "/work/proj"),
    })
}

fn kept_engine(store: &Store, n: u32) -> Option<(String, String)> {
    store
        .engine(&id(n))
        .map(|e| (e.session().to_owned(), e.folder().to_owned()))
}

fn engine_at(store: &Store, n: u32) -> PathBuf {
    store.engine_path(&id(n))
}

fn there(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok()
}

fn files(store: &Store) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(store.dir())
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

fn chat(n: u32, closed_at: i64) -> Entry {
    Entry {
        version: 1,
        id: id(n),
        source: Source::Closed,
        number: 1,
        name: None,
        folder: Some("~/proj".into()),
        closed_at,
        truncated: false,
        too_long: false,
        messages: vec![user_message("hello".into(), None)],
        origin: None,
        recovered: false,
    }
}

/// A kept chat with its file beside it.
fn saved_with_engine(store: &Store, st: &mut State, n: u32, closed_at: i64) {
    store.put(st, &chat(n, closed_at)).unwrap();
    let engine = Engine::new(SESSION, "/work/proj").unwrap();
    store.keep_engine(&id(n), &engine).unwrap();
}

#[test]
fn an_open_chat_keeps_its_session_and_folder_privately_and_a_later_one_replaces_them() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    write_chat(&mut writer, 1);
    assert_eq!(engine(&mut writer, 1, SESSION), None);
    assert_eq!(
        kept_engine(&store, 1),
        Some((SESSION.into(), "/work/proj".into()))
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(engine_at(&store, 1)).unwrap();
        assert_eq!(mode.permissions().mode() & 0o777, 0o600);
    }
    // Saved: the journal goes, the file stays and still takes an update.
    let mut st = State::new();
    store.put(&mut st, &chat(1, 5)).unwrap();
    writer.apply(Cmd::Forget { id: id(1) });
    writer.apply(Cmd::Close { id: id(1) });
    assert!(there(&engine_at(&store, 1)) && !there(&journal_path(&store, 1)));
    assert_eq!(engine(&mut writer, 1, "another-1"), None);
    assert_eq!(kept_engine(&store, 1).unwrap().0, "another-1");
    assert_eq!(
        files(&store),
        [
            format!("chat-{}.json", id(1)),
            format!("engine-{}.id", id(1))
        ]
    );
}

#[test]
fn nothing_is_kept_without_a_chat_and_an_empty_journal_takes_its_file_with_it() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    // No journal and no chat (history not kept for this task).
    assert_eq!(engine(&mut writer, 1, SESSION), None);
    assert!(!there(&engine_at(&store, 1)));
    assert_eq!(open(&mut writer, 2), None);
    assert_eq!(engine(&mut writer, 2, SESSION), None);
    assert!(there(&engine_at(&store, 2)));
    writer.apply(Cmd::Close { id: id(2) });
    assert!(files(&store).is_empty());
    // A closed chat with text keeps it for the next launch's recovery.
    write_chat(&mut writer, 3);
    engine(&mut writer, 3, SESSION);
    writer.apply(Cmd::Close { id: id(3) });
    assert!(there(&engine_at(&store, 3)));
}

#[test]
fn a_session_that_cannot_be_kept_removes_the_earlier_one() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    write_chat(&mut writer, 1);
    engine(&mut writer, 1, SESSION);
    assert_eq!(engine(&mut writer, 1, "--resume"), None);
    assert!(!there(&engine_at(&store, 1)));
    // A write the disk refuses: a fixed failure, and what was there does not stay.
    std::fs::create_dir(engine_at(&store, 1)).unwrap();
    std::fs::write(engine_at(&store, 1).join("x"), "x").unwrap();
    assert_eq!(engine(&mut writer, 1, SESSION), Some(Failure::Engine));
    assert!(!there(&engine_at(&store, 1)));
    assert_eq!(
        Failure::Engine.line(),
        "chela-app: chat journal failed (engine)\n"
    );
}

#[test]
fn only_a_short_token_and_a_full_plain_folder_are_taken() {
    let long = "a".repeat(128);
    for ok in ["a", "A-b_9", long.as_str()] {
        assert!(Engine::new(ok, "/w").is_some(), "{ok}");
    }
    let longer = "a".repeat(129);
    for bad in ["", "-x", "a b", "a/b", "../a", "a\n", "é", longer.as_str()] {
        assert!(Engine::new(bad, "/w").is_none(), "{bad:?}");
    }
    let deep = format!("/{}", "a".repeat(folder::MAX_FOLDER));
    for bad in ["", "~/w", "w", "/w\n", "/w\u{202e}", deep.as_str()] {
        assert!(Engine::new("a", bad).is_none(), "{bad:?}");
    }
}

#[test]
fn a_damaged_linked_or_oversized_file_means_no_continue_and_the_chat_is_untouched() {
    let (tmp, store) = tmp();
    let mut st = State::new();
    saved_with_engine(&store, &mut st, 1, 10);
    let path = engine_at(&store, 1);
    let good = std::fs::read(&path).unwrap();
    let text = String::from_utf8(good.clone()).unwrap();
    assert!(store.engine(&id(1)).is_some());
    let mut oversized = good.clone();
    oversized.resize(ENGINE_MAX as usize + 1, b' ');
    let damaged = [
        Vec::new(),
        good[..good.len() - 2].to_vec(),
        b"\xff\xfe".to_vec(),
        text.replace("\"version\":1", "\"version\":2").into_bytes(),
        text.replace("\"version\":1", "\"version\":1,\"more\":1")
            .into_bytes(),
        text.replace(SESSION, "-x").into_bytes(),
        text.replace("/work/proj", "proj").into_bytes(),
        oversized,
    ];
    for bytes in damaged {
        std::fs::write(&path, &bytes).unwrap();
        assert!(store.engine(&id(1)).is_none(), "{} bytes", bytes.len());
        assert_eq!(store.list(&mut st).unwrap().entries.len(), 1);
        assert!(store.get(&id(1)).is_ok());
        assert!(st.notice().is_none());
    }
    #[cfg(unix)]
    {
        // A link to a good file elsewhere is not followed, and writing replaces the link, not its target.
        let outside = tmp.path().join("outside");
        std::fs::write(&outside, &good).unwrap();
        std::fs::remove_file(&path).unwrap();
        std::os::unix::fs::symlink(&outside, &path).unwrap();
        assert!(store.engine(&id(1)).is_none());
        let new = Engine::new("new-1", "/w").unwrap();
        store.keep_engine(&id(1), &new).unwrap();
        assert_eq!(std::fs::read(&outside).unwrap(), good);
        assert!(std::fs::symlink_metadata(&path).unwrap().is_file());
    }
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    assert!(store.engine(&id(1)).is_none());
    assert!(store.engine(&id(9)).is_none() && store.engine("../x").is_none());
    drop(tmp);
}

#[test]
fn remove_and_clear_delete_the_file_with_the_chat() {
    let (_tmp, store) = tmp();
    let mut st = State::new();
    saved_with_engine(&store, &mut st, 1, 10);
    saved_with_engine(&store, &mut st, 2, 11);
    store.remove(&mut st, &id(1)).unwrap();
    assert!(!there(&engine_at(&store, 1)) && there(&engine_at(&store, 2)));
    // A late update for a removed chat writes nothing.
    let mut writer = core(&store);
    assert_eq!(engine(&mut writer, 1, SESSION), None);
    assert!(!there(&engine_at(&store, 1)));
    let staged = store.dir().join(".engine-x.tmp");
    let other = store.dir().join("engine-notes.id");
    std::fs::write(&staged, "x").unwrap();
    std::fs::write(&other, "x").unwrap();
    store.clear(&mut st).unwrap();
    assert_eq!(files(&store), ["engine-notes.id"]);
}

#[test]
fn a_chat_pruned_over_the_limit_loses_its_file() {
    let (_tmp, store) = tmp();
    let mut st = State::new();
    saved_with_engine(&store, &mut st, 0, 1);
    for n in 1..=CLOSED_LIMIT as u32 {
        saved_with_engine(&store, &mut st, n, 1 + i64::from(n));
    }
    assert!(!there(&engine_at(&store, 0)) && there(&engine_at(&store, 1)));
    // And when the list finds too many (files that arrived some other way).
    let mut extra = chat(900, 0);
    extra.closed_at = 0;
    let bytes = serde_json::to_vec(&extra).unwrap();
    std::fs::write(store.path(&id(900)), bytes).unwrap();
    let engine = Engine::new(SESSION, "/w").unwrap();
    store.keep_engine(&id(900), &engine).unwrap();
    store.list(&mut st).unwrap();
    assert!(!there(&engine_at(&store, 900)) && !there(&store.path(&id(900))));
}

#[test]
fn startup_deletes_leftovers_and_keeps_those_with_a_chat() {
    let (_tmp, store) = tmp();
    let mut st = State::new();
    saved_with_engine(&store, &mut st, 1, 10); // saved
    let mut writer = core(&store);
    write_chat(&mut writer, 2); // open when the app went away
    engine(&mut writer, 2, SESSION);
    assert_eq!(open(&mut writer, 3), None); // open with nothing said
    engine(&mut writer, 3, SESSION);
    drop(writer);
    let left = Engine::new(SESSION, "/w").unwrap();
    store.keep_engine(&id(4), &left).unwrap(); // no chat at all
    std::fs::write(store.dir().join(".engine-x.tmp"), "x").unwrap();
    std::fs::write(store.dir().join("engine-notes.id"), "x").unwrap();
    recover(&store);
    assert_eq!(
        files(&store),
        [
            format!("chat-{}.json", id(1)),
            format!("chat-{}.json", id(2)),
            format!("engine-{}.id", id(1)),
            format!("engine-{}.id", id(2)),
            "engine-notes.id".into(),
        ]
    );
}

#[test]
fn the_tasks_hook_hands_over_the_session_and_never_drops_it() {
    let (tx, rx) = sync_channel(1);
    let task = TaskJournal {
        id: id(1),
        dead: Arc::default(),
        tx,
    };
    hook::Task::reply(&task, "fills the queue");
    hook::Task::engine(&task, SESSION, Path::new("/w"));
    assert!(matches!(rx.recv(), Ok(Cmd::Line { .. })));
    let Ok(Cmd::Engine {
        engine: Some(engine),
        ..
    }) = rx.recv()
    else {
        panic!("the session was lost");
    };
    assert!(engine.session() == SESSION && engine.folder() == "/w");
}

/// Clear as the app runs it, with `writer` as the journal thread; `during` is what reaches it while the walk runs.
fn clear_through(
    store: &Store,
    st: &mut State,
    writer: &mut Core<RealDisk>,
    during: impl FnOnce(&mut Core<RealDisk>),
) {
    let writer = std::cell::RefCell::new(writer);
    store
        .clear_with(
            st,
            || {
                let (done, answer) = std::sync::mpsc::channel();
                writer.borrow_mut().apply(Cmd::StopAll(done));
                let purged = answer.recv().ok();
                assert!(
                    !files(store).iter().any(|f| f.contains("engine-")),
                    "the writer's own step takes the engine files"
                );
                during(&mut writer.borrow_mut());
                purged
            },
            || {
                let (done, answer) = std::sync::mpsc::channel();
                writer.borrow_mut().apply(Cmd::Sweep(done));
                answer.recv().unwrap();
            },
        )
        .unwrap();
}

/// What `put` does with the writer that runs in the app.
fn save(store: &Store, st: &mut State, writer: &mut Core<RealDisk>, n: u32) {
    store.put(st, &chat(n, 5)).unwrap();
    assert_eq!(writer.apply(Cmd::Forget { id: id(n) }), None);
}

#[test]
fn an_open_chat_saved_after_clear_gets_its_file_back_and_a_cleared_one_has_none() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    let mut st = State::new();
    // Chat 1: open. Chat 2: saved and its task over. Chat 3: open, its session changes after Clear.
    for n in [1, 2, 3] {
        write_chat(&mut writer, n);
        engine(&mut writer, n, SESSION);
    }
    save(&store, &mut st, &mut writer, 2);
    writer.apply(Cmd::Close { id: id(2) });
    std::fs::write(store.dir().join(".engine-x.tmp"), "x").unwrap();
    store.list(&mut st).unwrap();

    clear_through(&store, &mut st, &mut writer, |_| {});
    assert!(files(&store).is_empty());

    assert_eq!(engine(&mut writer, 3, "later-1"), None);
    assert!(files(&store).is_empty(), "nothing without a chat");
    // A task that ended but whose chat the page still shows is saved the same way.
    writer.apply(Cmd::Close { id: id(1) });
    save(&store, &mut st, &mut writer, 1);
    save(&store, &mut st, &mut writer, 3);
    assert_eq!(
        kept_engine(&store, 1),
        Some((SESSION.into(), "/work/proj".into()))
    );
    assert_eq!(kept_engine(&store, 3).unwrap().0, "later-1");
    assert!(!there(&engine_at(&store, 2)) && !there(&store.path(&id(2))));
}

#[test]
fn a_session_that_arrives_while_clear_walks_leaves_no_file_for_a_cleared_chat() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    let mut st = State::new();
    write_chat(&mut writer, 1);
    engine(&mut writer, 1, SESSION);
    save(&store, &mut st, &mut writer, 1);
    clear_through(&store, &mut st, &mut writer, |writer| {
        // The saved copy is still there, so this is written.
        assert_eq!(engine(writer, 1, "during-1"), None);
        assert!(there(&engine_at(&store, 1)));
    });
    assert!(files(&store).is_empty());
}

#[test]
fn a_session_that_could_not_be_kept_is_not_brought_back_by_a_save() {
    let (_tmp, store) = tmp();
    let mut writer = core(&store);
    let mut st = State::new();
    write_chat(&mut writer, 1);
    engine(&mut writer, 1, SESSION);
    engine(&mut writer, 1, "--resume");
    save(&store, &mut st, &mut writer, 1);
    assert!(!there(&engine_at(&store, 1)));
}
