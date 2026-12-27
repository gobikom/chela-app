import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { AppShell } from "./AppShell";
import { HomeComposer } from "./Composer";
import { ModelCatalogProvider, ModelChoiceProvider } from "./model-choice";
import { SafetyModeProvider } from "./safety";
import en from "../i18n/en.json";
import "../i18n";

const MODEL = { id: "agent/claude-sonnet-5", provider: "claude_code" };
const mount = (props: { reason: string | null; onSend?: () => void }) =>
  render(
    <AppShell>
      <ModelCatalogProvider models={[MODEL] as never} defaultModel={MODEL.id}>
        <ModelChoiceProvider>
          <HomeComposer value="" onChange={() => {}} onSend={props.onSend ?? (() => {})} reason={props.reason} folder="~/shop" recent={["~/shop"]} onFolder={() => {}} busy={false} />
        </ModelChoiceProvider>
      </ModelCatalogProvider>
    </AppShell>,
  );
const send = () => screen.getByRole("button", { name: "Send" });

it("Send is the round primary Button: the same classes as the chat Send, no opacity, no transition, no gapped outline", () => {
  mount({ reason: "Pick a folder" });
  expect(send()).toHaveAttribute("aria-disabled", "true");
  expect(send()).toHaveClass("size-9", "rounded-full", "bg-accent", "aria-disabled:bg-ctl", "aria-disabled:text-muted", "aria-disabled:border-line-subtle", "aria-disabled:focus-visible:border-ring", "aria-disabled:focus-visible:shadow-focus-edge", "focus-visible:shadow-focus-inset-fg");
  expect(send().className).not.toMatch(/(^|\s)opacity-|aria-disabled:opacity|transition|outline-offset/);
});

it("an unavailable Send still does nothing on click, and an available one sends", async () => {
  const onSend = vi.fn();
  const user = userEvent.setup();
  const { unmount } = mount({ reason: "Pick a folder", onSend });
  await user.click(send());
  expect(onSend).not.toHaveBeenCalled();
  unmount();
  mount({ reason: null, onSend });
  expect(send()).not.toHaveAttribute("aria-disabled");
  await user.click(send());
  expect(onSend).toHaveBeenCalledTimes(1);
});

// Continue on a chat gets its folder from a late host answer (#352), so the folder can change while the dialog is open.
it("a folder that changes under the open Allow all confirmation closes it; confirming gives what was shown", async () => {
  const onSend = vi.fn();
  const user = userEvent.setup();
  const view = (folder: string) => (
    <AppShell>
      <SafetyModeProvider mode="choose">
        <ModelCatalogProvider models={[MODEL] as never} defaultModel={MODEL.id}>
          <ModelChoiceProvider>
            <HomeComposer value="Book it" onChange={() => {}} onSend={onSend} reason={null} folder={folder} recent={[folder]} onFolder={() => {}} busy={false} />
          </ModelChoiceProvider>
        </ModelCatalogProvider>
      </SafetyModeProvider>
    </AppShell>
  );
  const { rerender } = render(view("~/shop"));
  await user.click(screen.getByRole("button", { name: /^Safety for this task:/ }));
  await user.click(screen.getByRole("radio", { name: /^Allow all/ }));
  await user.keyboard("{Escape}");
  await user.click(send());
  expect(screen.getByRole("dialog")).toHaveTextContent("~/shop");
  rerender(view("~/Work/chat"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(onSend).not.toHaveBeenCalled();
  await user.click(send());
  expect(screen.getByRole("dialog")).toHaveTextContent("~/Work/chat");
  await user.click(screen.getByRole("button", { name: en["allow.confirm"] }));
  expect(onSend.mock.calls).toEqual([[{ folder: "~/Work/chat", text: "Book it", model: null }]]);
});
