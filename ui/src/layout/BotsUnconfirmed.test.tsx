// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { BOT, BOT_TWO } from "../test/bots-app";
import { FixtureSocket } from "../test/fixture-socket";
import { ManagedDeck } from "./ManagedDeck";
import { SafetyModeProvider } from "./safety";

// #393 (bots side): an `unknown` outcome (the link dropped after the send) is not a failure; the next snapshot settles it.
// Props-driven, so nothing here waits on reconnect timing.

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(() => { cleanup(); });

type Props = ComponentProps<typeof ManagedDeck>;
const base = (over: Partial<Props> = {}): Props => ({
  token: "fixture", open: () => new FixtureSocket() as unknown as WebSocket, connected: true, inFlight: false, startupFailures: [],
  create: vi.fn(), close: vi.fn(), tasks: [], bots: [BOT, BOT_TWO], botsOutcome: null,
  savingBots: false, snapshotSeq: 1, saveBots: vi.fn(() => "sent" as const), ...over,
});
const dialog = () => screen.getByRole("dialog");
const save = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT.id}"] [data-bot-menu]`)!);
  await user.click(screen.getByRole("menuitem", { name: "Edit…" }));
  await user.clear(within(dialog()).getByRole("textbox", { name: /^Name/ }));
  await user.type(within(dialog()).getByRole("textbox", { name: /^Name/ }), "Books");
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
};
const remove = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT.id}"] [data-bot-menu]`)!);
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
  await user.click(screen.getByRole("button", { name: "Remove bot" }));
};
/** The link drops with the write unanswered: the save ends `unknown` and the app is offline. */
const dropped = (view: ReturnType<typeof render>) => {
  view.rerender(<ManagedDeck {...base({ savingBots: true })} />);
  view.rerender(<ManagedDeck {...base({ connected: false, botsOutcome: "unknown", botsUnknownAt: 1 })} />);
};
const renamed = { ...BOT, name: "Books" };

it("#393: an edit whose link dropped says it is unconfirmed, then closes quietly when the next snapshot shows the change", async () => {
  const user = userEvent.setup();
  const view = render(<ManagedDeck {...base()} />);
  await save(user);
  dropped(view);
  expect(await within(dialog()).findByText(en["bots.unconfirmed"])).toBeVisible();
  expect(screen.queryByText(en["bots.save_failed"])).toBeNull();
  view.rerender(<ManagedDeck {...base({ botsOutcome: "unknown", botsUnknownAt: 1, bots: [renamed, BOT_TWO], snapshotSeq: 2 })} />);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.queryByText(en["bots.save_failed"])).toBeNull();
  expect(screen.queryByText(en["bots.unconfirmed"])).toBeNull();
});

it("#393: an edit that is not in the next snapshot says the save failed", async () => {
  const user = userEvent.setup();
  const view = render(<ManagedDeck {...base()} />);
  await save(user);
  dropped(view);
  expect(await within(dialog()).findByText(en["bots.unconfirmed"])).toBeVisible();
  view.rerender(<ManagedDeck {...base({ botsOutcome: "unknown", botsUnknownAt: 1, snapshotSeq: 2 })} />);
  expect(await within(dialog()).findByText(en["bots.save_failed"])).toBeVisible();
  expect(screen.queryByText(en["bots.unconfirmed"])).toBeNull();
});

it("#393: a removal whose link dropped waits for the next snapshot, and says nothing when the bot is gone", async () => {
  const user = userEvent.setup();
  const view = render(<ManagedDeck {...base()} />);
  await remove(user);
  dropped(view);
  expect(await screen.findByText(en["bots.unconfirmed"])).toBeVisible();
  expect(screen.queryByText(en["bots.save_failed"])).toBeNull();
  view.rerender(<ManagedDeck {...base({ botsOutcome: "unknown", botsUnknownAt: 1, bots: [BOT_TWO], snapshotSeq: 2 })} />);
  await waitFor(() => expect(screen.queryByText(en["bots.unconfirmed"])).toBeNull());
  expect(screen.queryByText(en["bots.save_failed"])).toBeNull();
});

it("#393: a removal still listed in the next snapshot says the save failed", async () => {
  const user = userEvent.setup();
  const view = render(<ManagedDeck {...base()} />);
  await remove(user);
  dropped(view);
  expect(await screen.findByText(en["bots.unconfirmed"])).toBeVisible();
  view.rerender(<ManagedDeck {...base({ botsOutcome: "unknown", botsUnknownAt: 1, snapshotSeq: 2 })} />);
  expect(await screen.findByText(en["bots.save_failed"])).toBeVisible();
});

it("#393: the unknown outcome and the reconnect snapshot arriving in one render settle at once", async () => {
  const user = userEvent.setup();
  const view = render(<ManagedDeck {...base()} />);
  await save(user);
  view.rerender(<ManagedDeck {...base({ savingBots: true })} />);
  view.rerender(<ManagedDeck {...base({ botsOutcome: "unknown", botsUnknownAt: 1, bots: [renamed, BOT_TWO], snapshotSeq: 2 })} />);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.queryByText(en["bots.save_failed"])).toBeNull();
  expect(screen.queryByText(en["bots.unconfirmed"])).toBeNull();
});

it.each([["landed", true], ["not landed", false]])("#393: an edit closed while unconfirmed (%s) settles silently, clears the pending save, and leaves a newer edit open and able to save", async (_name, landed) => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const view = render(<ManagedDeck {...base({ saveBots })} />);
  await save(user);
  dropped(view);
  expect(await within(dialog()).findByText(en["bots.unconfirmed"])).toBeVisible();
  await user.keyboard("{Escape}");
  // A replacement edit on another bot is open when the reconnect snapshot settles the old save.
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT_TWO.id}"] [data-bot-menu]`)!);
  await user.click(screen.getByRole("menuitem", { name: "Edit…" }));
  view.rerender(<ManagedDeck {...base({ saveBots, botsOutcome: "unknown", botsUnknownAt: 1, snapshotSeq: 2, bots: landed ? [renamed, BOT_TWO] : [BOT, BOT_TWO] })} />);
  expect(screen.queryByText(en["bots.save_failed"])).toBeNull();
  expect(screen.queryByText(en["bots.unconfirmed"])).toBeNull();
  expect(dialog()).toBeVisible();
  await user.clear(within(dialog()).getByRole("textbox", { name: /^Name/ }));
  await user.type(within(dialog()).getByRole("textbox", { name: /^Name/ }), "Posts");
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  expect(saveBots).toHaveBeenCalledTimes(2);
});

it("#393: closing an unrelated edit does not drop an unconfirmed Remove; the next snapshot still settles it", async () => {
  const user = userEvent.setup();
  const view = render(<ManagedDeck {...base()} />);
  await remove(user);
  dropped(view);
  expect(await screen.findByText(en["bots.unconfirmed"])).toBeVisible();
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT_TWO.id}"] [data-bot-menu]`)!);
  await user.click(screen.getByRole("menuitem", { name: "Edit…" }));
  await user.keyboard("{Escape}");
  expect(screen.getByText(en["bots.unconfirmed"])).toBeVisible();
  view.rerender(<ManagedDeck {...base({ botsOutcome: "unknown", botsUnknownAt: 1, bots: [BOT_TWO], snapshotSeq: 2 })} />);
  await waitFor(() => expect(screen.queryByText(en["bots.unconfirmed"])).toBeNull());
  expect(screen.queryByText(en["bots.save_failed"])).toBeNull();
});

it("#393: while a bot write is pending a second Remove is blocked and only one command goes out", async () => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  render(<ManagedDeck {...base({ saveBots })} />);
  await remove(user);
  expect(saveBots).toHaveBeenCalledTimes(1);
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT_TWO.id}"] [data-bot-menu]`)!);
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
  const yes = screen.getByRole("button", { name: "Remove bot" });
  expect(yes).toHaveAttribute("aria-disabled", "true");
  await user.click(yes);
  expect(saveBots).toHaveBeenCalledTimes(1);
});

it("#393: an accepted New that is absent from the first snapshot after the reconnect is dropped, no setup starts, and writes are not left blocked", async () => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const create = vi.fn();
  const view = render(<ManagedDeck {...base({ saveBots, create })} />, { wrapper: ({ children }) => <SafetyModeProvider mode="choose">{children}</SafetyModeProvider> });
  await user.click(document.querySelector<HTMLElement>("[data-bot-new]")!);
  await user.click(within(dialog()).getByRole("button", { name: new RegExp(`^.*${en["bots.preset.blank.title"]}`) }));
  await user.type(within(dialog()).getByRole("textbox", { name: /^Name/ }), "Fresh bot");
  await user.type(within(dialog()).getByRole("textbox", { name: /^What it helps with/ }), "Sort receipts");
  await user.type(within(dialog()).getByRole("textbox", { name: "Work folder" }), "~/Fresh");
  await user.click(within(dialog()).getByRole("button", { name: "Create and start first task" }));
  expect(saveBots).toHaveBeenCalledTimes(1);
  view.rerender(<ManagedDeck {...base({ saveBots, create, savingBots: true })} />);
  // Accepted, then the link dropped before its snapshot: the snapshot after it is what says whether the bot is there.
  view.rerender(<ManagedDeck {...base({ saveBots, create, connected: false, botsOutcome: "accepted", botsUnknownAt: 1 })} />);
  view.rerender(<ManagedDeck {...base({ saveBots, create, botsOutcome: "accepted", botsUnknownAt: 1, snapshotSeq: 2 })} />);
  // The draft stays and the form says why setup did not start.
  expect(within(dialog()).getByText(en["bots.setup_gone"])).toBeVisible();
  expect(within(dialog()).getByRole("textbox", { name: /^Name/ })).toHaveValue("Fresh bot");
  await user.keyboard("{Escape}");
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT.id}"] [data-bot-menu]`)!);
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
  expect(screen.getByRole("button", { name: "Remove bot" })).not.toHaveAttribute("aria-disabled");
  expect(create).not.toHaveBeenCalled();
});

it("#402: a Remove settling in the same render as the edited bot disappearing keeps bots.edit_gone", async () => {
  const user = userEvent.setup();
  const view = render(<ManagedDeck {...base()} />);
  await remove(user);
  dropped(view);
  expect(await screen.findByText(en["bots.unconfirmed"])).toBeVisible();
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT.id}"] [data-bot-menu]`)!);
  await user.click(screen.getByRole("menuitem", { name: "Edit…" }));
  view.rerender(<ManagedDeck {...base({ botsOutcome: "unknown", botsUnknownAt: 1, bots: [BOT_TWO], snapshotSeq: 2 })} />);
  expect(await screen.findByText(en["bots.edit_gone"])).toBeVisible();
  expect(screen.queryByText(en["bots.unconfirmed"])).toBeNull();
});

/** Creates a New bot through the form; resolves with the list the deck sent (the new bot last). */
async function createNew(user: ReturnType<typeof userEvent.setup>, view: ReturnType<typeof render>, saveBots: Props["saveBots"], create: Props["create"]) {
  await user.click(document.querySelector<HTMLElement>("[data-bot-new]")!);
  await user.click(within(dialog()).getByRole("button", { name: new RegExp(`^.*${en["bots.preset.blank.title"]}`) }));
  await user.type(within(dialog()).getByRole("textbox", { name: /^Name/ }), "Fresh bot");
  await user.type(within(dialog()).getByRole("textbox", { name: /^What it helps with/ }), "Sort receipts");
  await user.type(within(dialog()).getByRole("textbox", { name: "Work folder" }), "~/Fresh");
  await user.click(within(dialog()).getByRole("button", { name: "Create and start first task" }));
  const sentList = vi.mocked(saveBots!).mock.calls[0]![0];
  view.rerender(<ManagedDeck {...base({ saveBots, create, savingBots: true })} />);
  return sentList;
}
const safe = { wrapper: ({ children }: { children: React.ReactNode }) => <SafetyModeProvider mode="choose">{children}</SafetyModeProvider> };

it.each([["present", true], ["absent", false]])("#393: an accepted New whose link dropped right after a snapshot that already listed it waits for the reconnect snapshot (%s there)", async (_name, present) => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const create = vi.fn();
  const view = render(<ManagedDeck {...base({ saveBots, create })} />, safe);
  const list = await createNew(user, view, saveBots, create);
  // A snapshot sent before the result already listed the new bot; the link then dropped before the follow-up snapshot.
  view.rerender(<ManagedDeck {...base({ saveBots, create, savingBots: true, bots: list })} />);
  view.rerender(<ManagedDeck {...base({ saveBots, create, connected: false, botsOutcome: "accepted", botsUnknownAt: 1, bots: list })} />);
  expect(create).not.toHaveBeenCalled();
  expect(screen.queryByText(en["home.not_started"])).toBeNull();
  // The reconnect snapshot decides.
  view.rerender(<ManagedDeck {...base({ saveBots, create, botsOutcome: "accepted", botsUnknownAt: 1, snapshotSeq: 2, bots: present ? list : [BOT, BOT_TWO] })} />);
  await waitFor(() => expect(create).toHaveBeenCalledTimes(present ? 1 : 0));
  expect(screen.queryByText(en["home.not_started"])).toBeNull();
});

it("#393: a closed New whose link dropped after a snapshot that listed it does not say saved until the reconnect snapshot", async () => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const create = vi.fn();
  const view = render(<ManagedDeck {...base({ saveBots, create })} />, safe);
  const list = await createNew(user, view, saveBots, create);
  await user.keyboard("{Escape}");
  view.rerender(<ManagedDeck {...base({ saveBots, create, savingBots: true, bots: list })} />);
  view.rerender(<ManagedDeck {...base({ saveBots, create, connected: false, botsOutcome: "accepted", botsUnknownAt: 1, bots: list })} />);
  expect(screen.queryByText(en["bots.saved_later"])).toBeNull();
  view.rerender(<ManagedDeck {...base({ saveBots, create, botsOutcome: "accepted", botsUnknownAt: 1, snapshotSeq: 2, bots: list })} />);
  expect(await screen.findByText(en["bots.saved_later"])).toBeVisible();
});

it("#402: a failed Remove and bots.edit_gone for a different bot show together", async () => {
  const user = userEvent.setup();
  const view = render(<ManagedDeck {...base()} />);
  await remove(user);
  dropped(view);
  expect(await screen.findByText(en["bots.unconfirmed"])).toBeVisible();
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT_TWO.id}"] [data-bot-menu]`)!);
  await user.click(screen.getByRole("menuitem", { name: "Edit…" }));
  view.rerender(<ManagedDeck {...base({ botsOutcome: "unknown", botsUnknownAt: 1, bots: [BOT], snapshotSeq: 2 })} />);
  expect(await screen.findByText(en["bots.edit_gone"])).toBeVisible();
  expect(screen.getByText(en["bots.save_failed"])).toBeVisible();
});

const moved = (list: ComponentProps<typeof ManagedDeck>["bots"]) => list!.map((bot, index, all) => (index === all.length - 1 ? { ...bot, folder: "~/Elsewhere", name: "Renamed bot", emoji: "📣" } : bot));
const REQUEST = "00112233aabbccdd";
const TASK = "0000000000000001";
/** The prompt chela's first task receives: the create's request is answered with a task row, whose socket then opens. */
async function launched(view: ReturnType<typeof render>, props: Partial<Props>, sockets: FixtureSocket[], create: ReturnType<typeof vi.fn>) {
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  (create.mock.calls[0]![0] as { onRequest?: (request: string) => void }).onRequest?.(REQUEST);
  view.rerender(<ManagedDeck {...base({ ...props, tasks: [{ task: TASK, request: REQUEST, phase: "ready" }] as never })} />);
  await waitFor(() => expect(sockets.length).toBeGreaterThan(0));
  sockets.at(-1)!.onopen?.();
  await waitFor(() => expect(sockets.at(-1)!.sent.some((line) => line.includes("managed_prompt"))).toBe(true));
  return (JSON.parse(sockets.at(-1)!.sent.find((line) => line.includes("managed_prompt"))!) as { text: string }).text;
}

it("#393: after a reconnect, setup for a New uses the folder in the snapshot, not the one submitted", async () => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const create = vi.fn();
  const sockets: FixtureSocket[] = [];
  const open = () => { const socket = new FixtureSocket(); sockets.push(socket); return socket as unknown as WebSocket; };
  const view = render(<ManagedDeck {...base({ saveBots, create, open })} />, safe);
  const list = await createNew(user, view, saveBots, create);
  view.rerender(<ManagedDeck {...base({ saveBots, create, open, connected: false, botsOutcome: "accepted", botsUnknownAt: 1 })} />);
  const props = { saveBots, create, open, botsOutcome: "accepted" as const, botsUnknownAt: 1, snapshotSeq: 2, bots: moved(list) };
  view.rerender(<ManagedDeck {...base(props)} />);
  const prompt = await launched(view, props, sockets, create);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ folder: "~/Elsewhere" }));
  expect(prompt).toContain("Name: Renamed bot");
  expect(prompt).toContain("Emoji: 📣");
  expect(prompt).not.toContain("Fresh bot");
  expect(prompt).toContain("What it helps with: Sort receipts");
});

it("#393: on the normal path setup for a New also uses the bot as the snapshot lists it", async () => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const create = vi.fn();
  const sockets: FixtureSocket[] = [];
  const open = () => { const socket = new FixtureSocket(); sockets.push(socket); return socket as unknown as WebSocket; };
  const view = render(<ManagedDeck {...base({ saveBots, create, open })} />, safe);
  const list = await createNew(user, view, saveBots, create);
  const props = { saveBots, create, open, botsOutcome: "accepted" as const, bots: moved(list) };
  view.rerender(<ManagedDeck {...base(props)} />);
  const prompt = await launched(view, props, sockets, create);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ folder: "~/Elsewhere" }));
  expect(prompt).toContain("Name: Renamed bot");
  expect(prompt).toContain("Emoji: 📣");
  expect(prompt).not.toContain("Fresh bot");
});

it("#393: a New refused as stale whose link then dropped before the snapshot is settled at once: draft kept, bots.stale inline, writes unblocked", async () => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const create = vi.fn();
  const view = render(<ManagedDeck {...base({ saveBots, create })} />, safe);
  await createNew(user, view, saveBots, create);
  view.rerender(<ManagedDeck {...base({ saveBots, create, connected: false, botsOutcome: "stale", botsUnknownAt: 1 })} />);
  expect(within(dialog()).getByText(en["bots.stale"])).toBeVisible();
  expect(within(dialog()).getByRole("textbox", { name: /^Name/ })).toHaveValue("Fresh bot");
  expect(create).not.toHaveBeenCalled();
  await user.keyboard("{Escape}");
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT.id}"] [data-bot-menu]`)!);
  view.rerender(<ManagedDeck {...base({ saveBots, create, botsOutcome: "stale", botsUnknownAt: 1, snapshotSeq: 2 })} />);
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
  expect(screen.getByRole("button", { name: "Remove bot" })).not.toHaveAttribute("aria-disabled");
});

it("#393: a closed New refused as stale whose link dropped before the snapshot says bots.stale on Home", async () => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const create = vi.fn();
  const view = render(<ManagedDeck {...base({ saveBots, create })} />, safe);
  await createNew(user, view, saveBots, create);
  await user.keyboard("{Escape}");
  view.rerender(<ManagedDeck {...base({ saveBots, create, connected: false, botsOutcome: "stale", botsUnknownAt: 1 })} />);
  expect(await screen.findByText(en["bots.stale"])).toBeVisible();
});

type Link = "no drop" | "dropped before the follow-up snapshot" | "dropped after the follow-up snapshot";
const denied: [string, boolean, Link, boolean][] = [];
for (const open of [true, false]) for (const link of ["no drop", "dropped before the follow-up snapshot", "dropped after the follow-up snapshot"] as Link[]) for (const present of [true, false]) {
  denied.push([`${open ? "form open" : "form closed"}, ${link}, bot ${present ? "listed" : "absent"}`, open, link, present]);
}
it.each(denied)("#393: a denied New (%s) clears, shows the failure, and never starts setup", async (_name, formOpen, link, present) => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const create = vi.fn();
  const view = render(<ManagedDeck {...base({ saveBots, create })} />, safe);
  const list = await createNew(user, view, saveBots, create);
  if (!formOpen) await user.keyboard("{Escape}");
  // The host denied the write (it may still hold the bot in memory); the link may have dropped around the follow-up snapshot.
  const props = {
    saveBots, create, botsOutcome: "denied" as const, bots: present ? list : [BOT, BOT_TWO],
    ...(link === "no drop" ? { botsUnknownAt: undefined } : { botsUnknownAt: 1, snapshotSeq: link === "dropped after the follow-up snapshot" ? 2 : 1 }),
  };
  view.rerender(<ManagedDeck {...base({ ...props, connected: link !== "dropped before the follow-up snapshot" })} />);
  expect(await screen.findByText(en["bots.save_failed"])).toBeVisible();
  if (formOpen) expect(within(dialog()).getByRole("textbox", { name: /^Name/ })).toHaveValue("Fresh bot");
  view.rerender(<ManagedDeck {...base({ ...props, bots: list, snapshotSeq: 3 })} />); // a later snapshot lists the denied bot: it must not revive
  expect(create).not.toHaveBeenCalled();
  expect(screen.queryByText(en["bots.saved_later"])).toBeNull();
  if (formOpen) await user.keyboard("{Escape}");
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT.id}"] [data-bot-menu]`)!);
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
  expect(screen.getByRole("button", { name: "Remove bot" })).not.toHaveAttribute("aria-disabled");
});

it.each([["changed", "2"], ["identical", ""]])("#393: a retried New (%s fields) whose link dropped, and whose reconnect snapshot still shows the denied attempt's row at the same revision, is not a success", async (_name, extra) => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const create = vi.fn();
  const rev = "0000000000000001" as never;
  const view = render(<ManagedDeck {...base({ saveBots, create, botsRevision: rev })} />, safe);
  const list = await createNew(user, view, saveBots, create);
  // The first attempt was denied, but the host kept the row in memory.
  view.rerender(<ManagedDeck {...base({ saveBots, create, botsRevision: rev, botsOutcome: "denied", bots: list })} />);
  expect(await within(dialog()).findByText(en["bots.save_failed"])).toBeVisible();
  view.rerender(<ManagedDeck {...base({ saveBots, create, botsRevision: rev, bots: list })} />); // the next send clears the outcome
  if (extra) await user.type(within(dialog()).getByRole("textbox", { name: "Work folder" }), extra);
  await user.click(within(dialog()).getByRole("button", { name: "Create and start first task" }));
  expect(saveBots).toHaveBeenCalledTimes(2);
  view.rerender(<ManagedDeck {...base({ saveBots, create, botsRevision: rev, savingBots: true, bots: list })} />);
  // The link dropped before the retry reached the host: the reconnect snapshot is the old row, same revision.
  view.rerender(<ManagedDeck {...base({ saveBots, create, botsRevision: rev, connected: false, botsOutcome: "unknown", botsUnknownAt: 1, bots: list })} />);
  view.rerender(<ManagedDeck {...base({ saveBots, create, botsRevision: rev, botsOutcome: "unknown", botsUnknownAt: 1, snapshotSeq: 2, bots: list })} />);
  expect(await within(dialog()).findByText(en["bots.save_failed"])).toBeVisible();
  expect(create).not.toHaveBeenCalled();
  expect(screen.queryByText(en["bots.saved_later"])).toBeNull();
});

it("#393: an accepted retry whose stored entry matches it succeeds and starts setup even though the revision did not change", async () => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const create = vi.fn();
  const rev = "0000000000000001" as never;
  const view = render(<ManagedDeck {...base({ saveBots, create, botsRevision: rev })} />, safe);
  const list = await createNew(user, view, saveBots, create);
  view.rerender(<ManagedDeck {...base({ saveBots, create, botsRevision: rev, botsOutcome: "denied", bots: list })} />);
  expect(await within(dialog()).findByText(en["bots.save_failed"])).toBeVisible();
  view.rerender(<ManagedDeck {...base({ saveBots, create, botsRevision: rev, bots: list })} />);
  await user.click(within(dialog()).getByRole("button", { name: "Create and start first task" })); // the same fields again
  expect(saveBots).toHaveBeenCalledTimes(2);
  view.rerender(<ManagedDeck {...base({ saveBots, create, botsRevision: rev, savingBots: true, bots: list })} />);
  // A write of identical data may not move the revision; the host's explicit accept is the evidence.
  view.rerender(<ManagedDeck {...base({ saveBots, create, botsRevision: rev, botsOutcome: "accepted", bots: list })} />);
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  expect(screen.queryByText(en["bots.save_failed"])).toBeNull();
});

it("#393: a closed New retry whose reconnect snapshot shows no proof says bots.save_failed on Home", async () => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const create = vi.fn();
  const rev = "0000000000000001" as never;
  const view = render(<ManagedDeck {...base({ saveBots, create, botsRevision: rev })} />, safe);
  const list = await createNew(user, view, saveBots, create);
  view.rerender(<ManagedDeck {...base({ saveBots, create, botsRevision: rev, botsOutcome: "denied", bots: list })} />);
  expect(await within(dialog()).findByText(en["bots.save_failed"])).toBeVisible();
  view.rerender(<ManagedDeck {...base({ saveBots, create, botsRevision: rev, bots: list })} />);
  await user.click(within(dialog()).getByRole("button", { name: "Create and start first task" }));
  await user.keyboard("{Escape}");
  expect(screen.queryByText(en["bots.save_failed"])).toBeNull();
  view.rerender(<ManagedDeck {...base({ saveBots, create, botsRevision: rev, savingBots: true, bots: list })} />);
  view.rerender(<ManagedDeck {...base({ saveBots, create, botsRevision: rev, connected: false, botsOutcome: "unknown", botsUnknownAt: 1, bots: list })} />);
  view.rerender(<ManagedDeck {...base({ saveBots, create, botsRevision: rev, botsOutcome: "unknown", botsUnknownAt: 1, snapshotSeq: 2, bots: list })} />);
  expect(await screen.findByText(en["bots.save_failed"])).toBeVisible();
  expect(create).not.toHaveBeenCalled();
});

it("#393: an Edit retry fenced on an older revision than the list it was sent from is not a success when the reconnect shows the first attempt's row", async () => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const R1 = "0000000000000001" as never;
  const R2 = "0000000000000002" as never;
  const view = render(<ManagedDeck {...base({ saveBots, botsRevision: R1 })} />);
  await save(user); // opens on R1, saves "Books"
  expect(saveBots).toHaveBeenCalledTimes(1);
  // Denied, but the host kept the change in memory: the list is now at R2 with the renamed row. The form still holds R1.
  view.rerender(<ManagedDeck {...base({ saveBots, botsRevision: R2, botsOutcome: "denied", bots: [renamed, BOT_TWO] })} />);
  expect(await within(dialog()).findByText(en["bots.save_failed"])).toBeVisible();
  view.rerender(<ManagedDeck {...base({ saveBots, botsRevision: R2, bots: [renamed, BOT_TWO] })} />);
  await user.click(within(dialog()).getByRole("button", { name: "Save" }));
  expect(saveBots).toHaveBeenCalledTimes(2);
  expect(saveBots).toHaveBeenLastCalledWith(expect.anything(), R1); // it could never pass the fence
  view.rerender(<ManagedDeck {...base({ saveBots, botsRevision: R2, savingBots: true, bots: [renamed, BOT_TWO] })} />);
  view.rerender(<ManagedDeck {...base({ saveBots, botsRevision: R2, connected: false, botsOutcome: "unknown", botsUnknownAt: 1, bots: [renamed, BOT_TWO] })} />);
  view.rerender(<ManagedDeck {...base({ saveBots, botsRevision: R2, botsOutcome: "unknown", botsUnknownAt: 1, snapshotSeq: 2, bots: [renamed, BOT_TWO] })} />);
  expect(await within(dialog()).findByText(en["bots.save_failed"])).toBeVisible();
});
