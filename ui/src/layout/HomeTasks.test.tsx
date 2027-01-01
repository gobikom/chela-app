// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { plusButton } from "../test/header";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { unsafeName } from "./drawable";

const first = "0000000000000001";
const second = "0000000000000002";
const initial = { task: first, request: null, phase: "ready" };
const other = { task: second, request: "001122aabbccddee", phase: "ready" };
const CLAUDE = { id: "agent/claude-sonnet-5", provider: "claude_code" };
const WITH_MODEL = { models: [CLAUDE], default_model: CLAUDE.id };
const info = (folder: string) => ({ type: "task_info", folder, sandbox: "workspace-write", model: CLAUDE.id, provider: "claude_code" });
const user = () => userEvent.setup();

function managed(extra: object = WITH_MODEL, tasks: object[] = [initial], folders: Record<string, string> = {}) {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({ type: "snapshot", tasks, sandbox_choice: true, recent_folders: ["~/Downloads"], ...extra }));
  const task = (id: string) => sockets.get(`ws://127.0.0.1:44125/task/${id}/ws`)!;
  for (const [id, folder] of Object.entries(folders)) act(() => task(id).frame(info(folder)));
  return { management, task };
}
const list = () => document.querySelector<HTMLElement>("[data-home-tasks]")!;
const rows = () => Array.from(list().querySelectorAll<HTMLButtonElement>("[data-open-task]"));
const search = () => screen.getByRole("textbox", { name: "Search open tasks" });

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(() => { document.documentElement.lang = "en"; });

it("lists only the open tasks: icon, Task N · folder, the state in words, an Open chip; no history", async () => {
  const { task } = managed(WITH_MODEL, [initial, other], { [first]: "~/Documents/shop", [second]: "~/Downloads" });
  act(() => task(first).frame({ type: "turn_started" }));
  await user().click(plusButton());
  expect(within(list()).getByRole("heading", { level: 2, name: "Open tasks" })).toBeVisible();
  expect(rows()).toHaveLength(2);
  expect(rows()[0]).toHaveTextContent("Task 1 · shop");
  expect(rows()[0]).toHaveTextContent("Working");
  expect(rows()[0]).toHaveTextContent("Open");
  expect(rows()[1]).toHaveTextContent("Task 2 · Downloads");
  expect(rows()[1]).toHaveTextContent("Ready");
  expect(rows()[0]!.querySelector("[data-state]")).toHaveAttribute("data-state", "run");
  // The muted line says history is not here yet, and nothing offers past tasks, a transcript or Continue.
  expect(document.querySelector("[data-home-closed] [data-home-history-soon]")).toHaveTextContent(en["home.history.soon"].replace("{{max}}", "50"));
  expect(list().textContent).not.toMatch(/Continue|Follow-up|transcript/i);
});

async function pinFirstTask() {
  managed(WITH_MODEL, [initial, other]);
  const u = user();
  await u.click(plusButton());
  const firstRow = rows()[0]!.closest("li")!;
  await u.click(within(firstRow).getByRole("button", { name: /^More actions/ }));
  await u.click(screen.getByRole("menuitem", { name: "Pin to top" }));
  return u;
}

it("renders a muted SVG pin and keeps the screen-reader label", async () => {
  await pinFirstTask();
  const pinned = within(list()).getByRole("button", { name: /^Pinned\s*Task 1/ });
  const label = within(pinned).getByText(en["tasks.pinned"]);
  expect(label).toHaveClass("sr-only");
  const icon = label.parentElement!.querySelector("svg");
  expect(icon).toHaveAttribute("stroke", "currentColor");
  expect(label.parentElement).toHaveClass("text-muted");
  expect(icon).toHaveAttribute("width", "14");
  expect(icon).toHaveAttribute("aria-hidden", "true");
  expect(pinned).not.toHaveTextContent("📌");
});

it("reserves the same leading slot on every row only while a pinned row matches the search", async () => {
  const u = await pinFirstTask();
  const slot = (row: HTMLButtonElement) => row.querySelector("[data-state]")!.previousElementSibling;
  const pinnedSlot = slot(rows()[0]!);
  const unpinnedSlot = slot(rows()[1]!);
  expect(pinnedSlot).toHaveClass("w-[14px]", "shrink-0");
  expect(unpinnedSlot).toHaveClass("w-[14px]", "shrink-0");
  expect(unpinnedSlot).toBeEmptyDOMElement();

  await u.type(search(), "Task 2");
  expect(rows()).toHaveLength(1);
  expect(slot(rows()[0]!)).toBeNull();

  await u.clear(search());
  const firstRow = rows()[0]!.closest("li")!;
  await u.click(within(firstRow).getByRole("button", { name: /^More actions/ }));
  await u.click(screen.getByRole("menuitem", { name: "Unpin" }));
  expect(rows().map(slot)).toEqual([null, null]);
});

it("uses a stroke icon for the blocked status instead of an emoji-capable glyph", async () => {
  managed(WITH_MODEL, [{ ...initial, phase: "stopped" }]);
  await user().click(plusButton());
  const status = rows()[0]!.querySelector("[data-state='blocked']")!;
  expect(status.querySelector("svg")).toHaveAttribute("stroke", "currentColor");
  expect(status).not.toHaveTextContent("⚠");
});

it("a row opens its task tab, by click and by keyboard", async () => {
  managed(WITH_MODEL, [initial, other], { [first]: "~/Documents/shop", [second]: "~/Downloads" });
  const u = user();
  await u.click(plusButton());
  await u.click(rows()[1]!);
  expect(screen.getByRole("tab", { name: /^Task 2/ })).toHaveAttribute("aria-selected", "true");
  expect(document.querySelector("[data-home-tasks]")).toBeNull();
  await u.click(plusButton());
  rows()[0]!.focus();
  await u.keyboard("{Enter}");
  expect(screen.getByRole("tab", { name: /^Task 1/ })).toHaveAttribute("aria-selected", "true");
});

it("the search filters open tasks by folder and by state, says how many, and says when none match", async () => {
  const { task } = managed(WITH_MODEL, [initial, other], { [first]: "~/Documents/shop", [second]: "~/Downloads" });
  act(() => task(first).frame({ type: "turn_started" }));
  const u = user();
  await u.click(plusButton());
  await u.type(search(), "down");
  expect(rows()).toHaveLength(1);
  expect(rows()[0]).toHaveTextContent("Task 2 · Downloads");
  expect(within(list()).getByRole("status")).toHaveTextContent("1 open task shown");
  await u.clear(search());
  await u.type(search(), "WORKING");
  expect(rows()).toHaveLength(1);
  expect(rows()[0]).toHaveTextContent("Task 1 · shop");
  await u.clear(search());
  await u.type(search(), "zzz");
  expect(rows()).toHaveLength(0);
  expect(list().querySelector("[data-home-tasks-none]")).toHaveTextContent(en["home.tasks.none_match"]);
  expect(document.querySelector("[data-home-closed] [data-home-history-soon]")).not.toBeNull();
  await u.clear(search());
  expect(rows()).toHaveLength(2);
});

it("with no open task there is an empty line, no search field and still the history line", () => {
  managed(WITH_MODEL, []);
  expect(list().querySelector("[data-home-tasks-empty]")).toHaveTextContent(en["home.tasks.empty"]);
  expect(screen.queryByRole("textbox", { name: "Search open tasks" })).toBeNull();
  expect(document.querySelector("[data-home-closed] [data-home-history-soon]")).not.toBeNull();
});

it("a folder name that could spoof is never drawn; a long one is cut, with its full text in the title", async () => {
  const long = "~/" + "a-very-long-folder-name-".repeat(8) + "end";
  managed(WITH_MODEL, [initial, other], { [first]: "~/shop ", [second]: long });
  await user().click(plusButton());
  expect(rows()[0]).toHaveTextContent(/^•?Task 1Ready/);
  expect(rows()[0]!.querySelector("[title]")).toHaveAttribute("title", "Task 1");
  const cell = rows()[1]!.querySelector<HTMLElement>("[title]")!;
  expect(cell).toHaveAttribute("title", "Task 2 · " + long.slice(2));
  expect(cell.className).toContain("whitespace-pre");
  const name = cell.querySelector("bdi")!;
  expect(name).toHaveAttribute("dir", "ltr");
  expect(name.className).toContain("text-ellipsis");
  expect(name.className).toContain("overflow-hidden");
});

it("unsafeName: allows Thai, inner spaces and emoji; refuses invisible, bidi, padded and empty names", () => {
  for (const ok of ["shop", "งานบัญชี", "my files", "ภาษีปี 2569", "📁 photos"]) expect(unsafeName(ok), ok).toBe(false);
  for (const bad of ["", " a", "a ", "a​b", "a‮b", "a⠀b", "aㅤb", "a\nb", "a b", "️"]) expect(unsafeName(bad), JSON.stringify(bad)).toBe(true);
});

it("raw task text never reaches the list: only fixed words and the folder's name", async () => {
  const { task } = managed(WITH_MODEL, [initial], { [first]: "~/shop" });
  act(() => task(first).frame({ type: "turn_started" }));
  act(() => task(first).frame({ type: "text", text: "SECRET-MARKER-RAW" }));
  await user().click(plusButton());
  // The task stays mounted off-screen; the list, not the hidden conversation, is the boundary.
  expect(list()).toBeVisible();
  expect(list().textContent).not.toContain("SECRET-MARKER-RAW");
});

it("the no-service note claims only what is known, and carries the sign-in help inline (no button to nowhere)", async () => {
  managed({}, []);
  const note = document.querySelector<HTMLElement>("[data-home-noservice]")!;
  expect(note).toHaveTextContent(en["home.noservice.text"]);
  expect(note.textContent).not.toMatch(/not set up|can't start|Verified|Connected/);
  expect(note).toHaveTextContent(en["ai.signin.device_steps"]);
  expect(note).toHaveTextContent("API keys are set up in chela itself, outside this app.");
  expect(within(note).getByText("chela login codex")).toBeVisible();
  expect(within(note).getByText("chela login grok")).toBeVisible();
  expect(within(note).getAllByRole("button")).toHaveLength(2);
  expect(within(note).queryByRole("button", { name: /set up/i })).toBeNull();
});

it("renames with IME-safe Enter, renders literal text, searches by name and resets to the folder", async () => {
  managed(WITH_MODEL, [initial], { [first]: "~/shop" });
  const u = user();
  await u.click(plusButton());
  const rename = async () => {
    await u.click(within(list()).getByRole("button", { name: /^More actions/ }));
    await u.click(screen.getByRole("menuitem", { name: "Rename…" }));
    return screen.getByRole("textbox", { name: "Name" });
  };
  const input = await rename();
  expect(input).toHaveFocus();
  expect(input).toHaveAttribute("maxlength", "200");
  const name = "<img src=x onerror=alert(1)>";
  fireEvent.change(input, { target: { value: name } });
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
  expect(input).toBeVisible();
  expect(rows()[0]).toHaveTextContent("Task 1 · shop");
  fireEvent.change(input, { target: { value: "ก่".repeat(61) } });
  await u.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByRole("alert")).toHaveTextContent(en["tasks.rename.too_long"]);
  fireEvent.change(input, { target: { value: name } });
  await u.keyboard("{Enter}");
  expect(rows()[0]?.querySelector("bdi")).toHaveTextContent(name);
  expect(rows()[0]?.querySelector("bdi")).toHaveAttribute("dir", "auto");
  expect(list().querySelector("img")).toBeNull();
  await u.type(search(), "onerror");
  expect(rows()).toHaveLength(1);
  await u.clear(search());
  await rename();
  await u.click(screen.getByRole("button", { name: "Use automatic name" }));
  expect(rows()[0]).toHaveTextContent("Task 1 · shop");
});

it("keeps keyboard focus in Rename and returns it without closing the task", async () => {
  managed(WITH_MODEL, [initial], { [first]: "~/shop" });
  const u = user();
  await u.click(plusButton());
  const more = within(list()).getByRole("button", { name: /^More actions/ });
  const rename = async () => {
    await u.click(more);
    await u.click(screen.getByRole("menuitem", { name: "Rename…" }));
    return screen.getByRole("dialog");
  };
  const dialog = await rename();
  const input = within(dialog).getByRole("textbox", { name: "Name" });
  expect(input).toHaveFocus();
  await u.tab({ shift: true });
  expect(within(dialog).getByRole("button", { name: "Use automatic name" })).toHaveFocus();
  await u.tab();
  expect(input).toHaveFocus();
  fireEvent.keyDown(input, { key: "Escape", isComposing: true });
  fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
  expect(dialog).toBeVisible();
  await u.keyboard("{Escape}");
  expect(dialog).not.toBeInTheDocument();
  expect(more).toHaveFocus();
  expect(rows()).toHaveLength(1);

  const reopened = await rename();
  await u.click(screen.getByRole("heading", { level: 1, name: en["home.title"] }));
  expect(reopened).not.toBeInTheDocument();
  await waitFor(() => expect(more).toHaveFocus());
});

it("the Copy buttons copy the two constant commands", async () => {
  managed({}, []);
  const u = user();
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const note = document.querySelector<HTMLElement>("[data-home-noservice]")!;
  const [codex, grok] = within(note).getAllByRole("button", { name: "Copy" });
  await u.click(codex!);
  await u.click(grok!);
  expect(writeText.mock.calls).toEqual([["chela login codex"], ["chela login grok"]]);
});

it("no note while the bridge is not connected (nothing is known yet), and it appears once it is", () => {
  const { management } = managed({}, []);
  expect(document.querySelector("[data-home-noservice]")).not.toBeNull();
  act(() => management.onclose?.());
  expect(document.querySelector("[data-home-noservice]")).toBeNull();
});

it.each([["en", "2 open tasks shown"], ["th", "แสดงงานที่เปิดอยู่ 2 งาน"]])("clearing the search announces the restored count (%s)", async (lang, text) => {
  await i18n.changeLanguage(lang);
  managed(WITH_MODEL, [initial, other], { [first]: "~/Documents/shop", [second]: "~/Downloads" });
  const u = user();
  await u.click(plusButton());
  const box = screen.getByRole("textbox", { name: i18n.t("home.tasks.search") });
  const status = within(list()).getByRole("status");
  expect(status).toHaveTextContent("");
  await u.type(box, "down");
  expect(status).toHaveTextContent(lang === "en" ? "1 open task shown" : "แสดงงานที่เปิดอยู่ 1 งาน");
  await u.clear(box);
  expect(status).toHaveTextContent(text);
});

it("no no-service note when the bridge offers a model", () => {
  managed(WITH_MODEL, []);
  expect(document.querySelector("[data-home-noservice]")).toBeNull();
});

it("Thai: every new string is drawn in Thai and the English never leaks", async () => {
  await i18n.changeLanguage("th");
  const { task } = managed({}, [initial], { [first]: "~/shop" });
  act(() => task(first).frame({ type: "turn_started" }));
  await user().click(plusButton());
  expect(within(list()).getByRole("heading", { level: 2, name: th["home.tasks.title"] })).toBeVisible();
  expect(rows()[0]).toHaveTextContent("งาน 1 · shop");
  expect(rows()[0]).toHaveTextContent(th["tabs.state.run"]);
  expect(rows()[0]).toHaveTextContent(th["home.tasks.open"]);
  expect(screen.getByRole("textbox", { name: th["home.tasks.search"] })).toBeVisible();
  expect(document.querySelector("[data-home-closed] [data-home-history-soon]")).toHaveTextContent(th["home.history.soon"].replace("{{max}}", "50"));
  expect(document.querySelector("[data-home-noservice]")).toHaveTextContent(th["home.noservice.text"]);
  expect(document.querySelector("[data-home-noservice]")).toHaveTextContent("คีย์ API");
  expect(document.querySelector("[data-home-noservice]")!.textContent).not.toContain("API key");
  expect(list().textContent).not.toContain("Open tasks");
});
