// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { BOT, FIRST, managedBots } from "../test/bots-app";
import { startFromHome } from "../test/header";
import { SAVE_NOTES_PROMPT } from "../bots/setup-prompt";

// #356 PR-3: closing a bot's task first asks the bot to save its notes. Waits are on frames and on what the page shows.

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(() => { cleanup(); });

const box = () => screen.getByRole("textbox");
const closeButton = () => document.querySelector<HTMLButtonElement>(`#panel-${FIRST} [data-task-action="close"]`)!;
const prompts = (socket: { sent: string[] }) => socket.sent.map((l) => JSON.parse(l) as Record<string, unknown>).filter((f) => f.type === "managed_prompt");

/** A task that has sent its first message and was answered, so Close has notes to ask for. */
async function openTask(bot: boolean) {
  const user = userEvent.setup();
  const app = managedBots();
  if (bot) {
    await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT.id}"] [data-bot-select]`)!);
    await user.type(box(), "Sort{Enter}");
  } else {
    await startFromHome(user, { screen, within }, "~/project", "Sort");
  }
  await waitFor(() => expect(app.sent("create")).toHaveLength(1));
  const request = app.sent("create")[0]!.request;
  app.accept("create", request);
  app.snapshot({ tasks: [{ task: FIRST, request, phase: "ready" }] });
  const socket = app.task(FIRST);
  act(() => socket.onopen?.());
  await waitFor(() => expect(prompts(socket)).toHaveLength(1));
  act(() => {
    socket.frame({ type: "task_info", folder: BOT.folder, sandbox: "workspace-write", model: null, provider: "other", skills: null, connectors: null, confined: true });
    socket.frame({ type: "managed_prompt_queued", id: prompts(socket)[0]!.id });
    socket.frame({ type: "turn_started" });
    socket.frame({ type: "text", text: "Sorted" });
    socket.frame({ type: "turn_ended", stop_reason: "done" });
  });
  return { user, app, socket };
}

/** The panel's own status / alert line (the tooltip repeats the text, hidden). */
const line = (role: "status" | "alert") => document.querySelector(`p.shrink-0[role="${role}"]`);
const menuButton = () => screen.getByRole("button", { name: /More actions/ });

it("N1/N2/N9: Close sends the hidden prompt, says it is saving and cannot be pressed twice, and closes after a clean turn", async () => {
  const { user, app, socket } = await openTask(true);
  expect(closeButton()).toHaveAccessibleName("Save notes and close Task 1");
  await user.click(closeButton());
  await waitFor(() => expect(prompts(socket)).toHaveLength(2));
  expect(prompts(socket)[1]!.text).toBe(SAVE_NOTES_PROMPT);
  expect(screen.getByText(en["bots.saving_notes_bubble"])).toBeVisible();
  expect(document.body).not.toHaveTextContent("Only write inside memory/");
  await waitFor(() => expect(line("status")).toHaveTextContent(en["bots.saving_notes"]));
  expect(app.sent("close")).toHaveLength(0);
  // N9: pressing again while saving sends nothing more.
  await user.click(closeButton());
  expect(prompts(socket)).toHaveLength(2);
  expect(app.sent("close")).toHaveLength(0);
  act(() => {
    socket.frame({ type: "managed_prompt_queued", id: prompts(socket)[1]!.id });
    socket.frame({ type: "turn_started" });
    socket.frame({ type: "text", text: "Saved." });
    socket.frame({ type: "turn_ended", stop_reason: "done" });
  });
  await waitFor(() => expect(app.sent("close")).toHaveLength(1));
  expect(app.sent("close")[0]).toMatchObject({ task: FIRST });
});

it("N3: a failed save keeps the task open and says the notes were not saved", async () => {
  const { user, app, socket } = await openTask(true);
  await user.click(closeButton());
  await waitFor(() => expect(prompts(socket)).toHaveLength(2));
  act(() => {
    socket.frame({ type: "managed_prompt_queued", id: prompts(socket)[1]!.id });
    socket.frame({ type: "turn_started" });
    socket.frame({ type: "turn_ended", stop_reason: "interrupted" });
  });
  await waitFor(() => expect(line("alert")).toHaveTextContent(en["bots.notes_not_saved"]));
  expect(app.sent("close")).toHaveLength(0);
  expect(line("status")).toBeNull();
});

it("N7: Close without saving notes closes at once, even while saving", async () => {
  const { user, app, socket } = await openTask(true);
  await user.click(closeButton());
  await waitFor(() => expect(prompts(socket)).toHaveLength(2));
  await user.click(menuButton());
  await user.click(screen.getByRole("menuitem", { name: en["bots.close_without_notes"] }));
  await waitFor(() => expect(app.sent("close")).toHaveLength(1));
  expect(prompts(socket)).toHaveLength(2);
});

it("N7: the menu item closes at once with no prompt when nothing is saving", async () => {
  const { user, app, socket } = await openTask(true);
  await user.click(menuButton());
  await user.click(screen.getByRole("menuitem", { name: en["bots.close_without_notes"] }));
  await waitFor(() => expect(app.sent("close")).toHaveLength(1));
  expect(prompts(socket)).toHaveLength(1);
});

it("N7/N8: a task that is not a bot's has no such menu item and closes as before, with no prompt", async () => {
  const { user, app, socket } = await openTask(false);
  expect(closeButton()).toHaveAccessibleName("Close Task 1");
  await user.click(menuButton());
  expect(screen.queryByRole("menuitem", { name: en["bots.close_without_notes"] })).toBeNull();
  await user.keyboard("{Escape}");
  await user.click(closeButton());
  await waitFor(() => expect(app.sent("close")).toHaveLength(1));
  expect(prompts(socket)).toHaveLength(1);
});

it("Thai: the Close name and the menu item use the Thai text", async () => {
  await i18n.changeLanguage("th");
  const { user } = await openTask(true);
  expect(closeButton()).toHaveAccessibleName(th["bots.close_save"].replace("{{number}}", "1"));
  await user.click(document.querySelector<HTMLElement>(`#panel-${FIRST} [aria-haspopup="menu"]`)!);
  expect(screen.getByRole("menuitem", { name: th["bots.close_without_notes"] })).toBeVisible();
});
