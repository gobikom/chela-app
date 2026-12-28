// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
// The message Home sends with a create is held until the new task can take it, and is never lost.
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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

const second = "0000000000000002";
const prompts = (s?: FixtureSocket) => (s?.sent ?? []).filter((l) => l.includes("managed_prompt"));
const open = (s?: FixtureSocket) => act(() => s?.onopen?.());
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const RECEIPT_MS = 3_000;
const settled = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(RECEIPT_MS + 100); }); await tick(); };
const composerOf = (id: string) => document.getElementById(`composer-${id}`) as HTMLTextAreaElement;
const cards = () => [...document.querySelectorAll("[data-not-sent]")];
const promptId = (s: FixtureSocket) => (JSON.parse(prompts(s)[0]!) as { id: number }).id;
const putButton = () => screen.getByRole("button", { name: en["notsent.put"] });

beforeEach(async () => { vi.useFakeTimers({ shouldAdvanceTime: true }); await i18n.changeLanguage("en"); });
afterEach(() => { vi.useRealTimers(); });

it.each(["failed", "failed_unconfirmed", "closing"])("a task that goes to %s before the receipt shows a notice card; Home's draft and the composer are untouched", async (phase) => {
  const { management, snapshot, task } = setup();
  await sendFromHome("Tidy this folder");
  accept(management);
  snapshot([row(management, "ready")]);
  open(task(first));
  await tick();
  snapshot([row(management, phase)]);
  await tick();
  expect(cards()).toHaveLength(1);
  // It was written but never receipted: never claimed as "not sent".
  expect(cards()[0]).toHaveAttribute("data-not-sent", "maybe");
  expect(screen.getByRole("heading", { level: 2, name: en["notsent.maybe_title"] })).toContainElement(screen.getByRole("alert", { name: "" }));
  expect(cards()[0]).toHaveTextContent(en["notsent.maybe_body"]);
  expect(cards()[0]).not.toHaveTextContent(en["notsent.title"]);
  expect(cards()[0]!.querySelector("[data-held-text]")).toHaveTextContent("Tidy this folder");
  expect(screen.getByRole("button", { name: en["notsent.put"] })).toHaveAccessibleDescription(expect.stringContaining(en["notsent.maybe_caution"]));
  expect(composerOf(first)).toHaveValue("");
  await user().click(plusButton());
  expect(message()).toHaveValue("");
});

it("an unconfirmed or stopped task is not a definite failure: nothing is shown, the copy stays held", async () => {
  const { management, snapshot, task } = setup();
  await sendFromHome();
  accept(management);
  snapshot([row(management, "ready")]);
  open(task(first));
  await tick();
  snapshot([row(management, "unconfirmed")]);
  await tick();
  expect(cards()).toHaveLength(0);
});

it("after the write, a missing receipt (timeout) says nothing and puts nothing back anywhere", async () => {
  const { management, snapshot, task } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "ready")]);
  open(task(first));
  await settled();
  expect(cards()).toHaveLength(0);
  expect(composerOf(first)).toHaveValue("");
  expect(prompts(task(first))).toHaveLength(1); // nothing auto-resends
}, 20_000);

it("a late exact-id receipt (after the timeout) releases the copy: a later failure shows no card", async () => {
  const { management, snapshot, task } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "ready")]);
  open(task(first));
  await settled();
  act(() => task(first).frame({ type: "managed_prompt_queued", id: promptId(task(first)) }));
  await tick();
  snapshot([row(management, "failed")]);
  await tick();
  expect(cards()).toHaveLength(0);
}, 20_000);

it("a receipt with another id, or a started turn, does not release the copy", async () => {
  const { management, snapshot, task } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "ready")]);
  open(task(first));
  await tick();
  const id = promptId(task(first));
  act(() => task(first).frame({ type: "managed_prompt_queued", id: id + 1 }));
  act(() => task(first).frame({ type: "turn_started" }));
  await tick();
  snapshot([row(management, "failed")]);
  await tick();
  expect(cards()).toHaveLength(1);
});

it("a task that vanishes puts its notice on Home, owned by that task; a later create (B) is unaffected", async () => {
  const { management, snapshot, task } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "ready")]);
  open(task(first));
  await settled(); // A is unreceipted but no longer blocks Send
  const u = user();
  await u.click(plusButton());
  await u.type(message(), "two{Enter}");
  const creates = management.sent.filter((l) => l.includes('"create"'));
  expect(creates).toHaveLength(2);
  const b = (JSON.parse(creates[1]!) as { request: string }).request;
  act(() => management.frame({ type: "result", operation: "create", id: b, disposition: "accepted" }));
  snapshot([{ task: second, request: b, phase: "ready" }]); // A vanished
  open(task(second));
  await tick();
  await u.click(plusButton());
  expect(cards()).toHaveLength(1);
  expect(cards()[0]!.querySelector("[data-held-text]")).toHaveTextContent("one");
  expect(prompts(task(second))).toHaveLength(1);
  expect(JSON.parse(prompts(task(second))[0]!)).toMatchObject({ text: "two" });
  expect(message()).toHaveValue("");
  expect(composerOf(second)).toHaveValue("");
}, 20_000);

it("Put in message box (task view): fills Home's box only when it is empty, never replaces a draft, then the card goes", async () => {
  const { management, snapshot, task } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "ready")]);
  open(task(first));
  await tick();
  snapshot([row(management, "failed")]);
  await tick();
  const u = user();
  // Home's box has newer text: disabled, with the reason.
  await u.click(plusButton());
  await u.type(message(), "typing");
  await u.click(screen.getByRole("tab", { name: /^Task 1/ }));
  expect(putButton()).toHaveAttribute("aria-disabled", "true");
  expect(putButton()).toHaveAccessibleDescription(expect.stringContaining(en["notsent.put_reason_new_task"]));
  await u.click(putButton());
  expect(cards()).toHaveLength(1);
  await u.click(plusButton());
  expect(message()).toHaveValue("typing");
  await u.clear(message());
  await u.click(screen.getByRole("tab", { name: /^Task 1/ }));
  await u.click(putButton());
  expect(message()).toHaveValue("one"); // taken to Home, where the box is
  expect(cards()).toHaveLength(0);
});

it("on Home (task gone), Put in message box is disabled while Home has a draft and never replaces it", async () => {
  const { management, snapshot, task } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "ready")]);
  open(task(first));
  await tick();
  snapshot([]);
  await tick();
  const u = user();
  await u.click(plusButton());
  await u.type(message(), "newer");
  expect(putButton()).toHaveAttribute("aria-disabled", "true");
  await u.click(putButton());
  expect(message()).toHaveValue("newer");
  await u.clear(message());
  await u.click(putButton());
  expect(message()).toHaveValue("one");
  expect(cards()).toHaveLength(0);
});

it("the socket lost before the write is a definite failure: a card, no draft touched, nothing sent", async () => {
  const { management, snapshot, task } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "ready")]);
  act(() => task(first).frame({ type: "agent_stopped", reason: "x" }));
  open(task(first));
  await tick();
  expect(prompts(task(first))).toHaveLength(0);
  expect(cards()).toHaveLength(1);
  expect(composerOf(first)).toHaveValue("");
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

it("Home Send is blocked only while a create is in flight, and says why; a held copy never blocks it", async () => {
  const { management, snapshot } = setup();
  const u = await sendFromHome("one");
  expect(send()).toHaveAttribute("aria-disabled", "true");
  expect(send()).toHaveAccessibleDescription(expect.stringMatching(/\S/));
  accept(management);
  snapshot([row(management, "starting")]); // the copy is held and unreceipted
  await u.click(plusButton());
  await u.type(message(), "two");
  expect(send()).not.toHaveAttribute("aria-disabled");
  await u.click(send());
  expect(management.sent.filter((l) => l.includes('"create"'))).toHaveLength(2);
});

it("a task first seen as unconfirmed (never written) releases the copy to a not-sent card and unblocks Send", async () => {
  const { management, snapshot, task } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "unconfirmed")]);
  open(task(first));
  await tick();
  expect(cards()).toHaveLength(1);
  expect(cards()[0]).toHaveAttribute("data-not-sent", "not-sent");
  expect(cards()[0]).toHaveTextContent(en["notsent.title"]);
  expect(cards()[0]).not.toHaveTextContent(en["notsent.maybe_title"]);
  expect(prompts(task(first))).toHaveLength(0);
  const u = user();
  await u.click(plusButton());
  await u.type(message(), "two");
  expect(send()).not.toHaveAttribute("aria-disabled");
});

it("never written and the task is gone: the not-sent card is on Home", async () => {
  const { management, snapshot } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "starting")]);
  snapshot([]);
  await tick();
  await user().click(plusButton());
  expect(cards()).toHaveLength(1);
  expect(cards()[0]).toHaveAttribute("data-not-sent", "not-sent");
});

it("Dismiss (×) removes the card and the held copy; Copy was available before", async () => {
  const { management, snapshot } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([row(management, "failed")]);
  await tick();
  expect(screen.getByRole("button", { name: en["notsent.copy"] })).toBeVisible();
  await user().click(screen.getByRole("button", { name: en["notsent.dismiss_label"] }));
  expect(cards()).toHaveLength(0);
  await user().click(plusButton());
  expect(cards()).toHaveLength(0);
  expect(message()).toHaveValue("");
});

it("the handoff goes to the task that carries this create's request id, not to another new task", async () => {
  const { management, snapshot, task } = setup();
  await sendFromHome("one");
  accept(management);
  snapshot([{ task: first, request: "ffffffffffffffff", phase: "ready" }]);
  open(task(first));
  await tick();
  expect(prompts(task(first))).toHaveLength(0);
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
  expect(prompts(task(first))).toHaveLength(0);
});

it("while a create is in flight, the suggestion cards cannot replace the message and say why", async () => {
  setup();
  await sendFromHome("one");
  const card = document.querySelector<HTMLButtonElement>("[data-suggest=sort]")!;
  expect(card).toHaveAttribute("aria-disabled", "true");
  expect(card).toHaveAccessibleDescription(en["home.sending"]);
  await user().click(card);
  expect(message()).toHaveValue("one");
});
