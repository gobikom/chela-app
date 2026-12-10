// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
// The message Home sends with a create is held until the new task can take it, and is never lost.
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import { plusButton } from "../test/header";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";
import en from "../i18n/en.json";

const first = "0000000000000001";
const user = () => userEvent.setup();

function setup() {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  const snapshot = (tasks: object[]) => act(() => management.frame({ type: "snapshot", tasks, sandbox_choice: true, recent_folders: ["~/shop"] }));
  snapshot([]);
  return { management, snapshot, task: (id: string) => sockets.get(`ws://127.0.0.1:44125/task/${id}/ws`)! };
}
const message = () => screen.getByRole("textbox", { name: "Message to chela" });
const send = () => screen.getByRole("button", { name: "Send" });
const request = (m: FixtureSocket) => (JSON.parse(m.sent.find((l) => l.includes('"create"'))!) as { request: string }).request;
const accept = (m: FixtureSocket) => act(() => m.frame({ type: "result", operation: "create", id: request(m), disposition: "accepted" }));
const row = (m: FixtureSocket, phase: string) => ({ task: first, request: request(m), phase });

async function sendFromHome(text = "Tidy this folder") {
  const u = user();
  await u.type(message(), `${text}{Enter}`);
  return u;
}

beforeEach(async () => { await i18n.changeLanguage("en"); });

it.each(["failed", "failed_unconfirmed", "unconfirmed", "closing"])("a task that goes to %s gives the message back to Home with a notice", async (phase) => {
  const { management, snapshot } = setup();
  await sendFromHome();
  accept(management);
  snapshot([row(management, phase)]);
  expect(screen.getByRole("heading", { level: 1, name: en["home.title"] })).toBeVisible();
  expect(message()).toHaveValue("Tidy this folder");
  expect(screen.getByRole("alert")).toHaveTextContent(en["home.not_sent"]);
});

it("an accepted create whose task is gone from the next list releases Home: message kept, notice, Send works again", async () => {
  const { management, snapshot } = setup();
  await sendFromHome();
  accept(management);
  expect(document.body).toHaveTextContent(en["home.sending"]);
  snapshot([]);
  expect(screen.getByRole("alert")).toHaveTextContent(en["home.not_started"]);
  expect(message()).toHaveValue("Tidy this folder");
  expect(send()).not.toHaveAttribute("aria-disabled");
});

it("a second create cannot replace a first prompt that is still pending: Send says why", async () => {
  const { management, snapshot } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "starting")]);
  const u = user();
  await u.click(plusButton());
  await u.type(message(), "two");
  expect(send()).toHaveAttribute("aria-disabled", "true");
  expect(send()).toHaveAccessibleDescription(en["home.reason.pending"]);
  await u.click(send());
  await u.keyboard("{Enter}");
  expect(management.sent.filter((l) => l.includes('"create"'))).toHaveLength(1);
});

it("with a newer Home draft, the restored message goes to the failed task's composer, with a notice; the draft is kept", async () => {
  const { management, snapshot } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "starting")]);
  const u = user();
  await u.click(plusButton());
  await u.type(message(), "newer draft");
  snapshot([row(management, "failed")]);
  expect(message()).toHaveValue("newer draft");
  await u.click(screen.getByRole("tab", { name: /^Task 1/ }));
  const box = document.getElementById("composer-0000000000000001") as HTMLTextAreaElement;
  await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  expect(within(document.getElementById(`panel-${first}`) as HTMLElement).getByRole("alert", { name: "" })).toBeDefined();
  expect(box ?? document.querySelector("textarea[id^=composer]")).toHaveValue("one");
  expect(document.querySelector("[data-not-sent]")).toHaveTextContent(en["home.not_sent"]);
});

it("a task that vanishes while its message is held gives the message back, appended after a newer draft", async () => {
  const { management, snapshot } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "starting")]);
  const u = user();
  await u.click(plusButton());
  await u.type(message(), "newer");
  snapshot([]);
  expect(message()).toHaveValue("newer\n\none");
  expect(screen.getByRole("alert")).toHaveTextContent(en["home.not_sent"]);
});

it("a permanent disconnect before the send shows the not-sent notice and puts the message back in the task's box", async () => {
  const { management, snapshot, task } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "ready")]);
  act(() => task(first).frame({ type: "agent_stopped", reason: "x" }));
  await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  expect(task(first).sent).toHaveLength(0);
  expect(document.querySelector("[data-not-sent]")).toHaveTextContent(en["home.not_sent"]);
  expect(document.querySelector("textarea[id^=composer]")).toHaveValue("one");
});

const second = "0000000000000002";
const prompts = (s: FixtureSocket) => s.sent.filter((l) => l.includes("managed_prompt"));
const open = (s?: FixtureSocket) => act(() => s?.onopen?.());
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });

it("the copy is kept after the socket write and restored if the task vanishes before the bridge's receipt", async () => {
  const { management, snapshot, task } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "ready")]);
  open(task(first));
  await tick();
  expect(prompts(task(first))).toHaveLength(1); // written to the socket, no managed_prompt_queued yet
  snapshot([]);
  await tick();
  expect(message()).toHaveValue("one");
  expect(screen.getByRole("alert")).toHaveTextContent(en["home.not_sent"]);
});

it("the same for a task that fails after the write and before the receipt", async () => {
  const { management, snapshot, task } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "ready")]);
  open(task(first));
  await tick();
  expect(prompts(task(first))).toHaveLength(1);
  snapshot([row(management, "failed")]);
  await tick();
  expect(message()).toHaveValue("one");
});

it("the bridge's managed_prompt_queued receipt releases the copy: a later removal restores nothing", async () => {
  const { management, snapshot, task } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "ready")]);
  open(task(first));
  await tick();
  const sentPrompt = JSON.parse(prompts(task(first))[0]!) as { id: number };
  act(() => task(first).frame({ type: "managed_prompt_queued", id: sentPrompt.id }));
  await tick();
  snapshot([]);
  await tick();
  expect(message()).toHaveValue("");
});

it("the handoff goes to the task that carries this create's request id, not to another new task", async () => {
  const { management, snapshot, task } = setup();
  await sendFromHome("one");
  accept(management);
  // An unrelated new task shows up first (another window, say): it must not get the message.
  snapshot([{ task: first, request: "ffffffffffffffff", phase: "ready" }]);
  open(task(first));
  await tick();
  expect(task(first)?.sent ?? []).toHaveLength(0);
  await user().click(plusButton());
  expect(message()).toHaveValue("one");
  expect(send()).not.toHaveAttribute("aria-disabled");
});

it("when both are listed, only the row with this create's request gets the message", async () => {
  const { management, snapshot, task } = setup();
  await sendFromHome("one");
  snapshot([{ task: first, request: "ffffffffffffffff", phase: "ready" }, { task: second, request: request(management), phase: "ready" }]);
  open(task(first)); open(task(second));
  await tick();
  expect(prompts(task(second))).toHaveLength(1);
  expect(task(first) === undefined || prompts(task(first)).length === 0).toBe(true);
});

it("while a message is held, the suggestion cards cannot replace it and say why", async () => {
  const { management, snapshot } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "starting")]);
  const u = user();
  await u.click(plusButton());
  const card = document.querySelector<HTMLButtonElement>("[data-suggest=sort]")!;
  expect(card).toHaveAttribute("aria-disabled", "true");
  expect(card).toHaveAccessibleDescription(en["home.reason.pending"]);
  await u.click(card);
  expect(message()).toHaveValue("");
});

const RECEIPT_MS = 3_000;
const timeout = () => act(async () => { await new Promise((r) => setTimeout(r, RECEIPT_MS + 100)); });
const settled = async () => { await timeout(); await tick(); };
const composerOf = (id: string) => document.querySelector<HTMLTextAreaElement>(`#panel-${id} textarea`) ?? document.querySelector<HTMLTextAreaElement>("textarea[id^=composer]")!;

it("a timed-out copy stays attached to its own task (its composer, with the notice); a second create cannot overwrite it", async () => {
  const { management, snapshot, task } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "ready")]);
  open(task(first));
  await settled(); // no receipt
  expect(document.querySelector("[data-not-sent]")).toHaveTextContent(en["home.not_sent"]);
  expect(composerOf(first)).toHaveValue("one");
  // Home is free again, and a second create keeps its own copy: the first stays in its task's composer.
  const u = user();
  await u.click(plusButton());
  await u.type(message(), "two{Enter}");
  const creates = management.sent.filter((l) => l.includes('"create"'));
  expect(creates).toHaveLength(2);
  const second2 = JSON.parse(creates[1]!) as { request: string };
  act(() => management.frame({ type: "result", operation: "create", id: second2.request, disposition: "accepted" }));
  snapshot([row(management, "ready"), { task: second, request: second2.request, phase: "ready" }]);
  expect(document.body).toBeTruthy();
  expect(composerOf(first)).toHaveValue("one");
}, 20_000);

it("a late receipt with the exact prompt id still clears the held copy and the notice", async () => {
  const { management, snapshot, task } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "ready")]);
  open(task(first));
  await settled();
  expect(document.querySelector("[data-not-sent]")).not.toBeNull();
  const id = (JSON.parse(prompts(task(first))[0]!) as { id: number }).id;
  act(() => task(first).frame({ type: "managed_prompt_queued", id }));
  await tick();
  expect(document.querySelector("[data-not-sent]")).toBeNull();
  expect(composerOf(first)).toHaveValue("");
  // Released: removing the task now restores nothing to Home.
  snapshot([]);
  await tick();
  expect(message()).toHaveValue("");
}, 20_000);

it("a receipt with another id, or a started turn, does not release the copy (no matching by text or by running)", async () => {
  const { management, snapshot, task } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "ready")]);
  open(task(first));
  await tick();
  const id = (JSON.parse(prompts(task(first))[0]!) as { id: number }).id;
  act(() => task(first).frame({ type: "managed_prompt_queued", id: id + 1 }));
  act(() => task(first).frame({ type: "turn_started" }));
  await tick();
  snapshot([]);
  await tick();
  expect(message()).toHaveValue("one");
});
