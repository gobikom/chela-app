// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";
import { plusButton } from "../test/header";

const first = "0000000000000001";
const GPT = { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" };
let online = true;
function setOnline(value: boolean) {
  online = value;
  act(() => { window.dispatchEvent(new Event(value ? "online" : "offline")); });
}
function managed() {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({ type: "snapshot", tasks: [{ task: first, request: null, phase: "ready" }], models: [GPT], default_model: GPT.id, sandbox_choice: true, recent_folders: ["~/shop"] }));
  const task = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => task.onopen?.());
  return { management, task };
}
const banner = () => document.querySelector("[data-offline-banner]");
const chip = () => document.querySelector("[data-offline-chip]");
const composer = () => screen.getByRole("textbox", { name: "Message to chela" });
const prompts = (task: FixtureSocket) => task.sent.map((l) => JSON.parse(l) as { type: string }).filter((f) => f.type === "prompt" || f.type === "managed_prompt");

beforeEach(async () => {
  online = true;
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  await i18n.changeLanguage("en");
});
afterEach(() => vi.restoreAllMocks());

it("online: no banner, no chip, and nothing says offline or unreachable", () => {
  managed();
  expect(banner()).toBeNull();
  expect(chip()).toBeNull();
  expect(document.body).not.toHaveTextContent(/offline|can't reach/i);
});

it("one offline event shows the banner and the header chip; one online event clears both", () => {
  managed();
  setOnline(false);
  expect(banner()).toHaveTextContent(en["offline.banner"]);
  expect(chip()).toHaveTextContent("Offline");
  // The region the banner appears in was already on the page, so the change is announced.
  expect(banner()!.closest("[aria-live=polite]") ?? banner()).toHaveAttribute("aria-live", "polite");
  setOnline(true);
  expect(banner()).toBeNull();
  expect(chip()).toBeNull();
  expect(document.querySelector("main [aria-live=polite]")).toBeEmptyDOMElement();
});

it("starts offline when the browser says so", () => {
  online = false;
  managed();
  expect(banner()).toBeInTheDocument();
  expect(chip()).toBeInTheDocument();
});

it("the banner and chip are in Thai too", async () => {
  await i18n.changeLanguage("th");
  managed();
  setOnline(false);
  expect(banner()).toHaveTextContent(th["offline.banner"]);
  expect(chip()).toHaveTextContent("ออฟไลน์");
});

it("the banner promises nothing it cannot do: no reconnect, no retry, no safe-files claim, no button", () => {
  managed();
  setOnline(false);
  expect(banner()!.textContent).not.toMatch(/reconnect|try again|safe|on its own/i);
  expect(banner()!.querySelector("button")).toBeNull();
});

it("Home: Send is aria-disabled with the offline reason and sends nothing; it works again online", async () => {
  const { management } = managed();
  const u = userEvent.setup();
  await u.click(plusButton());
  await u.type(composer(), "hello");
  const send = () => document.querySelector<HTMLButtonElement>('[data-task-action="send"]')!;
  expect(send()).not.toHaveAttribute("aria-disabled");
  setOnline(false);
  expect(send()).toHaveAttribute("aria-disabled", "true");
  expect(send()).toHaveAccessibleDescription(en["offline.send_reason"]);
  await u.click(send());
  await u.type(composer(), "{Enter}");
  expect(management.sent.filter((l) => l.includes('"create"'))).toHaveLength(0);
  setOnline(true);
  expect(send()).not.toHaveAttribute("aria-disabled");
});

it("a task: Send is focusable and aria-disabled with the reason; Enter keeps the draft and sends nothing; online sends", async () => {
  const { task } = managed();
  const u = userEvent.setup();
  setOnline(false);
  await u.type(composer(), "keep me");
  const send = screen.getByRole("button", { name: "Send" });
  expect(send).toHaveAttribute("aria-disabled", "true");
  expect(send).not.toBeDisabled();
  expect(send).toHaveAccessibleDescription(en["offline.send_reason"]);
  await u.click(send);
  await u.type(composer(), "{Enter}");
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  expect(prompts(task)).toHaveLength(0);
  expect(composer()).toHaveValue("keep me");
  setOnline(true);
  expect(screen.getByRole("button", { name: "Send" })).not.toHaveAttribute("aria-disabled");
  await u.type(composer(), "{Enter}");
  expect(prompts(task)).toHaveLength(1);
});

it("Stop still works while offline (a running reply can always be interrupted)", async () => {
  const { task } = managed();
  act(() => task.frame({ type: "turn_started" }));
  setOnline(false);
  const stop = screen.getByRole("button", { name: "Stop" });
  expect(stop).not.toHaveAttribute("aria-disabled");
  await userEvent.setup().click(stop);
  expect(task.sent.some((l) => l.includes("interrupt"))).toBe(true);
});

it("Enter while offline keeps the exact draft, whitespace and line breaks included", async () => {
  const { task } = managed();
  const u = userEvent.setup();
  setOnline(false);
  await u.type(composer(), "  keep me  {Shift>}{Enter}{/Shift}last ");
  await u.keyboard("{Enter}");
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  expect(prompts(task)).toHaveLength(0);
  expect((composer() as HTMLTextAreaElement).value).toBe("  keep me  \nlast ");
});

it("Home's first message waits while offline and goes out once the network is back", async () => {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  const base = { models: [GPT], default_model: GPT.id, sandbox_choice: true, recent_folders: ["~/shop"] };
  act(() => management.frame({ type: "snapshot", tasks: [], ...base }));
  const u = userEvent.setup();
  await u.click(plusButton());
  await u.type(composer(), "Tidy this{Enter}");
  const create = management.sent.map((l) => JSON.parse(l) as { type: string; request: string }).find((c) => c.type === "create")!;
  act(() => management.frame({ type: "result", operation: "create", id: create.request, disposition: "accepted" }));
  setOnline(false);
  act(() => management.frame({ type: "snapshot", tasks: [{ task: first, request: create.request, phase: "ready" }], ...base }));
  const task = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => task.onopen?.());
  expect(prompts(task)).toHaveLength(0);
  setOnline(true);
  expect(prompts(task)).toHaveLength(1);
});
