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
