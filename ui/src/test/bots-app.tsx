// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
/** A managed app with a scripted management socket, for the bot tests (#356). */
import { act, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLayoutEffect, type ComponentProps } from "react";
import { AppShell, useSection } from "../layout/AppShell";
import { ManagedDeck } from "../layout/ManagedDeck";
import type { Bot } from "../bridge/management";
import { ManagedApp } from "../ManagedApp";
import { FixtureSocket } from "./fixture-socket";

export const FIRST = "0000000000000001";
export const SECOND = "0000000000000002";
export const DEFAULT_MODEL = { id: "agent/claude-sonnet-5", provider: "claude_code" };
export const OTHER_MODEL = { id: "agent/claude-opus-5", provider: "claude_code" };
export const BOT: Bot = { id: "b0000000-0000-4000-8000-000000000001", name: "Accounting bot", emoji: "🧾", folder: "/Users/somchai/Accounts-2026", model: null };
export const BOT_TWO: Bot = { id: "b0000000-0000-4000-8000-000000000002", name: "Social bot", emoji: "📣", folder: "/Users/somchai/Social", model: OTHER_MODEL.id };

type Options = { bots?: Bot[] | null; models?: { id: string; provider: string }[]; sandboxChoice?: boolean; tasks?: object[]; screen?: "bots" | "home" };

/** Opens the Bots screen from the sidebar (the bot list no longer lives on Home). */
export const openBots = () => act(() => { document.querySelector<HTMLElement>('[data-rail="bots"]')!.click(); });

/** `screen: "bots"` (the default when the host lists bots) opens the Bots screen once the first snapshot is in. */
export function managedBots({ bots = [BOT], models = [DEFAULT_MODEL, OTHER_MODEL], sandboxChoice = true, tasks = [], screen = "bots" }: Options = {}) {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => { const s = new FixtureSocket(); sockets.set(url, s); return s as unknown as WebSocket; };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  const snapshot = (next: { tasks?: object[]; bots?: Bot[] | null } = {}) => act(() => management.frame({
    type: "snapshot", tasks: next.tasks ?? tasks, sandbox_choice: sandboxChoice, recent_folders: ["~/Downloads"],
    models, default_model: models[0]?.id ?? null, ...((next.bots === undefined ? bots : next.bots) !== null && { bots: next.bots === undefined ? bots : next.bots }),
  }));
  snapshot();
  if (screen === "bots" && bots !== null) openBots();
  const task = (id: string) => sockets.get(`ws://127.0.0.1:44125/task/${id}/ws`)!;
  /** The frames of one type the page sent on the management socket. */
  const sent = (type: string) => management.sent.map((line) => JSON.parse(line) as Record<string, unknown>).filter((frame) => frame.type === type);
  const accept = (operation: string, request: unknown) => act(() => management.frame({ type: "result", operation, id: request, disposition: "accepted" }));
  return { management, task, snapshot, sent, accept };
}

function OpenBots() {
  const { show } = useSection();
  useLayoutEffect(() => show("bots"), [show]);
  return null;
}
/** A bare deck inside the shell, on the Bots screen: for the tests that drive `ManagedDeck` props directly. */
export function DeckOnBots(props: ComponentProps<typeof ManagedDeck>) {
  return <AppShell palette={null}><OpenBots /><ManagedDeck {...props} /></AppShell>;
}

/** Chooses a bot on the Bots screen and sends the person to Home with it chosen ("Message <bot>"). */
export async function messageBot(user: ReturnType<typeof userEvent.setup>, id: string) {
  await user.click(document.querySelector<HTMLElement>(`[data-bot="${id}"] [data-bot-select]`)!);
  await user.click(document.querySelector<HTMLElement>("[data-bot-message]")!);
}
