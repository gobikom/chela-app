// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
// Added files through sending: a send that fails keeps them, Retry and "Put in message box" bring them back, the "Allow all"
// confirmation and a /skill carry them, and a late answer lands only on the message it was asked for.
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTaskStore } from "../bridge/store";
import { queueOf } from "../bridge/queue";
import { TaskOwner } from "../bridge/owner";
import type { AttachRequest } from "../bridge/attach";
import { Chat } from "../chat/Chat";
import { composeWithFiles, FILE_ONLY_PROMPT } from "../chat/files-prompt";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";
import { BOT, messageBot } from "../test/bots-app";
import { plusButton } from "../test/header";
import { TaskAttachButton } from "./AttachFiles";

type Host = { __TAURI_INTERNALS__?: unknown };
const files = (...names: string[]) => names.map((name) => ({ name, nameOnly: false, size: 64 }));
const found = (...names: string[]) => ({ files: files(...names), pending: [], pictures: 0, outside: 0, unusable: 0, over: 0, reasons: {} });
const picture = { name: "diagram.png", nameOnly: false, id: "a".repeat(32), size: 64, width: 12, height: 10, preview: false };
const foundPicture = (entry = picture) => ({ ...found(), files: [entry] });
const invoke = vi.fn(async (command: string, args?: { scope: string; request: AttachRequest }) => {
  if (command !== "attach_files" || !args) throw "unavailable";
  const { scope, request } = args;
  if (/^draft:[a-f0-9]{32}$/.test(scope)) {
    if (request.op === "dialog" && !request.folder) throw "unavailable";
  } else if (!/^task:[a-f0-9]{16}$/.test(scope) || "folder" in request) {
    throw "unavailable";
  }
  return request.op === "dialog" ? answer() : found();
});
let answer: () => Promise<unknown>;
beforeEach(async () => {
  answer = async () => found("a.csv", "b.txt");
  invoke.mockClear();
  (window as unknown as Host).__TAURI_INTERNALS__ = { invoke };
  await i18n.changeLanguage("en");
});
afterEach(() => { delete (window as unknown as Host).__TAURI_INTERNALS__; });

/** The next answer is held until the returned function is called. */
function later() {
  let resolve: (value: unknown) => void = () => {};
  const promise = new Promise((done) => { resolve = done; });
  answer = () => promise;
  return async (value: unknown) => { await act(async () => { resolve(value); await promise; }); };
}
const message = () => screen.getByRole("textbox", { name: "Message to chela" });
const send = () => screen.getByRole("button", { name: "Send" });
const add = () => screen.getByRole("button", { name: "Add files" });
/** The names waiting in the message box on screen. */
const chips = () => [...(screen.queryByRole("list", { name: en["attach.list"] })?.querySelectorAll("bdi") ?? [])].map((name) => name.getAttribute("title"));

describe("a task's composer", () => {
  let store: ReturnType<typeof createTaskStore>;
  const client = { send: vi.fn<(frame: unknown) => boolean>(() => true), retry: vi.fn() };
  beforeEach(() => {
    client.send.mockReset().mockReturnValue(true);
    store = createTaskStore();
    store.getState().setConnection("open");
    store.getState().apply({ type: "task_info", folder: "~/shop", sandbox: null, model: "gpt-6.2-sol", provider: "chatgpt", skills: 1, connectors: 0, confined: true,
      skill_list: { items: [{ name: "review", source: "project_skills" }], hidden: 0 }, skill_prompts: true });
  });
  const chat = () => render(<TaskOwner store={store}><Chat client={client} bar={<TaskAttachButton />} taskScoped attachmentScope="task:0000000000000001" /></TaskOwner>);
  async function typeAndSend(text: string) {
    const user = userEvent.setup();
    chat();
    await user.click(add());
    await user.type(message(), text);
    await user.keyboard("{Escape}");
    await user.click(send());
    return user;
  }

  it("sends /compact with files as a message from the Enter key too", async () => {
    store.setState((s) => ({ taskInfo: s.taskInfo && { ...s.taskInfo, canCompact: true as const } }));
    const user = userEvent.setup();
    chat();
    await user.click(add());
    await waitFor(() => expect(chips()).toEqual(["a.csv", "b.txt"]));
    await user.type(message(), "/compact");
    await user.keyboard("{Escape}{Enter}");
    expect(client.send).toHaveBeenCalledExactlyOnceWith({ type: "prompt", text: composeWithFiles("/compact", files("a.csv", "b.txt")) });
  });
  it.each([false, true])("uses the attachment-free compact command only without files (attached: %s)", async (attached) => {
    store.setState((s) => ({ taskInfo: s.taskInfo && { ...s.taskInfo, canCompact: true as const } }));
    if (attached) await typeAndSend("/compact");
    else {
      const user = userEvent.setup();
      chat();
      await user.type(message(), "/compact");
      await user.click(send());
    }
    expect(client.send).toHaveBeenCalledExactlyOnceWith(attached
      ? { type: "prompt", text: composeWithFiles("/compact", files("a.csv", "b.txt")) }
      : { type: "compact", request: expect.any(String) });
  });

  it("keeps the files when the message cannot be sent", async () => {
    client.send.mockReturnValueOnce(false);
    await typeAndSend("Sum these");
    expect(screen.getByRole("alert")).toHaveTextContent(en["chat.send_failed"]);
    expect(message()).toHaveValue("Sum these");
    expect(chips()).toEqual(["a.csv", "b.txt"]);
    expect(store.getState().messages).toEqual([]);
  });

  it("Retry sends the files with the message, then takes them out", async () => {
    client.send.mockReturnValueOnce(false);
    const user = await typeAndSend("Sum these");
    await user.click(screen.getByRole("button", { name: en["chat.retry"] }));
    expect(client.send).toHaveBeenLastCalledWith({ type: "prompt", text: composeWithFiles("Sum these", files("a.csv", "b.txt")) });
    expect(chips()).toEqual([]);
    expect(message()).toHaveValue("");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says why Send does nothing while there are files and no words", async () => {
    const user = userEvent.setup();
    chat();
    expect(send()).not.toHaveAccessibleDescription();
    await user.click(add());
    expect(send()).toHaveAttribute("aria-disabled", "true");
    expect(send()).toHaveAccessibleDescription(en["home.reason.empty"]);
    await user.click(send());
    expect(client.send).not.toHaveBeenCalled();
    await user.type(message(), "Sum");
    expect(send()).toBeEnabled();
    expect(send()).not.toHaveAttribute("aria-disabled");
  });

  it("keeps typing available and blocks Send until the inline question is answered", async () => {
    answer = async () => ({ ...found(), pending: [{ name: "budget.csv", nameOnly: false, id: "pending-0000000000000001", preview: false, size: 10 }] });
    const user = userEvent.setup();
    chat();
    await user.click(add());
    const question = await within(message().closest<HTMLElement>("[data-composer]")!).findByRole("region", { name: "Add budget.csv from outside this task's folder?" });
    await user.type(message(), "Check the budget{Enter}");
    expect(message()).toHaveValue("Check the budget");
    expect(send()).toHaveAttribute("aria-disabled", "true");
    expect(send()).toHaveAccessibleDescription(en["attach.outside_answer_first"]);
    await user.click(send());
    expect(client.send).not.toHaveBeenCalled();
    within(question).getByRole("button", { name: "Cancel" }).focus();
    await user.keyboard("{Escape}");
    expect(question).not.toBeInTheDocument();
    expect(message()).toHaveFocus();
    expect(message()).toHaveValue("Check the budget");
    expect(send()).not.toHaveAttribute("aria-disabled");
  });

  it("blocks Send and Enter in the task composer for a model that cannot see pictures", async () => {
    store.setState((s) => ({ taskInfo: s.taskInfo && { ...s.taskInfo, model: "agent/claude-sonnet-5", provider: "claude_code", pictures: false } }));
    answer = async () => foundPicture();
    const user = userEvent.setup();
    chat();
    await user.click(add());
    await user.type(message(), "Describe this");
    expect(send()).toHaveAttribute("aria-disabled", "true");
    expect(send()).toHaveAccessibleDescription(en["attach.image_unsupported"]);
    const warning = within(send().closest<HTMLElement>("[data-composer]")!).getByRole("status", { name: en["attach.image_unsupported"] });
    expect(warning).toHaveTextContent("claude-sonnet-5 can't see pictures. Switch to a model that can, or remove the picture.");
    expect(warning.querySelector("bdi")).toHaveTextContent(/^claude-sonnet-5$/);
    expect(warning.previousElementSibling).toHaveAttribute("data-attach-divider");
    expect(warning.compareDocumentPosition(message()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.keyboard("{Enter}");
    await user.click(send());
    expect(client.send).not.toHaveBeenCalled();
    expect(message()).toHaveValue("Describe this");
    expect(chips()).toEqual([picture.name]);
    expect(store.getState().messages).toEqual([]);
  });

  it.each([
    { label: "a picture", entries: [picture], named: false, unreadable: false },
    { label: "staged text", entries: [{ name: "outside.txt", nameOnly: false, id: "b".repeat(32), size: 10, preview: false }], named: false, unreadable: false },
    { label: "a picture and a relative name", entries: [picture, ...files("notes.txt")], named: true, unreadable: false },
    { label: "a name-only document", entries: [{ name: "document.pdf", nameOnly: true, size: 65 }], named: true, unreadable: true },
  ])("keeps only relevant attachment explanations for $label", async ({ entries, named, unreadable }) => {
    answer = async () => ({ ...found(), files: entries });
    chat();
    await userEvent.click(add());
    const count = await screen.findByText(`${entries.length} file${entries.length === 1 ? "" : "s"}`);
    expect(count).toHaveAttribute("data-file-count");
    expect(count.closest('[aria-hidden="true"]')).toBeNull();
    expect(count.parentElement?.classList.contains("sr-only")).toBe(!named);
    expect(count.parentElement?.textContent?.includes(en["attach.image_note"])).toBe(!named && entries.some((entry) => entry === picture));
    expect(count.parentElement?.textContent?.includes(en["attach.note"])).toBe(named);
    expect(screen.queryByText(en["attach.name_only_long"]) !== null).toBe(unreadable);
  });

  it("says a full task is out of room, not that the selected picture is too large", async () => {
    answer = async () => ({ ...found(), pictures: 1, reasons: { no_room: 1 } });
    chat();
    await userEvent.click(add());
    expect(await screen.findByText(en["attach.refusal_no_room"])).toBeVisible();
    expect(screen.queryByText(en["attach.refusal_too_large"])).not.toBeInTheDocument();
    expect(screen.queryByText(en["attach.picture_title"])).not.toBeInTheDocument();
    expect(chips()).toEqual([]);
  });

  it("Remove and Clear all release only the discarded rows' unshared staged IDs", async () => {
    const entry = (id: string) => ({ ...picture, name: `${id}.png`, id: id.repeat(32) });
    const removed = entry("a"), kept = entry("b"), active = entry("c"), putBack = entry("d"), draft = entry("e");
    const queue = queueOf(store);
    const user = userEvent.setup();
    answer = async () => foundPicture(draft);
    chat();
    await user.click(add());
    expect(chips()).toEqual([draft.name]);
    act(() => {
      store.getState().addUser("On the wire", "pending", undefined, undefined, { typed: "On the wire", list: [active] });
      const refused = store.getState().addUser("Put back", "pending", undefined, undefined, { typed: "Put back", list: [putBack] });
      store.getState().promptFate(refused, "not_sent");
      queue.add("Discard first", [removed, kept, active, putBack, draft]);
      queue.add("Keep until clear", [kept, active, putBack, draft]);
      queue.pause("stopped");
    });
    const releases = () => invoke.mock.calls.flatMap(([command, args]) => command === "attach_files" && args?.request.op === "remove" ? [args] : []);
    const released = (id: string) => ({ scope: "task:0000000000000001", request: { op: "remove", id } });
    expect(releases()).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Remove waiting message 1" }));
    expect(releases()).toEqual([released(removed.id)]);
    await user.click(screen.getByRole("button", { name: en["queue.clear"] }));
    expect(releases()).toEqual([released(removed.id), released(kept.id)]);
  });

  it("sends the files with a /skill, and the bubble shows what was typed", async () => {
    await typeAndSend("/review these two");
    expect(client.send).toHaveBeenLastCalledWith({ type: "prompt", text: composeWithFiles("these two", files("a.csv", "b.txt")), skill: "review" });
    expect(chips()).toEqual([]);
    expect(store.getState().messages.at(-1)).toMatchObject({ files: { typed: "/review these two", list: files("a.csv", "b.txt") } });
  });
});

describe("the app", () => {
  const ids = ["0000000000000001", "0000000000000002"];
  function app() {
    const sockets = new Map<string, FixtureSocket>();
    const open = (url: string) => {
      const socket = new FixtureSocket();
      sockets.set(url, socket);
      return socket as unknown as WebSocket;
    };
    render(<ManagedApp token="fixture" open={open} />);
    const management = sockets.get("ws://127.0.0.1:44125/manage")!;
    const snapshot = (tasks: object[], more: object = {}) => act(() => management.frame({ type: "snapshot", tasks, sandbox_choice: true, recent_folders: ["~/shop", "~/other"], ...more }));
    snapshot([]);
    const creates = () => management.sent.map((line) => JSON.parse(line)).filter((frame) => frame.type === "create") as {
      request: string; folder?: string; attachment_draft?: string; model?: string;
    }[];
    const rows: object[] = [];
    /** The host accepts the create in flight and lists its task, ready and connected. Returns its socket. */
    const started = (holdFirst = false) => {
      const index = rows.length;
      const request = creates().at(-1)!.request;
      act(() => management.frame({ type: "result", operation: "create", id: request, disposition: "accepted" }));
      rows.push({ task: ids[index], request, phase: "ready" });
      snapshot(rows);
      const socket = sockets.get(`ws://127.0.0.1:44125/task/${ids[index]}/ws`)!;
      act(() => {
        socket.onopen?.();
        if (holdFirst) socket.frame({ type: "error", code: "events_lost" });
      });
      act(() => socket.frame({ type: "task_info", folder: "~/shop", sandbox: null, model: "gpt-6.2-sol", provider: "chatgpt", skills: null, connectors: null, confined: true }));
      return socket;
    };
    return { management, snapshot, creates, started };
  }
  const prompts = (socket: FixtureSocket) => socket.sent.map((line) => JSON.parse(line)).filter((frame) => frame.type === "managed_prompt") as {
    id: number; prompt_id: string; text: string; file_ids?: string[]; shown?: { text: string };
  }[];
  function lastDialog(folder: string): string {
    const [command, args] = invoke.mock.calls.filter(([cmd, args]) => cmd === "attach_files" && args?.request?.op === "dialog").at(-1)!;
    expect(command).toBe("attach_files");
    expect(args).toEqual({ scope: expect.stringMatching(/^draft:[a-f0-9]{32}$/), request: { op: "dialog", folder } });
    return args!.scope;
  }

  async function sendFromHome(user: ReturnType<typeof userEvent.setup>, text: string) {
    await user.type(message(), text);
    await user.click(send());
  }
  async function chooseFolder(user: ReturnType<typeof userEvent.setup>, path: string) {
    await user.click(screen.getByRole("button", { name: /^Folder for this task:/ }));
    await user.click(screen.getByRole("radio", { name: path }));
    await user.keyboard("{Escape}");
  }

  it("\"Put in message box\" brings back the words, the files and their folder, and never over other files", async () => {
    const { snapshot, started } = app();
    const user = userEvent.setup();
    await user.click(plusButton());
    await user.click(add());
    await sendFromHome(user, "one");
    started();
    snapshot([]);
    await user.click(plusButton());
    const card = await waitFor(() => {
      const element = document.querySelector<HTMLElement>("[data-not-sent]");
      expect(element).not.toBeNull();
      return element!;
    });
    // The card names the files and copies the message as it was sent.
    expect(within(card).getByRole("list", { name: en["attach.held_list"] })).toHaveTextContent(/a\.csv.*b\.txt/);
    await user.click(within(card).getByRole("button", { name: en["notsent.copy"] }));
    expect(await navigator.clipboard.readText()).toBe(composeWithFiles("one", files("a.csv", "b.txt")));
    // Files already in Home's box count as something to clear.
    answer = async () => found("newer.md");
    await user.click(add());
    const put = () => within(card).getByRole("button", { name: en["notsent.put"] });
    expect(put()).toHaveAttribute("aria-disabled", "true");
    await user.click(put());
    expect(message()).toHaveValue("");
    expect(chips()).toEqual(["newer.md"]);
    await user.click(screen.getByRole("button", { name: "Remove newer.md" }));
    // Another folder since: the files come back with theirs.
    await chooseFolder(user, "~/other");
    await user.click(put());
    expect(message()).toHaveValue("one");
    expect(chips()).toEqual(["a.csv", "b.txt"]);
    expect(screen.getByRole("button", { name: /^Folder for this task:/ })).toHaveTextContent("shop");
  });

  it("on a task's own card, files on Home block \"Put in message box\"; then it brings the files back", async () => {
    const { snapshot, creates, started } = app();
    const user = userEvent.setup();
    await user.click(plusButton());
    await user.click(add());
    await sendFromHome(user, "one");
    started();
    snapshot([{ task: ids[0], request: creates()[0]!.request, phase: "failed" }]);
    await user.click(plusButton());
    answer = async () => found("newer.md");
    await user.click(add());
    await user.click(screen.getByRole("tab", { name: /^Task 1/ }));
    const card = () => document.querySelector<HTMLElement>("[data-not-sent]")!;
    const put = () => within(card()).getByRole("button", { name: en["notsent.put"] });
    expect(within(card()).getByRole("list", { name: en["attach.held_list"] })).toHaveTextContent(/a\.csv.*b\.txt/);
    expect(put()).toHaveAttribute("aria-disabled", "true");
    await user.click(put());
    expect(card()).not.toBeNull();
    await user.click(plusButton());
    expect(chips()).toEqual(["newer.md"]);
    await user.click(screen.getByRole("button", { name: "Remove newer.md" }));
    await user.click(screen.getByRole("tab", { name: /^Task 1/ }));
    await user.click(put());
    expect(message()).toHaveValue("one");
    expect(chips()).toEqual(["a.csv", "b.txt"]);
  });

  it("puts a failed Home start back with relative files and a named unavailable picture", async () => {
    const { snapshot, creates, started } = app();
    const user = userEvent.setup();
    await user.click(plusButton());
    answer = async () => ({ ...found(), files: [...files("a.csv"), picture] });
    await user.click(add());
    await sendFromHome(user, "one");
    started();
    snapshot([{ task: ids[0], request: creates()[0]!.request, phase: "failed" }]);
    const card = document.querySelector<HTMLElement>("[data-not-sent]")!;
    await user.click(within(card).getByRole("button", { name: en["notsent.put"] }));
    expect(message()).toHaveValue("one");
    expect(chips()).toEqual(["a.csv", picture.name]);
    expect(document.querySelector("[data-file-gone]")).toHaveTextContent(en["attach.gone"]);
    expect(send()).toHaveAttribute("aria-disabled", "true");
    await user.click(screen.getByRole("button", { name: `Remove ${picture.name}` }));
    await user.click(send());
    expect(creates()).toHaveLength(2);
    expect(creates()[1]).not.toHaveProperty("attachment_draft");
  });

  it("says on Home that another folder's files are held, sends without them, and keeps them", async () => {
    const { started } = app();
    const user = userEvent.setup();
    await user.click(plusButton());
    await user.click(add());
    await chooseFolder(user, "~/other");
    const held = () => document.querySelector("[data-held-elsewhere]");
    expect(held()).toHaveTextContent("2 files from shop are not in this message. Switch back to that folder to use them. Adding files in this folder replaces them.");
    await sendFromHome(user, "one");
    const socket = started();
    await waitFor(() => expect(prompts(socket)).toHaveLength(1));
    expect(prompts(socket)[0]!.text).toBe("one");
    await user.click(plusButton());
    expect(held()).toHaveTextContent("2 files from shop");
    await chooseFolder(user, "~/shop");
    expect(held()).toBeNull();
    expect(chips()).toEqual(["a.csv", "b.txt"]);
    // Adding in the other folder replaces the held ones, as the line said.
    await chooseFolder(user, "~/other");
    answer = async () => found("newer.md");
    await user.click(add());
    expect(held()).toBeNull();
    await chooseFolder(user, "~/shop");
    expect(chips()).toEqual([]);
    expect(held()).toHaveTextContent("1 file from other is not in this message. Switch back to that folder to use it. Adding files in this folder replaces it.");
  });

  it("keeps the files through the \"Allow all\" confirmation", async () => {
    const { creates, started } = app();
    const user = userEvent.setup();
    await user.click(plusButton());
    await user.click(add());
    await user.click(screen.getByRole("button", { name: /^Safety for this task:/ }));
    await user.click(screen.getByRole("radio", { name: new RegExp(`^${en["safety.allow_all"]}`) }));
    await user.keyboard("{Escape}");
    await sendFromHome(user, "Tidy");
    expect(screen.getByRole("dialog", { name: en["allow.title"] })).toBeVisible();
    expect(creates()).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: en["allow.confirm"] }));
    const socket = started();
    await waitFor(() => expect(prompts(socket)).toHaveLength(1));
    expect(prompts(socket)[0]!.text).toBe(composeWithFiles("Tidy", files("a.csv", "b.txt")));
  });

  it("a dialog answered after switching tasks adds to the task it was asked in", async () => {
    const { started } = app();
    const user = userEvent.setup();
    await user.click(plusButton());
    await sendFromHome(user, "first");
    started();
    await user.click(plusButton());
    await sendFromHome(user, "second");
    started();
    const tab = (n: number) => screen.getByRole("tab", { name: new RegExp(`^Task ${n}`) });
    await user.click(tab(1));
    const reply = later();
    await user.click(add());
    await user.click(tab(2));
    await reply(found("late.txt"));
    expect(chips()).toEqual([]);
    await user.click(tab(1));
    expect(chips()).toEqual(["late.txt"]);
  });

  it("a dialog answered after Home sent does not add to the next message", async () => {
    const { started } = app();
    const user = userEvent.setup();
    await user.click(plusButton());
    const reply = later();
    await user.click(add());
    const scope = lastDialog("~/shop");
    await sendFromHome(user, "one");
    started();
    await reply({ ...found("late.txt"), files: [...files("late.txt"), picture] });
    expect(invoke).toHaveBeenCalledWith("attach_files", { scope, request: { op: "remove", id: picture.id } });
    await user.click(plusButton());
    expect(chips()).toEqual([]);
    // And the button still answers.
    answer = async () => found("next.txt");
    await user.click(add());
    expect(chips()).toEqual(["next.txt"]);
  });

  it("uses the short name shown by Home's model button in the picture warning", async () => {
    const run = app();
    const model = { id: "agent/claude-sonnet-5", provider: "claude_code", pictures: false };
    run.snapshot([], { models: [model, { id: "chatgpt-codex/gpt-6.2-sol", provider: "chatgpt", pictures: true }], default_model: model.id });
    const user = userEvent.setup();
    await user.click(plusButton());
    answer = async () => foundPicture();
    await user.click(add());
    expect(screen.getByRole("button", { name: /^Model: claude-sonnet-5,/ })).toBeVisible();
    const warning = await screen.findByRole("status", { name: en["attach.image_unsupported"] });
    expect(warning.querySelector("bdi")).toHaveTextContent(/^claude-sonnet-5$/);
  });

  it.each(["send", "recover"] as const)("uses the edited Home message and its files on %s", async (outcome) => {
    const run = app();
    const user = userEvent.setup();
    await user.click(plusButton());
    answer = async () => foundPicture();
    await user.click(add());
    await sendFromHome(user, "Describe this image");
    const socket = run.started(true);
    const queue = await screen.findByRole("region", { name: /^Paused \(1\)/ });
    expect(within(queue).getByRole("list", { name: en["attach.sent_list"] })).toHaveTextContent(picture.name);
    await user.click(within(queue).getByRole("button", { name: "Edit waiting message 1" }));
    expect(within(queue).getByRole("list", { name: en["attach.sent_list"] })).toHaveTextContent(picture.name);
    const field = within(queue).getByRole("textbox", { name: "Waiting message 1" });
    expect(field).toHaveValue("Describe this image");
    const typed = "Read the sign in this image";
    await user.clear(field);
    await user.type(field, typed);
    await user.click(within(queue).getByRole("button", { name: en["queue.save"] }));
    expect(prompts(socket)).toHaveLength(0);
    if (outcome === "send") {
      await user.click(within(queue).getByRole("button", { name: en["queue.resume"] }));
      await waitFor(() => expect(prompts(socket)).toHaveLength(1));
      expect(prompts(socket)[0]).toMatchObject({ text: typed, file_ids: [picture.id], shown: { text: composeWithFiles(typed, [picture]) } });
      const log = screen.getByRole("log");
      expect(within(log).getByText(typed)).toBeVisible();
      expect(within(log).queryByText("Describe this image")).not.toBeInTheDocument();
      expect(within(log).getByRole("list", { name: en["attach.sent_list"] })).toHaveTextContent(picture.name);
    } else {
      vi.spyOn(socket, "send").mockImplementationOnce(() => { throw new Error("fixture write failed"); });
      await user.click(within(queue).getByRole("button", { name: en["queue.resume"] }));
      const card = await screen.findByRole("region", { name: en["notsent.title"] });
      expect(within(card).getByText(typed)).toBeVisible();
      await user.click(within(card).getByRole("button", { name: en["notsent.put"] }));
      expect(message()).toHaveValue(typed);
      expect(chips()).toEqual([picture.name]);
      expect(prompts(socket)).toHaveLength(0);
    }
  });

  it("removing the held Home row frees its promoted file and does not send it later", async () => {
    const run = app();
    const user = userEvent.setup();
    await user.click(plusButton());
    answer = async () => foundPicture();
    await user.click(add());
    await sendFromHome(user, "Discard this one");
    const socket = run.started(true);
    await user.click(await screen.findByRole("button", { name: "Remove waiting message 1" }));
    expect(invoke).toHaveBeenCalledWith("attach_files", { scope: `task:${ids[0]}`, request: { op: "remove", id: picture.id } });
    expect(invoke.mock.calls.filter(([, args]) => args?.request?.op === "remove")).toHaveLength(1);
    expect(prompts(socket)).toHaveLength(0);
    run.snapshot([{ task: ids[0], request: run.creates()[0]!.request, phase: "failed" }]);
    expect(document.querySelector("[data-not-sent]")).toBeNull();
  });

  // #601: the card of a first message frees its stored picture only where chela can never have received it.
  const releases = () => invoke.mock.calls.flatMap(([command, args]) => command === "attach_files" && args?.request.op === "remove" ? [args] : []);
  /** A task from Home with a picture, then failed: before its socket opened (never written) or after the write. */
  async function failedFirst(where: "home" | "task", written: boolean) {
    const run = app();
    const user = userEvent.setup();
    await user.click(plusButton());
    answer = async () => foundPicture();
    await user.click(add());
    await sendFromHome(user, "one");
    const request = run.creates()[0]!.request;
    if (written) await waitFor(() => expect(prompts(run.started())).toHaveLength(1));
    else {
      act(() => run.management.frame({ type: "result", operation: "create", id: request, disposition: "accepted" }));
      run.snapshot([{ task: ids[0], request, phase: "starting" }]);
    }
    run.snapshot(where === "home" ? [] : [{ task: ids[0], request, phase: "failed" }]);
    await user.click(plusButton());
    if (where === "task") await user.click(screen.getByRole("tab", { name: /^Task 1/ }));
    const card = await waitFor(() => { const el = document.querySelector<HTMLElement>("[data-not-sent]"); expect(el).not.toBeNull(); return el!; });
    expect(card).toHaveAttribute("data-not-sent", written ? "maybe" : "not-sent");
    return { user, card };
  }

  it.each([
    ["home", "notsent.dismiss_label", false], ["home", "notsent.put", false], ["task", "notsent.dismiss_label", false], ["task", "notsent.put", false],
    ["home", "notsent.dismiss_label", true], ["home", "notsent.put", true], ["task", "notsent.dismiss_label", true], ["task", "notsent.put", true],
  ] as const)("%s card, %s, written %s: frees the file only if never written, and once", async (where, action, written) => {
    const { user, card } = await failedFirst(where, written);
    expect(releases()).toEqual([]);
    await user.click(within(card).getByRole("button", { name: en[action] }));
    expect(document.querySelector("[data-not-sent]")).toBeNull();
    expect(releases()).toEqual(written ? [] : [{ scope: `task:${ids[0]}`, request: { op: "remove", id: picture.id } }]);
  });

  it("keeps the files of a message failed while it is edited, with the typed words, and frees them once", async () => {
    const run = app();
    const user = userEvent.setup();
    await user.click(plusButton());
    answer = async () => foundPicture();
    await user.click(add());
    await sendFromHome(user, "one");
    const socket = run.started(true);
    const request = run.creates()[0]!.request;
    const queue = await screen.findByRole("region", { name: /^Paused \(1\)/ });
    await user.click(within(queue).getByRole("button", { name: "Edit waiting message 1" }));
    const field = within(queue).getByRole("textbox", { name: "Waiting message 1" });
    await user.clear(field);
    await user.type(field, "two");
    run.snapshot([{ task: ids[0], request, phase: "failed" }]);
    const card = await waitFor(() => { const el = document.querySelector<HTMLElement>("[data-not-sent]"); expect(el).not.toBeNull(); return el!; });
    expect(card.querySelector("[data-held-text]")).toHaveTextContent(/^two$/);
    expect(card).toHaveTextContent(picture.name);
    expect(releases()).toEqual([]);
    expect(prompts(socket)).toHaveLength(0);
    await user.click(within(card).getByRole("button", { name: en["notsent.dismiss_label"] }));
    expect(releases()).toEqual([{ scope: `task:${ids[0]}`, request: { op: "remove", id: picture.id } }]);
  });

  it.each([false, true])("frees the files of a given-back message only if it was not written again (%s)", async (again) => {
    const run = app();
    const user = userEvent.setup();
    await user.click(plusButton());
    answer = async () => foundPicture();
    await user.click(add());
    await sendFromHome(user, "one");
    const socket = run.started(true);
    const request = run.creates()[0]!.request;
    await user.click(await screen.findByRole("button", { name: en["queue.resume"] }));
    await waitFor(() => expect(prompts(socket)).toHaveLength(1));
    // The receipt and the refusal arrive before the page draws again, so the held copy is not let go in between.
    act(() => {
      socket.frame({ type: "managed_prompt_queued", id: prompts(socket)[0]!.id });
      socket.frame({ type: "managed_prompt_state", id: prompts(socket)[0]!.id, state: "over_limit" });
    });
    // chela says where it stands: the message goes again by itself.
    if (again) {
      act(() => socket.frame({ type: "safety", changeable: true, level: { sandbox: "read-only", ask: false }, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: null, heard: null }));
      await waitFor(() => expect(prompts(socket)).toHaveLength(2));
    }
    run.snapshot([{ task: ids[0], request, phase: "failed" }]);
    const card = await waitFor(() => { const el = document.querySelector<HTMLElement>("[data-not-sent]"); expect(el).not.toBeNull(); return el!; });
    expect(card).toHaveTextContent(en[again ? "notsent.maybe_title" : "notsent.title"]);
    expect(releases()).toEqual([]);
    await user.click(within(card).getByRole("button", { name: en["notsent.dismiss_label"] }));
    expect(releases()).toEqual(again ? [] : [{ scope: `task:${ids[0]}`, request: { op: "remove", id: picture.id } }]);
  });

  it.each(["home", "task"] as const)("frees nothing when \"Put in message box\" on the %s card cannot happen", async (where) => {
    const { user } = await failedFirst(where, false);
    if (where === "task") await user.click(plusButton());
    await user.type(message(), "newer");
    if (where === "task") await user.click(screen.getByRole("tab", { name: /^Task 1/ }));
    await user.click(put());
    expect(document.querySelector("[data-not-sent]")).not.toBeNull();
    expect(releases()).toEqual([]);
  });

  it("promotes Home's staged files with the create and gives the next draft a fresh scope", async () => {
    const run = app();
    const user = userEvent.setup();
    await user.click(plusButton());
    answer = async () => foundPicture();
    await user.click(add());
    const scope = lastDialog("~/shop");
    expect(chips()).toEqual([picture.name]);
    expect(message()).toHaveValue("");
    await user.click(send());
    expect(run.creates()).toEqual([expect.objectContaining({ folder: "~/shop", attachment_draft: scope })]);
    expect(JSON.stringify(run.creates())).not.toContain(picture.id);
    const socket = run.started();
    await waitFor(() => expect(prompts(socket)).toHaveLength(1));
    const [prompt] = prompts(socket);
    expect(prompt).toMatchObject({ text: FILE_ONLY_PROMPT, file_ids: [picture.id], shown: { text: composeWithFiles("", [picture]) } });
    act(() => socket.frame({ type: "managed_prompt_queued", id: prompt!.id }));
    expect(invoke).not.toHaveBeenCalledWith("attach_files", { scope, request: { op: "remove", id: picture.id } });
    expect(invoke).not.toHaveBeenCalledWith("attach_files", { scope, request: { op: "clear" } });
    await user.click(plusButton());
    expect(message()).toHaveValue("");
    expect(chips()).toEqual([]);
    const next = { ...picture, name: "next.png", id: "b".repeat(32) };
    answer = async () => foundPicture(next);
    await user.click(add());
    expect(lastDialog("~/shop")).not.toBe(scope);
    expect(chips()).toEqual([next.name]);
    expect(prompts(socket)).toHaveLength(1);
  });

  it.each(["denied", "unknown", "accepted_then_missing"] as const)("keeps Home's draft after a %s create, and only reuses IDs known to be unpromoted", async (disposition) => {
    const run = app();
    const user = userEvent.setup();
    await user.click(plusButton());
    answer = async () => foundPicture();
    await user.click(add());
    const scope = lastDialog("~/shop");
    await sendFromHome(user, "caption");
    const [first] = run.creates();
    expect(first).toMatchObject({ attachment_draft: scope });
    act(() => run.management.frame({ type: "result", operation: "create", id: first!.request, disposition: disposition === "accepted_then_missing" ? "accepted" : disposition }));
    if (disposition === "accepted_then_missing") run.snapshot([]);
    expect(message()).toHaveValue("caption");
    expect(chips()).toEqual([picture.name]);
    if (disposition !== "denied") {
      expect(document.querySelector("[data-file-gone]")).toHaveTextContent(en["attach.gone"]);
      expect(send()).toHaveAttribute("aria-disabled", "true");
      await user.click(send());
      expect(run.creates()).toHaveLength(1);
      const replacement = { ...picture, id: "b".repeat(32) };
      answer = async () => foundPicture(replacement);
      await user.click(add());
      const nextScope = lastDialog("~/shop");
      expect(nextScope).not.toBe(scope);
      expect(chips()).toEqual([picture.name]);
      expect(document.querySelector("[data-file-gone]")).toBeNull();
      await user.click(send());
      expect(run.creates().at(-1)).toMatchObject({ attachment_draft: nextScope });
      const socket = run.started();
      await waitFor(() => expect(prompts(socket)).toHaveLength(1));
      expect(prompts(socket)[0]!.file_ids).toEqual([replacement.id]);
    } else {
      expect(document.querySelector("[data-file-gone]")).toBeNull();
      await user.click(send());
      expect(run.creates().at(-1)).toMatchObject({ attachment_draft: scope });
      const socket = run.started();
      await waitFor(() => expect(prompts(socket)).toHaveLength(1));
      expect(prompts(socket)[0]!.file_ids).toEqual([picture.id]);
    }
    expect(run.creates()).toHaveLength(2);
  });

  it("keeps Home's words and picture when the selected model is no longer offered", async () => {
    const run = app();
    const user = userEvent.setup();
    const defaultModel = { id: "gpt-6.2-sol", provider: "chatgpt" };
    const otherModel = { id: "agent/claude-sonnet-5", provider: "claude_code", pictures: true };
    run.snapshot([], { models: [defaultModel, otherModel], default_model: defaultModel.id });
    await user.click(plusButton());
    const model = () => screen.getByRole("button", { name: new RegExp(`^${en["model.chip_label"]}:`) });
    await user.click(model());
    await user.click(screen.getByRole("radio", { name: /claude-sonnet-5/i }));
    answer = async () => foundPicture();
    await user.click(add());
    const scope = lastDialog("~/shop");
    await sendFromHome(user, "describe this");
    expect(run.creates()).toEqual([expect.objectContaining({ attachment_draft: scope, model: otherModel.id })]);
    act(() => run.management.frame({ type: "rejected", reason: "model_not_offered" }));
    expect(screen.getByRole("alert")).toHaveTextContent(en["ai.error.model_not_offered"]);
    expect(message()).toHaveValue("describe this");
    expect(chips()).toEqual([picture.name]);
    expect(document.querySelector("[data-file-gone]")).toBeNull();
    expect(model()).toHaveFocus();
    expect(model()).toHaveAttribute("title", defaultModel.id);
    expect(run.creates()).toHaveLength(1);
    await user.click(send());
    expect(run.creates()).toHaveLength(2);
    expect(run.creates()[1]).toMatchObject({ attachment_draft: scope });
    expect(run.creates()[1]).not.toHaveProperty("model");
  });

  it("offers a Home picture prompt refused by the live model back in the same task", async () => {
    const run = app();
    const user = userEvent.setup();
    await user.click(plusButton());
    answer = async () => foundPicture();
    await user.click(add());
    await sendFromHome(user, "describe this");
    const socket = run.started();
    await waitFor(() => expect(prompts(socket)).toHaveLength(1));
    const [prompt] = prompts(socket);
    expect(prompt).toMatchObject({ text: "describe this", file_ids: [picture.id] });
    act(() => {
      socket.frame({ type: "managed_prompt_queued", id: prompt!.id });
      socket.frame({ type: "prompt_file_refused", prompt_id: prompt!.prompt_id, rule: "model_without_pictures", index: 0 });
    });
    const card = await screen.findByRole("region", { name: en["notsent.title"] });
    expect(card).toHaveTextContent(en["notsent.file_model_without_pictures"]);
    expect(within(card).getByRole("list", { name: en["attach.held_list"] })).toHaveTextContent(picture.name);
    await user.click(within(card).getByRole("button", { name: en["notsent.put"] }));
    expect(message()).toHaveValue("describe this");
    expect(chips()).toEqual([picture.name]);
    expect(prompts(socket)).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: `Remove ${picture.name}` }));
    expect(invoke).toHaveBeenCalledWith("attach_files", { scope: `task:${ids[0]}`, request: { op: "remove", id: picture.id } });
    await user.click(send());
    await waitFor(() => expect(prompts(socket)).toHaveLength(2));
    expect(prompts(socket)[1]).toMatchObject({ text: "describe this" });
    expect(prompts(socket)[1]).not.toHaveProperty("file_ids");
  });

  /** A first message with files whose task then fails (its card is on the task's view) or vanishes (on Home). */
  async function notSent(user: ReturnType<typeof userEvent.setup>, where: "home" | "task", more: object = {}) {
    const run = app();
    await user.click(plusButton());
    await user.click(add());
    await sendFromHome(user, "one");
    run.started();
    run.snapshot(where === "home" ? [] : [{ task: ids[0], request: run.creates()[0]!.request, phase: "failed" }], more);
    await user.click(plusButton());
    return run;
  }
  const put = () => within(document.querySelector<HTMLElement>("[data-not-sent]")!).getByRole("button", { name: en["notsent.put"] });
  const folderChip = () => screen.getByRole("button", { name: /^Folder for this task:/ });
  const showCard = async (user: ReturnType<typeof userEvent.setup>, where: "home" | "task") => {
    if (where === "task") await user.click(screen.getByRole("tab", { name: /^Task 1/ }));
    await waitFor(() => expect(document.querySelector("[data-not-sent]")).not.toBeNull());
  };

  it("restoring files from another folder deselects the chosen bot, and the files are shown and sent", async () => {
    const user = userEvent.setup();
    const run = await notSent(user, "home", { bots: [BOT] });
    await user.click(document.querySelector<HTMLElement>('[data-rail="bots"]')!);
    await messageBot(user, BOT.id);
    const botChip = () => document.querySelector('[data-chip="bot"]');
    expect(botChip()).toHaveTextContent(BOT.name);
    // The bot works in another folder.
    expect(chips()).toEqual([]);
    await showCard(user, "home");
    await user.click(put());
    expect(folderChip()).toHaveTextContent("shop");
    expect(botChip()).toBeNull();
    expect(chips()).toEqual(["a.csv", "b.txt"]);
    await user.click(send());
    const socket = run.started();
    await waitFor(() => expect(prompts(socket)).toHaveLength(1));
    expect(prompts(socket)[0]!.text).toBe(composeWithFiles("one", files("a.csv", "b.txt")));
    expect(run.creates().at(-1)).not.toHaveProperty("bot");
  });

  it.each(["home", "task"] as const)("files held for another folder block \"Put in message box\" on the %s card, and are kept", async (where) => {
    const user = userEvent.setup();
    await notSent(user, where);
    answer = async () => found("newer.md");
    await user.click(add());
    await chooseFolder(user, "~/other");
    expect(chips()).toEqual([]);
    await showCard(user, where);
    expect(put()).toHaveAttribute("aria-disabled", "true");
    expect(put()).toHaveAccessibleDescription(expect.stringContaining(en[where === "task" ? "notsent.put_reason_new_task" : "notsent.put_reason_files"]));
    await user.click(put());
    if (where === "task") await user.click(plusButton());
    expect(message()).toHaveValue("");
    await chooseFolder(user, "~/shop");
    expect(chips()).toEqual(["newer.md"]);
  });

  it.each(["home", "task"] as const)("an answer still in flight does not join a message put back from the %s card", async (where) => {
    const user = userEvent.setup();
    await notSent(user, where);
    const reply = later();
    await user.click(add());
    await showCard(user, where);
    await user.click(put());
    expect(chips()).toEqual(["a.csv", "b.txt"]);
    await reply(found("late.txt"));
    expect(message()).toHaveValue("one");
    expect(chips()).toEqual(["a.csv", "b.txt"]);
  });

  it("after \"Put in message box\", \"Add files\" asks again without waiting for the old answer", async () => {
    const user = userEvent.setup();
    await notSent(user, "home");
    const reply = later();
    await user.click(add());
    await showCard(user, "home");
    await user.click(put());
    answer = async () => found("next.txt");
    await user.click(add());
    expect(chips()).toEqual(["a.csv", "b.txt", "next.txt"]);
    await reply(found("late.txt"));
    expect(chips()).toEqual(["a.csv", "b.txt", "next.txt"]);
  });
});
