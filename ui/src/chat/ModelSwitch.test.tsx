import type { ReactNode } from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TaskOwner } from "../bridge/owner";
import { createTaskStore } from "../bridge/store";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { TaskModelLabel } from "../layout/ModelChip";
import { ModelCatalogProvider } from "../layout/model-choice";
import { MODEL_SWITCH_CODES, parseEvent } from "../protocol";
import { a11yViolations } from "../test/axe";
import { Chat } from "./Chat";

const useStore = createTaskStore();
const START = "chatgpt-codex/gpt-6.2";
const SOL = "chatgpt-codex/gpt-6.2-sol";
const GROK = "grok-sub/grok-4.7";
const MODELS = [
  { id: START, provider: "chatgpt" as const },
  { id: SOL, provider: "chatgpt" as const },
  { id: GROK, provider: "grok" as const },
  { id: "claude-sonnet-5", provider: "anthropic" as const },
];
const client = { send: vi.fn<(command: unknown) => boolean>(() => true), retry: vi.fn() };
const wrapper = ({ children }: { children: ReactNode }) => (
  <ModelCatalogProvider models={MODELS} defaultModel={START}><TaskOwner store={useStore}>{children}</TaskOwner></ModelCatalogProvider>
);
const apply = (event: Parameters<ReturnType<typeof useStore.getState>["apply"]>[0]) => act(() => useStore.getState().apply(event));
const info = (extra: Record<string, unknown> = {}) => apply({
  type: "task_info", folder: "~/shop", sandbox: null, model: START, provider: "chatgpt", skills: 0, connectors: 0, confined: true, switch_from: START, ...extra,
});
const chat = () => render(<main><Chat client={client} bar={<TaskModelLabel />} /></main>, { wrapper });
const chip = () => document.querySelector<HTMLButtonElement>('[data-chip="task-model"]')!;
const sent = () => client.send.mock.calls.map(([command]) => command);
const notes = () => [...document.querySelectorAll("[data-model-note]")].map((note) => note.textContent);
const status = () => document.querySelector<HTMLElement>("[data-model-status]")!;
const pick = async (name: RegExp) => {
  const u = userEvent.setup();
  await u.click(chip());
  await u.click(screen.getByRole("radio", { name }));
  return u;
};
const reply = (text: string) => {
  apply({ type: "turn_started" });
  apply({ type: "text", text });
  apply({ type: "turn_ended", stop_reason: "done" });
};
const switched = (model = SOL, provider: "chatgpt" | "grok" = "chatgpt") => {
  apply({ type: "model_switched", model, provider });
  apply({ type: "model_switch_result", code: "switched" });
};

beforeEach(async () => {
  await i18n.changeLanguage("en");
  client.send.mockClear();
  useStore.setState(useStore.getInitialState(), true);
  useStore.getState().setConnection("open");
});

describe("the menu", () => {
  it("lists every model, greys those the task cannot take with the reason, and sends nothing for them", async () => {
    info();
    chat();
    const u = userEvent.setup();
    await u.click(chip());
    const group = screen.getByRole("radiogroup", { name: en["model.switch_title"] });
    expect(within(group).getAllByRole("radio")).toHaveLength(4);
    const blocked = screen.getByRole("radio", { name: /claude-sonnet-5/ });
    expect(blocked).toHaveAttribute("aria-disabled", "true");
    expect(blocked).toHaveAccessibleDescription(en["model.new_only_hint"]);
    await u.click(blocked);
    expect(sent()).toEqual([]);
    expect((await a11yViolations(document.body)).failing).toEqual([]);
  });

  it("works from the keyboard: arrows move, Enter chooses, focus returns to the chip", async () => {
    info();
    chat();
    const u = userEvent.setup();
    chip().focus();
    await u.keyboard("{Enter}");
    const radios = screen.getAllByRole("radio");
    radios[0]!.focus();
    await u.keyboard("{ArrowDown}{Enter}");
    expect(sent()).toEqual([{ type: "set_model", model: SOL }]);
    expect(chip()).toHaveFocus();
  });

  it("asks before moving to another company, and only then sends", async () => {
    info();
    chat();
    const u = await pick(/grok-4\.7/);
    expect(sent()).toEqual([]);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("button", { name: en["safety.cancel"] })).toHaveFocus();
    expect((await a11yViolations(document.body)).failing).toEqual([]);
    await u.click(within(dialog).getByRole("button", { name: en["safety.cancel"] }));
    expect(sent()).toEqual([]);
    await pick(/grok-4\.7/);
    await u.click(screen.getByRole("button", { name: /grok-4\.7/, hidden: false }));
    expect(sent()).toEqual([{ type: "set_model", model: GROK }]);
  });

  it("is a locked chip that says why when this chela cannot change models", () => {
    info({ switch_from: undefined, switch_unmet: true });
    chat();
    expect(chip()).toHaveAttribute("aria-disabled", "true");
    expect(chip()).toHaveAccessibleDescription(en["model.needs_update"]);
  });
});

describe("the answer", () => {
  it("adds the note and moves the chip only when the engine confirms", async () => {
    info();
    chat();
    reply("one");
    await pick(/gpt-6\.2-sol/);
    expect(notes()).toEqual([]);
    expect(chip()).toHaveTextContent(/gpt-6\.2▾/);
    expect(status()).toHaveTextContent("Changing to gpt-6.2-sol");
    switched();
    expect(notes()).toHaveLength(1);
    expect(notes()[0]).toContain("Now using gpt-6.2-sol (ChatGPT");
    expect(chip()).toHaveTextContent("gpt-6.2-sol");
    expect(status().querySelector("p")).toBeNull();
  });

  it("says a change is queued while a reply runs, and choosing the model in use again undoes it", async () => {
    info();
    chat();
    apply({ type: "turn_started" });
    await pick(/gpt-6\.2-sol/);
    expect(status()).toHaveTextContent(en["model.queued"].replace("{{model}}", "gpt-6.2-sol").replace("{{old}}", "gpt-6.2"));
    await pick(/^.{0,3}gpt-6\.2(?!-)/);
    expect(sent()).toEqual([{ type: "set_model", model: SOL }, { type: "set_model", model: START }]);
    expect(status().querySelector("p")).toBeNull();
    apply({ type: "turn_ended", stop_reason: "done" });
    switched(SOL);
    apply({ type: "model_switched", model: START, provider: "chatgpt" });
    apply({ type: "model_switch_result", code: "switched" });
    expect(notes()).toEqual([]);
  });

  const TITLES: Record<(typeof MODEL_SWITCH_CODES)[number], string | null> = {
    switched: null,
    already_active: null,
    invalid_model: en["model.invalid"],
    restart_required: en["model.restart"],
    sign_in_required: en["model.signin"],
    build_failed: en["model.build_failed"],
    queue_full: en["model.busy"],
    refused: en["model.failed"],
    unknown: en["model.failed"],
  };
  it.each(MODEL_SWITCH_CODES)("shows %s", async (code) => {
    info();
    chat();
    await pick(/gpt-6\.2-sol/);
    apply({ type: "model_switch_result", code });
    const title = TITLES[code];
    if (title === null) expect(status().querySelector("[data-model-status] > div")).toBeNull();
    else expect(status()).toHaveTextContent(title.replace("{{model}}", "gpt-6.2-sol"));
    expect(notes()).toEqual([]);
    expect(chip()).not.toHaveTextContent("sol");
    expect((await a11yViolations(document.body)).failing).toEqual([]);
  });

  it("a code this app does not know is read as unknown, and shown", async () => {
    info();
    chat();
    await pick(/gpt-6\.2-sol/);
    const event = parseEvent(JSON.stringify({ type: "model_switch_result", code: "a_newer_code" }));
    expect(event).toEqual({ type: "model_switch_result", code: "unknown" });
    apply(event!);
    expect(status()).toHaveTextContent(en["model.failed"]);
    expect(status()).not.toHaveTextContent("a_newer_code");
  });

  it("a send the socket refuses is told at once", async () => {
    info();
    chat();
    client.send.mockReturnValueOnce(false);
    await pick(/gpt-6\.2-sol/);
    expect(status()).toHaveTextContent(en["model.failed"]);
  });
});

describe("the first reply on the new model", () => {
  const fail = () => {
    apply({ type: "turn_started" });
    apply({ type: "turn_failed", reason: "model_unavailable" });
    apply({ type: "turn_ended", stop_reason: "error" });
  };
  const ready = async () => {
    info();
    chat();
    const u = userEvent.setup();
    await pick(/gpt-6\.2-sol/);
    switched();
    await u.type(screen.getByRole("textbox"), "hello");
    await u.keyboard("{Enter}");
    client.send.mockClear();
    return u;
  };

  it("offers going back, or trying again, with the message kept", async () => {
    const u = await ready();
    fail();
    expect(status()).toHaveTextContent(en["model.no_answer"].replace("{{model}}", "gpt-6.2-sol"));
    expect(screen.getByText("hello")).toBeInTheDocument();
    // The failure card must not say the task is stuck with its model.
    expect(screen.getByText(en["err.model_unavailable.fix_here"])).toBeInTheDocument();
    await u.click(within(status()).getByRole("button", { name: en["model.retry"] }));
    expect(sent()).toEqual([{ type: "prompt", text: "hello" }]);
  });

  it("goes back with one set_model", async () => {
    const u = await ready();
    fail();
    await u.click(within(status()).getByRole("button", { name: en["model.go_back"].replace("{{old}}", "gpt-6.2") }));
    expect(sent()).toEqual([{ type: "set_model", model: START }]);
  });

  it("says nothing when the reply answered, or when a later reply fails", async () => {
    await ready();
    reply("hi");
    expect(status().querySelector("[data-model-status] > div")).toBeNull();
    fail();
    expect(status()).not.toHaveTextContent(en["model.no_answer"].replace("{{model}}", "gpt-6.2-sol"));
  });
});
