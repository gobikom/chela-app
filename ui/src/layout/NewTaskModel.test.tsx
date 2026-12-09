// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { ManagedApp } from "../ManagedApp";

class FixtureSocket {
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: ((event?: { code: number }) => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  sent: string[] = [];
  send(value: string) { this.sent.push(value); }
  close() { this.onclose?.(); }
  frame(value: object) { this.onmessage?.({ data: JSON.stringify(value) }); }
}

const initial = { task: "0000000000000001", request: null, phase: "ready" };
const CLAUDE = { id: "agent/claude-sonnet-5", provider: "claude_code" };
const GPT = { id: "chatgpt-codex/gpt-6.2", provider: "chatgpt" };
const user = () => userEvent.setup();

function setup(models: object[] = [CLAUDE, GPT]) {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  const management = sockets.get("ws://127.0.0.1:44125/manage")!;
  act(() => management.frame({
    type: "snapshot", tasks: [initial], recent_folders: ["~/shop"], sandbox_choice: true,
    ...(models.length > 0 && { models, default_model: (models[0] as { id: string }).id }),
  }));
  return management;
}
const sent = (management: FixtureSocket) => JSON.parse(management.sent.at(-1)!) as Record<string, string>;

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

it("shows the Model line with the default and a Change link when two or more models are offered", async () => {
  setup();
  await user().click(screen.getByRole("button", { name: "New task" }));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText("Model: claude-sonnet-5 · Claude (Claude Code)")).toBeVisible();
  expect(within(dialog).getByRole("button", { name: "Change in AI services" })).toBeVisible();
});

it("has no Model line with one model or none", async () => {
  setup([CLAUDE]);
  await user().click(screen.getByRole("button", { name: "New task" }));
  expect(screen.queryByText(/^Model:/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Change in AI services" })).toBeNull();
});

it("Change in AI services closes the dialog and shows the screen; the choice then shows in the dialog and is sent", async () => {
  const management = setup();
  const u = user();
  await u.click(screen.getByRole("button", { name: "New task" }));
  await u.click(screen.getByRole("button", { name: "Change in AI services" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("heading", { level: 1, name: "AI services" })).toBeVisible();
  await u.click(screen.getByRole("radio", { name: "gpt-6.2 · ChatGPT" }));
  await u.click(screen.getByRole("button", { name: "New task" }));
  expect(screen.getByText("Model: gpt-6.2 · ChatGPT")).toBeVisible();
  await u.click(screen.getByRole("button", { name: "Start task" }));
  expect(sent(management)).toMatchObject({ type: "create", folder: "~/shop", sandbox: "workspace-write", model: GPT.id });
});

it("omits model while the choice is the default, so old creates stay byte-identical", async () => {
  const management = setup();
  const u = user();
  await u.click(screen.getByRole("button", { name: "New task" }));
  await u.click(screen.getByRole("button", { name: "Start task" }));
  expect(Object.keys(sent(management)).sort()).toEqual(["folder", "request", "sandbox", "type"]);
});

it("model_not_offered: inline message, dialog stays open, choice resets to the default, focus on Change", async () => {
  const management = setup();
  const u = user();
  await u.click(screen.getByRole("button", { name: "New task" }));
  await u.click(screen.getByRole("button", { name: "Change in AI services" }));
  await u.click(screen.getByRole("radio", { name: "gpt-6.2 · ChatGPT" }));
  await u.click(screen.getByRole("button", { name: "New task" }));
  await u.click(screen.getByRole("button", { name: "Start task" }));
  expect(sent(management).model).toBe(GPT.id);
  act(() => management.frame({ type: "rejected", reason: "model_not_offered" }));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByRole("alert")).toHaveTextContent("That model is no longer offered. Pick another one.");
  expect(within(dialog).getByText("Model: claude-sonnet-5 · Claude (Claude Code)")).toBeVisible();
  expect(within(dialog).getByRole("button", { name: "Change in AI services" })).toHaveFocus();
  expect(within(dialog).getByRole("button", { name: "Start task" })).toBeEnabled();
  // The status line stays out of it, like folder errors.
  expect(document.body).not.toHaveTextContent(en["tabs.manager.invalid"]);
});

it("is localized in Thai", async () => {
  await i18n.changeLanguage("th");
  setup();
  await user().click(screen.getByRole("button", { name: "งานใหม่" }));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText("โมเดล: claude-sonnet-5 · Claude (Claude Code)")).toBeVisible();
  expect(within(dialog).getByRole("button", { name: "เปลี่ยนในบริการ AI" })).toBeVisible();
});

it("model_not_offered with one model left: the alert still shows and focus falls back to Start", async () => {
  const management = setup();
  const u = user();
  await u.click(screen.getByRole("button", { name: "New task" }));
  await u.click(screen.getByRole("button", { name: "Change in AI services" }));
  await u.click(screen.getByRole("radio", { name: "gpt-6.2 · ChatGPT" }));
  await u.click(screen.getByRole("button", { name: "New task" }));
  await u.click(screen.getByRole("button", { name: "Start task" }));
  act(() => management.frame({
    type: "snapshot", tasks: [initial], recent_folders: ["~/shop"], sandbox_choice: true, models: [CLAUDE], default_model: CLAUDE.id,
  }));
  act(() => management.frame({ type: "rejected", reason: "model_not_offered" }));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByRole("alert")).toHaveTextContent("That model is no longer offered. Pick another one.");
  expect(within(dialog).queryByRole("button", { name: "Change in AI services" })).toBeNull();
  expect(within(dialog).getByRole("button", { name: "Start task" })).toHaveFocus();
});

it("a stale model choice is dropped when the catalog no longer lists it", async () => {
  const management = setup();
  const u = user();
  await u.click(screen.getByRole("button", { name: "New task" }));
  await u.click(screen.getByRole("button", { name: "Change in AI services" }));
  await u.click(screen.getByRole("radio", { name: "gpt-6.2 · ChatGPT" }));
  const snap = (models: object[]) => ({ type: "snapshot", tasks: [initial], recent_folders: ["~/shop"], sandbox_choice: true, models, default_model: CLAUDE.id });
  act(() => management.frame(snap([CLAUDE])));
  act(() => management.frame(snap([CLAUDE, GPT])));
  await u.click(screen.getByRole("button", { name: "New task" }));
  expect(within(screen.getByRole("dialog")).getByText("Model: claude-sonnet-5 · Claude (Claude Code)")).toBeVisible();
});
