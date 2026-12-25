// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { ManagedApp } from "../ManagedApp";
import { SHOW_SKILL_NAMES } from "./Skills";

class FixtureSocket {
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: ((event?: { code: number }) => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  send() {}
  close() { this.onclose?.(); }
  frame(value: object) { this.onmessage?.({ data: JSON.stringify(value) }); }
}

const first = "0000000000000001";
const info = (extra: object = {}) => ({
  type: "task_info", folder: "~/shop", sandbox: "workspace-write", model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
  skills: 3, connectors: 2, ...extra,
});

async function open(name: string, taskInfo: object | null = info()) {
  const sockets = new Map<string, FixtureSocket>();
  const opener = (url: string) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; };
  render(<ManagedApp token="fixture" open={opener} />);
  act(() => sockets.get("ws://127.0.0.1:44125/manage")!.frame({
    type: "snapshot", tasks: [{ task: first, request: null, phase: "ready" }],
    models: [{ id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" }], default_model: "chatgpt-codex/gpt-6.2", sandbox_choice: true, recent_folders: ["~/shop"],
  }));
  const task = sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  act(() => task.onopen?.());
  if (taskInfo) act(() => task.frame(taskInfo));
  const u = userEvent.setup();
  // Skills and Connectors are sidebar slots of their own.
  const sidebar = within(screen.getByRole("navigation", { name: i18n.t("rail.label") }));
  if (name === i18n.t("settings.tab.instructions")) {
    // Instructions is a Settings tab, set once and kept out of daily navigation.
    await u.click(sidebar.getByRole("button", { name: i18n.t("rail.settings") }));
    await u.click(screen.getByRole("tab", { name }));
  } else await u.click(sidebar.getByRole("button", { name }));
  return u;
}

/** The open screen only: the task pane stays mounted (hidden) behind it and has its own composer. */
const main = () => screen.queryByRole("tabpanel") ?? screen.getByRole("heading", { level: 1 }).closest<HTMLElement>(".overflow-auto")!;

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

it("skill names are on (owner sign-off)", () => {
  expect(SHOW_SKILL_NAMES).toBe(true);
});

it.each([
  [3, "chela found 3 skills in this task's folder."],
  [1, "chela found 1 skill in this task's folder."],
  [0, "chela didn't find any skills in this task's folder."],
  [null, "chela didn't report its skills for this task."],
])("Skills count %s", async (skills, text) => {
  await open("Skills", info({ skills }));
  expect(screen.getByRole("heading", { level: 1, name: "Skills and agents" })).toBeVisible();
  expect(screen.getByText(text)).toBeInTheDocument();
  expect(screen.queryByText(en["skills.agent_model"])).toBeNull();
  // Names are on, and a task whose chela sent none says so.
  expect(screen.getByText(en["skills.names_unavailable"])).toBeInTheDocument();
  expect(screen.queryByText(en["skills.names_hidden"])).toBeNull();
});

it("Skills with no task info says it was not reported", async () => {
  await open("Skills", null);
  expect(screen.getByText(en["skills.unknown"])).toBeInTheDocument();
});

it("Skills shows the Claude Code line only for claude_code", async () => {
  await open("Skills", info({ provider: "claude_code", model: "agent/claude-sonnet-5" }));
  expect(screen.getByText(en["skills.agent_model"])).toBeInTheDocument();
});

it("Skills on a Claude Code model with a chela that loads skills there (>= 1.64.0): no Claude Code line, and the '/' hint is shown", async () => {
  await open("Skills", info({ provider: "claude_code", model: "agent/claude-sonnet-5", skills_on_claude_code: true }));
  expect(screen.queryByText(en["skills.agent_model"])).toBeNull();
  expect(screen.getByText(en["skills.use"])).toBeInTheDocument();
  expect(screen.getByText(en["skills.use_title"])).toBeInTheDocument();
});

it("Skills: the capability is ignored for anything but a true flag (an odd value keeps the Claude Code hold)", async () => {
  await open("Skills", info({ provider: "claude_code", model: "agent/claude-sonnet-5", skills_on_claude_code: "yes" }));
  expect(screen.getByText(en["skills.agent_model"])).toBeInTheDocument();
  expect(screen.queryByText(en["skills.use"])).toBeNull();
});

it("Skills hides 'Start your message with /' on a Claude Code model and shows it on any other", async () => {
  await open("Skills", info({ provider: "claude_code", model: "agent/claude-sonnet-5" }));
  expect(screen.queryByText(en["skills.use"])).toBeNull();
  expect(screen.queryByText(en["skills.use_title"])).toBeNull();
  cleanup();
  await open("Skills", info({}));
  expect(screen.getByText(en["skills.use"])).toBeInTheDocument();
});

it.each([
  [2, "2 connectors connected for this task."],
  [1, "1 connector connected for this task."],
  [0, "No connectors are connected for this task."],
  [null, "chela didn't report its connectors for this task."],
])("Connectors count %s", async (connectors, text) => {
  await open("Connectors", info({ connectors }));
  expect(screen.getByRole("heading", { level: 1, name: "Connectors" })).toBeVisible();
  expect(screen.getByText(text)).toBeInTheDocument();
});

it.each([
  [2, "此任务已建立 2 个连接。"],
  [1, "此任务已建立 1 个连接。"],
  [0, "此任务未建立任何连接。"],
])("Simplified Chinese counts connectors, not services (%s)", async (connectors, text) => {
  await i18n.changeLanguage("zh-Hans");
  await open("连接", info({ connectors }));
  expect(screen.getByText(text)).toBeVisible();
});

it("plain web Connectors has no rows, no management action and no data hook for one", async () => {
  await open("Connectors", info({ connectors: 2 }));
  for (const label of ["Add connector", "Add…", "Remove", "Check connection"]) expect(screen.queryByRole("button", { name: new RegExp(label) })).toBeNull();
  expect(document.querySelector("[data-connector-row], [data-connector-add-button], [data-connector-list]")).toBeNull();
});

it("Connectors copy writes the exact constant", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  const u = await open("Connectors");
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  await u.click(screen.getByRole("button", { name: "Copy" }));
  expect(writeText).toHaveBeenCalledExactlyOnceWith("chela mcp list");
});

it("Instructions shows the fixed path and no command or Copy", async () => {
  await open("Instructions");
  expect(screen.getByRole("tab", { name: "Instructions" })).toHaveAttribute("aria-selected", "true"); // a Settings tab
  expect(screen.getByText("~/.claude/CLAUDE.md")).toBeInTheDocument();
  expect(screen.getByText(en["instructions.global"])).toBeInTheDocument();
  expect(screen.getByText(en["instructions.edit_any"])).toBeInTheDocument();
  expect(main().querySelector("button")).toBeNull();
  expect(main().querySelector("code")?.textContent).toBe("~/.claude/CLAUDE.md");
  expect(main().textContent).not.toMatch(/open -e|touch|mkdir/);
});

it.each([
  ["no list", {}],
  ["a list without a chela entry", { instructions: [{ kind: "claude", loaded: true, file_count: 1, deduplicated: false }] }],
])("Instructions keeps the Claude Code file when there is %s", async (_name, extra) => {
  await open("Instructions", info(extra));
  expect(main().querySelector("code")?.textContent).toBe("~/.claude/CLAUDE.md");
  expect(screen.getByText(en["instructions.global"])).toBeInTheDocument();
  expect(main().textContent).not.toContain("~/.chela/instructions.md");
});

it.each([true, false])("Instructions points at chela's own file when its entry is reported (loaded: %s)", async (loaded) => {
  await open("Instructions", info({ instructions: [
    { kind: "claude", loaded: true, file_count: 1, deduplicated: false },
    { kind: "chela", loaded, file_count: loaded ? 1 : 0, deduplicated: false },
  ] }));
  expect(main().querySelector("code")?.textContent).toBe("~/.chela/instructions.md");
  expect(screen.getByText(en["instructions.global_chela"])).toBeInTheDocument();
  expect(screen.queryByText(en["instructions.global"])).toBeNull();
  expect(main().textContent).not.toContain("~/.claude/CLAUDE.md");
  expect(main().querySelector("button")).toBeNull();
});

it.each(["Skills", "Instructions", "Connectors"])("%s has no toggle, textarea or action button (only Copy)", async (name) => {
  await open(name);
  const scope = main();
  expect(scope.querySelector('[role="switch"], textarea, input')).toBeNull();
  const labels = [...scope.querySelectorAll("button")].map((b) => b.textContent);
  for (const label of labels) expect(label).not.toMatch(/^(Import|Create|Add|Use|View|Save)/);
  expect(scope.textContent).not.toMatch(/Running|\bOff\b/);
});

it.each([["Skills", "สกิลและเอเจนต์"], ["Instructions", "คำสั่งประจำ"], ["Connectors", "การเชื่อมต่อ"]])("%s renders in Thai", async (name, title) => {
  await i18n.changeLanguage("th");
  await open(i18n.t(name === "Instructions" ? "settings.tab.instructions" : `${name.toLowerCase()}.title`));
  expect(screen.getByRole(name === "Instructions" ? "tab" : "heading", { name: title })).toBeVisible();
});

it("Thai copy for the Instructions edit line is the settled text", () => {
  expect(th["instructions.edit_any"]).toBe("เปิดแก้ไขได้ด้วยโปรแกรมแก้ไขข้อความใดก็ได้");
  expect(en["instructions.edit_any"]).toBe("Open it in any text editor.");
  expect(Object.keys(en)).not.toContain("instructions.edit_terminal");
});
