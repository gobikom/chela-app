// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import ja from "../i18n/ja.json";
import th from "../i18n/th.json";
import zh from "../i18n/zh-Hans.json";
import { plusButton } from "../test/header";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "../test/fixture-socket";

const first = "0000000000000001";
const CLAUDE = { id: "agent/claude-sonnet-5", provider: "claude_code" };
const PREFS = { language: null, sandbox: null, model: null, theme: null, text_size: null, notifications: null, sidebar_collapsed: null, model_reset: false, first_run: false };

function managed(extra: object = {}, tasks: object[] = [{ task: first, request: null, phase: "ready" }]) {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  const snapshot = (more: object = {}) => act(() => management.frame({
    type: "snapshot", tasks, sandbox_choice: true, recent_folders: ["~/Downloads"], models: [CLAUDE], default_model: CLAUDE.id,
    preferences: PREFS, preferences_revision: "0000000000000001", ...extra, ...more,
  }));
  snapshot();
  const task = () => sockets.get(`ws://127.0.0.1:44125/task/${first}/ws`)!;
  const sent = (type: string) => management.sent.map((line) => JSON.parse(line) as Record<string, unknown>).filter((c) => c.type === type);
  /** Answers the preference save in flight, as the host does: the result, then the snapshot that follows it. */
  const saved = (preferences: object) => {
    const request = sent("preferences").at(-1)!.request;
    act(() => management.frame({ type: "result", operation: "preferences", id: request, disposition: "accepted" }));
    snapshot({ preferences: { ...PREFS, ...preferences }, preferences_revision: "0000000000000002" });
  };
  return { management, task, sent, snapshot, saved };
}
const user = () => userEvent.setup();
const safetyChip = () => screen.getByRole("button", { name: /^Safety for this task:/ });
const theSwitch = () => screen.queryByRole("switch", { name: en["safety.ask"] });
const send = () => screen.getByRole("button", { name: "Send" });
const message = () => screen.getByRole("textbox", { name: "Message to chela" });
const home = async (u: ReturnType<typeof user>) => { await u.click(plusButton()); await u.click(safetyChip()); };

beforeEach(async () => { await i18n.changeLanguage("en"); });

it.each([
  ["a host that has not said", {}],
  ["a chela that cannot ask", { ask_available: false }],
])("shows no switch for %s", async (_name, extra) => {
  managed(extra);
  const u = user();
  await home(u);
  expect(screen.getByRole("radio", { name: /Read only/ })).toBeVisible();
  expect(theSwitch()).toBeNull();
  expect(document.body).not.toHaveTextContent(en["safety.ask"]);
});

it("is off at first, sits under the levels, follows the level in its helper text, is saved and goes with the new task", async () => {
  const { sent, saved } = managed({ ask_available: true });
  const u = user();
  await home(u);
  expect(theSwitch()).toHaveAttribute("aria-checked", "false");
  expect(theSwitch()).toHaveAccessibleDescription(en["safety.ask_edit"]);
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  expect(screen.getByRole("dialog")).toBeVisible();
  expect(theSwitch()).toHaveAccessibleDescription(en["safety.ask_read"]);
  await u.click(theSwitch()!);
  expect(theSwitch()).toHaveAttribute("aria-checked", "true");
  saved({ sandbox: "read-only" });
  saved({ sandbox: "read-only", ask_commands: true });
  expect(sent("preferences").at(-1)).toMatchObject({ ask_commands: true });
  await u.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(safetyChip()).toHaveFocus();
  await u.type(message(), "hello{Enter}");
  expect(sent("create")[0]).toMatchObject({ sandbox: "read-only", ask_commands: true });
});

it("sends the choice to the host's saved preferences, and only once there is one", async () => {
  const { sent } = managed({ ask_available: true });
  const u = user();
  await home(u);
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  expect(sent("preferences")[0]).not.toHaveProperty("ask_commands");
});

it("shows a saved choice, and a saved off goes with the task as off", async () => {
  const { sent, saved } = managed({ ask_available: true, preferences: { ...PREFS, ask_commands: true } });
  const u = user();
  await home(u);
  expect(theSwitch()).toHaveAttribute("aria-checked", "true");
  await u.click(theSwitch()!);
  expect(sent("preferences")[0]).toMatchObject({ ask_commands: false });
  saved({ ask_commands: false });
  await u.keyboard("{Escape}");
  await u.type(message(), "hello{Enter}");
  expect(sent("create")[0]).toMatchObject({ ask_commands: false });
});

it("sends nothing while asking is on and chela cannot ask; turning it off is the person's own step", async () => {
  const { sent } = managed({ ask_available: false, preferences: { ...PREFS, ask_commands: true } });
  const u = user();
  await u.click(plusButton());
  expect(screen.getByRole("alert")).toHaveTextContent(en["safety.ask_unavailable"]);
  await u.type(message(), "hello{Enter}");
  expect(send()).toHaveAttribute("aria-disabled", "true");
  expect(send()).toHaveAccessibleDescription(en["safety.ask_unavailable"]);
  await u.click(send());
  expect(sent("create")).toHaveLength(0);
  const notice = within(screen.getByRole("alert"));
  expect(notice.queryByRole("button", { name: /^Turn off$/ })).toBeNull();
  await u.click(notice.getByRole("button", { name: "Turn off asking before commands" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(message()).toHaveFocus();
  expect(sent("preferences")[0]).toMatchObject({ ask_commands: false });
});

it.each([
  [true, "home.ask_not_started"],
  [false, "home.not_started"],
] as const)("an accepted start whose task never appears (asking %s) keeps the message and says %s", async (ask, key) => {
  const { management, sent, snapshot } = managed({ ask_available: true, preferences: { ...PREFS, ask_commands: ask } });
  const u = user();
  await u.click(plusButton());
  await u.type(message(), "hello{Enter}");
  const id = sent("create")[0]!.request;
  act(() => management.frame({ type: "result", operation: "create", id, disposition: "accepted" }));
  // The next list has no new task: it is gone.
  snapshot({ preferences: { ...PREFS, ask_commands: ask } });
  expect(screen.getByText(en[key])).toBeVisible(); // the whole sentence: one of the two begins with the other
  expect(message()).toHaveValue("hello");
});

const info = (extra: object) => ({ type: "task_info", folder: "~/Downloads", sandbox: "workspace-write", confined: true, model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null, ...extra });
const hello = (task: () => FixtureSocket, extra: object) => {
  act(() => task().onopen?.());
  act(() => task().frame(info(extra)));
};

it("a task that asks says so in its bar and in its locked chip, with the limit for its level", async () => {
  const { task } = managed({ ask_available: true });
  hello(task, { ask_commands: true });
  expect(document.querySelector("[data-folder-bar]")).toHaveTextContent(`· Edits in folder · ${en["safety.ask"]}`);
  await user().click(document.querySelector<HTMLElement>('[data-chips="task"] button')!);
  const locked = document.querySelector("[data-ask-locked]")!;
  expect(locked).toHaveTextContent(en["safety.ask_on"]);
  expect(locked).toHaveTextContent(en["safety.ask_edit"]);
});

it("a task that does not ask says nothing about asking", async () => {
  const { task } = managed({ ask_available: true });
  hello(task, {});
  await user().click(document.querySelector<HTMLElement>('[data-chips="task"] button')!);
  expect(document.querySelector("[data-ask-locked]")).toBeNull();
  expect(document.querySelector("[data-folder-bar]")).not.toHaveTextContent(en["safety.ask"]);
});

it("the running task that was to ask and cannot sends nothing until asking is turned off", async () => {
  const { task } = managed({ ask_available: false, preferences: { ...PREFS, ask_commands: true } });
  hello(task, { ask_unmet: true });
  const u = user();
  expect(screen.getByRole("alert")).toHaveTextContent(en["safety.ask_unavailable"]);
  const before = task().sent.length;
  await u.type(message(), "hello{Enter}");
  expect(task().sent).toHaveLength(before);
  expect(message()).toHaveValue("hello");
  expect(send()).toHaveAccessibleDescription(en["safety.ask_unavailable"]);
  await u.click(screen.getByRole("button", { name: en["safety.ask_turn_off"] }));
  expect(message()).toHaveFocus();
  await u.click(send());
  expect(task().sent.some((line) => line.includes("hello"))).toBe(true);
});

it("a task started without asking, on a chela that can ask after all, offers a new task and stays held", async () => {
  const { task, sent } = managed({ ask_available: true, preferences: { ...PREFS, ask_commands: true } });
  hello(task, { ask_unmet: true });
  const u = user();
  expect(screen.getByRole("alert")).toHaveTextContent(en["safety.ask_started_without"]);
  expect(document.body).not.toHaveTextContent(en["safety.ask_unavailable"]);
  expect(screen.queryByRole("button", { name: en["safety.ask_turn_off"] })).toBeNull();
  const before = task().sent.length;
  await u.type(message(), "hello{Enter}");
  expect(task().sent).toHaveLength(before);
  expect(send()).toHaveAttribute("aria-disabled", "true");
  expect(send()).toHaveAccessibleDescription(en["safety.ask_started_without"]);
  await u.click(screen.getByRole("button", { name: en["newtask.title"] }));
  expect(screen.getByRole("heading", { name: en["home.title"] })).toBeVisible();
  await u.type(message(), "again{Enter}");
  expect(sent("create")[0]).toMatchObject({ ask_commands: true });
  expect(sent("preferences")).toHaveLength(0);
});

it("has the strings in all four languages, and none names the bridge", () => {
  const keys = ["safety.ask", "safety.ask_edit", "safety.ask_read", "safety.ask_on", "safety.ask_unavailable", "safety.ask_turn_off", "safety.ask_started_without", "workspace.activity.approval_channel_unavailable", "home.ask_not_started"] as const;
  for (const file of [en, th, ja, zh]) {
    for (const key of keys) {
      expect(file[key]).toBeTruthy();
      expect(file[key].toLowerCase()).not.toContain("bridge");
    }
  }
});
