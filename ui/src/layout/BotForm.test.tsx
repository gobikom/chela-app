// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { resetPickerWait } from "../bridge/desktop";
import { plusButton } from "../test/header";
import { BotForm } from "./BotForm";
import { BOT, BOT_TWO, FIRST, managedBots, OTHER_MODEL } from "../test/bots-app";
import { FIXTURE_REVISION } from "../test/fixture-socket";

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); resetPickerWait(); });

const dialog = () => screen.getByRole("dialog");
const newBot = () => document.querySelector<HTMLElement>("[data-bot-new]")!;
/** New bot now opens the gallery first; these tests want the empty form. */
async function openNew(user: ReturnType<typeof userEvent.setup>) {
  await user.click(newBot());
  await user.click(within(dialog()).getByRole("button", { name: new RegExp(`^.*${en["bots.preset.blank.title"]}`) }));
}
const field = (name: string | RegExp) => within(dialog()).getByRole("textbox", { name });
const send = () => within(dialog()).getByRole("button", { name: "Create and start first task" });
const SECRET = "Never reveal the SECRET-ANSWER";

async function fillNew(user: ReturnType<typeof userEvent.setup>) {
  await openNew(user);
  await user.type(field(/^Name/), "Accounting bot");
  await user.type(field(/^What it helps with/), "Sort receipts");
  await user.type(field(/^Rules/), SECRET);
  await user.type(field("Work folder"), "~/Accounts-2026");
}

it("F1: asks for the required fields and says so, sending nothing", async () => {
  const user = userEvent.setup();
  const { sent } = managedBots({ bots: [] });
  await openNew(user);
  expect(dialog()).toHaveAccessibleName("New bot");
  await user.click(send());
  expect(within(dialog()).getByText(en["bots.name_required"])).toBeVisible();
  expect(within(dialog()).getByText(en["bots.role_required"])).toBeVisible();
  expect(within(dialog()).getByText(en["bots.folder_required"])).toBeVisible();
  expect(sent("bots")).toHaveLength(0);
  // The fixed Safety text: required, not a choice.
  expect(dialog()).toHaveTextContent(en["bots.safety_required"]);
  expect(within(dialog()).queryByRole("radio", { name: /Read only/ })).toBeNull();
});

it("F1: an answer over its cap is refused with the fixed message", async () => {
  const user = userEvent.setup();
  const { sent } = managedBots({ bots: [] });
  await openNew(user);
  await user.type(field(/^Name/), "x");
  await user.type(field("Work folder"), "~/a");
  await user.click(field(/^What it helps with/));
  await user.paste("y".repeat(301));
  await user.click(send());
  expect(within(dialog()).getByText(en["bots.too_long"])).toBeVisible();
  expect(sent("bots")).toHaveLength(0);
});

it("F1: Create saves the bot, then after the snapshot lists it starts the setup task with the hidden prompt and a fixed bubble", async () => {
  const user = userEvent.setup();
  const { management, snapshot, task, sent, accept } = managedBots({ bots: [] });
  await fillNew(user);
  await user.click(send());
  expect(sent("bots")).toHaveLength(1);
  const saved = sent("bots")[0]!;
  const list = saved.bots as { id: string; name: string; emoji: string; folder: string; model: null }[];
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ name: "Accounting bot", emoji: "🧾", folder: "~/Accounts-2026", model: null });
  expect(list[0]!.id).toMatch(/^[a-z0-9-]{1,40}$/);
  // Not started before the snapshot lists the bot.
  expect(sent("create")).toHaveLength(0);
  accept("bots", saved.request);
  expect(sent("create")).toHaveLength(0);
  snapshot({ bots: list });
  await waitFor(() => expect(sent("create")).toHaveLength(1));
  expect(sent("create")[0]).toMatchObject({ folder: "~/Accounts-2026", sandbox: "workspace-write" });
  expect(sent("preferences")).toHaveLength(0);
  const request = sent("create")[0]!.request;
  act(() => management.frame({ type: "result", operation: "create", id: request, disposition: "accepted" }));
  snapshot({ bots: list, tasks: [{ task: FIRST, request, phase: "ready" }] });
  act(() => task(FIRST).onopen?.());
  await waitFor(() => expect(task(FIRST).sent.some((line) => line.includes("managed_prompt"))).toBe(true));
  const prompt = (JSON.parse(task(FIRST).sent.find((line) => line.includes("managed_prompt"))!) as { text: string }).text;
  expect(prompt).toContain("<<<BOT ANSWERS START>>>");
  expect(prompt).toContain("What it helps with: Sort receipts");
  expect(prompt).toContain(SECRET);
  expect(prompt).toContain("Whenever you finish a piece of work, update memory/latest-handoff.md with a short note of what was done and what is next (no need to ask).");
  // The bubble shows only the fixed note; the dialog is gone.
  expect(await screen.findByText("Setting up Accounting bot…")).toBeVisible();
  expect(document.body).not.toHaveTextContent(SECRET);
  expect(document.body).not.toHaveTextContent("BOT ANSWERS");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("F1: a refused save shows the fixed error, keeps the form and never starts a task", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [] });
  await fillNew(user);
  await user.click(send());
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition: "denied" }));
  expect(await within(dialog()).findByText(en["bots.save_failed"])).toBeVisible();
  expect(sent("create")).toHaveLength(0);
  expect(field(/^Name/)).toHaveValue("Accounting bot");
});

it("#369: a stale save says it was not saved, keeps the form, and a retry goes out built from the latest list", async () => {
  const user = userEvent.setup();
  const { management, sent, snapshot } = managedBots({ bots: [] });
  await fillNew(user);
  await user.click(send());
  expect(sent("bots")[0]).toMatchObject({ base: FIXTURE_REVISION });
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition: "stale" }));
  expect(await within(dialog()).findByText(en["bots.save_failed"])).toBeVisible();
  expect(sent("create")).toHaveLength(0);
  expect(field(/^Name/)).toHaveValue("Accounting bot");
  // The list changed under the form (the snapshot after the refusal); Create builds on it.
  snapshot({ bots: [BOT_TWO] });
  await user.click(send());
  const retry = sent("bots")[1] as { bots: { id: string }[] };
  expect(retry.bots.map((bot) => bot.id)).toContain(BOT_TWO.id);
  expect(retry.bots).toHaveLength(2);
});

it("F1: with two tasks open Create is blocked and says why", async () => {
  const user = userEvent.setup();
  const tasks = [{ task: FIRST, request: null, phase: "ready" }, { task: "0000000000000002", request: "001122aabbccddee", phase: "ready" }];
  const { sent } = managedBots({ bots: [], tasks });
  await user.click(plusButton());
  await openNew(user);
  expect(within(dialog()).getByText(en["home.full"])).toBeVisible();
  await user.type(field(/^Name/), "A");
  await user.type(field(/^What it helps with/), "B");
  await user.type(field("Work folder"), "~/c");
  await user.click(send());
  expect(sent("bots")).toHaveLength(0);
});

it("Escape and Cancel close the form without saving", async () => {
  const user = userEvent.setup();
  const { sent } = managedBots({ bots: [] });
  await openNew(user);
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  await openNew(user);
  await user.click(within(dialog()).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(sent("bots")).toHaveLength(0);
});

it("F2: Edit pre-fills name, emoji, folder and model only, and saves the changed list", async () => {
  const user = userEvent.setup();
  const { sent, accept } = managedBots({ bots: [BOT, BOT_TWO] });
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT_TWO.id}"] [data-bot-menu]`)!);
  await user.click(screen.getByRole("menuitem", { name: "Edit…" }));
  expect(dialog()).toHaveAccessibleName("Edit bot");
  expect(field(/^Name/)).toHaveValue("Social bot");
  expect(field("Work folder")).toHaveValue(BOT_TWO.folder);
  expect(within(dialog()).getByRole("combobox", { name: "Model" })).toHaveValue(OTHER_MODEL.id);
  expect(within(dialog()).queryByRole("textbox", { name: /^What it helps with/ })).toBeNull();
  expect(dialog()).toHaveTextContent(en["bots.identity_in_folder"]);
  await user.clear(field(/^Name/));
  await user.type(field(/^Name/), "Social 2");
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  expect(sent("bots")).toHaveLength(1);
  expect(sent("bots")[0]!.bots).toEqual([BOT, { ...BOT_TWO, name: "Social 2" }]);
  expect(sent("create")).toHaveLength(0);
  accept("bots", sent("bots")[0]!.request);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("#369: a form opened at revision r writes only what was edited, pinned to r: a change since is answered stale and its folder is not overwritten", async () => {
  const user = userEvent.setup();
  const { management, sent, snapshot } = managedBots({ bots: [BOT, BOT_TWO] });
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT_TWO.id}"] [data-bot-menu]`)!);
  await user.click(screen.getByRole("menuitem", { name: "Edit…" }));
  // Another window moves the bot to a new folder: the list is now at revision r+1.
  const moved = { ...BOT_TWO, folder: "/Users/somchai/Moved" };
  const R2 = "0000000000000002";
  act(() => management.frame({
    type: "snapshot", tasks: [], sandbox_choice: true, recent_folders: ["~/Downloads"], models: [], default_model: null,
    bots: [BOT, moved], bots_revision: R2,
  }));
  expect(field("Work folder")).toHaveValue(BOT_TWO.folder); // the form shows the bot as it opened
  await user.clear(field(/^Name/));
  await user.type(field(/^Name/), "Social 2");
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  expect(sent("bots")).toHaveLength(1);
  // Built from the current list, with the name only; pinned to the revision the form opened at, so the host refuses it.
  expect(sent("bots")[0]).toMatchObject({ base: FIRST, bots: [BOT, { ...moved, name: "Social 2" }] });
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition: "stale" }));
  expect(await within(dialog()).findByText(en["bots.save_failed"])).toBeVisible();
  expect(document.querySelector(`[data-bot="${BOT_TWO.id}"]`)).toHaveTextContent("Social bot"); // the list is unchanged
  // Try again: pinned to the list as it is now, still only the name.
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  expect(sent("bots")).toHaveLength(2);
  expect(sent("bots")[1]).toMatchObject({ base: R2, bots: [BOT, { ...moved, name: "Social 2" }] });
  snapshot({ bots: [BOT, moved] });
});

it("#369: a new bot is added to the current list but pinned to the revision its form opened at", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [BOT] });
  await openNew(user);
  act(() => management.frame({
    type: "snapshot", tasks: [], sandbox_choice: true, recent_folders: ["~/Downloads"], models: [], default_model: null,
    bots: [BOT, BOT_TWO], bots_revision: "0000000000000002",
  }));
  await user.type(field(/^Name/), "Accounting bot");
  await user.type(field(/^What it helps with/), "Sort receipts");
  await user.type(field("Work folder"), "~/Accounts-2026");
  await user.click(send());
  expect(sent("bots")).toHaveLength(1);
  expect(sent("bots")[0]).toMatchObject({ base: FIRST });
  expect((sent("bots")[0]!.bots as unknown[]).slice(0, 2)).toEqual([BOT, BOT_TWO]);
});

it("rejects a name that could spoof (an invisible character)", async () => {
  const user = userEvent.setup();
  const { sent } = managedBots({ bots: [] });
  await openNew(user);
  await user.type(field(/^Name/), "Bot\u202Ename");
  await user.type(field(/^What it helps with/), "x");
  await user.type(field("Work folder"), "~/a");
  await user.click(send());
  expect(within(dialog()).getByText(en["bots.name_unsafe"])).toBeVisible();
  expect(sent("bots")).toHaveLength(0);
});

it("a folder path over 1024 UTF-8 bytes (a long Thai path) gets its own message, not a save error", async () => {
  const user = userEvent.setup();
  const { sent } = managedBots({ bots: [] });
  await openNew(user);
  await user.type(field(/^Name/), "x");
  await user.type(field(/^What it helps with/), "y");
  await user.click(field("Work folder"));
  await user.paste(`~/${"ก".repeat(400)}`);
  await user.click(send());
  expect(within(dialog()).getByText(en["bots.folder_too_long"])).toBeVisible();
  expect(within(dialog()).queryByText(en["bots.save_failed"])).toBeNull();
  expect(sent("bots")).toHaveLength(0);
});

it("saved but the setup task cannot start (two tasks opened meanwhile): Home says it did not start", async () => {
  const user = userEvent.setup();
  const { snapshot, sent, accept } = managedBots({ bots: [] });
  await fillNew(user);
  await user.click(send());
  const saved = sent("bots")[0]!;
  accept("bots", saved.request);
  const tasks = [{ task: FIRST, request: null, phase: "ready" }, { task: "0000000000000002", request: "001122aabbccddee", phase: "ready" }];
  snapshot({ bots: saved.bots as never, tasks });
  await user.click(plusButton());
  expect(await screen.findByText(en["home.not_started"])).toBeVisible();
  expect(sent("create")).toHaveLength(0);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("closing the form while a new bot is saving starts no task and says the bot can be started from its card", async () => {
  const user = userEvent.setup();
  const { snapshot, sent, accept } = managedBots({ bots: [] });
  await fillNew(user);
  await user.click(send());
  const saved = sent("bots")[0]!;
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  accept("bots", saved.request);
  snapshot({ bots: saved.bots as never });
  expect(await screen.findByText(en["bots.saved_later"])).toBeVisible();
  expect(sent("create")).toHaveLength(0);
});

it("focus lands on a real element, not the page body, when the first bot is created from the empty-state card (Home unmounts)", async () => {
  const user = userEvent.setup();
  const { management, snapshot, sent, accept } = managedBots({ bots: [] });
  const card = document.querySelector<HTMLElement>("[data-bot-new-card]")!;
  await user.click(card);
  await user.click(within(dialog()).getByRole("button", { name: new RegExp(`^.*${en["bots.preset.blank.title"]}`) }));
  await user.type(field(/^Name/), "Accounting bot");
  await user.type(field(/^What it helps with/), "Sort receipts");
  await user.type(field(/^Rules/), SECRET);
  await user.type(field("Work folder"), "~/Accounts-2026");
  await user.click(send());
  const saved = sent("bots")[0]!;
  const list = saved.bots as { id: string }[];
  accept("bots", saved.request);
  snapshot({ bots: list as never });
  await waitFor(() => expect(sent("create")).toHaveLength(1));
  const request = sent("create")[0]!.request;
  act(() => management.frame({ type: "result", operation: "create", id: request, disposition: "accepted" }));
  snapshot({ bots: list as never, tasks: [{ task: FIRST, request, phase: "ready" }] });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(card.isConnected).toBe(false);
  await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  expect(document.activeElement).toBeInstanceOf(HTMLElement);
});

it("focus lands on a real element, not the page body, when the edit target is removed while its form is open", async () => {
  const user = userEvent.setup();
  const { snapshot } = managedBots({ bots: [BOT, BOT_TWO] });
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT_TWO.id}"] [data-bot-menu]`)!);
  await user.click(screen.getByRole("menuitem", { name: "Edit…" }));
  expect(dialog()).toHaveAccessibleName("Edit bot");
  snapshot({ bots: [BOT] });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.querySelector(`[data-bot="${BOT_TWO.id}"]`)).toBeNull();
  await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  expect(document.activeElement).toBeInstanceOf(HTMLElement);
});

// ---- #366 item 8: Create opens the folder dialog when no folder was chosen ----

async function fillAllButFolder(user: ReturnType<typeof userEvent.setup>) {
  await openNew(user);
  await user.type(field(/^Name/), "Accounting bot");
  await user.type(field(/^What it helps with/), "Sort receipts");
}

it("#366: with the native picker, Create without a folder opens the dialog and a pick creates the bot", async () => {
  const invoke = vi.fn().mockResolvedValue("/Users/a/Accounts");
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  const user = userEvent.setup();
  const { sent } = managedBots({ bots: [] });
  await fillAllButFolder(user);
  await user.click(send());
  await waitFor(() => expect(sent("bots")).toHaveLength(1));
  expect(invoke.mock.calls.filter(([command]) => command === "pick_folder")).toHaveLength(1);
  // The dialog says what it asks for through closed words only; the desktop owns the title text.
  expect(invoke).toHaveBeenCalledWith("pick_folder", { purpose: "bot_folder", lang: "en" });
  expect(within(dialog()).queryByText(en["bots.folder_required"])).toBeNull();
  const list = sent("bots")[0]!.bots as { folder: string }[];
  expect(list[0]!.folder).toBe("/Users/a/Accounts");
});

it("#366: cancelling the folder dialog creates nothing and says the folder is needed", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: vi.fn().mockResolvedValue(null) });
  const user = userEvent.setup();
  const { sent } = managedBots({ bots: [] });
  await fillAllButFolder(user);
  await user.click(send());
  expect(await within(dialog()).findByText(en["bots.folder_required"])).toBeVisible();
  expect(sent("bots")).toHaveLength(0);
  expect(within(dialog()).getByRole("button", { name: /Choose folder/ })).toHaveFocus();
});

it("#366: another missing field is asked for first: the folder dialog does not open yet", async () => {
  const invoke = vi.fn().mockResolvedValue("/Users/a/Accounts");
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  const user = userEvent.setup();
  const { sent } = managedBots({ bots: [] });
  await openNew(user);
  await user.type(field(/^Name/), "Accounting bot");
  await user.click(send());
  expect(within(dialog()).getByText(en["bots.role_required"])).toBeVisible();
  expect(invoke.mock.calls.filter(([command]) => command === "pick_folder")).toHaveLength(0);
  expect(sent("bots")).toHaveLength(0);
});

it("#366: a failed folder dialog shows the fixed picker text and creates nothing", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: vi.fn().mockRejectedValue("picker_failed") });
  const user = userEvent.setup();
  const { sent } = managedBots({ bots: [] });
  await fillAllButFolder(user);
  await user.click(send());
  expect(await within(dialog()).findByText(en["newtask.picker_failed"])).toBeVisible();
  expect(sent("bots")).toHaveLength(0);
});

it("#366: a form that became blocked or started saving while the dialog was open creates nothing", async () => {
  for (const change of [{ blocked: "home.full" }, { saving: true }]) {
    let resolve!: (path: string) => void;
    const invoke = vi.fn(() => new Promise<string>((done) => { resolve = done; }));
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
    const onSubmit = vi.fn();
    const props = { mode: "new" as const, preset: { name: "Accounting bot", role: "Sort receipts" }, onSubmit, onCancel: () => {} };
    const view = render(<BotForm {...props} />);
    await userEvent.setup().click(within(dialog()).getByRole("button", { name: "Create and start first task" }));
    await waitFor(() => expect(invoke).toHaveBeenCalled());
    view.rerender(<BotForm {...props} {...change} />);
    await act(async () => { resolve("/Users/a/Accounts"); });
    await waitFor(() => expect(document.querySelector("[data-bot-folder]")).toHaveTextContent("Accounts"));
    expect(onSubmit).not.toHaveBeenCalled();
    cleanup();
    vi.unstubAllGlobals();
    resetPickerWait(); // the next round opens the dialog again
  }
});

it("#366: a folder dialog answering after Cancel creates nothing", async () => {
  let resolve!: (path: string) => void;
  const invoke = vi.fn(() => new Promise<string>((done) => { resolve = done; }));
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  const onSubmit = vi.fn();
  const onCancel = vi.fn();
  const view = render(<BotForm mode="new" preset={{ name: "Accounting bot", role: "Sort receipts" }} onSubmit={onSubmit} onCancel={onCancel} />);
  const user = userEvent.setup();
  await user.click(within(dialog()).getByRole("button", { name: "Create and start first task" }));
  await waitFor(() => expect(invoke).toHaveBeenCalled());
  await user.click(within(dialog()).getByRole("button", { name: en["bots.cancel"] }));
  expect(onCancel).toHaveBeenCalled();
  await act(async () => { resolve("/Users/a/Accounts"); });
  expect(onSubmit).not.toHaveBeenCalled();
  view.unmount();
});

it("#366: a folder dialog answering after the form unmounted creates nothing", async () => {
  let resolve!: (path: string) => void;
  const invoke = vi.fn(() => new Promise<string>((done) => { resolve = done; }));
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  const onSubmit = vi.fn();
  const view = render(<BotForm mode="new" preset={{ name: "Accounting bot", role: "Sort receipts" }} onSubmit={onSubmit} onCancel={() => {}} />);
  await userEvent.setup().click(within(dialog()).getByRole("button", { name: "Create and start first task" }));
  await waitFor(() => expect(invoke).toHaveBeenCalled());
  view.unmount();
  await act(async () => { resolve("/Users/a/Accounts"); });
  expect(onSubmit).not.toHaveBeenCalled();
});
