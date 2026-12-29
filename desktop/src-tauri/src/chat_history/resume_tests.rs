//! One chat stays one chat: continue, crash, failed save, Remove, Clear. No sleeps and no chela.
use super::*;
use crate::chat_history::resume::ContinueState;
use crate::chat_history::{CLOSED_LIMIT, info_reply};
use crate::chat_history::{HistoryError, TEXT_MAX};

const SESSION: &str = "sess-1";

fn id(n: u32) -> String {
    format!("{n:032x}")
}

fn message(role: Role, text: &str) -> StoredMessage {
    StoredMessage {
        role,
        text: text.to_owned(),
        incomplete: false,
        prompt_status: None,
        note: None,
    }
}

fn chat(n: u32, closed_at: i64, texts: &[(Role, &str)]) -> Entry {
    Entry {
        version: 1,
        id: id(n),
        source: Source::Closed,
        number: 2,
        name: Some("Invoices".to_owned()),
        folder: Some("~/proj".to_owned()),
        closed_at,
        truncated: false,
        too_long: false,
        messages: texts.iter().map(|(r, t)| message(*r, t)).collect(),
        origin: None,
        recovered: false,
    }
}

fn old(n: u32) -> Entry {
    chat(
        n,
        1_000,
        &[(Role::User, "old q"), (Role::Assistant, "old a")],
    )
}

/// A store with one kept chat `n` that chela can continue in a real folder.
struct Fixture {
    tmp: tempfile::TempDir,
    store: Store,
    st: State,
}

impl Fixture {
    fn new(n: u32) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::new(tmp.path().join("data"));
        let mut st = State::new();
        store.put(&mut st, &old(n)).unwrap();
        std::fs::create_dir(tmp.path().join("work")).unwrap();
        let this = Self { tmp, store, st };
        this.keep_engine(n);
        this
    }

    fn folder(&self) -> String {
        self.tmp
            .path()
            .canonicalize()
            .unwrap()
            .join("work")
            .to_str()
            .unwrap()
            .to_owned()
    }

    fn keep_engine(&self, n: u32) {
        let engine = Engine::new(SESSION, &self.folder()).unwrap();
        self.store.keep_engine(&id(n), &engine).unwrap();
    }

    fn core(&self) -> Core<RealDisk> {
        Core::new(Store::new(self.store.data.clone()), RealDisk)
    }

    /// The writer's side of a continuation of chat `n` in journal `j`, with one finished turn said.
    fn carry_on(&self, n: u32, j: u32, prompt: &str) -> Core<RealDisk> {
        let mut core = self.core();
        assert!(
            core.apply(Cmd::Resume {
                id: id(j),
                chat: id(n),
                folder: Some("~/proj".into()),
                dead: Arc::default(),
            })
            .is_none()
        );
        say(&mut core, j, prompt);
        core
    }

    /// The next launch.
    fn relaunch(&mut self) -> Recovery {
        self.st = State::new();
        self.store.recover(&mut self.st)
    }

    fn texts(&self, n: u32) -> Vec<String> {
        let entry = self.store.get(&id(n)).unwrap();
        entry.messages.into_iter().map(|m| m.text).collect()
    }

    fn rows(&mut self) -> Vec<String> {
        let listing = self.store.list(&mut self.st).unwrap();
        listing.entries.into_iter().map(|e| e.id).collect()
    }

    fn files(&self, prefix: &str) -> usize {
        std::fs::read_dir(self.store.dir())
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(prefix))
            .count()
    }
}

fn say(core: &mut Core<RealDisk>, j: u32, prompt: &str) {
    let mut user = Line::new(Kind::User, 2_000);
    user.text = Some(prompt.into());
    let mut reply = Line::new(Kind::Reply, 2_001);
    reply.text = Some(format!("re: {prompt}"));
    let mut turn = Line::new(Kind::Turn, 2_002);
    turn.end = Some(End::Clean);
    for line in [user, reply, turn] {
        assert!(
            core.apply(Cmd::Line {
                id: id(j),
                line,
                sync: false,
            })
            .is_none()
        );
    }
}

const BOTH: [&str; 4] = ["old q", "old a", "new q", "re: new q"];

#[test]
fn a_crash_while_carried_on_leaves_one_chat_with_old_and_new_messages() {
    let mut f = Fixture::new(1);
    drop(f.carry_on(1, 9, "new q"));
    let done = f.relaunch();
    assert_eq!((done.restored, done.failed), (1, 0));
    assert_eq!(f.rows(), [id(1)]);
    assert_eq!(f.texts(1), BOTH);
    let entry = f.store.get(&id(1)).unwrap();
    assert!(entry.recovered);
    assert_eq!(entry.name.as_deref(), Some("Invoices"));
    assert_eq!((f.files("open-"), f.files("link-")), (0, 0));
    assert_eq!(f.st.restored, [id(1)]);
    // It can be carried on again.
    assert!(f.store.continuable(&id(1)).is_some());
}

#[test]
fn a_close_writes_one_chat_and_drops_the_journal() {
    let mut f = Fixture::new(2);
    let mut core = f.carry_on(2, 10, "new q");
    let mut whole = chat(2, 3_000, &[]);
    whole.messages = BOTH
        .iter()
        .enumerate()
        .map(|(i, t)| {
            let role = if i % 2 == 0 {
                Role::User
            } else {
                Role::Assistant
            };
            message(role, t)
        })
        .collect();
    f.store.put(&mut f.st, &whole).unwrap();
    assert!(core.apply(Cmd::Forget { id: id(2) }).is_none());
    assert_eq!((f.files("open-"), f.files("link-")), (0, 0));
    f.relaunch();
    assert_eq!(f.rows(), [id(2)]);
    assert_eq!(f.texts(2), BOTH);
}

#[test]
fn a_failed_save_keeps_everything_and_the_next_launch_joins_it() {
    let mut f = Fixture::new(3);
    drop(f.carry_on(3, 11, "new q"));
    let mut whole = old(3);
    whole.messages.push(message(Role::User, "new q"));
    let claim = f.store.claim(&id(3)).unwrap();
    let failed = f.store.put_with(
        &mut f.st,
        &whole,
        |_, _| Err(io::ErrorKind::Other.into()),
        std::fs::File::sync_all,
        |staged, path| staged.persist(path).map(drop).map_err(|e| e.file),
    );
    drop(claim);
    assert_eq!(failed, Err(HistoryError::NotSaved));
    assert_eq!(f.texts(3), ["old q", "old a"]);
    assert_eq!((f.files("open-"), f.files("link-")), (1, 1));
    // Not offered while something still waits to be added to it.
    assert!(f.store.continuable(&id(3)).is_none());
    f.relaunch();
    assert_eq!(f.rows(), [id(3)]);
    assert_eq!(f.texts(3), BOTH);
}

#[test]
fn a_journal_already_in_the_saved_chat_is_not_added_twice() {
    let mut f = Fixture::new(4);
    drop(f.carry_on(4, 12, "new q"));
    let journal = f.store.open_path(&id(12));
    let link = f.store.link_path(&id(12));
    let (kept_journal, kept_link) = (
        std::fs::read(&journal).unwrap(),
        std::fs::read(&link).unwrap(),
    );
    let mut whole = old(4);
    whole.closed_at = 3_000;
    whole.messages.push(message(Role::User, "new q"));
    whole.messages.push(message(Role::Assistant, "re: new q"));
    f.store.put(&mut f.st, &whole).unwrap();
    // The process died between writing the chat and dropping the journal.
    std::fs::write(&journal, kept_journal).unwrap();
    std::fs::write(&link, kept_link).unwrap();
    f.relaunch();
    assert_eq!(f.rows(), [id(4)]);
    assert_eq!(f.texts(4), BOTH);
    assert_eq!((f.files("open-"), f.files("link-")), (0, 0));
}

#[test]
fn a_journal_newer_than_the_saved_chat_is_still_added() {
    // The same prompt said twice is not "already there" while the chat file is the one it started from.
    let mut f = Fixture::new(5);
    drop(f.carry_on(5, 13, "old q"));
    f.relaunch();
    assert_eq!(f.texts(5), ["old q", "old a", "old q", "re: old q"]);
}

#[test]
fn a_chat_gone_by_the_cap_leaves_the_new_messages_as_their_own_chat() {
    let mut f = Fixture::new(7);
    drop(f.carry_on(7, 15, "new q"));
    std::fs::remove_file(f.store.path(&id(7))).unwrap();
    f.relaunch();
    assert_eq!(f.rows(), [id(15)]);
    assert_eq!(f.texts(15), ["new q", "re: new q"]);
    assert_eq!(f.files("link-"), 0);
}

#[test]
fn nothing_said_leaves_the_kept_chat_as_it_was() {
    let mut f = Fixture::new(8);
    let mut core = f.core();
    core.apply(Cmd::Resume {
        id: id(16),
        chat: id(8),
        folder: Some("~/proj".into()),
        dead: Arc::default(),
    });
    assert_eq!(f.files("link-"), 1);
    core.apply(Cmd::Close { id: id(16) });
    assert_eq!(
        (f.files("open-"), f.files("link-"), f.files("engine-")),
        (0, 0, 1)
    );
    f.relaunch();
    assert_eq!(f.texts(8), ["old q", "old a"]);
}

#[test]
fn chelas_id_said_by_the_new_journal_is_kept_for_the_chat() {
    let f = Fixture::new(17);
    let mut core = f.carry_on(17, 18, "new q");
    core.apply(Cmd::Engine {
        id: id(18),
        engine: Engine::new("sess-2", &f.folder()),
    });
    assert_eq!(f.store.engine(&id(17)).unwrap().session(), "sess-2");
    assert!(f.store.engine(&id(18)).is_none());
}

#[test]
fn a_new_name_given_while_carried_on_goes_to_the_new_journal() {
    let mut f = Fixture::new(19);
    let mut core = f.carry_on(19, 20, "new q");
    let mut label = Line::new(Kind::Label, 2_003);
    label.number = Some(4);
    label.name = Some("Receipts".into());
    core.apply(Cmd::Line {
        id: id(19),
        line: label,
        sync: false,
    });
    drop(core);
    f.relaunch();
    let entry = f.store.get(&id(19)).unwrap();
    assert_eq!((entry.number, entry.name.as_deref()), (4, Some("Receipts")));
}

#[test]
fn remove_takes_the_new_journal_with_the_chat() {
    let mut f = Fixture::new(21);
    drop(f.carry_on(21, 22, "new q"));
    f.store.remove(&mut f.st, &id(21)).unwrap();
    assert_eq!(
        (
            f.files("chat-"),
            f.files("open-"),
            f.files("link-"),
            f.files("engine-")
        ),
        (0, 0, 0, 0)
    );
    f.relaunch();
    assert!(f.rows().is_empty());
}

#[test]
fn the_writer_forgets_the_new_journal_with_the_chat() {
    let f = Fixture::new(23);
    let mut core = f.carry_on(23, 24, "new q");
    core.apply(Cmd::Forget { id: id(23) });
    say(&mut core, 24, "late");
    assert_eq!((f.files("open-"), f.files("link-")), (0, 0));
}

#[test]
fn clear_leaves_the_open_chat_to_be_saved_at_close() {
    let mut f = Fixture::new(25);
    f.store.put(&mut f.st, &old(26)).unwrap();
    let claim = f.store.claim(&id(25)).unwrap();
    let mut core = f.carry_on(25, 27, "new q");
    f.store
        .clear_with(
            &mut f.st,
            || {
                let (tx, rx) = std::sync::mpsc::channel();
                core.apply(Cmd::StopAll(tx));
                rx.recv().ok()
            },
            || {},
        )
        .unwrap();
    assert_eq!(
        (
            f.files("chat-"),
            f.files("open-"),
            f.files("link-"),
            f.files("engine-")
        ),
        (0, 0, 0, 0)
    );
    // The open task still shows the whole chat: its close keeps it, under the same id.
    assert_eq!(f.store.put(&mut f.st, &old(25)), Ok(()));
    assert_eq!(f.store.put(&mut f.st, &old(26)), Err(HistoryError::Stale));
    assert_eq!(f.rows(), [id(25)]);
    drop(claim);
}

#[test]
fn one_task_at_a_time_holds_a_chat() {
    let f = Fixture::new(28);
    assert_eq!(f.store.continue_state(&id(28)).0, ContinueState::Yes);
    let first = f.store.claim(&id(28)).unwrap();
    assert!(f.store.claim(&id(28)).is_none());
    assert_eq!(f.store.continue_state(&id(28)), (ContinueState::No, None));
    drop(first);
    assert!(f.store.claim(&id(28)).is_some());
}

#[test]
fn the_cap_does_not_evict_a_chat_that_is_open_again() {
    let mut f = Fixture::new(29);
    let claim = f.store.claim(&id(29)).unwrap();
    for n in 0..CLOSED_LIMIT as u32 {
        f.store
            .put(
                &mut f.st,
                &chat(1_000 + n, 5_000 + i64::from(n), &[(Role::User, "x")]),
            )
            .unwrap();
    }
    assert!(f.store.get(&id(29)).is_ok());
    drop(claim);
    f.store
        .put(&mut f.st, &chat(2_000, 9_000, &[(Role::User, "x")]))
        .unwrap();
    assert!(f.store.get(&id(29)).is_err());
}

#[test]
fn a_page_that_lost_the_old_messages_does_not_lose_them_from_the_file() {
    let mut f = Fixture::new(30);
    let claim = f.store.claim(&id(30)).unwrap();
    let only_new = chat(
        30,
        3_000,
        &[(Role::User, "new q"), (Role::Assistant, "re: new q")],
    );
    f.store.put(&mut f.st, &only_new).unwrap();
    assert_eq!(f.texts(30), BOTH);
    // Writing the whole chat (again) adds nothing.
    let whole = f.store.get(&id(30)).unwrap();
    f.store.put(&mut f.st, &whole).unwrap();
    assert_eq!(f.texts(30), BOTH);
    drop(claim);
}

#[test]
fn a_chat_never_carried_on_is_written_as_given() {
    let mut f = Fixture::new(31);
    let other = chat(31, 3_000, &[(Role::User, "replaced")]);
    f.store.put(&mut f.st, &other).unwrap();
    assert_eq!(f.texts(31), ["replaced"]);
}

#[test]
fn only_a_closed_chat_with_text_and_an_id_file_is_offered() {
    let mut f = Fixture::new(32);
    let (state, name) = f.store.continue_state(&id(32));
    assert_eq!((state, name.as_deref()), (ContinueState::Yes, Some("work")));

    let mut imported = old(33);
    imported.source = Source::ImportedCodex;
    imported.number = 0;
    imported.origin = Some("01234567-89ab-cdef-0123-456789abcdef".into());
    f.store.put(&mut f.st, &imported).unwrap();
    f.keep_engine(33);
    assert!(f.store.continuable(&id(33)).is_none(), "an imported chat");

    f.store.put(&mut f.st, &old(34)).unwrap();
    assert!(f.store.continuable(&id(34)).is_none(), "no id file");

    f.store.put(&mut f.st, &old(35)).unwrap();
    std::fs::write(f.store.engine_path(&id(35)), b"{\"version\":1,").unwrap();
    assert_eq!(
        f.store.continue_state(&id(35)),
        (ContinueState::No, None),
        "damaged"
    );

    std::os::unix::fs::symlink(f.store.engine_path(&id(32)), f.store.engine_path(&id(34))).unwrap();
    assert!(
        f.store.continuable(&id(34)).is_none(),
        "a link for an id file"
    );
}

#[test]
fn a_folder_removed_or_replaced_is_gone() {
    let f = Fixture::new(36);
    let folder = PathBuf::from(f.folder());
    let elsewhere = folder.with_file_name("elsewhere");
    std::fs::rename(&folder, &elsewhere).unwrap();
    assert_eq!(
        f.store.continue_state(&id(36)).0,
        ContinueState::Gone,
        "moved"
    );
    std::os::unix::fs::symlink(&elsewhere, &folder).unwrap();
    assert_eq!(
        f.store.continue_state(&id(36)).0,
        ContinueState::Gone,
        "a link"
    );
    std::fs::remove_file(&folder).unwrap();
    std::fs::write(&folder, b"").unwrap();
    assert_eq!(
        f.store.continue_state(&id(36)).0,
        ContinueState::Gone,
        "a file"
    );
}

#[test]
fn a_link_file_is_owner_only_holds_no_text_and_a_damaged_one_is_dropped() {
    use std::os::unix::fs::PermissionsExt;
    let mut f = Fixture::new(37);
    drop(f.carry_on(37, 38, "new q"));
    let path = f.store.link_path(&id(38));
    let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(!text.contains("old q") && !text.contains("new q") && !text.contains(SESSION));
    std::fs::write(&path, b"not json").unwrap();
    f.relaunch();
    // As an older build would: two chats, nothing lost.
    assert_eq!(f.rows().len(), 2);
    assert_eq!(f.files("link-"), 0);
}

/// The copy box's folder: the whole path stays on this side, and only for a chat that can be carried on now.
#[test]
fn the_chats_own_folder_is_looked_up_only_while_it_can_be_carried_on() {
    let f = Fixture::new(40);
    let path = f
        .store
        .continue_folder_path(&id(40))
        .expect("can be carried on");
    assert_eq!(path, f.store.engine(&id(40)).unwrap().folder());

    let claim = f.store.claim(&id(40)).unwrap();
    assert_eq!(f.store.continue_folder_path(&id(40)), None, "open again");
    drop(claim);

    assert_eq!(f.store.continue_folder_path(&id(41)), None, "no such chat");
}

/// What the page gets for it is the display form under home, checked by the new-task folder policy; a folder that
/// is gone, or not an ordinary one, gives nothing.
#[tokio::test]
async fn the_page_gets_the_folder_in_display_form_or_nothing() {
    let f = Fixture::new(42);
    let path = f.store.continue_folder_path(&id(42)).unwrap();
    let home = Path::new(&path).parent().unwrap().to_path_buf();
    let chip = crate::chat_sources::continue_folder(home.clone(), path.clone()).await;
    assert_eq!(chip.as_deref(), Some("~/work"));
    let reply = info_reply(
        ContinueState::Yes,
        Some("work".into()),
        Some(path.clone()),
        Some(home.clone()),
    )
    .await;
    let sent = serde_json::to_string(&reply).unwrap();
    assert!(sent.contains("\"chip\":\"~/work\""), "{sent}");
    assert!(!sent.contains(home.to_str().unwrap()), "no full path");

    std::fs::remove_dir_all(&path).unwrap();
    let reply = info_reply(
        ContinueState::Gone,
        Some("work".into()),
        Some(path),
        Some(home),
    )
    .await;
    assert!(
        serde_json::to_string(&reply)
            .unwrap()
            .contains("\"chip\":null")
    );
}

// Review round 1.

#[test]
fn remove_is_refused_while_the_chat_is_being_carried_on() {
    let mut f = Fixture::new(501);
    let claim = f.store.claim(&id(501)).unwrap();
    assert_eq!(
        f.store.remove(&mut f.st, &id(501)),
        Err(HistoryError::NotRemoved)
    );
    assert_eq!((f.files("chat-"), f.files("engine-")), (1, 1));
    // Its close still writes it, and after the task is gone it can be removed.
    let mut whole = old(501);
    whole.messages.push(message(Role::User, "new q"));
    assert_eq!(f.store.put(&mut f.st, &whole), Ok(()));
    drop(claim);
    assert_eq!(f.store.remove(&mut f.st, &id(501)), Ok(()));
}

#[test]
fn clear_before_the_journal_starts_still_journals_what_is_said() {
    let mut f = Fixture::new(506);
    let claim = f.store.claim(&id(506)).unwrap();
    f.store.clear_with(&mut f.st, || None, || {}).unwrap();
    drop(f.carry_on(506, 516, "new q"));
    drop(claim);
    f.relaunch();
    assert_eq!(f.rows(), [id(516)]);
    assert_eq!(f.texts(516), ["new q", "re: new q"]);
}

/// A reply too large to be journaled: the journal ends with its cap record.
fn overflow(core: &mut Core<RealDisk>, j: u32) {
    let mut big = Line::new(Kind::Reply, 2_003);
    big.text = Some("x".repeat(TEXT_MAX));
    assert!(
        core.apply(Cmd::Line {
            id: id(j),
            line: big,
            sync: false,
        })
        .is_none()
    );
}

#[test]
fn a_capped_continuation_keeps_what_can_be_read_in_the_same_chat() {
    let mut f = Fixture::new(502);
    let mut core = f.carry_on(502, 512, "new q");
    overflow(&mut core, 512);
    drop(core);
    let done = f.relaunch();
    assert_eq!((done.restored, done.failed), (1, 0));
    assert_eq!(f.rows(), [id(502)]);
    assert_eq!(f.texts(502), BOTH);
    let entry = f.store.get(&id(502)).unwrap();
    assert!(entry.truncated && !entry.too_long, "marked as shortened");
    assert!(entry.messages.last().unwrap().incomplete);
    assert_eq!((f.files("open-"), f.files("link-")), (0, 0));
}

#[test]
fn a_capped_continuation_with_nothing_readable_keeps_a_too_long_row() {
    let mut f = Fixture::new(507);
    let mut core = f.core();
    core.apply(Cmd::Resume {
        id: id(517),
        chat: id(507),
        folder: Some("~/proj".into()),
        dead: Arc::default(),
    });
    let mut big = Line::new(Kind::User, 2_003);
    big.text = Some("x".repeat(TEXT_MAX + 1));
    core.apply(Cmd::Line {
        id: id(517),
        line: big,
        sync: false,
    });
    drop(core);
    f.relaunch();
    assert_eq!(f.texts(507), ["old q", "old a"]);
    let row = f.store.get(&id(517)).unwrap();
    assert!(row.too_long && row.messages.is_empty());
    assert_eq!(f.rows().len(), 2);
    assert_eq!((f.files("open-"), f.files("link-")), (0, 0));
}

#[test]
fn words_said_long_ago_are_not_taken_for_already_saved() {
    let mut f = Fixture::new(508);
    drop(f.carry_on(508, 518, "old q"));
    // The chat file is not the one the journal started from, and does not hold what the journal says.
    let link = f.store.link_path(&id(518));
    let other = std::fs::read_to_string(&link)
        .unwrap()
        .replace("\"closed_at\":1000", "\"closed_at\":900");
    std::fs::write(&link, other).unwrap();
    f.relaunch();
    assert_eq!(f.texts(508), ["old q", "old a", "old q", "re: old q"]);
}

#[test]
fn recovery_over_the_cap_joins_before_anything_is_evicted() {
    let mut f = Fixture::new(503);
    f.store.put(&mut f.st, &old(504)).unwrap();
    f.keep_engine(504);
    let claims = (
        f.store.claim(&id(503)).unwrap(),
        f.store.claim(&id(504)).unwrap(),
    );
    drop(f.carry_on(503, 513, "new q"));
    drop(f.carry_on(504, 514, "new q"));
    for n in 0..CLOSED_LIMIT as u32 {
        f.store
            .put(
                &mut f.st,
                &chat(6_000 + n, 1_100 + i64::from(n), &[(Role::User, "x")]),
            )
            .unwrap();
    }
    drop(claims);
    f.store.forget_claims(&id(503));
    f.store.forget_claims(&id(504));
    f.relaunch();
    let rows = f.rows();
    for n in [503, 504] {
        assert!(rows.contains(&id(n)), "{n} listed");
        assert_eq!(f.texts(n), BOTH, "{n}");
        assert!(
            f.store.continuable(&id(n)).is_some(),
            "{n} keeps its id file"
        );
    }
    assert_eq!(rows.len(), CLOSED_LIMIT);
}

#[test]
fn a_part_that_shares_words_with_the_kept_chat_is_not_taken_for_the_whole() {
    let mut f = Fixture::new(505);
    let said = [
        (Role::User, "continue"),
        (Role::Assistant, "the plan"),
        (Role::User, "go"),
        (Role::Assistant, "Done."),
    ];
    f.store.put(&mut f.st, &chat(505, 1_000, &said)).unwrap();
    let claim = f.store.claim(&id(505)).unwrap();
    let part = chat(
        505,
        3_000,
        &[(Role::User, "continue"), (Role::Assistant, "Done.")],
    );
    f.store.put(&mut f.st, &part).unwrap();
    assert_eq!(
        f.texts(505),
        ["continue", "the plan", "go", "Done.", "continue", "Done."]
    );
    drop(claim);
}

#[test]
fn a_blank_message_the_page_leaves_out_does_not_double_the_chat() {
    let mut f = Fixture::new(509);
    let mut base = old(509);
    base.messages.insert(1, message(Role::Assistant, " "));
    f.store.put(&mut f.st, &base).unwrap();
    let claim = f.store.claim(&id(509)).unwrap();
    let mut whole = old(509);
    whole.messages.push(message(Role::User, "new q"));
    f.store.put(&mut f.st, &whole).unwrap();
    assert_eq!(f.texts(509), ["old q", "old a", "new q"]);
    drop(claim);
}

// The crash-safety table.

/// Runs `work`, stopped before its change number `at`. True: it got to the end.
fn until(at: usize, work: impl FnOnce()) -> bool {
    crate::chat_history::crash::arm(at);
    let done = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work)).is_ok();
    crate::chat_history::crash::disarm();
    done
}

/// What a run of "continue, then close" had got onto the disk when it stopped.
#[derive(Default)]
struct Kept {
    prompt: bool,
    reply: bool,
}

/// A continuation of chat `n` in journal `n + 1`: one turn, then (with `close`) the close.
fn session(f: &mut Fixture, n: u32, close: bool, at: usize) -> (Kept, bool) {
    let j = n + 1;
    let mut kept = Kept::default();
    let claim = f.store.claim(&id(n)).unwrap();
    let mut core = f.core();
    let folder = f.folder();
    let done = until(at, || {
        core.apply(Cmd::Resume {
            id: id(j),
            chat: id(n),
            folder: Some("~/proj".into()),
            dead: Arc::default(),
        });
        let mut user = Line::new(Kind::User, 2_000);
        user.text = Some("new q".into());
        core.apply(Cmd::Line {
            id: id(j),
            line: user,
            sync: false,
        });
        kept.prompt = true;
        let mut reply = Line::new(Kind::Reply, 2_001);
        reply.text = Some("re: new q".into());
        core.apply(Cmd::Line {
            id: id(j),
            line: reply,
            sync: false,
        });
        kept.reply = true;
        let mut turn = Line::new(Kind::Turn, 2_002);
        turn.end = Some(End::Clean);
        core.apply(Cmd::Line {
            id: id(j),
            line: turn,
            sync: false,
        });
        core.apply(Cmd::Engine {
            id: id(j),
            engine: Engine::new("sess-2", &folder),
        });
        if close {
            let mut whole = chat(n, 3_000, &[]);
            whole.messages = BOTH
                .iter()
                .enumerate()
                .map(|(i, t)| {
                    let role = if i % 2 == 0 {
                        Role::User
                    } else {
                        Role::Assistant
                    };
                    message(role, t)
                })
                .collect();
            f.store.put(&mut f.st, &whole).unwrap();
            core.apply(Cmd::Forget { id: id(n) });
            core.apply(Cmd::Close { id: id(j) });
        }
    });
    drop(core);
    drop(claim);
    f.store.forget_claims(&id(n));
    (kept, done)
}

#[test]
fn a_stop_at_any_change_leaves_one_chat_with_each_message_once() {
    let mut n = 1_000_000;
    let (mut states, mut recoveries) = (0, 0);
    for close in [false, true] {
        for stop in 0.. {
            let mut session_done = false;
            for again in 0.. {
                n += 2;
                let mut f = Fixture::new(n);
                let (kept, done) = session(&mut f, n, close, stop);
                session_done = done;
                let recovered = until(again, || {
                    f.relaunch();
                });
                // The launch after the one that was stopped.
                f.relaunch();
                let at = format!("close={close} stop={stop} recovery stop={again}");
                assert_eq!(f.rows(), [id(n)], "{at}");
                let texts = f.texts(n);
                let count = |wanted: &str| texts.iter().filter(|t| *t == wanted).count();
                assert_eq!((count("old q"), count("old a")), (1, 1), "{at}: {texts:?}");
                for (said, durable) in [("new q", kept.prompt), ("re: new q", kept.reply)] {
                    assert!(count(said) <= 1, "{at}: {texts:?}");
                    assert!(!durable || count(said) == 1, "{at}: {said} lost, {texts:?}");
                }
                assert!(f.store.continuable(&id(n)).is_some(), "{at}");
                states += 1;
                if recovered {
                    break;
                }
                recoveries += 1;
            }
            if session_done {
                break;
            }
        }
    }
    assert!(states > 40 && recoveries > 20, "{states} {recoveries}");
}
