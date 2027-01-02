// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
// A held first message being edited when chela stops: the "not sent" card has the words as last typed, and nothing unsaved is sent.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";
import { plusButton } from "../test/header";

const first = "0000000000000001";
const WHERE = { type: "safety", changeable: true, level: { sandbox: "read-only", ask: false }, pending: null, changing: null, failed: null, on_command: false, command_left: false, ask_before: null, heard: null };
beforeEach(async () => { vi.useFakeTimers({ shouldAdvanceTime: true }); await i18n.changeLanguage("en"); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

async function held() {
  const sockets = new Map<string, FixtureSocket>();
  const opened: FixtureSocket[] = [];
  const open = (url: string) => { const s = new FixtureSocket(); sockets.set(url, s); opened.push(s); return s as unknown as WebSocket; };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  const snapshot = (tasks: object[]) => act(() => management.frame({ type: "snapshot", tasks, sandbox_choice: true, recent_folders: ["~/shop"] }));
  snapshot([]);
  const user = userEvent.setup();
  await user.type(screen.getByRole("textbox", { name: "Message to chela" }), "Book the hotel{Enter}");
  const request = (JSON.parse(management.sent.find((l) => l.includes('"create"'))!) as { request: string }).request;
  act(() => management.frame({ type: "result", operation: "create", id: request, disposition: "accepted" }));
  const row = { task: first, request, phase: "ready" };
  snapshot([row]);
  const url = `ws://127.0.0.1:44125/task/${first}/ws`;
  const socket = sockets.get(url)!;
  // Held: its events were lost before it could be written.
  act(() => { socket.onopen?.(); socket.frame({ type: "error", code: "events_lost" }); });
  act(() => socket.frame({ type: "task_info", folder: "~/shop", sandbox: null, model: "gpt-6.2-sol", provider: "chatgpt", skills: null, connectors: null, confined: true }));
  const queue = await screen.findByRole("region", { name: /^Paused \(1\)/ });
  const prompts = () => opened.flatMap((s) => s.sent.filter((l) => l.includes("managed_prompt")));
  return { user, snapshot, row, socket, url, sockets, queue, prompts };
}
type Held = Awaited<ReturnType<typeof held>>;

async function type(ctx: Held, words: string, number = 1) {
  await ctx.user.click(within(ctx.queue).getByRole("button", { name: `Edit waiting message ${number}` }));
  const field = within(ctx.queue).getByRole("textbox", { name: `Waiting message ${number}` });
  await ctx.user.clear(field);
  if (words) await ctx.user.type(field, words);
  return field;
}

const routes = {
  "chela stops": async (ctx: Held) => { act(() => ctx.socket.frame({ type: "agent_stopped", reason: "x" })); },
  "the connection ends for good": async (ctx: Held) => { act(() => ctx.socket.onclose?.({ code: 4001 })); },
  "the connection fails": async (ctx: Held) => {
    for (let i = 0; i < 20; i++) {
      act(() => ctx.sockets.get(ctx.url)!.onclose?.({ code: 1006 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    }
  },
  "the task fails": async (ctx: Held) => { ctx.snapshot([{ ...ctx.row, phase: "failed" }]); },
  "the task leaves the list": async (ctx: Held) => { ctx.snapshot([]); },
};

const cardText = () => document.querySelector("[data-not-sent] [data-held-text]")?.textContent;
const onHome = async (ctx: Held) => { await ctx.user.click(plusButton()); };

it.each(Object.keys(routes) as (keyof typeof routes)[])("keeps the typed words on the card when %s", async (route) => {
  const ctx = await held();
  await type(ctx, "Book a train");
  await routes[route](ctx);
  // A task that left the list takes its view with it: the card is Home's.
  if (route !== "the task leaves the list") expect(cardText()).toBe("Book a train");
  // A listed task shows its card in its own view; a task that left the list has it on Home.
  else await onHome(ctx);
  expect(cardText()).toBe("Book a train");
  await ctx.user.click(screen.getByRole("button", { name: en["notsent.put"] }));
  expect(screen.getByRole("textbox", { name: "Message to chela" })).toHaveValue("Book a train");
  expect(ctx.prompts()).toEqual([]);
});

it("keeps the typed words when the task fails while Home is shown", async () => {
  const ctx = await held();
  await type(ctx, "Book a train");
  await onHome(ctx);
  await routes["the task fails"](ctx);
  expect(cardText()).toBe("Book a train");
});

it.each(["the connection ends for good", "the task leaves the list"] as const)("shows the old words after Cancel, then %s", async (route) => {
  const ctx = await held();
  await type(ctx, "Book a train");
  await ctx.user.click(within(ctx.queue).getByRole("button", { name: en["queue.cancel"] }));
  await routes[route](ctx);
  expect(cardText()).toBe("Book the hotel");
});

it("shows the old words after Esc", async () => {
  const ctx = await held();
  await type(ctx, "Book a train");
  await ctx.user.keyboard("{Escape}");
  await routes["the task fails"](ctx);
  expect(cardText()).toBe("Book the hotel");
});

it("shows the saved words after Save, and the newer ones once they are typed over", async () => {
  const ctx = await held();
  await type(ctx, "Book a train");
  await ctx.user.click(within(ctx.queue).getByRole("button", { name: en["queue.save"] }));
  await type(ctx, "Book a boat");
  await routes["the task fails"](ctx);
  expect(cardText()).toBe("Book a boat");
});

it("shows the saved words after Save", async () => {
  const ctx = await held();
  await type(ctx, "Book a train");
  await ctx.user.click(within(ctx.queue).getByRole("button", { name: en["queue.save"] }));
  await routes["chela stops"](ctx);
  expect(cardText()).toBe("Book a train");
});

it.each(["", "   "])("keeps the saved words when the draft is \"%s\"", async (words) => {
  const ctx = await held();
  await type(ctx, words);
  await routes["the task fails"](ctx);
  expect(cardText()).toBe("Book the hotel");
});

it("keeps a draft that is too long to send on the card", async () => {
  const ctx = await held();
  const field = await type(ctx, "x");
  const long = "y".repeat(70_000);
  fireEvent.change(field, { target: { value: long } });
  await routes["the task fails"](ctx);
  expect(cardText()).toBe(long);
  expect(ctx.prompts()).toEqual([]);
});

// Not a first message: the row and its open editor stay in the stopped task, so there is nothing to hand to a card.
it.each(["chela stops", "the connection ends for good", "the task fails"] as const)("leaves another waiting row's typed words in its editor when %s", async (route) => {
  const ctx = await held();
  // The first message goes, and a reply runs: what is typed now waits behind it.
  await ctx.user.click(within(ctx.queue).getByRole("button", { name: en["queue.resume"] }));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const { id } = JSON.parse(ctx.prompts()[0]!) as { id: number };
  act(() => ctx.socket.frame({ type: "managed_prompt_queued", id }));
  act(() => ctx.socket.frame({ type: "turn_started" }));
  await ctx.user.type(document.getElementById(`composer-${first}`)!, "second{Enter}");
  const queue = await screen.findByRole("region", { name: /\(1\)/ });
  const field = await type({ ...ctx, queue }, "second, changed");
  await routes[route](ctx);
  expect(field).toBeInTheDocument();
  expect(field).toHaveValue("second, changed");
  expect(cardText()).toBeUndefined();
  expect(ctx.prompts()).toHaveLength(1);
});

/** The held first message, written, receipted and then refused as over its limit: back in the line, never taken by chela. */
async function givenBack() {
  const ctx = await held();
  await ctx.user.click(within(ctx.queue).getByRole("button", { name: en["queue.resume"] }));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const { id } = JSON.parse(ctx.prompts()[0]!) as { id: number };
  // The receipt and the refusal arrive before the page draws again, so the held copy is not let go in between.
  act(() => {
    ctx.socket.frame({ type: "managed_prompt_queued", id });
    ctx.socket.frame({ type: "managed_prompt_state", id, state: "over_limit" });
  });
  return { ...ctx, queue: await screen.findByRole("region", { name: /^Paused \(1\)/ }) };
}
const card = () => document.querySelector("[data-not-sent]");

it.each(["the task fails", "the task leaves the list"] as const)("calls a given-back first message not sent when %s", async (route) => {
  const ctx = await givenBack();
  await routes[route](ctx);
  if (route === "the task leaves the list") await onHome(ctx);
  expect(card()).toHaveTextContent(en["notsent.title"]);
  expect(card()).not.toHaveTextContent(en["notsent.maybe_title"]);
  expect(cardText()).toBe("Book the hotel");
});

it.each(["typed", "saved"] as const)("shows the words last %s of a given-back first message as not sent", async (how) => {
  const ctx = await givenBack();
  await type(ctx, "Book a train");
  if (how === "saved") await ctx.user.click(within(ctx.queue).getByRole("button", { name: en["queue.save"] }));
  await routes["the task fails"](ctx);
  expect(card()).toHaveTextContent(en["notsent.title"]);
  expect(cardText()).toBe("Book a train");
});

it("says chela may not have received it once a given-back message is sent again", async () => {
  const ctx = await givenBack();
  await type(ctx, "Book a train");
  await ctx.user.click(within(ctx.queue).getByRole("button", { name: en["queue.save"] }));
  // chela says where it stands: the message goes again by itself.
  await act(async () => { ctx.socket.frame(WHERE); await vi.advanceTimersByTimeAsync(0); });
  expect(ctx.prompts()).toHaveLength(2);
  await routes["the task fails"](ctx);
  expect(card()).toHaveTextContent(en["notsent.maybe_title"]);
  expect(cardText()).toBe("Book a train");
});
