// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { ManagedApp } from "../ManagedApp";
import { BOT, BOT_TWO, DEFAULT_MODEL } from "../test/bots-app";
import { FixtureSocket } from "../test/fixture-socket";
import { ManagedDeck } from "./ManagedDeck";
import { SafetyModeProvider } from "./safety";

// #416: the management link gave up while the bot form (a modal; everything behind it is inert) is open. The form offers
// Try again itself, keeps what the person typed, and never sends the save again after the reconnect.
// Props-driven, so nothing here waits on reconnect timing; the one ManagedApp test drives its timers explicitly.

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

type Props = ComponentProps<typeof ManagedDeck>;
const base = (over: Partial<Props> = {}): Props => ({
  token: "fixture", open: () => new FixtureSocket() as unknown as WebSocket, connected: true, inFlight: false, startupFailures: [],
  create: vi.fn(), close: vi.fn(), tasks: [], bots: [BOT, BOT_TWO], botsOutcome: null,
  savingBots: false, snapshotSeq: 1, saveBots: vi.fn(() => "sent" as const), ...over,
});
const dialog = () => screen.getByRole("dialog");
const nameBox = () => within(dialog()).getByRole("textbox", { name: /^Name/ });
const openEdit = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT.id}"] [data-bot-menu]`)!);
  await user.click(screen.getByRole("menuitem", { name: "Edit…" }));
};
const rename = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.clear(nameBox());
  await user.type(nameBox(), "Books");
};
const save = (user: ReturnType<typeof userEvent.setup>) => user.click(within(dialog()).getByRole("button", { name: "Save" }));
/** The save was sent and the link dropped before its answer: `unknown`, offline. */
const dropped = (view: ReturnType<typeof render>, over: Partial<Props> = {}) => {
  view.rerender(<ManagedDeck {...base({ savingBots: true, ...over })} />);
  view.rerender(<ManagedDeck {...base({ connected: false, botsOutcome: "unknown", botsUnknownAt: 1, ...over })} />);
};
const lostNotice = () => dialog().querySelector<HTMLElement>("[data-bot-link-lost]");
const tryAgain = () => within(dialog()).getByRole("button", { name: en["status.retry"] });

it("#416: a save with no answer, then the link gives up: the notice says it could not confirm, with Try again inside the form", async () => {
  const user = userEvent.setup();
  const retry = vi.fn();
  const view = render(<ManagedDeck {...base()} />);
  await openEdit(user);
  await rename(user);
  await save(user);
  dropped(view);
  view.rerender(<ManagedDeck {...base({ connected: false, botsOutcome: "unknown", botsUnknownAt: 1, link: "failed", retry })} />);
  const notice = lostNotice()!;
  expect(notice).not.toBeNull();
  expect(within(notice).getByText(en["bots.link_lost_title"])).toBeVisible();
  expect(within(notice).getByText(en["bots.link_lost_unconfirmed"])).toBeVisible();
  expect(within(dialog()).queryByText(en["bots.link_lost"])).toBeNull();
  expect(document.getElementById(tryAgain().getAttribute("aria-describedby")!)).toHaveTextContent(en["bots.link_lost_unconfirmed"]);
  expect(nameBox()).toHaveValue("Books");
  expect(within(dialog()).queryByText(en["bots.unconfirmed"])).toBeNull();
  expect(within(dialog()).queryByText(en["tabs.reason.offline"])).toBeNull();
  expect(dialog().querySelector("[data-bot-link-alert]")).toHaveTextContent(`${en["bots.link_lost_title"]} ${en["bots.link_lost_unconfirmed"]}`);
});

it("#416: no save in flight, then the link gives up: the notice says the bot is not saved yet", async () => {
  const user = userEvent.setup();
  const view = render(<ManagedDeck {...base()} />);
  await openEdit(user);
  await rename(user);
  view.rerender(<ManagedDeck {...base({ connected: false, link: "failed", retry: vi.fn() })} />);
  const notice = lostNotice()!;
  expect(within(notice).getByText(en["bots.link_lost"])).toBeVisible();
  expect(within(dialog()).queryByText(en["bots.link_lost_unconfirmed"])).toBeNull();
  expect(within(dialog()).queryByText(en["bots.unconfirmed"])).toBeNull();
  expect(nameBox()).toHaveValue("Books");
  expect(within(dialog()).getByRole("button", { name: "Save" })).toHaveAttribute("aria-disabled", "true");
});

it("#416: focus moves to Try again from the submit button, and stays in a text field", async () => {
  const user = userEvent.setup();
  const view = render(<ManagedDeck {...base()} />);
  await openEdit(user);
  await rename(user);
  await save(user);
  expect(within(dialog()).getByRole("button", { name: en["bots.saving"] })).toHaveFocus();
  dropped(view);
  view.rerender(<ManagedDeck {...base({ connected: false, botsOutcome: "unknown", botsUnknownAt: 1, link: "failed", retry: vi.fn() })} />);
  expect(tryAgain()).toHaveFocus();

  cleanup();
  const second = render(<ManagedDeck {...base()} />);
  await openEdit(user);
  await user.click(nameBox());
  expect(nameBox()).toHaveFocus();
  second.rerender(<ManagedDeck {...base({ connected: false, link: "failed", retry: vi.fn() })} />);
  expect(nameBox()).toHaveFocus();
});

it("#416: Try again calls retry once, becomes an aria-disabled Connecting… button that keeps focus, and returns to Try again on a second failure", async () => {
  const user = userEvent.setup();
  const retry = vi.fn();
  const view = render(<ManagedDeck {...base()} />);
  await openEdit(user);
  const down = (link: "failed" | "connecting") => view.rerender(<ManagedDeck {...base({ connected: false, link, retry })} />);
  down("failed");
  const button = tryAgain();
  await user.click(button);
  expect(retry).toHaveBeenCalledTimes(1);
  down("connecting");
  const busy = within(dialog()).getByRole("button", { name: en["status.connecting"] });
  expect(busy).toBe(button);
  expect(busy).toHaveAttribute("aria-disabled", "true");
  expect(busy).toHaveFocus();
  expect(dialog().querySelector("[data-bot-link-status]")).toHaveTextContent(en["status.connecting"]);
  await user.click(busy);
  expect(retry).toHaveBeenCalledTimes(1);
  down("failed");
  expect(tryAgain()).toBe(button);
  expect(button).not.toHaveAttribute("aria-disabled");
  expect(dialog().querySelector("[data-bot-link-alert]")).toHaveTextContent(en["bots.link_lost_title"]);
});

it("#416: when the link is ready again the notice goes, focus lands on Save, and nothing is sent until Save is pressed", async () => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const view = render(<ManagedDeck {...base({ saveBots })} />);
  await openEdit(user);
  await rename(user);
  await save(user);
  expect(saveBots).toHaveBeenCalledTimes(1);
  dropped(view, { saveBots });
  view.rerender(<ManagedDeck {...base({ saveBots, connected: false, botsOutcome: "unknown", botsUnknownAt: 1, link: "failed", retry: vi.fn() })} />);
  await user.click(tryAgain());
  view.rerender(<ManagedDeck {...base({ saveBots, connected: true, botsOutcome: "unknown", botsUnknownAt: 1, snapshotSeq: 2, link: "ready", retry: vi.fn() })} />);
  expect(lostNotice()).toBeNull();
  expect(dialog().querySelector("[data-bot-link-status]")).toHaveTextContent(en["tabs.manager.ready"]);
  const saveButton = within(dialog()).getByRole("button", { name: "Save" });
  expect(saveButton).toHaveFocus();
  expect(saveButton).not.toHaveAttribute("aria-disabled");
  expect(nameBox()).toHaveValue("Books");
  expect(within(dialog()).getByText(en["bots.unconfirmed"])).toBeVisible();
  expect(saveBots).toHaveBeenCalledTimes(1);
  await user.click(saveButton);
  expect(saveBots).toHaveBeenCalledTimes(2);
});

it("#416: without a retry handler the form shows no notice and no Try again", async () => {
  const user = userEvent.setup();
  const view = render(<ManagedDeck {...base()} />);
  await openEdit(user);
  view.rerender(<ManagedDeck {...base({ connected: false, link: "failed" })} />);
  expect(lostNotice()).toBeNull();
  expect(within(dialog()).queryByRole("button", { name: en["status.retry"] })).toBeNull();
});

it("#416: the New form shows the notice too, keeps what was typed, and opening it already lost does not steal the mount focus", async () => {
  const user = userEvent.setup();
  const view = render(<ManagedDeck {...base()} />, { wrapper: ({ children }) => <SafetyModeProvider mode="choose">{children}</SafetyModeProvider> });
  await user.click(document.querySelector<HTMLElement>("[data-bot-new]")!);
  await user.click(within(dialog()).getByRole("button", { name: new RegExp(`^.*${en["bots.preset.blank.title"]}`) }));
  await user.type(nameBox(), "Fresh bot");
  await user.type(within(dialog()).getByRole("textbox", { name: /^What it helps with/ }), "Sort receipts");
  view.rerender(<ManagedDeck {...base({ connected: false, link: "failed", retry: vi.fn() })} />);
  expect(lostNotice()).not.toBeNull();
  expect(nameBox()).toHaveValue("Fresh bot");
  expect(within(dialog()).getByRole("textbox", { name: /^What it helps with/ })).toHaveValue("Sort receipts");

  cleanup();
  render(<ManagedDeck {...base({ connected: false, link: "failed", retry: vi.fn() })} />);
  await openEdit(user);
  expect(lostNotice()).not.toBeNull();
  expect(tryAgain()).not.toHaveFocus(); // the mount focus is the same as with a healthy link
});

it("#416 (I-416): through the real manager, fail → Try again → reconnect never sends the save again", async () => {
  const sockets: FixtureSocket[] = [];
  let calls = 0;
  const open = () => {
    calls += 1;
    if (calls === 2) throw new Error("no socket");
    const socket = new FixtureSocket();
    sockets.push(socket);
    return socket as unknown as WebSocket;
  };
  const snapshot = (socket: FixtureSocket) => act(() => socket.frame({
    type: "snapshot", tasks: [], sandbox_choice: true, recent_folders: [], models: [DEFAULT_MODEL], default_model: DEFAULT_MODEL.id, bots: [BOT],
  }));
  const botWrites = () => sockets.flatMap((socket) => socket.sent).filter((line) => (JSON.parse(line) as { type: string }).type === "bots");
  render(<ManagedApp token="fixture" open={open as unknown as () => WebSocket} />);
  snapshot(sockets[0]!);
  const user = userEvent.setup();
  await openEdit(user);
  await rename(user);
  await save(user);
  expect(botWrites()).toHaveLength(1);

  vi.useFakeTimers();
  act(() => sockets[0]!.close());
  act(() => { vi.runOnlyPendingTimers(); }); // the redial: open throws, the manager gives up
  vi.useRealTimers();
  expect(lostNotice()).not.toBeNull();
  expect(nameBox()).toHaveValue("Books");

  fireEvent.click(tryAgain());
  await waitFor(() => expect(sockets).toHaveLength(2));
  snapshot(sockets[1]!);
  expect(lostNotice()).toBeNull();
  expect(botWrites()).toHaveLength(1);
  expect(within(dialog()).getByRole("button", { name: "Save" })).toHaveFocus();
});

it("#416: a drop that auto-reconnects (closed → connecting, never failed) already shows the notice, with a disabled Connecting… button that does not retry", async () => {
  const user = userEvent.setup();
  const retry = vi.fn();
  const view = render(<ManagedDeck {...base()} />);
  await openEdit(user);
  await rename(user);
  view.rerender(<ManagedDeck {...base({ connected: false, link: "closed", retry })} />);
  expect(lostNotice()).not.toBeNull();
  const button = within(dialog()).getByRole("button", { name: en["status.connecting"] });
  expect(button).toHaveAttribute("aria-disabled", "true");
  await user.click(button);
  view.rerender(<ManagedDeck {...base({ connected: false, link: "connecting", retry })} />);
  expect(lostNotice()).not.toBeNull();
  expect(within(dialog()).getByRole("button", { name: en["status.connecting"] })).toBe(button);
  await user.click(button);
  expect(retry).not.toHaveBeenCalled();
  expect(dialog().querySelector("[data-bot-link-status]")).toHaveTextContent(en["status.connecting"]);
  expect(dialog().querySelector("[data-bot-link-alert]")).toHaveTextContent("");
  view.rerender(<ManagedDeck {...base({ connected: true, link: "ready", retry })} />);
  expect(lostNotice()).toBeNull();
  expect(nameBox()).toHaveValue("Books");
});

it("#416: a pending write that belongs to another bot (a Remove) does not make this form's notice say its save is unconfirmed", async () => {
  const user = userEvent.setup();
  const retry = vi.fn();
  const view = render(<ManagedDeck {...base()} />);
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${BOT_TWO.id}"] [data-bot-menu]`)!);
  await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
  await user.click(screen.getByRole("button", { name: "Remove bot" }));
  view.rerender(<ManagedDeck {...base({ savingBots: true })} />);
  await openEdit(user);
  view.rerender(<ManagedDeck {...base({ savingBots: true, connected: false, botsOutcome: "unknown", botsUnknownAt: 1, link: "failed", retry })} />);
  const notice = lostNotice()!;
  expect(within(notice).getByText(en["bots.link_lost"])).toBeVisible();
  expect(within(dialog()).queryByText(en["bots.link_lost_unconfirmed"])).toBeNull();
});

it("#416: a New write the host already accepted (only the snapshot is missing) is not called unconfirmed", async () => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const view = render(<ManagedDeck {...base({ saveBots })} />, { wrapper: ({ children }) => <SafetyModeProvider mode="choose">{children}</SafetyModeProvider> });
  await user.click(document.querySelector<HTMLElement>("[data-bot-new]")!);
  await user.click(within(dialog()).getByRole("button", { name: new RegExp(`^.*${en["bots.preset.blank.title"]}`) }));
  await user.type(nameBox(), "Fresh bot");
  await user.type(within(dialog()).getByRole("textbox", { name: /^What it helps with/ }), "Sort receipts");
  await user.type(within(dialog()).getByRole("textbox", { name: "Work folder" }), "~/Documents/fresh");
  await user.click(within(dialog()).getByRole("button", { name: en["bots.create_start"] }));
  expect(saveBots).toHaveBeenCalledTimes(1);
  view.rerender(<ManagedDeck {...base({ saveBots, savingBots: true })} />);
  view.rerender(<ManagedDeck {...base({ saveBots, savingBots: false, botsOutcome: "accepted", botsUnknownAt: 1, snapshotSeq: 1, connected: false, link: "failed", retry: vi.fn() })} />);
  expect(lostNotice()).not.toBeNull();
  expect(within(dialog()).queryByText(en["bots.link_lost_unconfirmed"])).toBeNull();
  expect(within(lostNotice()!).getByText(en["bots.link_lost"])).toBeVisible();
});

const politeStatus = () => dialog().querySelector("[data-bot-link-status]");

it("#416: an unanswered save while the link redials (closed → connecting → ready, never failed) announces the unconfirmed detail politely, and never re-sends", async () => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const view = render(<ManagedDeck {...base({ saveBots })} />);
  await openEdit(user);
  await rename(user);
  await save(user);
  dropped(view, { saveBots });
  const down = (link: "closed" | "connecting") => view.rerender(<ManagedDeck {...base({ saveBots, connected: false, botsOutcome: "unknown", botsUnknownAt: 1, link, retry: vi.fn() })} />);
  down("closed");
  expect(politeStatus()).toHaveTextContent(`${en["status.connecting"]} ${en["bots.link_lost_unconfirmed"]}`);
  expect(dialog().querySelector("[data-bot-link-alert]")).toHaveTextContent("");
  down("connecting");
  expect(politeStatus()).toHaveTextContent(`${en["status.connecting"]} ${en["bots.link_lost_unconfirmed"]}`);
  view.rerender(<ManagedDeck {...base({ saveBots, connected: true, botsOutcome: "unknown", botsUnknownAt: 1, snapshotSeq: 2, link: "ready", retry: vi.fn() })} />);
  expect(politeStatus()).toHaveTextContent(en["tabs.manager.ready"]);
  expect(saveBots).toHaveBeenCalledTimes(1);
});

it("#416: a plain redial with nothing sent announces the link-lost detail politely", async () => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const view = render(<ManagedDeck {...base({ saveBots })} />);
  await openEdit(user);
  await rename(user);
  view.rerender(<ManagedDeck {...base({ saveBots, connected: false, link: "closed", retry: vi.fn() })} />);
  expect(politeStatus()).toHaveTextContent(`${en["status.connecting"]} ${en["bots.link_lost"]}`);
  expect(politeStatus()).not.toHaveTextContent(en["bots.link_lost_unconfirmed"]);
  view.rerender(<ManagedDeck {...base({ saveBots, connected: true, link: "ready", retry: vi.fn() })} />);
  expect(saveBots).not.toHaveBeenCalled();
});

it("#416: this form's own unanswered save with the link down shows the normal label, not a Saving… that never ends", async () => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const view = render(<ManagedDeck {...base({ saveBots })} />);
  await openEdit(user);
  await rename(user);
  await save(user);
  view.rerender(<ManagedDeck {...base({ saveBots, savingBots: true })} />);
  expect(within(dialog()).getByRole("button", { name: en["bots.saving"] })).toBeVisible();
  view.rerender(<ManagedDeck {...base({ saveBots, connected: false, botsOutcome: "unknown", botsUnknownAt: 1, link: "closed", retry: vi.fn() })} />);
  expect(within(dialog()).queryByText(en["bots.saving"])).toBeNull();
  expect(within(dialog()).getByRole("button", { name: "Save" })).toHaveAttribute("aria-disabled", "true");
  expect(lostNotice()).toHaveTextContent(en["bots.link_lost_unconfirmed"]);
  expect(saveBots).toHaveBeenCalledTimes(1);
});

it("#416: a save left unanswered by a closed edit form does not put Saving… on a new, never-submitted form", async () => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const view = render(<ManagedDeck {...base({ saveBots })} />, { wrapper: ({ children }) => <SafetyModeProvider mode="choose">{children}</SafetyModeProvider> });
  await openEdit(user);
  await rename(user);
  await save(user);
  dropped(view, { saveBots });
  await user.click(within(dialog()).getByRole("button", { name: en["bots.cancel"] }));
  // The host is reachable again (so New bot works) but no snapshot has settled the lost write yet.
  view.rerender(<ManagedDeck {...base({ saveBots, connected: true, botsOutcome: "unknown", botsUnknownAt: 1, link: "failed", retry: vi.fn() })} />);
  await user.click(screen.getByRole("button", { name: en["bots.new"] }));
  await user.click(within(dialog()).getByRole("button", { name: new RegExp(en["bots.preset.blank.title"]) }));
  expect(within(dialog()).queryByText(en["bots.saving"])).toBeNull();
  expect(within(dialog()).getByRole("button", { name: en["bots.create_start"] })).toBeVisible();
  const back = within(dialog()).getByRole("button", { name: en["bots.back"] });
  expect(back).not.toHaveAttribute("aria-disabled");
  await user.click(back);
  expect(within(dialog()).getByRole("button", { name: new RegExp(en["bots.preset.blank.title"]) })).toBeVisible();
  expect(saveBots).toHaveBeenCalledTimes(1);
});

it("#404: after a stale refusal the action waits for the snapshot that followed it; the link-lost notice wins once the link is gone", async () => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const view = render(<ManagedDeck {...base({ saveBots })} />);
  await openEdit(user);
  await rename(user);
  await save(user);
  view.rerender(<ManagedDeck {...base({ saveBots, savingBots: true })} />);
  // The stale result reached the page without its snapshot (the link dropped between them): seq 1, as of the drop.
  view.rerender(<ManagedDeck {...base({ saveBots, botsOutcome: "stale", botsUnknownAt: 1 })} />);
  const again = () => within(dialog()).getByRole("button", { name: en["settings.apply_again"] });
  expect(again()).toHaveAttribute("aria-disabled", "true");
  await user.click(again());
  expect(saveBots).toHaveBeenCalledTimes(1); // an aria-disabled click sends nothing
  view.rerender(<ManagedDeck {...base({ saveBots, botsOutcome: "stale", botsUnknownAt: 1, snapshotSeq: 2 })} />);
  expect(again()).not.toHaveAttribute("aria-disabled");
  view.rerender(<ManagedDeck {...base({ saveBots, botsOutcome: "stale", botsUnknownAt: 1, snapshotSeq: 2, connected: false, link: "failed", retry: vi.fn() })} />);
  expect(lostNotice()).not.toBeNull();
  expect(within(dialog()).queryByRole("button", { name: en["settings.apply_again"] })).toBeNull(); // one actionable notice at a time: Try again
  expect(nameBox()).toHaveValue("Books");
});

it("#404: a re-apply that turns unconfirmed is not offered again after the reconnect, and the draft stays", async () => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const view = render(<ManagedDeck {...base({ saveBots })} />);
  await openEdit(user);
  await rename(user);
  await save(user);
  view.rerender(<ManagedDeck {...base({ saveBots, savingBots: true })} />);
  view.rerender(<ManagedDeck {...base({ saveBots, botsOutcome: "stale", snapshotSeq: 2 })} />);
  view.rerender(<ManagedDeck {...base({ saveBots, snapshotSeq: 2 })} />); // the manager clears the outcome when the next write is sent
  await user.click(within(dialog()).getByRole("button", { name: en["settings.apply_again"] }));
  expect(saveBots).toHaveBeenCalledTimes(2);
  view.rerender(<ManagedDeck {...base({ saveBots, savingBots: true, snapshotSeq: 2 })} />);
  expect(within(dialog()).getByRole("button", { name: en["settings.applying"] })).toHaveFocus();
  // The link dropped before the answer, and the reconnect's snapshot has arrived: it only ends the wait, it proves nothing.
  view.rerender(<ManagedDeck {...base({ saveBots, botsOutcome: "unknown", botsUnknownAt: 2, snapshotSeq: 3 })} />);
  expect(await within(dialog()).findAllByText(en["bots.unconfirmed"])).not.toHaveLength(0);
  expect(within(dialog()).queryByRole("button", { name: en["settings.apply_again"] })).toBeNull();
  expect(nameBox()).toHaveValue("Books");
  expect(saveBots).toHaveBeenCalledTimes(2);
  expect(document.activeElement).toBe(dialog().querySelector('p[tabindex="-1"]')); // the action that held focus went: focus goes to the form's status
});

it("#404: when the link drops with the Apply action focused, focus goes to the reconnect control, which has text", async () => {
  const user = userEvent.setup();
  const saveBots = vi.fn(() => "sent" as const);
  const view = render(<ManagedDeck {...base({ saveBots })} />);
  await openEdit(user);
  await rename(user);
  await save(user);
  view.rerender(<ManagedDeck {...base({ saveBots, savingBots: true })} />);
  view.rerender(<ManagedDeck {...base({ saveBots, botsOutcome: "stale", snapshotSeq: 2 })} />);
  const again = within(dialog()).getByRole("button", { name: en["settings.apply_again"] });
  act(() => again.focus());
  expect(again).toHaveFocus();
  view.rerender(<ManagedDeck {...base({ saveBots, botsOutcome: "stale", snapshotSeq: 2, connected: false, link: "failed", retry: vi.fn() })} />);
  expect(within(dialog()).queryByRole("button", { name: en["settings.apply_again"] })).toBeNull();
  expect(document.activeElement).toBe(tryAgain());
  expect(tryAgain().textContent?.trim()).not.toBe("");
});
