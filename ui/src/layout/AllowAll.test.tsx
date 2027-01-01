// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it } from "vitest";
import { managementEvent } from "../bridge/management";
import failedFixture from "../../../contract/fixtures/management/snapshot_allow_all_failed.json";
import fixture from "../../../contract/fixtures/management/create_allow_all.json";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { ManagedApp } from "../ManagedApp";
import { BOT, managedBots, messageBot } from "../test/bots-app";
import { FixtureSocket } from "../test/fixture-socket";
import { plusButton } from "../test/header";

const TASK = "0000000000000001";
const CLAUDE = { id: "agent/claude-sonnet-5", provider: "claude_code" };
const PREFS = { language: null, sandbox: null, model: null, theme: null, text_size: null, notifications: null, sidebar_collapsed: null, model_reset: false, first_run: false };

function managed(extra: object = {}) {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  const view = render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  const snapshot = (more: object = {}) => act(() => management.frame({
    type: "snapshot", tasks: [], sandbox_choice: true, recent_folders: ["~/Downloads"], models: [CLAUDE], default_model: CLAUDE.id,
    preferences: PREFS, preferences_revision: "0000000000000001", ...extra, ...more,
  }));
  snapshot();
  const task = () => sockets.get(`ws://127.0.0.1:44125/task/${TASK}/ws`)!;
  const sent = (type: string) => management.sent.map((line) => JSON.parse(line) as Record<string, unknown>).filter((frame) => frame.type === type);
  const creates = () => sent("create");
  /** The host accepts the create in flight and lists its task, started at `level`. */
  const started = (level = "allow-all") => {
    const request = creates().at(-1)!.request;
    act(() => management.frame({ type: "result", operation: "create", id: request, disposition: "accepted" }));
    snapshot({ tasks: [{ task: TASK, request, phase: "ready" }] });
    const socket = task();
    act(() => socket.onopen?.());
    act(() => socket.frame({ type: "task_info", folder: "/Users/a/p", sandbox: level, model: CLAUDE.id, provider: "claude_code", skills: null, connectors: null, confined: level !== "allow-all" }));
  };
  return { view, management, task, sent, creates, snapshot, started };
}

type User = ReturnType<typeof userEvent.setup>;
const safetyChip = () => screen.getByRole("button", { name: /^Safety for this task:/ });
const send = () => screen.getByRole("button", { name: "Send" });
const message = () => screen.getByRole("textbox", { name: "Message to chela" });
const radio = (name: string) => screen.getByRole("radio", { name: new RegExp(`^${name}`) });
const dialog = () => screen.queryByRole("dialog", { name: en["allow.title"] });
const confirm = () => screen.getByRole("button", { name: en["allow.confirm"] });

/** "+", a folder, Allow all in the Safety menu, then a message typed. Nothing is sent. */
async function pickAllowAll(user: User) {
  await user.click(plusButton());
  await user.click(screen.getByRole("button", { name: /^Folder for this task:/ }));
  const popover = screen.getByRole("dialog", { name: "Folder for this task" });
  await user.type(within(popover).getByRole("textbox", { name: "Or type a folder path" }), "/Users/a/p");
  await user.click(within(popover).getByRole("button", { name: "Use this folder" }));
  await user.keyboard("{Escape}");
  await user.click(safetyChip());
  await user.click(radio(en["safety.allow_all"]));
  await user.keyboard("{Escape}");
  await user.type(message(), "Tidy this folder");
}

beforeEach(async () => { await i18n.changeLanguage("en"); });

it("is off at first; picked, it says so on the chip and replaces the Ask switch with a note", async () => {
  managed({ ask_available: true });
  const user = userEvent.setup();
  await user.click(plusButton());
  await user.click(safetyChip());
  expect(radio(en["safety.allow_all"])).not.toBeChecked();
  expect(screen.getByRole("switch", { name: en["safety.ask"] })).toBeVisible();
  await user.click(radio(en["safety.allow_all"]));
  expect(radio(en["safety.allow_all"])).toBeChecked();
  expect(radio("Read only")).not.toBeChecked();
  expect(screen.queryByRole("switch", { name: en["safety.ask"] })).toBeNull();
  expect(document.querySelector("[data-ask-none]")).toHaveTextContent(en["safety.ask_none"]);
  expect(document.querySelector('[data-boundary="all"]')).not.toBeNull();
  expect(safetyChip()).toHaveTextContent(en["safety.short.allow-all"]);
});

it("Send asks first with Cancel focused; Cancel and Escape send nothing, keep the draft and go back to Send", async () => {
  const { creates, sent } = managed();
  const user = userEvent.setup();
  await pickAllowAll(user);
  for (const leave of [() => user.keyboard("{Escape}"), () => user.click(within(dialog()!).getByRole("button", { name: en["safety.cancel"] }))]) {
    await user.click(send());
    expect(dialog()).not.toBeNull();
    expect(within(dialog()!).getByRole("button", { name: en["safety.cancel"] })).toHaveFocus();
    await leave();
    expect(dialog()).toBeNull();
    await waitFor(() => expect(send()).toHaveFocus());
    expect(message()).toHaveValue("Tidy this folder");
  }
  expect(creates()).toHaveLength(0);
  expect(sent("preferences")).toHaveLength(0);
});

it("Enter in the message opens the confirmation; a held key does not answer it and a fresh Enter does", async () => {
  const { creates } = managed();
  const user = userEvent.setup();
  await pickAllowAll(user);
  fireEvent.keyDown(message(), { key: "Enter", repeat: true });
  expect(dialog()).toBeNull();
  await user.type(message(), "{Enter}");
  expect(dialog()).not.toBeNull();
  // In a browser a key still held down repeats on the button that now has focus, and its default action presses it: only
  // preventing that default stops it (user-event presses on every keydown it sends, so the check is the event's own).
  for (const button of [within(dialog()!).getByRole("button", { name: en["safety.cancel"] }), confirm()]) {
    expect(fireEvent.keyDown(button, { key: "Enter", repeat: true })).toBe(false);
  }
  expect(fireEvent.keyDown(within(dialog()!).getByRole("button", { name: en["safety.cancel"] }), { key: "a", repeat: true })).toBe(true);
  expect(dialog()).not.toBeNull();
  await user.keyboard("{Enter}");
  expect(dialog()).toBeNull();
  expect(creates()).toHaveLength(0);
});

it("Start with Allow all sends one confirmed create, saves no preference, and the composer returns to the saved level", async () => {
  const { creates, sent, started } = managed();
  const user = userEvent.setup();
  await pickAllowAll(user);
  await user.click(send());
  // Two activations before React redraws.
  const button = confirm();
  act(() => { button.click(); button.click(); });
  expect(creates()).toHaveLength(1);
  // The frame is the shared fixture's (the host's own test accepts it); the request id and folder are this run's.
  expect(creates()[0]).toEqual({ ...fixture, request: expect.stringMatching(/^[0-9a-f]{16}$/), folder: "/Users/a/p" });
  started();
  expect(sent("preferences")).toHaveLength(0);
  await user.click(plusButton());
  expect(safetyChip()).not.toHaveTextContent(en["safety.short.allow-all"]);
  await user.click(safetyChip());
  expect(radio(en["safety.allow_all"])).not.toBeChecked();
  expect(radio(en["safety.workspace_write"])).toBeChecked();
});

it("the second click of a double click does not confirm", async () => {
  const { creates } = managed();
  const user = userEvent.setup();
  await pickAllowAll(user);
  await user.click(send());
  fireEvent.click(confirm(), { detail: 2 });
  expect(creates()).toHaveLength(0);
});

it("two activations before the dialog closes create one task", async () => {
  const { creates } = managed();
  const user = userEvent.setup();
  await pickAllowAll(user);
  await user.click(send());
  const button = confirm();
  act(() => { button.click(); button.click(); });
  expect(creates()).toHaveLength(1);
});

it("a refused create says why, keeps the draft, and the next Send asks again", async () => {
  const { creates, management, started } = managed();
  const user = userEvent.setup();
  await pickAllowAll(user);
  await user.click(send());
  await user.click(confirm());
  act(() => management.frame({ type: "rejected", reason: "confirm_required" }));
  expect(document.body).toHaveTextContent(en["tabs.manager.invalid"]);
  expect(message()).toHaveValue("Tidy this folder");
  await user.click(send());
  expect(dialog()).not.toBeNull();
  expect(creates()).toHaveLength(1);
  await user.click(confirm());
  expect(creates()).toHaveLength(2);
  expect(creates()[1]).toMatchObject({ sandbox: "allow-all", confirm_allow_all: true });
  started();
});

it.each([
  ["Ask on", { ask_available: true, preferences: { ...PREFS, ask_commands: true } }],
  ["a chela that cannot ask", { ask_available: false, preferences: { ...PREFS, ask_commands: true } }],
])("%s neither blocks an Allow all start nor travels with it", async (_name, extra) => {
  const { creates, sent } = managed(extra);
  const user = userEvent.setup();
  await pickAllowAll(user);
  await user.click(send());
  await user.click(confirm());
  expect(creates()).toHaveLength(1);
  expect(creates()[0]).not.toHaveProperty("ask_commands");
  expect(sent("preferences")).toHaveLength(0);
});

it("the chips come from what the host says the task started with, not from the choice", async () => {
  const { started } = managed();
  const user = userEvent.setup();
  await pickAllowAll(user);
  await user.click(send());
  await user.click(confirm());
  started("workspace-write");
  expect(document.querySelector("[data-allow-all]")).toBeNull();
  expect(screen.getByRole("tablist").textContent).not.toContain(en["safety.short.allow-all"]);
});

it("shows icon-only warnings outside the message box, with Allow all said once", async () => {
  const { started } = managed();
  const user = userEvent.setup();
  await pickAllowAll(user);
  const label = en["safety.short.allow-all"];
  expect(safetyChip()).toHaveTextContent(label);
  expect(safetyChip().querySelector("svg")).not.toBeNull();
  await user.click(send());
  await user.click(confirm());
  started();

  const expectIcon = (scope: Element) => {
    const icon = scope.querySelector("[data-allow-all]");
    expect(icon).toHaveAttribute("title", label);
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(icon?.textContent).toBe("");
    expect(icon?.querySelector("svg")).not.toBeNull();
  };
  const tab = screen.getByRole("tab", { name: /, Allow all, / });
  const recent = document.querySelector<HTMLElement>("[data-recent-item]")!;
  expect(tab).toHaveAccessibleName(/^(?!.*Allow all.*Allow all).*Allow all.*$/);
  expect(tab).toHaveAttribute("title", expect.stringMatching(/Allow all — (Ready|Working)/));
  act(() => tab.focus());
  expect(document.querySelector('[data-tip][data-shown="true"][data-label="Allow all"]')).toBeVisible();
  await user.keyboard("{Escape}");
  expect(document.querySelector('[data-tip][data-shown="true"][data-label="Allow all"]')).toBeNull();
  expect(recent).toHaveAccessibleName(/^(?!.*Allow all.*Allow all).*Allow all.*$/);
  expectIcon(tab);
  expectIcon(recent);
  const bar = document.querySelector("[data-folder-bar]")!;
  expectIcon(bar);
  expect(bar.querySelector("[data-allow-all] + .sr-only")).toHaveTextContent(label);
  const locked = document.querySelector('[data-chips="task"] [data-allow-all]');
  expect(locked).toHaveTextContent(label);
  expect(locked?.querySelector("svg")).not.toBeNull();

  await user.click(plusButton());
  const home = document.querySelector<HTMLElement>("[data-home-tasks] [data-open-task]")!;
  expectIcon(home);
  expect(home).toHaveAccessibleName(/Allow all/);
  expect(home.textContent?.split(label)).toHaveLength(2);
});

it("asks in Thai when the app is in Thai", async () => {
  const { creates } = managed();
  const user = userEvent.setup();
  await pickAllowAll(user);
  await act(async () => { await i18n.changeLanguage("th"); });
  await user.click(screen.getByRole("button", { name: th["home.send"] }));
  const asked = screen.getByRole("dialog", { name: th["allow.title"] });
  expect(asked).toHaveTextContent(th["allow.lead"]);
  expect(within(asked).getByRole("button", { name: th["safety.cancel"] })).toHaveFocus();
  expect(within(asked).getByRole("button", { name: th["allow.confirm"] })).toBeVisible();
  expect(creates()).toHaveLength(0);
});

it("a bot gets no confirmation: it starts at the saved level and says it is a bot's", async () => {
  const user = userEvent.setup();
  const app = managedBots();
  // Allow all is picked for the person's own next task first.
  await user.click(plusButton());
  await user.click(safetyChip());
  await user.click(radio(en["safety.allow_all"]));
  await user.keyboard("{Escape}");
  await user.click(document.querySelector<HTMLElement>('[data-rail="bots"]')!);
  await messageBot(user, BOT.id);
  await user.type(message(), "Sort{Enter}");
  expect(dialog()).toBeNull();
  await waitFor(() => expect(app.sent("create")).toHaveLength(1));
  expect(app.sent("create")[0]).toMatchObject({ sandbox: "workspace-write", bot: true });
  expect(app.sent("create")[0]).not.toHaveProperty("confirm_allow_all");
});

it("Settings shows Allow all as a card that cannot be picked, after what is said about the saved levels", async () => {
  managed();
  const user = userEvent.setup();
  await user.click(document.querySelector<HTMLElement>('[data-rail="settings"]')!);
  await user.click(screen.getByRole("tab", { name: en["settings.tab.safety"] }));
  const card = document.querySelector<HTMLElement>("[data-allow-all-card]")!;
  expect(card).toHaveTextContent(en["settings.allow_desc"]);
  expect(card).toHaveTextContent(en["settings.allow_how"]);
  // No way to pick it here: the one button starts a new task, where it is confirmed.
  expect(card.querySelector("input")).toBeNull();
  expect([...card.querySelectorAll("button")].map((b) => b.textContent)).toEqual([en["settings.allow_start"]]);
  // The lines about the two saved levels stay with them: nothing below the card can be read as remembering it.
  const panel = card.closest('[role="tabpanel"]')!.textContent!;
  const at = (text: string) => { expect(panel).toContain(text); return panel.indexOf(text); };
  expect(at(en["settings.never_outside"])).toBeLessThan(at(en["settings.allow_desc"]));
  expect(at(en["settings.remembered"])).toBeLessThan(at(en["settings.allow_desc"]));
});

it("a fresh page starts at Edit in folder", async () => {
  const first = managed();
  const user = userEvent.setup();
  await pickAllowAll(user);
  first.view.unmount();
  managed();
  await user.click(plusButton());
  await user.click(safetyChip());
  expect(radio(en["safety.workspace_write"])).toBeChecked();
  expect(radio(en["safety.allow_all"])).not.toBeChecked();
});

/** "+", Allow all and a message, leaving the folder and model as the host's snapshot has them. */
async function askWithSnapshotChoices(user: User) {
  await user.click(plusButton());
  await user.click(safetyChip());
  await user.click(radio(en["safety.allow_all"]));
  await user.keyboard("{Escape}");
  await user.type(message(), "Tidy this folder");
  await user.click(send());
  expect(dialog()).toHaveTextContent("~/Downloads");
}

it.each([
  ["another folder", { recent_folders: ["~/Other"] }, { folder: "~/Other" }],
  ["another default model", { models: [{ id: "agent/claude-opus-5", provider: "claude_code" }], default_model: "agent/claude-opus-5" }, {}],
])("a snapshot that brings %s closes the open confirmation unanswered; the next Send asks about the new one", async (_name, change, expected) => {
  const { creates, snapshot } = managed();
  const user = userEvent.setup();
  await askWithSnapshotChoices(user);
  snapshot(change);
  await waitFor(() => expect(dialog()).toBeNull());
  expect(creates()).toHaveLength(0);
  expect(message()).toHaveValue("Tidy this folder");
  await user.click(send());
  await user.click(confirm());
  expect(creates()).toHaveLength(1);
  expect(creates()[0]).toMatchObject({ ...expected, sandbox: "allow-all", confirm_allow_all: true });
});

it("a folder that changes and changes back does not bring the confirmation back", async () => {
  const { creates, snapshot } = managed();
  const user = userEvent.setup();
  await askWithSnapshotChoices(user);
  snapshot({ recent_folders: ["~/Other"] });
  await waitFor(() => expect(dialog()).toBeNull());
  snapshot();
  expect(safetyChip().closest("form")).toHaveTextContent("Downloads");
  expect(dialog()).toBeNull();
  expect(creates()).toHaveLength(0);
});

it("a message that changes under the open confirmation closes it", async () => {
  const { creates } = managed();
  const user = userEvent.setup();
  await askWithSnapshotChoices(user);
  fireEvent.change(message(), { target: { value: "Delete everything" } });
  await waitFor(() => expect(dialog()).toBeNull());
  expect(creates()).toHaveLength(0);
});

it("two tasks becoming open closes the confirmation, and it does not come back by itself", async () => {
  const { creates, snapshot } = managed();
  const user = userEvent.setup();
  await askWithSnapshotChoices(user);
  snapshot({ tasks: [{ task: "0000000000000007", phase: "ready" }, { task: "0000000000000008", phase: "ready" }] });
  await waitFor(() => expect(dialog()).toBeNull());
  snapshot();
  expect(dialog()).toBeNull();
  expect(creates()).toHaveLength(0);
});

it("reads the host's reason codes for an Allow all start that failed, and no other", () => {
  const read = (frame: object) => managementEvent(JSON.stringify(frame));
  expect(read(failedFixture)).toMatchObject({ allowAllFailed: [{ task: "0000000000000009", reason: "too_old" }, { task: "0000000000000007", reason: "limited" }] });
  expect(read({ ...failedFixture, allow_all_failed: [{ task: "0000000000000009", reason: "something else" }] })).toBeNull();
  expect(read({ ...failedFixture, allow_all_failed: [] })).toBeNull();
});

it.each([
  ["too_old", "allow.too_old"],
  ["limited", "allow.limited"],
  [null, "allow.not_started"],
] as const)("a start that failed with %s says %s", async (reason, key) => {
  const { creates, management, snapshot } = managed();
  const user = userEvent.setup();
  await pickAllowAll(user);
  await user.click(send());
  await user.click(confirm());
  const request = creates()[0]!.request;
  act(() => management.frame({ type: "result", operation: "create", id: request, disposition: "accepted" }));
  snapshot({ tasks: [{ task: TASK, request, phase: "starting" }] });
  snapshot({ failed: TASK, ...(reason && { allow_all_failed: [{ task: TASK, reason }] }) });
  expect(await screen.findByText(en[key])).toBeVisible();
});
