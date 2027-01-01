//! One chat stays one chat: continue, crash, failed save, Remove, Clear. No sleeps and no chela.
use super::*;
use crate::chat_history::command::{self, Request, handle};
use crate::chat_history::resume::{ContinueState, PagePart, Written};
use crate::chat_history::{CLOSED_LIMIT, Note, info_reply};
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
    say_with_id(core, j, prompt, None);
}

fn say_with_id(core: &mut Core<RealDisk>, j: u32, prompt: &str, prompt_id: Option<String>) {
    let mut user = Line::new(Kind::User, 2_000);
    user.id = prompt_id;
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
const NEW: [(Role, &str); 2] = [(Role::User, "new q"), (Role::Assistant, "re: new q")];

/// The page's close of a task it had open.
fn close_of(
    f: &mut Fixture,
    entry: &Entry,
    continued: bool,
    whole: bool,
) -> Result<Written, HistoryError> {
    close_with_ids(f, entry, continued, whole, vec![None; entry.messages.len()])
}

fn close_with_ids(
    f: &mut Fixture,
    entry: &Entry,
    continued: bool,
    whole: bool,
    prompt_ids: Vec<Option<String>>,
) -> Result<Written, HistoryError> {
    if continued && f.store.links_to(&entry.id).is_empty() && !f.st.tombstones.contains(&entry.id) {
        let j = crate::chat_history::journal::new_id();
        f.store.write_link(&j, &entry.id).unwrap();
        f.core().open(j, None, Arc::default());
    }
    f.store.put_part(
        &mut f.st,
        entry,
        &PagePart {
            whole,
            prompt_ids,
            unsure_prompt_ids: Default::default(),
            name_reset: false,
        },
        |_| None,
    )
}

/// `save`, dying right after chat `n`'s file is renamed into place: the journal and the link are still there.
fn die_after_write(f: &mut Fixture, n: u32, save: impl Fn(&mut Fixture)) {
    let path = f.store.path(&id(n));
    let before = std::fs::read(&path).ok();
    for at in 0.. {
        assert!(!until(at, || save(f)), "it must be stopped");
        if std::fs::read(&path).ok() != before {
            break;
        }
    }
    assert!(f.files("open-") > 0, "the journal is still there");
    f.store.forget_claims(&id(n));
}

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
fn two_continued_closes_keep_each_cut_reply_once() {
    let mut f = Fixture::new(587);
    for (j, question, cut) in [
        (588, "first q", "first partial"),
        (589, "next q", "next partial"),
    ] {
        let mut core = f.core();
        assert!(
            core.apply(Cmd::Resume {
                id: id(j),
                chat: id(587),
                folder: Some("~/proj".into()),
                dead: Arc::default(),
            })
            .is_none()
        );
        // Only the prompt made it into the journal; the reply was still streaming at close.
        let mut user = Line::new(Kind::User, 2_000);
        user.id = Some(id(j));
        user.text = Some(question.into());
        assert!(
            core.apply(Cmd::Line {
                id: id(j),
                line: user,
                sync: false,
            })
            .is_none()
        );
        let mut page = chat(
            587,
            i64::from(j) + 3_000,
            &[(Role::User, question), (Role::Assistant, cut)],
        );
        page.messages[1].incomplete = true;
        assert!(matches!(
            close_with_ids(&mut f, &page, true, false, vec![Some(id(j)), None]),
            Ok(Written::Chat)
        ));
        assert!(core.apply(Cmd::Forget { id: id(587) }).is_none());
    }
    assert_eq!(
        f.texts(587),
        [
            "old q",
            "old a",
            "first q",
            "first partial",
            "next q",
            "next partial"
        ]
    );
    let saved = f.store.get(&id(587)).unwrap();
    assert!(saved.messages[3].incomplete && saved.messages[5].incomplete);
    assert_eq!((f.files("open-"), f.files("link-")), (0, 0));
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
    die_after_write(&mut f, 4, |f| {
        close_of(f, &chat(4, 3_000, &NEW), true, true).unwrap();
    });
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
        (1, 1, 1)
    );
    close_of(&mut f, &chat(8, 1_000, &[]), true, true).unwrap();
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
fn close_contract_keeps_every_identified_prompt_once() {
    let fixture = include_str!("../../../../contract/fixtures/task/history-close.json");
    for continued in [false, true] {
        let mut f = Fixture::new(if continued { 0x801 } else { 0x800 });
        let mut core = f.core();
        let j = if continued { 0x802 } else { 0x801 };
        let dead = Arc::default();
        core.apply(if continued {
            Cmd::Resume {
                id: id(j),
                chat: id(0x801),
                folder: None,
                dead,
            }
        } else {
            Cmd::Open {
                id: id(j),
                folder: None,
                dead,
            }
        });
        let records = format!(
            "{{\"k\":\"user\",\"t\":2000,\"id\":\"{}\",\"text\":\"delivered\"}}\n{{\"k\":\"reply\",\"t\":2001,\"text\":\"reply\"}}\n{{\"k\":\"turn\",\"t\":2002,\"end\":\"clean\"}}\n",
            id(1),
        );
        std::fs::OpenOptions::new()
            .append(true)
            .open(f.store.open_path(&id(j)))
            .unwrap()
            .write_all(records.as_bytes())
            .unwrap();
        let request = command::decode(serde_json::from_str(fixture).unwrap());
        assert!(
            request.is_ok(),
            "the host must accept the page close contract"
        );
        assert_eq!(
            handle(&f.store, &mut f.st, request.unwrap()).code(),
            "saved"
        );
        let mut expected = if continued {
            vec!["old q", "old a"]
        } else {
            vec![]
        };
        expected.extend(["delivered", "reply", "not delivered"]);
        assert_eq!(f.texts(0x801), expected);
        assert!(matches!(
            f.store
                .get(&id(0x801))
                .unwrap()
                .messages
                .last()
                .unwrap()
                .prompt_status,
            Some(crate::chat_history::PromptStatus::Unknown)
        ));
    }
}

#[test]
fn the_writer_forgets_the_new_journal_with_the_chat() {
    let f = Fixture::new(23);
    let mut core = f.carry_on(23, 24, "new q");
    core.apply(Cmd::Forget { id: id(23) });
    say(&mut core, 24, "late");
    assert!(core.links.is_empty());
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
    let mut core = f.core();
    core.apply(Cmd::Resume {
        id: id(130),
        chat: id(30),
        folder: None,
        dead: Arc::default(),
    });
    // The journal already has the new turn, even though the page missed the earlier part.
    say_with_id(&mut core, 130, "new q", Some(id(1)));
    core.apply(Cmd::Close { id: id(130) });
    let only_new = chat(30, 3_000, &NEW);
    close_with_ids(&mut f, &only_new, true, false, vec![Some(id(1)), None]).unwrap();
    assert_eq!(f.texts(30), BOTH);
    // Writing a whole chat over it (an older page) adds nothing.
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

/// What the page gets is a display form under home, or a fixed reason without a path for an existing outside folder.
#[tokio::test]
async fn the_page_distinguishes_an_outside_folder_from_a_missing_one() {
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
    assert_eq!(serde_json::to_value(&reply).unwrap()["outside_home"], false);
    assert!(!sent.contains(home.to_str().unwrap()), "no full path");

    let home_elsewhere = home.join("other-home");
    std::fs::create_dir(&home_elsewhere).unwrap();
    let reply = info_reply(
        ContinueState::Yes,
        Some("work".into()),
        Some(path.clone()),
        Some(home_elsewhere.clone()),
    )
    .await;
    let sent = serde_json::to_value(&reply).unwrap();
    assert_eq!(sent["outside_home"], true);
    assert!(sent["chip"].is_null());
    assert!(!sent.to_string().contains(path.as_str()), "no full path");

    // Even though the path is outside this home, a missing folder is not an outside-home prefill refusal.
    std::fs::remove_dir_all(&path).unwrap();
    let reply = info_reply(
        ContinueState::Gone,
        Some("work".into()),
        Some(path),
        Some(home_elsewhere),
    )
    .await;
    let sent = serde_json::to_value(&reply).unwrap();
    assert_eq!(sent["outside_home"], false);
    assert!(sent["chip"].is_null());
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
    assert!(!entry.truncated && !entry.too_long);
    assert!(f.store.cut(&id(502)), "marked as missing its newest part");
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
fn a_file_that_is_neither_the_start_nor_the_write_is_left_alone_beside_the_journal() {
    let mut f = Fixture::new(508);
    drop(f.carry_on(508, 518, "new q"));
    let other = chat(508, 900, &[(Role::User, "written by someone else")]);
    std::fs::write(
        f.store.path(&id(508)),
        crate::chat_history::encode(&other).unwrap(),
    )
    .unwrap();
    let done = f.relaunch();
    assert_eq!((done.restored, done.failed), (1, 0));
    assert_eq!(f.texts(508), ["written by someone else"]);
    assert_eq!(f.texts(518), ["new q", "re: new q"]);
    assert_eq!(f.rows().len(), 2);
    assert_eq!((f.files("open-"), f.files("link-")), (0, 0));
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
    close_of(&mut f, &part, true, true).unwrap();
    assert_eq!(
        f.texts(505),
        ["continue", "the plan", "go", "Done.", "continue", "Done."]
    );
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

// The crash-safety table: what was kept before, crossed with a page that saw everything or was loaded again, stopped
// before every write, rename and remove, and again during the recovery.

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Before {
    /// Not a continued chat: a new task.
    Nothing,
    Ordinary,
    Blank,
    Shortened,
    Repeated,
    OverTheCap,
    ContinuedThrice,
}

struct Case {
    before: Before,
    close: bool,
    reloaded: bool,
}

/// What is said in the session, two turns.
fn said(before: Before) -> [String; 4] {
    match before {
        Before::Repeated => ["continue", "Done.", "continue", "Done."].map(str::to_owned),
        Before::OverTheCap => [
            "new q".into(),
            "re: new q".into(),
            "more".into(),
            "b".repeat(1_100_000),
        ],
        _ => ["new q", "re: new q", "more", "re: more"].map(str::to_owned),
    }
}

/// Sets the kept chat up; answers its texts.
fn kept_before(f: &mut Fixture, n: u32, before: Before) -> Vec<String> {
    let mut base = old(n);
    match before {
        Before::Nothing => {
            std::fs::remove_file(f.store.path(&id(n))).unwrap();
            return Vec::new();
        }
        Before::Ordinary => {}
        Before::Blank => base.messages.push(message(Role::Assistant, "\n\n")),
        Before::Shortened => base.truncated = true,
        Before::Repeated => {
            base.messages = [
                (Role::User, "continue"),
                (Role::Assistant, "Done."),
                (Role::User, "continue"),
                (Role::Assistant, "Done."),
            ]
            .map(|(r, t)| message(r, t))
            .to_vec();
        }
        Before::OverTheCap => base.messages[0].text = "a".repeat(1_100_000),
        Before::ContinuedThrice => {}
    }
    f.store.put(&mut f.st, &base).unwrap();
    let mut texts: Vec<String> = base.messages.into_iter().map(|m| m.text).collect();
    if before == Before::ContinuedThrice {
        for round in 0..3 {
            let claim = f.store.claim(&id(n)).unwrap();
            let prompt = format!("round {round}");
            let mut core = f.carry_on(n, 900_000 + n * 4 + round, &prompt);
            let new = [
                (Role::User, prompt.clone()),
                (Role::Assistant, format!("re: {prompt}")),
            ];
            let mut part = chat(n, 1_100 + i64::from(round), &[]);
            part.messages = new.iter().map(|(r, t)| message(*r, t)).collect();
            close_of(f, &part, true, true).unwrap();
            core.apply(Cmd::Forget { id: id(n) });
            texts.extend(new.into_iter().map(|(_, t)| t));
            drop(claim);
        }
    }
    texts
}

/// The session, stopped before change `at`. Answers how many of its messages had reached the disk, and whether it got
/// to the end.
fn session(f: &mut Fixture, n: u32, case: &Case, at: usize) -> (usize, bool) {
    let continued = case.before != Before::Nothing;
    let j = if continued { n + 1 } else { n };
    let texts = said(case.before);
    let mut durable = 0;
    let claim = f.store.claim(&id(n)).unwrap();
    let mut core = f.core();
    let folder = f.folder();
    let done = until(at, || {
        core.apply(if continued {
            Cmd::Resume {
                id: id(j),
                chat: id(n),
                folder: Some("~/proj".into()),
                dead: Arc::default(),
            }
        } else {
            Cmd::Open {
                id: id(j),
                folder: Some("~/proj".into()),
                dead: Arc::default(),
            }
        });
        for (at, text) in texts.iter().enumerate() {
            let kind = if at % 2 == 0 { Kind::User } else { Kind::Reply };
            let mut line = Line::new(kind, 2_000);
            line.text = Some(text.clone());
            line.id = (kind == Kind::User).then(|| id(at as u32 + 1));
            core.apply(Cmd::Line {
                id: id(j),
                line,
                sync: false,
            });
            durable += 1;
            if at % 2 == 1 {
                let mut end = Line::new(Kind::Turn, 2_002);
                end.end = Some(End::Clean);
                core.apply(Cmd::Line {
                    id: id(j),
                    line: end,
                    sync: false,
                });
            }
        }
        core.apply(Cmd::Engine {
            id: id(j),
            engine: Engine::new("sess-2", &folder),
        });
        if case.close {
            let mut part = chat(n, 3_000, &[]);
            part.messages = texts
                .iter()
                .enumerate()
                .skip(if case.reloaded { 2 } else { 0 })
                .map(|(at, text)| {
                    let role = if at % 2 == 0 {
                        Role::User
                    } else {
                        Role::Assistant
                    };
                    message(role, text)
                })
                .collect();
            if continued || case.reloaded {
                let start = if case.reloaded { 2 } else { 0 };
                let ids = (start..texts.len())
                    .map(|at| (at % 2 == 0).then(|| id(at as u32 + 1)))
                    .collect();
                close_with_ids(f, &part, continued, !case.reloaded, ids).unwrap();
            } else {
                f.store.put(&mut f.st, &part).unwrap();
            }
            core.apply(Cmd::Forget { id: id(n) });
            core.apply(Cmd::Close { id: id(j) });
        }
    });
    drop(core);
    drop(claim);
    f.store.forget_claims(&id(n));
    (durable, done)
}

/// What may be kept of `all`: the oldest go until it fits.
fn newest_that_fit(all: &[String]) -> &[String] {
    let mut from = 0;
    while all[from..].iter().map(String::len).sum::<usize>() > TEXT_MAX {
        from += 1;
    }
    &all[from..]
}

/// Every message once, in order, none that reached the disk missing.
fn one_of_each(f: &mut Fixture, n: u32, before: &[String], case: &Case, durable: usize, at: &str) {
    let rows = f.rows();
    if before.is_empty() && durable == 0 && rows.is_empty() {
        return;
    }
    assert_eq!(rows, [id(n)], "{at}");
    let mut texts = f.texts(n);
    // A turn cut off before its reply reads as an empty, unfinished one.
    if texts.last().is_some_and(String::is_empty) {
        texts.pop();
    }
    let new = said(case.before);
    let ok = (durable..=new.len()).any(|upto| {
        let all: Vec<String> = before.iter().chain(&new[..upto]).cloned().collect();
        texts == newest_that_fit(&all)
    });
    let short: Vec<String> = texts.iter().map(|t| t.chars().take(12).collect()).collect();
    assert!(ok, "{at}: {durable} on disk, {short:?}");
    assert_eq!(f.files("link-"), 0, "{at}");
}

fn table(befores: &[Before], first: u32) {
    let mut n = first;
    let (mut states, mut recoveries) = (0, 0);
    for &before in befores {
        for (close, reloaded) in [(false, false), (true, false), (true, true)] {
            let case = Case {
                before,
                close,
                reloaded,
            };
            for stop in 0.. {
                let mut session_done = false;
                for again in 0.. {
                    n += 2;
                    let mut f = Fixture::new(n);
                    let kept = kept_before(&mut f, n, before);
                    let (durable, done) = session(&mut f, n, &case, stop);
                    session_done = done;
                    let recovered = until(again, || {
                        f.relaunch();
                    });
                    // The launch after the one that was stopped.
                    f.relaunch();
                    let at = format!(
                        "{before:?} close={close} reloaded={reloaded} stop={stop} recovery stop={again}"
                    );
                    // A close that got to its end kept everything.
                    let durable = if done && close { 4 } else { durable };
                    one_of_each(&mut f, n, &kept, &case, durable, &at);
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
    }
    assert!(states > 40 && recoveries > 20, "{states} {recoveries}");
}

#[test]
fn a_stop_at_any_change_leaves_one_chat_with_each_message_once() {
    table(
        &[Before::Nothing, Before::Ordinary, Before::Blank],
        1_000_000,
    );
}

#[test]
fn a_stop_at_any_change_keeps_shortened_repeated_and_thrice_continued_chats_whole() {
    table(
        &[Before::Shortened, Before::Repeated, Before::ContinuedThrice],
        2_000_000,
    );
}

#[test]
fn a_stop_at_any_change_over_the_cap_drops_only_the_oldest() {
    table(&[Before::OverTheCap], 3_000_000);
}

#[test]
fn r1_a_crash_after_a_trimmed_close_does_not_overwrite_the_newest_replies() {
    let mut f = Fixture::new(702);
    let mut core = f.carry_on(702, 712, "new 1");
    let mut new = vec![
        message(Role::User, "new 1"),
        message(Role::Assistant, "re: new 1"),
    ];
    for (n, c) in ["a", "b", "c", "d"].iter().enumerate() {
        let q = format!("long {n}");
        turn(&mut core, 712, &q, &c.repeat(900_000));
        new.push(message(Role::User, &q));
        new.push(message(Role::Assistant, &c.repeat(900_000)));
    }
    drop(core);
    // The page fits its own new part first.
    let mut part = chat(702, 3_000, &[]);
    part.messages = new;
    while part.messages.iter().map(|m| m.text.len()).sum::<usize>() > TEXT_MAX {
        part.messages.remove(0);
        part.truncated = true;
    }
    die_after_write(&mut f, 702, |f| {
        close_of(f, &part, true, true).unwrap();
    });
    let saved = f.texts(702);
    assert!(saved.last().unwrap().starts_with('d'));
    f.relaunch();
    assert!(f.texts(702) == saved, "the saved file was rewritten");
    assert_eq!(f.rows(), [id(702)]);
}

#[test]
fn r2_a_blank_message_in_the_kept_chat_does_not_double_the_new_turn_after_a_crash() {
    let mut f = Fixture::new(701);
    let mut base = old(701);
    base.messages.push(message(Role::Assistant, "\n\n"));
    f.store.put(&mut f.st, &base).unwrap();
    drop(f.carry_on(701, 711, "new q"));
    die_after_write(&mut f, 701, |f| {
        close_of(f, &chat(701, 3_000, &NEW), true, true).unwrap();
    });
    f.relaunch();
    assert_eq!(
        f.texts(701),
        ["old q", "old a", "\n\n", "new q", "re: new q"]
    );
}

#[test]
fn r3_a_reloaded_part_that_repeats_the_last_words_does_not_replace_a_shortened_chat() {
    let mut f = Fixture::new(703);
    let mut base = chat(
        703,
        1_000,
        &[
            (Role::User, "the plan"),
            (Role::Assistant, "long answer"),
            (Role::User, "continue"),
            (Role::Assistant, "Done."),
        ],
    );
    base.truncated = true;
    f.store.put(&mut f.st, &base).unwrap();
    let claim = f.store.claim(&id(703)).unwrap();
    let mut part = chat(
        703,
        3_000,
        &[
            (Role::User, "continue"),
            (Role::Assistant, "Done."),
            (Role::User, "bye"),
        ],
    );
    part.truncated = true;
    let mut core = f.core();
    core.apply(Cmd::Resume {
        id: id(1703),
        chat: id(703),
        folder: None,
        dead: Arc::default(),
    });
    turn_with_id(&mut core, 1703, "continue", "Done.", Some(id(1)));
    close_with_ids(
        &mut f,
        &part,
        true,
        false,
        vec![Some(id(1)), None, Some(id(2))],
    )
    .unwrap();
    drop(claim);
    assert_eq!(
        f.texts(703),
        [
            "the plan",
            "long answer",
            "continue",
            "Done.",
            "continue",
            "Done.",
            "bye"
        ]
    );
}

const RELOADED: [(Role, &str); 2] = [
    (Role::User, "after reload"),
    (Role::Assistant, "re: after reload"),
];

#[test]
fn r4_a_part_from_a_reloaded_page_does_not_drop_what_was_said_before_it_ordinary() {
    let mut f = Fixture::new(708);
    let mut core = f.core();
    core.apply(Cmd::Open {
        id: id(718),
        folder: None,
        dead: Arc::default(),
    });
    say(&mut core, 718, "before reload");
    say_with_id(&mut core, 718, "after reload", Some(id(2)));
    drop(core);
    close_with_ids(
        &mut f,
        &chat(718, 3_000, &RELOADED),
        false,
        false,
        vec![Some(id(2)), None],
    )
    .unwrap();
    f.relaunch();
    assert_eq!(
        f.texts(718),
        [
            "before reload",
            "re: before reload",
            "after reload",
            "re: after reload"
        ]
    );
}

#[test]
fn r4_a_part_from_a_reloaded_page_does_not_drop_what_was_said_before_it_continued() {
    let mut f = Fixture::new(709);
    let claim = f.store.claim(&id(709)).unwrap();
    let mut core = f.carry_on(709, 719, "before reload");
    say_with_id(&mut core, 719, "after reload", Some(id(2)));
    drop(core);
    close_with_ids(
        &mut f,
        &chat(709, 3_000, &RELOADED),
        true,
        false,
        vec![Some(id(2)), None],
    )
    .unwrap();
    drop(claim);
    f.store.forget_claims(&id(709));
    f.relaunch();
    assert_eq!(
        f.texts(709),
        [
            "old q",
            "old a",
            "before reload",
            "re: before reload",
            "after reload",
            "re: after reload"
        ]
    );
}

#[test]
fn unidentified_prompts_are_not_matched_by_text_and_page_only_prompts_keep_their_place() {
    use crate::chat_history::PromptStatus;

    let mut f = Fixture::new(720);
    let mut core = f.carry_on(720, 721, "old-format prompt");
    say_with_id(&mut core, 721, "new q", Some(id(1)));
    say_with_id(&mut core, 721, "next", Some(id(3)));
    drop(core);
    let mut entry = chat(
        720,
        3_000,
        &[
            (Role::User, "never sent"),
            (Role::User, "old-format prompt"),
            (Role::User, "next"),
            (Role::User, "last"),
        ],
    );
    // The page dismissed the explicitly unsure prompt, so only its ID goes in the part.
    entry.messages[2].prompt_status = Some(PromptStatus::Unknown); // No disposition arrived.
    let part = PagePart {
        unsure_prompt_ids: [id(1)].into_iter().collect(),
        name_reset: false,
        whole: false,
        prompt_ids: [2, 4, 3, 5].into_iter().map(|n| Some(id(n))).collect(),
    };
    f.store
        .put_part(&mut f.st, &entry, &part, |_| None)
        .unwrap();
    assert_eq!(
        f.texts(720),
        [
            "old q",
            "old a",
            "old-format prompt",
            "re: old-format prompt",
            "new q",
            "re: new q",
            "never sent",
            "old-format prompt",
            "next",
            "re: next",
            "last"
        ]
    );
    // The match settles the missing disposition, but not the bridge's explicit uncertainty.
    let saved = f.store.get(&id(720)).unwrap();
    let unknown: Vec<usize> = (0..saved.messages.len())
        .filter(|at| {
            matches!(
                saved.messages[*at].prompt_status,
                Some(crate::chat_history::PromptStatus::Unknown)
            )
        })
        .collect();
    assert_eq!(unknown, [4, 6, 7, 10]);
}

#[test]
fn a_page_only_prompt_marked_never_written_keeps_that_status() {
    use crate::chat_history::PromptStatus;

    let mut f = Fixture::new(722);
    drop(f.carry_on(722, 723, "new q"));
    let mut entry = chat(
        722,
        3_000,
        &[
            (Role::User, "never written"),
            (Role::User, "pending only"),
            (Role::User, "incomplete only"),
        ],
    );
    entry.messages[0].incomplete = true;
    entry.messages[0].prompt_status = Some(PromptStatus::Pending);
    entry.messages[1].prompt_status = Some(PromptStatus::Pending);
    entry.messages[2].incomplete = true;
    let part = PagePart {
        unsure_prompt_ids: Default::default(),
        name_reset: false,
        whole: false,
        prompt_ids: vec![Some(id(1)), Some(id(2)), Some(id(3))],
    };
    f.store
        .put_part(&mut f.st, &entry, &part, |_| None)
        .unwrap();

    let kept = f.store.get(&id(722)).unwrap();
    let tail = &kept.messages[kept.messages.len() - 3..];
    assert_eq!(tail[0].text, "never written");
    assert!(tail[0].incomplete && tail[0].prompt_status == Some(PromptStatus::Pending));
    assert_eq!(tail[1].text, "pending only");
    assert!(!tail[1].incomplete && tail[1].prompt_status == Some(PromptStatus::Unknown));
    assert_eq!(tail[2].text, "incomplete only");
    assert!(tail[2].incomplete && tail[2].prompt_status == Some(PromptStatus::Unknown));
}

#[test]
fn continued_close_preserves_unwritten_and_unsure_status_without_duplicating_the_journal() {
    use crate::chat_history::PromptStatus;

    for (n, whole) in [(724, true), (726, false)] {
        let mut f = Fixture::new(n);
        let mut core = f.carry_on(n, n + 1, "before close");
        say_with_id(&mut core, n + 1, "written", Some(id(1)));
        drop(core);
        let mut entry = chat(
            n,
            3_000,
            &[
                (Role::User, "written"),
                (Role::Assistant, "re: written"),
                (Role::User, "not written"),
                (Role::User, "write uncertain"),
            ],
        );
        entry.messages[2].incomplete = true;
        entry.messages[2].prompt_status = Some(PromptStatus::Pending);
        entry.messages[3].prompt_status = Some(PromptStatus::Unknown);
        let part = PagePart {
            unsure_prompt_ids: Default::default(),
            name_reset: false,
            whole,
            prompt_ids: vec![Some(id(1)), None, Some(id(2)), Some(id(3))],
        };
        f.store
            .put_part(&mut f.st, &entry, &part, |_| None)
            .unwrap();
        let kept = f.store.get(&id(n)).unwrap();
        assert_eq!(
            kept.messages.iter().filter(|m| m.text == "written").count(),
            1
        );
        let tail = &kept.messages[kept.messages.len() - 2..];
        assert_eq!(tail[0].text, "not written");
        assert!(tail[0].incomplete && tail[0].prompt_status == Some(PromptStatus::Pending));
        assert_eq!(tail[1].text, "write uncertain");
        assert!(!tail[1].incomplete && tail[1].prompt_status == Some(PromptStatus::Unknown));
    }
}

#[test]
fn a_reloaded_page_and_a_journal_that_stopped_early_make_two_rows_then_join() {
    // A journal at its cap, and one whose writer says a record is missing.
    for (n, capped) in [(730, true), (740, false)] {
        let mut f = Fixture::new(n);
        let mut core = f.carry_on(n, n + 1, "new q");
        if capped {
            overflow(&mut core, n + 1);
        }
        drop(core);
        let part = PagePart {
            unsure_prompt_ids: Default::default(),
            name_reset: false,
            whole: false,
            prompt_ids: vec![None, None],
        };
        let written = f
            .store
            .put_part(&mut f.st, &chat(n, 3_000, &RELOADED), &part, |_| {
                Some(capped)
            })
            .unwrap();
        assert_eq!(written, Written::Apart, "{n}");
        assert_eq!(f.texts(n), ["old q", "old a"]);
        let rows = f.rows();
        let apart = rows.iter().find(|row| **row != id(n)).unwrap();
        let apart = f.store.get(apart).unwrap();
        assert!(apart.truncated);
        assert_eq!(apart.messages.len(), 2);
        assert_eq!((f.files("open-"), f.files("link-")), (1, 1));
        f.relaunch();
        assert_eq!(f.texts(n), BOTH, "{n}");
        assert_eq!(f.rows().len(), 2);
    }
}

#[test]
fn a_kept_file_that_cannot_be_read_is_not_written_over() {
    let mut f = Fixture::new(750);
    drop(f.carry_on(750, 1750, "new q"));
    std::fs::write(f.store.path(&id(750)), b"not a chat").unwrap();
    let written = close_of(&mut f, &chat(750, 3_000, &NEW), true, true).unwrap();
    assert_eq!(written, Written::Apart);
    assert_eq!(
        std::fs::read(f.store.path(&id(750))).unwrap(),
        b"not a chat"
    );
}

#[test]
fn a_new_part_whose_kept_chat_is_gone_says_it_is_shortened() {
    let mut f = Fixture::new(751);
    drop(f.carry_on(751, 1751, "new q"));
    std::fs::remove_file(f.store.path(&id(751))).unwrap();
    close_of(&mut f, &chat(751, 3_000, &NEW), true, true).unwrap();
    assert_eq!(f.texts(751), ["new q", "re: new q"]);
    assert!(f.store.get(&id(751)).unwrap().truncated);
}

#[test]
fn a_close_with_nothing_new_leaves_the_messages_as_they_were() {
    let mut f = Fixture::new(752);
    close_of(&mut f, &chat(752, 3_000, &[]), true, true).unwrap();
    let entry = f.store.get(&id(752)).unwrap();
    assert_eq!(entry.closed_at, 3_000);
    assert_eq!(f.texts(752), ["old q", "old a"]);
    assert!(!entry.truncated);
}

#[test]
fn what_the_kept_chat_says_about_a_message_stays_though_the_page_does_not_send_it() {
    let mut f = Fixture::new(759);
    let mut base = f.store.get(&id(759)).unwrap();
    base.messages[0].note = Some(Note::ClaudeCode);
    f.store.put(&mut f.st, &base).unwrap();
    close_of(&mut f, &chat(759, 3_000, &[]), true, true).unwrap();
    assert!(matches!(
        f.store.get(&id(759)).unwrap().messages[0].note,
        Some(Note::ClaudeCode)
    ));
}

#[test]
fn a_new_part_too_long_to_hold_leaves_the_kept_chat_marked_as_missing_it() {
    let mut f = Fixture::new(753);
    let mut part = chat(753, 3_000, &[]);
    part.too_long = true;
    close_of(&mut f, &part, true, true).unwrap();
    assert_eq!(f.texts(753), ["old q", "old a"]);
    assert!(f.store.cut(&id(753)));
}

#[test]
fn an_explicit_reset_at_close_does_not_take_the_old_name_from_the_base_or_journal() {
    let mut f = Fixture::new(7540);
    let mut writer = f.carry_on(7540, 7541, "new q");
    let mut label = Line::new(Kind::Label, 2_003);
    label.number = Some(2);
    label.name = Some("Journal name".into());
    writer.apply(Cmd::Line {
        id: id(7540),
        line: label,
        sync: false,
    });
    let mut page = chat(7540, 3_000, &[]);
    page.name = None;
    let part = PagePart {
        whole: false,
        prompt_ids: vec![],
        unsure_prompt_ids: Default::default(),
        name_reset: true,
    };
    assert_eq!(
        f.store.put_part(&mut f.st, &page, &part, |_| Some(true)),
        Ok(Written::Chat)
    );
    assert!(f.store.get(&id(7540)).unwrap().name.is_none());
    assert_eq!(f.texts(7540), BOTH);
}

#[test]
fn a_write_from_before_a_remove_stays_dropped() {
    let mut f = Fixture::new(754);
    f.store.remove(&mut f.st, &id(754)).unwrap();
    let late = close_of(&mut f, &chat(754, 3_000, &NEW), true, true);
    assert_eq!(late, Err(HistoryError::Stale));
    assert!(f.rows().is_empty());
}

#[test]
fn the_mark_of_a_missing_part_is_listed_and_goes_with_the_chat() {
    let capped = |n: u32| {
        let mut f = Fixture::new(n);
        let mut core = f.carry_on(n, n + 1, "new q");
        overflow(&mut core, n + 1);
        drop(core);
        f.relaunch();
        assert_eq!(f.files("cut-"), 1);
        f
    };
    let mut f = capped(760);
    let listed = handle(&f.store, &mut f.st, Request::List {});
    let listed = serde_json::to_value(&listed).unwrap();
    assert_eq!(listed["entries"][0]["cut"], true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mark = f.store.dir().join(format!("cut-{}.id", id(760)));
        let meta = std::fs::metadata(mark).unwrap();
        assert_eq!((meta.permissions().mode() & 0o777, meta.len()), (0o600, 0));
    }
    f.store.remove(&mut f.st, &id(760)).unwrap();
    assert_eq!(f.files("cut-"), 0);
    let mut f = capped(762);
    f.store.clear_with(&mut f.st, || None, || {}).unwrap();
    assert_eq!(f.files("cut-"), 0);
    let mut f = capped(764);
    f.store.clear_with(&mut f.st, || Some(true), || {}).unwrap();
    f.relaunch();
    assert_eq!(f.files("cut-"), 0, "swept without its chat");
    let mut f = capped(766);
    for n in 0..CLOSED_LIMIT as u32 {
        let newer = chat(8_000 + n, 9_000 + i64::from(n), &[(Role::User, "x")]);
        f.store.put(&mut f.st, &newer).unwrap();
    }
    assert_eq!(f.files("cut-"), 0, "evicted with its chat");
}

#[test]
fn the_page_part_of_a_put_is_read_and_answered() {
    let mut f = Fixture::new(770);
    drop(f.carry_on(770, 771, "new q"));
    let entry = serde_json::to_value(chat(770, 3_000, &NEW)).unwrap();
    let ask = |f: &mut Fixture, part: serde_json::Value| {
        let request = command::decode(serde_json::json!({
            "action": "put", "entry": entry.clone(), "generation": 0, "part": part,
        }));
        match request {
            Ok(request) => handle(&f.store, &mut f.st, request).code(),
            Err(reply) => reply.code(),
        }
    };
    let part = serde_json::json!({ "promptIds": [null, null], "whole": true });
    assert_eq!(ask(&mut f, part), "saved");
    assert_eq!(f.texts(770), BOTH);
    let odd = serde_json::json!({ "promptIds": [null, null], "whole": true, "more": 1 });
    assert_eq!(ask(&mut f, odd), "invalid");
    // An id belongs to a prompt, and is 32 lowercase hex digits.
    let on_an_answer = serde_json::json!({ "promptIds": [null, id(1)], "whole": true });
    assert_eq!(ask(&mut f, on_an_answer), "invalid");
    let malformed = serde_json::json!({ "promptIds": ["not-an-id", null], "whole": true });
    assert_eq!(ask(&mut f, malformed), "invalid");
    std::fs::write(f.store.path(&id(770)), b"not a chat").unwrap();
    let part = serde_json::json!({ "promptIds": [null, null], "whole": true });
    assert_eq!(ask(&mut f, part), "saved_apart");
}

#[test]
fn a_stuck_writer_keeps_the_close_apart_without_waiting_for_release() {
    let mut f = Fixture::new(0x810);
    drop(f.carry_on(0x810, 0x811, "on disk"));
    let (tx, rx) = sync_channel(1);
    let writer = Writer { tx };
    let (blocked, entered) = std::sync::mpsc::channel();
    let (release, resume) = std::sync::mpsc::channel::<()>();
    let worker = std::thread::spawn(move || {
        let command = rx.recv().unwrap();
        blocked.send(()).unwrap();
        let _ = resume.recv();
        drop(command);
    });
    let (result, saved) = std::sync::mpsc::channel();
    let save = std::thread::spawn(move || {
        let entry = chat(0x810, 3_000, &[(Role::User, "page only")]);
        let part = PagePart {
            unsure_prompt_ids: Default::default(),
            name_reset: false,
            whole: false,
            prompt_ids: vec![Some(id(1))],
        };
        let written = f
            .store
            .put_part(&mut f.st, &entry, &part, |id| Some(writer.flush(id)));
        result.send((written, f)).ok();
    });
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    let answer = saved.recv_timeout(Duration::from_secs(5));
    drop(release);
    worker.join().unwrap();
    save.join().unwrap();
    let (written, mut f) = answer.expect("save must return while the writer is still blocked");
    assert_eq!(written, Ok(Written::Apart));
    assert_eq!((f.files("open-"), f.files("link-")), (1, 1));
    assert_eq!(f.texts(0x810), ["old q", "old a"]);
    let apart = f.rows().into_iter().find(|row| *row != id(0x810)).unwrap();
    assert_eq!(f.store.get(&apart).unwrap().messages[0].text, "page only");
}

#[test]
fn a_page_that_holds_the_whole_chat_is_one_uncut_row_even_when_the_journal_has_a_hole() {
    let mut f = Fixture::new(0x830);
    let entry = chat(0x831, 3_000, &[(Role::User, "q"), (Role::Assistant, "a")]);
    let part = PagePart {
        unsure_prompt_ids: Default::default(),
        name_reset: false,
        whole: true,
        prompt_ids: vec![Some(id(1)), None],
    };
    let written = f.store.put_part(&mut f.st, &entry, &part, |_| Some(false));
    assert_eq!(written, Ok(Written::Chat));
    assert_eq!(f.texts(0x831), ["q", "a"]);
    assert!(!f.store.get(&id(0x831)).unwrap().truncated);
    assert_eq!(f.rows().iter().filter(|row| **row != id(0x830)).count(), 1);
}

#[test]
fn an_empty_page_close_keeps_and_lists_an_ordinary_journal_then_clear_removes_it() {
    let mut f = Fixture::new(0x812);
    let mut core = f.core();
    core.apply(Cmd::Open {
        id: id(0x813),
        folder: None,
        dead: Arc::default(),
    });
    say(&mut core, 0x813, "before reload");
    core.apply(Cmd::Close { id: id(0x813) });
    assert_eq!(
        close_of(&mut f, &chat(0x813, 3_000, &[]), false, false),
        Ok(Written::Chat)
    );
    assert_eq!(f.rows()[0], id(0x813));
    assert_eq!(f.texts(0x813), ["before reload", "re: before reload"]);
    assert_eq!(
        handle(&f.store, &mut f.st, Request::Clear {}).code(),
        "cleared"
    );
    assert!(f.rows().is_empty());
    assert_eq!(f.files("open-"), 0);
}

#[test]
fn oldest_carried_on_chat_survives_the_row_cap_and_keeps_readable_oversize_prefix() {
    for oversized in [false, true] {
        let mut f = Fixture::new(0x820);
        let mut base = old(0x820);
        base.messages[0].text = "a".repeat(1_100_000);
        base.truncated = true;
        f.store.put(&mut f.st, &base).unwrap();
        let claim = f.store.claim(&base.id).unwrap();
        let mut core = f.carry_on(0x820, 0x821, "new q");
        let mut reply = Line::new(Kind::Reply, 2_003);
        reply.text = Some("b".repeat(1_100_000));
        core.apply(Cmd::Line {
            id: id(0x821),
            line: reply,
            sync: false,
        });
        let mut end = Line::new(Kind::Turn, 2_004);
        end.end = Some(End::Clean);
        core.apply(Cmd::Line {
            id: id(0x821),
            line: end,
            sync: false,
        });
        if oversized {
            overflow(&mut core, 0x821);
        }
        for n in 0..CLOSED_LIMIT as u32 {
            let newer = chat(0x900 + n, 2_010 + i64::from(n), &[(Role::User, "other")]);
            f.store.put(&mut f.st, &newer).unwrap();
        }
        assert!(f.rows().contains(&base.id));
        let mut part = chat(0x820, 3_000, &NEW);
        if oversized {
            part.messages.clear();
            part.too_long = true;
        } else {
            part.messages
                .push(message(Role::Assistant, &"b".repeat(1_100_000)));
        }
        close_of(&mut f, &part, true, true).unwrap();
        drop(claim);
        let saved = f.store.get(&base.id).unwrap();
        assert!(saved.truncated && !saved.too_long);
        assert_eq!(saved.messages[0].text, "old a");
        assert_eq!(saved.messages[1].text, "new q");
        assert_eq!(saved.messages[2].text, "re: new q");
        assert_eq!(saved.messages[3].text.len(), 1_100_000);
        assert_eq!(f.store.cut(&base.id), oversized);
        assert_eq!(f.rows().len(), CLOSED_LIMIT);
    }
}

#[test]
fn a_random_close_walk_keeps_each_independently_recorded_prompt_once_when_identified() {
    for seed in [3_u32, 21, 42, 559] {
        for (legacy, incomplete) in [(false, false), (true, false), (false, true)] {
            let mut f = Fixture::new(0xa00);
            let mut core = f.carry_on(0xa00, 0xa01, "before reload");
            let mut expected = vec!["before reload".to_owned()];
            let mut page = chat(0xa00, 4_000, &[]);
            let mut ids = Vec::new();
            let mut pending = Vec::<(String, String)>::new();
            let mut state = seed;
            let mut connected = true;
            for n in 1..=72 {
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                match (state >> 16) % 6 {
                    0 | 1 if connected => {
                        // say, possibly held
                        let text = format!("prompt {n}");
                        expected.push(text.clone());
                        page.messages.push(message(Role::User, &text));
                        ids.push(Some(id(n)));
                        pending.push((text, id(n)));
                    }
                    2 => connected = false, // drop
                    3 => connected = true,  // reconnect
                    4 if connected => {
                        // reply to one held prompt
                        if let Some((text, prompt)) = pending.pop() {
                            say_with_id(&mut core, 0xa01, &text, (!legacy).then_some(prompt));
                        }
                    }
                    5 if pending.is_empty() => {
                        // reload once everything the page owns is durable
                        page.messages.clear();
                        ids.clear();
                    }
                    _ => {}
                }
            }
            if incomplete {
                core.apply(Cmd::Line {
                    id: id(0xa01),
                    line: Line::new(Kind::Gap, 3_000),
                    sync: true,
                });
            }
            close_with_ids(&mut f, &page, true, false, ids).unwrap();
            if incomplete {
                drop(core);
                f.relaunch();
            }
            let saved: Vec<_> = f
                .rows()
                .into_iter()
                .flat_map(|row| {
                    f.store
                        .get(&row)
                        .unwrap()
                        .messages
                        .into_iter()
                        .map(|message| message.text)
                })
                .collect();
            for text in expected {
                let count = saved.iter().filter(|value| **value == text).count();
                assert!(
                    count >= 1 && (legacy || incomplete || count == 1),
                    "seed {seed}, legacy {legacy}, incomplete {incomplete}"
                );
            }
        }
    }
}

#[test]
fn a_flush_says_whether_the_journal_is_missing_a_record() {
    let f = Fixture::new(780);
    let dead = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut core = f.core();
    core.apply(Cmd::Resume {
        id: id(781),
        chat: id(780),
        folder: None,
        dead: dead.clone(),
    });
    say(&mut core, 781, "new q");
    let flush = |core: &mut Core<RealDisk>| {
        let (done, wait) = std::sync::mpsc::channel();
        core.apply(Cmd::Flush { id: id(780), done });
        wait.recv().unwrap()
    };
    assert!(flush(&mut core));
    // A record was dropped on a full queue: the journal is marked where it stops.
    dead.store(true, std::sync::atomic::Ordering::Relaxed);
    assert!(!flush(&mut core));
    let journal = read(&f.store.open_path(&id(781)), &id(781)).unwrap();
    assert!(journal.short);
}

#[test]
fn a_record_dropped_before_the_task_ends_is_marked() {
    let f = Fixture::new(782);
    let dead = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut core = f.core();
    core.apply(Cmd::Resume {
        id: id(783),
        chat: id(782),
        folder: None,
        dead: dead.clone(),
    });
    say(&mut core, 783, "new q");
    dead.store(true, std::sync::atomic::Ordering::Relaxed);
    core.apply(Cmd::Close { id: id(783) });
    assert!(read(&f.store.open_path(&id(783)), &id(783)).unwrap().short);
}

#[test]
fn a_reloaded_page_with_a_journal_that_cannot_be_read_stays_apart() {
    let mut f = Fixture::new(790);
    drop(f.carry_on(790, 791, "new q"));
    std::fs::write(f.store.open_path(&id(791)), b"not a journal").unwrap();
    let written = close_of(&mut f, &chat(790, 3_000, &NEW), true, false).unwrap();
    assert_eq!(written, Written::Apart);
    assert_eq!(f.texts(790), ["old q", "old a"]);
    assert_eq!(f.rows().len(), 2);
}

#[test]
fn a_kept_chat_already_shortened_still_says_so_after_the_next_close() {
    let mut f = Fixture::new(792);
    let mut base = f.store.get(&id(792)).unwrap();
    base.truncated = true;
    f.store.put(&mut f.st, &base).unwrap();
    close_of(&mut f, &chat(792, 3_000, &NEW), true, true).unwrap();
    assert!(f.store.get(&id(792)).unwrap().truncated);
}

#[test]
fn a_close_without_a_name_or_folder_keeps_the_ones_the_chat_had() {
    let mut f = Fixture::new(793);
    let mut entry = chat(793, 3_000, &NEW);
    entry.name = None;
    entry.folder = None;
    close_of(&mut f, &entry, true, true).unwrap();
    let kept = f.store.get(&id(793)).unwrap();
    assert_eq!(kept.name.as_deref(), Some("Invoices"));
    assert_eq!(kept.folder.as_deref(), Some("~/proj"));
}

#[test]
fn a_close_after_a_remove_is_stale_even_with_nothing_said() {
    let mut f = Fixture::new(794);
    f.store.remove(&mut f.st, &id(794)).unwrap();
    let late = close_of(&mut f, &chat(794, 3_000, &[]), true, true);
    assert!(matches!(late, Err(HistoryError::Stale)));
}

fn turn(core: &mut Core<RealDisk>, j: u32, prompt: &str, answer: &str) {
    turn_with_id(core, j, prompt, answer, None);
}

fn turn_with_id(
    core: &mut Core<RealDisk>,
    j: u32,
    prompt: &str,
    answer: &str,
    prompt_id: Option<String>,
) {
    let mut user = Line::new(Kind::User, 2_000);
    user.id = prompt_id;
    user.text = Some(prompt.into());
    let mut reply = Line::new(Kind::Reply, 2_001);
    reply.text = Some(answer.into());
    let mut end = Line::new(Kind::Turn, 2_002);
    end.end = Some(End::Clean);
    for line in [user, reply, end] {
        core.apply(Cmd::Line {
            id: id(j),
            line,
            sync: false,
        });
    }
}
