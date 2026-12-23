// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { plusButton } from "../test/header";
import en from "../i18n/en.json";
import { ManagedApp } from "../ManagedApp";
import { PROVIDER_LETTER } from "../ui/ProviderTile";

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
const chip = () => screen.getByRole("button", { name: /^Model:/ });
const message = () => screen.getByRole("textbox", { name: "Message to chela" });

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

it("shows the model chip with the default when two or more models are offered, and nothing invented", async () => {
  setup();
  await user().click(plusButton());
  expect(chip()).toHaveAccessibleName("Model: claude-sonnet-5, Claude (Claude Code)");
  expect(chip()).toHaveAttribute("title", CLAUDE.id);
  expect(chip()).toHaveAttribute("aria-haspopup", "dialog");
});

it.each([[[CLAUDE, GPT], "C"], [[GPT, CLAUDE], "G"]] as const)("the chip's tile letter is the Settings letter of its service, not the first letter of a translated name (#476)", async (models, want) => {
  setup([...models]);
  await user().click(plusButton());
  const tile = chip().querySelector("[data-provider-tile]")!;
  expect(tile.getAttribute("data-letter")).toBe(want);
  expect(tile.getAttribute("data-letter")).toBe(PROVIDER_LETTER[models[0].provider as keyof typeof PROVIDER_LETTER]);
});

it("an OpenCode model shows the Oc letter and its short label (#482)", async () => {
  const OC = { id: "opencode/deepseek-v4.1-flash", provider: "opencode" };
  setup([OC, GPT]);
  await user().click(plusButton());
  expect(chip().querySelector("[data-provider-tile]")!.getAttribute("data-letter")).toBe("Oc");
  expect(chip()).toHaveTextContent("deepseek-v4.1-flash");
  expect(chip()).toHaveAttribute("title", OC.id);
});

it("returns focus after a blank press without refocusing over another control", async () => {
  setup();
  const u = user();
  await u.click(plusButton());
  const opener = chip();
  await u.click(opener);
  expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
  const focused = vi.fn();
  opener.addEventListener("focus", focused);
  await u.click(screen.getByRole("heading", { name: en["home.title"] }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  await waitFor(() => expect(opener).toHaveFocus());
  expect(focused).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

  await u.click(opener);
  const send = screen.getByRole("button", { name: en["chat.send"] });
  await u.click(send);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(send).toHaveFocus();
  expect(focused).toHaveBeenCalledTimes(1);
});

it("its popover lists exactly the offered models, says it cannot check sign-in, and a pick sets the new task's model", async () => {
  const management = setup();
  const u = user();
  await u.click(plusButton());
  await u.click(chip());
  const popover = screen.getByRole("dialog", { name: "Model for this new task" });
  const radios = within(popover).getAllByRole("radio");
  expect(radios.map((r) => r.getAttribute("value"))).toEqual([CLAUDE.id, GPT.id]);
  expect(within(popover).getByRole("radio", { name: /claude-sonnet-5/ })).toBeChecked();
  expect(within(popover).getByText(en["ai.cant_check"])).toBeVisible();
  // No "Verified", no "Test connection", no key field: the app cannot check.
  expect(popover).not.toHaveTextContent(/verified|test connection|api key/i);
  await u.click(within(popover).getByRole("radio", { name: /gpt-6.2/ }));
  await u.keyboard("{Escape}");
  expect(chip()).toHaveAccessibleName("Model: gpt-6.2, ChatGPT");
  expect(chip()).toHaveFocus();
  await u.type(message(), "hello");
  await u.click(screen.getByRole("button", { name: "Send" }));
  expect(sent(management)).toMatchObject({ type: "create", folder: "~/shop", sandbox: "workspace-write", model: GPT.id });
});

it("omits model while the choice is the default, so old creates stay byte-identical", async () => {
  const management = setup();
  const u = user();
  await u.click(plusButton());
  await u.type(message(), "hello");
  await u.click(screen.getByRole("button", { name: "Send" }));
  expect(Object.keys(sent(management)).sort()).toEqual(["folder", "request", "sandbox", "type"]);
});

it("has no picker with one model (a plain label) or none (nothing)", async () => {
  setup([CLAUDE]);
  await user().click(plusButton());
  expect(screen.queryByRole("button", { name: /^Model:/ })).toBeNull();
  expect(document.querySelector('[data-chip="model"]')).toHaveTextContent("Model: claude-sonnet-5");
  expect(document.querySelector('[data-chip="model"]')).toHaveAttribute("title", CLAUDE.id);
});

it("has no model chip at all when the bridge offers no model", async () => {
  setup([]);
  await user().click(plusButton());
  expect(document.querySelector('[data-chip="model"]')).toBeNull();
});

it("model_not_offered: inline message, the draft stays, the choice resets to the default, focus on the model chip", async () => {
  const management = setup();
  const u = user();
  await u.click(plusButton());
  await u.click(chip());
  await u.click(screen.getByRole("radio", { name: /gpt-6.2/ }));
  await u.keyboard("{Escape}");
  await u.type(message(), "hello");
  await u.click(screen.getByRole("button", { name: "Send" }));
  expect(sent(management).model).toBe(GPT.id);
  act(() => management.frame({ type: "rejected", reason: "model_not_offered" }));
  expect(screen.getByRole("alert")).toHaveTextContent("That model is no longer offered. Pick another one.");
  expect(message()).toHaveValue("hello");
  expect(chip()).toHaveAccessibleName("Model: claude-sonnet-5, Claude (Claude Code)");
  expect(chip()).toHaveFocus();
  // The status line stays out of it, like folder errors.
  expect(document.body).not.toHaveTextContent(en["tabs.manager.invalid"]);
});

it("is localized in Thai", async () => {
  await i18n.changeLanguage("th");
  setup();
  await user().click(plusButton());
  expect(screen.getByRole("button", { name: "โมเดล: claude-sonnet-5, Claude (Claude Code)" })).toBeVisible();
  await user().click(screen.getByRole("button", { name: /^โมเดล:/ }));
  expect(screen.getByRole("dialog", { name: "โมเดลของงานใหม่นี้" })).toBeVisible();
});

it("model_not_offered with one model left: the alert still shows and focus falls back to Send", async () => {
  const management = setup();
  const u = user();
  await u.click(plusButton());
  await u.click(chip());
  await u.click(screen.getByRole("radio", { name: /gpt-6.2/ }));
  await u.keyboard("{Escape}");
  await u.type(message(), "hello");
  await u.click(screen.getByRole("button", { name: "Send" }));
  act(() => management.frame({
    type: "snapshot", tasks: [initial], recent_folders: ["~/shop"], sandbox_choice: true, models: [CLAUDE], default_model: CLAUDE.id,
  }));
  act(() => management.frame({ type: "rejected", reason: "model_not_offered" }));
  expect(screen.getByRole("alert")).toHaveTextContent("That model is no longer offered. Pick another one.");
  expect(screen.queryByRole("button", { name: /^Model:/ })).toBeNull();
  expect(screen.getByRole("button", { name: "Send" })).toHaveFocus();
});

it("a stale model choice is dropped when the catalog no longer lists it", async () => {
  const management = setup();
  const u = user();
  await u.click(plusButton());
  await u.click(chip());
  await u.click(screen.getByRole("radio", { name: /gpt-6.2/ }));
  const snap = (models: object[]) => ({ type: "snapshot", tasks: [initial], recent_folders: ["~/shop"], sandbox_choice: true, models, default_model: CLAUDE.id });
  act(() => management.frame(snap([CLAUDE])));
  act(() => management.frame(snap([CLAUDE, GPT])));
  expect(chip()).toHaveAccessibleName("Model: claude-sonnet-5, Claude (Claude Code)");
});

it("closes the popover when a create starts, so it cannot be edited while one is in flight", async () => {
  const management = setup();
  const u = user();
  await u.click(plusButton());
  await u.type(message(), "hello");
  await u.click(chip());
  expect(screen.getByRole("dialog", { name: "Model for this new task" })).toBeVisible();
  // Send with the keyboard from the box would close it by blur; send through the form to keep the popover open.
  await act(async () => { (screen.getByRole("button", { name: "Send" }).closest("form") as HTMLFormElement).requestSubmit(); });
  expect(management.sent.some((line) => line.includes('"create"'))).toBe(true);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("an open-the-picker request is kept while the chip is busy (focus on the chip), and opens once it is free", async () => {
  const { ModelCatalogProvider, ModelChoiceProvider } = await import("./model-choice");
  const { ModelChip } = await import("./ModelChip");
  const opened = vi.fn();
  const tree = (disabled: boolean) => (
    <ModelCatalogProvider models={[CLAUDE, GPT] as never} defaultModel={CLAUDE.id}>
      <ModelChoiceProvider><ModelChip disabled={disabled} openRequest onOpened={opened} /></ModelChoiceProvider>
    </ModelCatalogProvider>
  );
  const view = render(tree(true));
  expect(opened).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(chip()).toHaveFocus();
  view.rerender(tree(false));
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  expect(opened).toHaveBeenCalledTimes(1);
});

it("Home busy with a picker request: focus goes to the model chip, not the read-only message box", async () => {
  const { ModelCatalogProvider, ModelChoiceProvider } = await import("./model-choice");
  const { HomeComposer } = await import("./Composer");
  const { AppShell } = await import("./AppShell");
  render(
    <AppShell>
      <ModelCatalogProvider models={[CLAUDE, GPT] as never} defaultModel={CLAUDE.id}>
        <ModelChoiceProvider>
          <HomeComposer value="" onChange={() => {}} onSend={() => {}} reason={null} folder="~/shop" recent={["~/shop"]}
            onFolder={() => {}} busy focusKey={1} modelOpen onModelOpened={() => {}} />
        </ModelChoiceProvider>
      </ModelCatalogProvider>
    </AppShell>,
  );
  expect(chip()).toHaveFocus();
  expect(message()).not.toHaveFocus();
});
