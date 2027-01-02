// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { resetPickerWait } from "../bridge/desktop";
import { plusButton } from "../test/header";
import { BotForm } from "./BotForm";
import { BOT, BOT_TWO, FIRST, managedBots, openBots, OTHER_MODEL } from "../test/bots-app";
import { FIXTURE_REVISION } from "../test/fixture-socket";

const R2 = "0000000000000002";
/** A snapshot of the bot list at an explicit revision (the test helper's own snapshot carries the default one). */
const listAt = (management: { frame: (value: object) => void }, bots: object[], revision: string) => act(() => management.frame({
  type: "snapshot", tasks: [], sandbox_choice: true, recent_folders: ["~/Downloads"], models: [], default_model: null, bots, bots_revision: revision,
}));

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

// #601: once the held setup prompt is edited, the bubble and the card show what is sent.
it.each(["sent", "not sent", "not sent while still edited"] as const)("an edited setup message that is %s shows the words that go out", async (how) => {
  const user = userEvent.setup();
  const { snapshot, task, sent, accept } = managedBots({ bots: [] });
  await fillNew(user);
  await user.click(send());
  const saved = sent("bots")[0]!;
  const list = saved.bots as { id: string }[];
  accept("bots", saved.request);
  snapshot({ bots: list as never });
  await waitFor(() => expect(sent("create")).toHaveLength(1));
  const request = sent("create")[0]!.request;
  accept("create", request);
  const row = { task: FIRST, request, phase: "ready" };
  snapshot({ bots: list as never, tasks: [row] });
  const socket = task(FIRST);
  // Held: its events were lost before it could be written.
  act(() => { socket.onopen?.(); socket.frame({ type: "error", code: "events_lost" }); });
  act(() => socket.frame({ type: "task_info", folder: "~/Accounts-2026", sandbox: "workspace-write", model: "agent/claude-sonnet-5", provider: "claude_code", skills: null, connectors: null, confined: true }));
  const queue = await screen.findByRole("region", { name: /^Paused \(1\)/ });
  await user.click(within(queue).getByRole("button", { name: "Edit waiting message 1" }));
  const field = within(queue).getByRole("textbox", { name: "Waiting message 1" });
  await user.clear(field);
  await user.type(field, "Just say hello");
  if (how !== "not sent while still edited") await user.click(within(queue).getByRole("button", { name: en["queue.save"] }));
  if (how === "sent") {
    await user.click(within(queue).getByRole("button", { name: en["queue.resume"] }));
    const prompts = () => socket.sent.filter((line) => line.includes("managed_prompt"));
    await waitFor(() => expect(prompts()).toHaveLength(1));
    expect((JSON.parse(prompts()[0]!) as { text: string }).text).toBe("Just say hello");
    expect(within(screen.getByRole("log")).getByText("Just say hello")).toBeVisible();
  } else {
    snapshot({ bots: list as never, tasks: [{ ...row, phase: "failed" }] });
    const card = await screen.findByRole("region", { name: en["notsent.title"] });
    expect(card.querySelector("[data-held-text]")).toHaveTextContent(/^Just say hello$/);
  }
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

it("#369: a stale new-bot save says so, keeps the draft, sends nothing again, and a manual Create is built from the latest list", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [] });
  await fillNew(user);
  await user.click(send());
  expect(sent("bots")[0]).toMatchObject({ base: FIXTURE_REVISION });
  listAt(management, [BOT_TWO], R2); // the list changed while the save was on its way
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition: "stale" }));
  expect(await within(dialog()).findByText(en["bots.stale"])).toBeVisible();
  expect(sent("create")).toHaveLength(0);
  expect(sent("bots")).toHaveLength(1); // nothing is resent by itself
  expect(field(/^Name/)).toHaveValue("Accounting bot");
  await user.click(send());
  expect(sent("bots")).toHaveLength(2);
  const retry = sent("bots")[1] as { base: string; bots: { id: string }[] };
  expect(retry.base).toBe(R2);
  expect(retry.bots.map((bot) => bot.id)).toContain(BOT_TWO.id);
  expect(retry.bots).toHaveLength(2);
});

it("#369: a stale new-bot save after the form was closed is said on Home, not dropped silently", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [] });
  await fillNew(user);
  await user.click(send());
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition: "stale" }));
  expect(await screen.findByText(en["bots.stale"])).toBeVisible();
  expect(sent("create")).toHaveLength(0);
  expect(sent("bots")).toHaveLength(1);
});

it("F1: with two tasks open Create is blocked and says why", async () => {
  const user = userEvent.setup();
  const tasks = [{ task: FIRST, request: null, phase: "ready" }, { task: "0000000000000002", request: "001122aabbccddee", phase: "ready" }];
  const { sent } = managedBots({ bots: [], tasks });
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

// WebKit does not focus a button the mouse clicked, so focus falls to the body (#426).
const loseFocus = () => { (document.activeElement as HTMLElement | null)?.blur(); expect(document.activeElement).toBe(document.body); };

it("#426: Escape closes the form when focus fell to the page body after a click, and focus returns to the opener", async () => {
  const user = userEvent.setup();
  const { sent } = managedBots({ bots: [] });
  const opener = newBot();
  await openNew(user);
  await user.click(within(dialog()).getByRole("button", { name: "Cancel" }).previousElementSibling ?? dialog());
  loseFocus();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(sent("bots")).toHaveLength(0);
  expect(document.activeElement).toBe(opener);
});

it("#426: Escape with focus on the body still ignores an input-method Escape and one another handler already took", async () => {
  const user = userEvent.setup();
  managedBots({ bots: [] });
  await openNew(user);
  loseFocus();
  fireEvent.keyDown(document.body, { key: "Escape", isComposing: true });
  fireEvent.keyDown(document.body, { key: "Escape", keyCode: 229 });
  const taken = (event: Event) => event.preventDefault();
  document.addEventListener("keydown", taken, true); // runs before the form's own listener
  fireEvent.keyDown(document.body, { key: "Escape" });
  document.removeEventListener("keydown", taken, true);
  expect(dialog()).toBeVisible();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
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

const BOT_THREE = { ...BOT_TWO, id: "b0000000-0000-4000-8000-000000000003", name: "Blog bot" };
const openEdit = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT.id}"] [data-bot-menu]`)!);
  await user.click(screen.getByRole("menuitem", { name: "Edit…" }));
};

it("#369/#404: a stale edit is pinned to the list the form opened on, keeps the form open with the draft, says so with Apply my change again, adopts the host's list, and is not resent", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [BOT] });
  await openEdit(user);
  listAt(management, [BOT, BOT_TWO], R2); // another bot was added elsewhere while the form is open
  await user.clear(field(/^Name/));
  await user.type(field(/^Name/), "Books");
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  expect(sent("bots")).toHaveLength(1);
  expect(sent("bots")[0]).toMatchObject({ base: FIXTURE_REVISION }); // the revision the form opened on, not R2
  management.manual = true; // the snapshot after the result is scripted below
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition: "stale" }));
  listAt(management, [BOT, BOT_TWO, BOT_THREE], "0000000000000003"); // a distinct list: the host's, not the one the form saw
  // #404: the form stays open (it closed and said so on Home before) and keeps what the person typed.
  expect(await within(dialog()).findByRole("button", { name: en["settings.apply_again"] })).toBeVisible();
  expect(within(dialog()).getAllByText(en["bots.stale"]).length).toBeGreaterThan(0);
  expect(field(/^Name/)).toHaveValue("Books");
  expect(document.querySelector(`[data-bot="${BOT_THREE.id}"]`)).not.toBeNull(); // the host's list is on the page behind the form
  expect(document.querySelector(`[data-bot="${BOT.id}"]`)).toHaveTextContent("Accounting bot"); // the refused name is not saved
  expect(sent("bots")).toHaveLength(1); // never resent by itself
});

const staleEdit = async (user: ReturnType<typeof userEvent.setup>, hostBots: object[] = [BOT, BOT_TWO]) => {
  const ctx = managedBots({ bots: [BOT, BOT_TWO] });
  await openEdit(user);
  await user.clear(field(/^Name/));
  await user.type(field(/^Name/), "Books");
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  ctx.management.manual = true;
  act(() => ctx.management.frame({ type: "result", operation: "bots", id: ctx.sent("bots")[0]!.request, disposition: "stale" }));
  listAt(ctx.management, hostBots, R2);
  await within(dialog()).findByRole("button", { name: en["settings.apply_again"] });
  return ctx;
};

it("#404: Apply my change again sends only the edited fields over the latest bot with the latest revision", async () => {
  const user = userEvent.setup();
  const { sent } = await staleEdit(user, [{ ...BOT, model: OTHER_MODEL.id }, BOT_TWO]); // the model changed elsewhere
  await user.click(within(dialog()).getByRole("button", { name: en["settings.apply_again"] }));
  expect(sent("bots")).toHaveLength(2);
  expect(sent("bots")[1]).toMatchObject({ base: R2 });
  const list = sent("bots")[1]!.bots as { id: string; name: string; model: string | null; folder: string }[];
  expect(list.find((bot) => bot.id === BOT.id)).toMatchObject({ name: "Books", model: OTHER_MODEL.id, folder: BOT.folder });
  expect(list.find((bot) => bot.id === BOT_TWO.id)).toMatchObject({ name: BOT_TWO.name });
});

it("#404: while the action is offered, Save takes the same rebased path", async () => {
  const user = userEvent.setup();
  const { sent } = await staleEdit(user, [{ ...BOT, model: OTHER_MODEL.id }, BOT_TWO]);
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  expect(sent("bots")).toHaveLength(2);
  expect(sent("bots")[1]).toMatchObject({ base: R2 });
  expect((sent("bots")[1]!.bots as { id: string; model: string }[]).find((bot) => bot.id === BOT.id)).toMatchObject({ model: OTHER_MODEL.id });
});

it("#404: an accepted re-apply closes the form", async () => {
  const user = userEvent.setup();
  const { management, sent } = await staleEdit(user);
  await user.click(within(dialog()).getByRole("button", { name: en["settings.apply_again"] }));
  expect(within(dialog()).getByRole("button", { name: en["settings.applying"] })).toHaveAttribute("aria-disabled", "true"); // the action says Applying…
  expect(within(dialog()).getByRole("button", { name: en["bots.saving"] })).toBeInTheDocument(); // Save keeps its own label
  // Record the order of what the page does as the form closes: the status text must come after `inert` is gone.
  const order: string[] = [];
  const watcher = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "attributes" && record.attributeName === "inert" && !(record.target as Element).hasAttribute("inert")) order.push("inert-removed");
      if (record.type === "childList" && (record.target as Element).hasAttribute?.("data-bot-applied") && (record.target as Element).textContent) order.push("text");
      if (record.type === "characterData" && (record.target.parentElement as Element | null)?.hasAttribute("data-bot-applied")) order.push("text");
    }
  });
  watcher.observe(document.body, { attributes: true, childList: true, characterData: true, subtree: true });
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[1]!.request, disposition: "accepted" }));
  listAt(management, [{ ...BOT, name: "Books" }, BOT_TWO], "0000000000000003");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.querySelector(`[data-bot="${BOT.id}"]`)).toHaveTextContent("Books");
  // The one always-mounted status outside the form announces it, since the form's own live region goes with it.
  expect(document.querySelector("[data-bot-applied]")).toHaveTextContent(en["settings.applied"]);
  order.push(...watcher.takeRecords().flatMap((record) => (record.type === "childList" && (record.target as Element).hasAttribute?.("data-bot-applied") ? ["text"] : [])));
  watcher.disconnect();
  expect(order.indexOf("inert-removed")).toBeGreaterThanOrEqual(0);
  expect(order.indexOf("text")).toBeGreaterThan(order.indexOf("inert-removed")); // spoken only once the page is no longer inert
  expect(document.querySelector("[data-bot-applied]")!.closest("[inert]")).toBeNull();
});

it("#404: a re-apply refused stale again remounts the form with the host's bot and says it can no longer apply, with no button", async () => {
  const user = userEvent.setup();
  const { management, sent } = await staleEdit(user);
  await user.click(within(dialog()).getByRole("button", { name: en["settings.apply_again"] }));
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[1]!.request, disposition: "stale" }));
  listAt(management, [{ ...BOT, name: "Ledger bot" }, BOT_TWO], "0000000000000003");
  expect(await within(dialog()).findAllByText(en["bots.stale_gone"])).not.toHaveLength(0);
  expect(within(dialog()).queryByRole("button", { name: en["settings.apply_again"] })).toBeNull();
  expect(field(/^Name/)).toHaveValue("Ledger bot"); // what the host saved
  expect(sent("bots")).toHaveLength(2); // never resent
});

it("#404: a closed edit's stale stays silent (unchanged)", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [BOT, BOT_TWO] });
  await openEdit(user);
  await user.clear(field(/^Name/));
  await user.type(field(/^Name/), "Books");
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  await user.keyboard("{Escape}");
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition: "stale" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText(en["bots.stale"])).toBeNull();
  expect(screen.queryByRole("button", { name: en["settings.apply_again"] })).toBeNull();
});

it("#369: closing an edit form while it saves settles a stale result silently, and leaves a newer form open", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [BOT, BOT_TWO] });
  await openEdit(user);
  await user.clear(field(/^Name/));
  await user.type(field(/^Name/), "Books");
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  await user.keyboard("{Escape}");
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT_TWO.id}"] [data-bot-menu]`)!);
  await user.click(screen.getByRole("menuitem", { name: "Edit…" })); // a replacement form is open when the result arrives
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition: "stale" }));
  expect(screen.queryByText(en["bots.stale"])).toBeNull(); // the owner's decision: a closed edit says nothing
  expect(dialog()).toBeVisible();
  expect(field(/^Name/)).toHaveValue("Social bot");
  expect(sent("bots")).toHaveLength(1);
});

it("#369: a stale edit whose form closed because its bot was removed does not close a form opened since", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [BOT, BOT_TWO] });
  await openEdit(user);
  await user.clear(field(/^Name/));
  await user.type(field(/^Name/), "Books");
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  listAt(management, [BOT_TWO], R2); // the bot being edited is gone: its form closes by itself
  expect(screen.queryByRole("dialog")).toBeNull();
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT_TWO.id}"] [data-bot-menu]`)!);
  await user.click(screen.getByRole("menuitem", { name: "Edit…" }));
  await user.type(field(/^Name/), " draft");
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition: "stale" }));
  expect(await screen.findByText(en["bots.edit_gone"])).toBeVisible(); // said once, when the bot went; the stale result adds nothing
  expect(screen.queryByText(en["bots.stale"])).toBeNull();
  expect(dialog()).toBeVisible();
  expect(field(/^Name/)).toHaveValue("Social bot draft"); // the draft survives
});

it("#369: an accepted edit whose form was closed meanwhile shows nothing and closes nothing", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [BOT, BOT_TWO] });
  await openEdit(user);
  await user.clear(field(/^Name/));
  await user.type(field(/^Name/), "Books");
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  await user.keyboard("{Escape}");
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT_TWO.id}"] [data-bot-menu]`)!);
  await user.click(screen.getByRole("menuitem", { name: "Edit…" })); // open before the result
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition: "accepted" }));
  expect(dialog()).toBeVisible();
  expect(screen.queryByText(en["bots.stale"])).toBeNull();
});

// #401: a form closed while its save is on the way still says how it ended, on Home. A closed Edit refused as `stale` stays silent (owner's decision, #369 above).
it.each([["denied", "bots.save_failed"], ["busy", "tabs.reason.busy"]] as const)("#401: a closed Edit refused as %s says so on Home", async (disposition, key) => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [BOT, BOT_TWO] });
  await openEdit(user);
  await user.clear(field(/^Name/));
  await user.type(field(/^Name/), "Books");
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  act(() => management.frame(disposition === "busy" ? { type: "rejected", reason: "busy" } : { type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition }));
  expect(await screen.findByText(en[key])).toBeVisible();
  expect(sent("bots")).toHaveLength(1);
});

it("#401: a closed Edit refused as busy is a bot-write notice: the next bot write clears it, an unrelated Home error stays", async () => {
  const user = userEvent.setup();
  const { management, sent, accept } = managedBots({ bots: [BOT, BOT_TWO], screen: "home" });
  // An unrelated Home error first (a refused create).
  await user.type(screen.getByRole("textbox", { name: "Message to chela" }), "Tidy this folder{Enter}");
  act(() => management.frame({ type: "rejected", reason: "folder_missing" }));
  const homeError = () => document.getElementById("home-error")!;
  const notice = () => document.querySelector("[data-bot-notice]");
  await waitFor(() => expect(homeError()).toHaveTextContent(en["folder.error.missing"]));
  openBots();
  await openEdit(user);
  await user.clear(field(/^Name/));
  await user.type(field(/^Name/), "Books");
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  await user.keyboard("{Escape}");
  act(() => management.frame({ type: "rejected", reason: "busy" }));
  await waitFor(() => expect(notice()).toHaveTextContent(en["tabs.reason.busy"]));
  // The retry: reopen, save again, the host accepts.
  await openEdit(user);
  await user.clear(field(/^Name/));
  await user.type(field(/^Name/), "Books");
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  expect(notice()).toBeNull(); // gone as soon as the new write is under way
  accept("bots", sent("bots")[1]!.request);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(notice()).toBeNull();
  // The same line, now drawn on the Bots screen.
  expect(document.getElementById("bots-error")).toHaveTextContent(en["folder.error.missing"]);
});

it.each([["denied", "bots.save_failed"], ["busy", "tabs.reason.busy"]] as const)("#401: a closed New refused as %s says so on Home and starts nothing", async (disposition, key) => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [] });
  await fillNew(user);
  await user.click(send());
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  act(() => management.frame(disposition === "busy" ? { type: "rejected", reason: "busy" } : { type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition }));
  expect(await screen.findByText(en[key])).toBeVisible();
  expect(sent("create")).toHaveLength(0);
});

it("#401: a closed Edit whose bot was removed stays silent (no save_failed)", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [BOT, BOT_TWO] });
  await openEdit(user);
  await user.clear(field(/^Name/));
  await user.type(field(/^Name/), "Books");
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  await user.keyboard("{Escape}");
  listAt(management, [BOT_TWO], R2);
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition: "denied" }));
  // The form was already closed, so the bot going away says nothing either, and the refusal adds no failure line.
  expect(screen.queryByText(en["bots.save_failed"])).toBeNull();
  expect(screen.queryByText(en["bots.edit_gone"])).toBeNull();
  expect(document.querySelector(`[data-bot="${BOT.id}"]`)).toBeNull(); // the list did move on, so the settle ran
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
  const card = document.querySelector<HTMLElement>("[data-bot-new]")!;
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

const savedName = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  await user.clear(field(/^Name/));
  await user.type(field(/^Name/), name);
};

it("#389: an edit sends an untouched folder byte-identical, even when it carries padding", async () => {
  const user = userEvent.setup();
  const padded = { ...BOT, folder: `${BOT.folder} ` };
  const { sent } = managedBots({ bots: [padded] });
  await openEdit(user);
  await savedName(user, "Books");
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  expect(sent("bots")).toHaveLength(1);
  expect((sent("bots")[0]!.bots as { folder: string }[])[0]!.folder).toBe(padded.folder);
});

it("#389: a folder the person did change is trimmed, and the untouched name stays as stored", async () => {
  const user = userEvent.setup();
  const padded = { ...BOT, folder: `${BOT.folder} ` };
  const { sent } = managedBots({ bots: [padded] });
  await openEdit(user);
  await user.clear(field("Work folder"));
  await user.type(field("Work folder"), "/Users/somchai/Other ");
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  expect(sent("bots")).toHaveLength(1);
  expect(sent("bots")[0]!.bots).toEqual([{ ...BOT, folder: "/Users/somchai/Other" }]);
});

it("#389: Save with nothing changed sends no command and closes the form", async () => {
  const user = userEvent.setup();
  const { sent } = managedBots({ bots: [BOT] });
  await openEdit(user);
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  expect(sent("bots")).toHaveLength(0);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("#391: a wire busy answer to an edit says busy, never that the save failed", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [BOT] });
  await openEdit(user);
  await savedName(user, "Books");
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  expect(sent("bots")).toHaveLength(1);
  act(() => management.frame({ type: "rejected", reason: "busy" }));
  expect(await within(dialog()).findByText(en["tabs.reason.busy"])).toBeVisible();
  expect(screen.queryByText(en["bots.save_failed"])).toBeNull();
});

it("#402: when the bot being edited disappears, Home says why the form closed", async () => {
  const user = userEvent.setup();
  const { management } = managedBots({ bots: [BOT, BOT_TWO] });
  await openEdit(user);
  listAt(management, [BOT_TWO], R2);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(await screen.findByText(en["bots.edit_gone"])).toBeVisible();
});

it("#389: an untouched form sends nothing even after the bot was renamed elsewhere while it was open", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [BOT] });
  await openEdit(user);
  listAt(management, [{ ...BOT, name: "Renamed elsewhere" }], R2);
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  expect(sent("bots")).toHaveLength(0);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("#402: when the stale result and the removal of the edited bot arrive together, Home says the bot is gone", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [BOT, BOT_TWO] });
  await openEdit(user);
  await user.clear(field(/^Name/));
  await user.type(field(/^Name/), "Books");
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  management.manual = true;
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition: "stale" }));
  listAt(management, [BOT_TWO], R2);
  expect(await screen.findByText(en["bots.edit_gone"])).toBeVisible();
  expect(screen.queryByText(en["bots.stale"])).toBeNull();
});

it("#393: an accepted New that another lease removed (no link drop) is dropped by the newer revision: no setup, writes unblocked", async () => {
  const user = userEvent.setup();
  const { management, sent, accept } = managedBots({ bots: [] });
  await fillNew(user);
  await user.click(send());
  accept("bots", sent("bots")[0]!.request);
  // The interim snapshot after the result is at the revision the write was built from: not yet the host's answer.
  expect(within(dialog()).getByText(en["tabs.reason.busy"])).toBeVisible();
  listAt(management, [], R2); // the post-write list was changed again by another lease: the bot is gone
  expect(within(dialog()).queryByText(en["tabs.reason.busy"])).toBeNull();
  expect(sent("create")).toHaveLength(0);
  // The draft stays and the form says why setup did not start.
  expect(within(dialog()).getByText(en["bots.setup_gone"])).toBeVisible();
  expect(field(/^Name/)).toHaveValue("Accounting bot");
});

const FILLER = (n: number) => Array.from({ length: n }, (_, i) => ({ ...BOT_TWO, id: `b0000000-0000-4000-8000-0000000001${i}0`, name: `Filler ${i}` }));

it("#393: retrying a denied New replaces the copy the host kept, so the list never holds the bot twice", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [] });
  await fillNew(user);
  await user.click(send());
  const first = (sent("bots")[0]!.bots as { id: string }[])[0]!;
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition: "denied" }));
  expect(await within(dialog()).findByText(en["bots.save_failed"])).toBeVisible();
  listAt(management, [first], R2); // the host kept it in memory
  await user.click(send());
  expect(sent("bots")).toHaveLength(2);
  expect(sent("bots")[1]).toMatchObject({ base: R2 });
  expect((sent("bots")[1]!.bots as { id: string }[]).map((bot) => bot.id)).toEqual([first.id]);
});

it("#393: retrying a denied New whose kept copy fills the last slot is allowed", async () => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: FILLER(5) });
  await fillNew(user);
  await user.click(send());
  const first = (sent("bots")[0]!.bots as { id: string }[])[5]!;
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition: "denied" }));
  expect(await within(dialog()).findByText(en["bots.save_failed"])).toBeVisible();
  listAt(management, [...FILLER(5), first], R2); // six listed, the sixth is the kept copy
  expect(within(dialog()).queryByText(en["bots.limit"])).toBeNull();
  await user.click(send());
  expect(sent("bots")).toHaveLength(2);
  expect(sent("bots")[1]!.bots as unknown[]).toHaveLength(6);
});

it.each(["busy", "invalid"])("#393: a retried New rejected as %s keeps the draft open and starts no setup, even though the first attempt's copy is listed", async (reason) => {
  const user = userEvent.setup();
  const { management, sent } = managedBots({ bots: [] });
  await fillNew(user);
  await user.click(send());
  const first = (sent("bots")[0]!.bots as { id: string }[])[0]!;
  act(() => management.frame({ type: "result", operation: "bots", id: sent("bots")[0]!.request, disposition: "denied" }));
  expect(await within(dialog()).findByText(en["bots.save_failed"])).toBeVisible();
  listAt(management, [first], R2); // the host kept it in memory
  await user.type(field("Work folder"), "2");
  await user.click(send());
  expect(sent("bots")).toHaveLength(2);
  act(() => management.frame({ type: "rejected", reason }));
  await waitFor(() => expect(within(dialog()).getByRole("textbox", { name: "Work folder" })).toHaveValue("~/Accounts-20262"));
  expect(dialog()).toBeVisible();
  expect(sent("create")).toHaveLength(0);
});
