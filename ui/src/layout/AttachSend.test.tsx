// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
// Added files through sending: a send that fails keeps them, Retry and "Put in message box" bring them back, the "Allow all"
// confirmation and a /skill carry them, and a late answer lands only on the message it was asked for.
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTaskStore } from "../bridge/store";
import { TaskOwner } from "../bridge/owner";
import { Chat } from "../chat/Chat";
import { composeWithFiles } from "../chat/files-prompt";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";
import { BOT, messageBot } from "../test/bots-app";
import { plusButton } from "../test/header";
import { TaskAttachButton } from "./AttachFiles";

type Host = { __TAURI_INTERNALS__?: unknown };
const found = (...names: string[]) => ({ files: names.map((name) => ({ name, nameOnly: false })), pictures: 0, outside: 0, unusable: 0, over: 0 });
const files = (...names: string[]) => names.map((name) => ({ name, nameOnly: false }));
let answer: () => Promise<unknown>;
beforeEach(async () => {
  answer = async () => found("a.csv", "b.txt");
  (window as unknown as Host).__TAURI_INTERNALS__ = {
    invoke: async (command: string) => { if (command !== "attach_files") throw "unavailable"; return answer(); },
  };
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
  const store = createTaskStore();
  const client = { send: vi.fn<(frame: unknown) => boolean>(() => true), retry: vi.fn() };
  beforeEach(() => {
    client.send.mockReset().mockReturnValue(true);
    store.setState(store.getInitialState(), true);
    store.getState().setConnection("open");
    store.getState().apply({ type: "task_info", folder: "~/shop", sandbox: null, model: "gpt-6.2-sol", provider: "chatgpt", skills: 1, connectors: 0, confined: true,
      skill_list: { items: [{ name: "review", source: "project_skills" }], hidden: 0 }, skill_prompts: true });
  });
  const chat = () => render(<TaskOwner store={store}><Chat client={client} bar={<TaskAttachButton />} taskScoped /></TaskOwner>);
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
    const creates = () => management.sent.filter((line) => line.includes('"create"')).map((line) => JSON.parse(line) as { request: string });
    const rows: object[] = [];
    /** The host accepts the create in flight and lists its task, ready and connected. Returns its socket. */
    const started = () => {
      const index = rows.length;
      const request = creates().at(-1)!.request;
      act(() => management.frame({ type: "result", operation: "create", id: request, disposition: "accepted" }));
      rows.push({ task: ids[index], request, phase: "ready" });
      snapshot(rows);
      const socket = sockets.get(`ws://127.0.0.1:44125/task/${ids[index]}/ws`)!;
      act(() => socket.onopen?.());
      act(() => socket.frame({ type: "task_info", folder: "~/shop", sandbox: null, model: "gpt-6.2-sol", provider: "chatgpt", skills: null, connectors: null, confined: true }));
      return socket;
    };
    return { management, snapshot, creates, started };
  }
  const prompts = (socket: FixtureSocket) => socket.sent.filter((line) => line.includes("managed_prompt")).map((line) => JSON.parse(line) as { text: string });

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
    await sendFromHome(user, "one");
    started();
    await reply(found("late.txt"));
    await user.click(plusButton());
    expect(chips()).toEqual([]);
    // And the button still answers.
    answer = async () => found("next.txt");
    await user.click(add());
    expect(chips()).toEqual(["next.txt"]);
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
