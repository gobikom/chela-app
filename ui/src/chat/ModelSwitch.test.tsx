import type { ReactNode } from "react";
import { act, render, screen, waitFor, within } from "@testing-library/react";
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
const commands = () => client.send.mock.calls.map(([command]) => command as { type: string; model: string; request: string });
/** What was sent, without the request ids (each is its own). */
const sent = () => commands().map((command) => Object.fromEntries(Object.entries(command).filter(([key]) => key !== "request")));
/** The engine's answer to the `set_model` sent `at` (the last one by default). */
const answer = (code: (typeof MODEL_SWITCH_CODES)[number], at = -1) => apply({ type: "model_switch_result", code, request: commands().at(at)!.request });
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
  answer("switched");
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
    expect(blocked).toHaveAccessibleDescription(/another model or service/);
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
    answer("switched", 0);
    expect(notes()).toEqual([]);
  });

  it("announces switching away and straight back", async () => {
    info();
    chat();
    reply("one");
    await pick(/gpt-6\.2-sol/);
    switched(SOL);
    await pick(/^.{0,3}gpt-6\.2(?!-)/);
    apply({ type: "model_switched", model: START, provider: "chatgpt" });
    expect(notes()).toEqual([]);
    expect(status()).toHaveTextContent("Now using gpt-6.2 (ChatGPT)");
  });

  it("does not double the brackets for Claude Code", () => {
    info();
    chat();
    reply("one");
    apply({ type: "model_switched", model: "claude-sonnet-5", provider: "claude_code" });
    expect(notes()[0]).toContain("Now using claude-sonnet-5 (Claude Code)");
    expect(notes()[0]).not.toMatch(/\([^)]*\(/);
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
    answer(code);
    const title = TITLES[code];
    if (title === null) expect(status().querySelector("[data-model-status] > div")).toBeNull();
    else expect(status()).toHaveTextContent(title.replace("{{model}}", "gpt-6.2-sol"));
    // Only a failure without a reason is worth a look for an update.
    expect(screen.queryAllByText(en["model.check_update"])).toHaveLength(code === "unknown" ? 1 : 0);
    expect(notes()).toEqual([]);
    expect(chip()).not.toHaveTextContent("sol");
    expect((await a11yViolations(document.body)).failing).toEqual([]);
  });

  it("a code this app does not know is read as unknown, and shown", async () => {
    info();
    chat();
    await pick(/gpt-6\.2-sol/);
    const { request } = commands().at(-1)!;
    const event = parseEvent(JSON.stringify({ type: "model_switch_result", code: "a_newer_code", request }));
    expect(event).toEqual({ type: "model_switch_result", code: "unknown", request });
    apply(event!);
    expect(status()).toHaveTextContent(en["model.failed"]);
    expect(status()).not.toHaveTextContent("a_newer_code");
  });

  it.each(["invalid_model", "restart_required", "queue_full", "refused"] as const)("blames %s on the request it names, whichever of two was refused", async (code) => {
    for (const at of [0, 1]) {
      useStore.setState(useStore.getInitialState(), true);
      useStore.getState().setConnection("open");
      client.send.mockClear();
      info();
      const view = chat();
      apply({ type: "turn_started" });
      await pick(/gpt-6\.2-sol/);
      await pick(/^.{0,3}gpt-6\.2(?!-)/);
      answer(code, at);
      const [refused, kept] = at === 0 ? [SOL, START] : [START, SOL];
      const name = (model: string) => model.split("/")[1]!;
      if (code === "queue_full") expect(status()).toHaveTextContent(en["model.busy"]);
      else expect(status()).toHaveTextContent((TITLES[code] ?? "").replace("{{model}}", name(refused)));
      expect(useStore.getState().switchFailure).toEqual({ code, to: refused });
      expect(useStore.getState().switching.map((pending) => pending.model)).toEqual([kept]);
      view.unmount();
    }
  });

  it("an answer to a request this page does not know changes nothing", async () => {
    info();
    chat();
    apply({ type: "turn_started" });
    await pick(/gpt-6\.2-sol/);
    apply({ type: "model_switch_result", code: "refused", request: "somebody-else" });
    expect(useStore.getState().switchFailure).toBeNull();
    expect(useStore.getState().switching).toHaveLength(1);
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
    // One card only: the model-switch notice above the message box; no second failure card with other buttons.
    expect(document.querySelector("[data-model-status] [data-notice]")).toBeInTheDocument();
    expect(document.querySelector("[data-error-card]")).toBeNull();
    expect(screen.queryByText(en["err.model_unavailable.fix_here"])).toBeNull();
    expect(within(status()).getByText(en["err.model_unavailable.title"])).toBeVisible();
    await u.click(within(status()).getByRole("button", { name: en["model.retry"] }));
    expect(sent()).toEqual([{ type: "prompt", text: "hello" }]);
  });

  it.each([
    { reason: "sign_in_required" },
    { reason: "context_too_long" },
    { reason: "unknown", detail: "tool_error" },
  ])("keeps the card of a failure with a step or details of its own: $reason", async ({ reason, ...rest }) => {
    await ready();
    apply({ type: "turn_started" });
    apply({ type: "turn_failed", reason, ...rest } as never);
    apply({ type: "turn_ended", stop_reason: "error" });
    expect(within(status()).getByText(en["model.no_answer"].replace("{{model}}", "gpt-6.2-sol"))).toBeVisible();
    expect(document.querySelector("[data-error-card]")).toBeInTheDocument();
    expect(document.querySelector("[data-model-why]")).toBeNull();
  });

  it("keeps the card of an earlier failed reply", async () => {
    info();
    chat();
    apply({ type: "turn_started" });
    apply({ type: "turn_failed", reason: "network" });
    apply({ type: "turn_ended", stop_reason: "error" });
    await pick(/gpt-6\.2-sol/);
    switched();
    await userEvent.type(screen.getByRole("textbox"), "hello");
    await userEvent.keyboard("{Enter}");
    fail();
    expect(document.querySelectorAll("[data-error-card]")).toHaveLength(1);
  });

  it("keeps Go back after a failed Try again", async () => {
    const u = await ready();
    fail();
    await u.click(within(status()).getByRole("button", { name: en["model.retry"] }));
    fail();
    expect(within(status()).getByRole("button", { name: en["model.go_back"].replace("{{old}}", "gpt-6.2") })).toBeVisible();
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

describe("a queued change the page did not keep", () => {
  const queuedLine = () => en["model.queued"].replace("{{model}}", "gpt-6.2-sol").replace("{{old}}", "gpt-6.2");
  const pending = () => [{ request: commands()[0]!.request, model: SOL }];
  const lose = {
    reconnect: () => { act(() => useStore.getState().setConnection("closed")); act(() => useStore.getState().setConnection("open")); },
    events_lost: () => apply({ type: "error", code: "events_lost" }),
  };

  it.each(["reconnect", "events_lost"] as const)("after %s, the host's task_info brings it back and it can be undone", async (way) => {
    info();
    chat();
    apply({ type: "turn_started" });
    await pick(/gpt-6\.2-sol/);
    lose[way]();
    // The host replays the running turn to a new socket, and says what is pending.
    if (way === "reconnect") apply({ type: "turn_started" });
    info({ switch_pending: pending() });
    if (way === "events_lost") apply({ type: "turn_started" });
    expect(status()).toHaveTextContent(queuedLine());
    await pick(/^.{0,3}gpt-6\.2(?!-)/);
    expect(sent()).toEqual([{ type: "set_model", model: SOL }, { type: "set_model", model: START }]);
  });

  it("a freshly loaded page shows it, undoes it, and blames a refusal on it", async () => {
    info({ switch_pending: [{ request: "from-before", model: SOL }] });
    chat();
    apply({ type: "turn_started" });
    expect(status()).toHaveTextContent(queuedLine());
    await pick(/^.{0,3}gpt-6\.2(?!-)/);
    expect(sent()).toEqual([{ type: "set_model", model: START }]);
    apply({ type: "model_switch_result", code: "build_failed", request: "from-before" });
    expect(status()).toHaveTextContent(en["model.build_failed"].replace("{{model}}", "gpt-6.2-sol"));
  });

  it("a change whose event was lost is taken from task_info, with its line in the chat", async () => {
    info();
    chat();
    reply("one");
    await pick(/gpt-6\.2-sol/);
    apply({ type: "error", code: "events_lost" });
    info({ model: SOL, switch_pending: [] });
    expect(chip()).toHaveTextContent("gpt-6.2-sol");
    expect(notes()).toHaveLength(1);
    expect(status().querySelector("p")).toBeNull();
  });
});

describe("another company is asked about, whichever button was used", () => {
  const confirmName = (model: string) => en["model.confirm_yes"].replace("{{model}}", model);
  const onGrok = async () => {
    info();
    chat();
    const u = await pick(/grok-4\.7/);
    await u.click(screen.getByRole("button", { name: confirmName("grok-4.7") }));
    return u;
  };

  it("Go back", async () => {
    const u = await onGrok();
    switched(GROK, "grok");
    await u.type(screen.getByRole("textbox"), "hello");
    await u.keyboard("{Enter}");
    apply({ type: "turn_started" });
    apply({ type: "turn_failed", reason: "model_unavailable" });
    apply({ type: "turn_ended", stop_reason: "error" });
    client.send.mockClear();
    await u.click(within(status()).getByRole("button", { name: en["model.go_back"].replace("{{old}}", "gpt-6.2") }));
    expect(sent()).toEqual([]);
    expect(within(screen.getByRole("dialog")).getByRole("button", { name: en["safety.cancel"] })).toHaveFocus();
    await u.click(screen.getByRole("button", { name: confirmName("gpt-6.2") }));
    expect(sent()).toEqual([{ type: "set_model", model: START }]);
  });

  it("Try again after a change that did not happen", async () => {
    const u = await onGrok();
    answer("build_failed");
    client.send.mockClear();
    await u.click(within(status()).getByRole("button", { name: en["model.retry"] }));
    expect(sent()).toEqual([]);
    await u.click(screen.getByRole("button", { name: en["safety.cancel"] }));
    expect(sent()).toEqual([]);
    await u.click(within(status()).getByRole("button", { name: en["model.retry"] }));
    await u.click(screen.getByRole("button", { name: confirmName("grok-4.7") }));
    expect(sent()).toEqual([{ type: "set_model", model: GROK }]);
    // The button that asked is gone: focus is on the model chip.
    await waitFor(() => expect(chip()).toHaveFocus());
  });
});

it("gives focus to the chip of the task on screen when another task is open", async () => {
  const other = createTaskStore();
  render(
    <main>
      <div hidden><TaskOwner store={other}><Chat client={client} composerId="other" visible={false} bar={<TaskModelLabel />} /></TaskOwner></div>
      <div data-testid="shown"><Chat client={client} composerId="shown" bar={<TaskModelLabel />} /></div>
    </main>, { wrapper });
  act(() => other.getState().apply({ type: "task_info", folder: "~/a", sandbox: null, model: START, provider: "chatgpt", skills: 0, connectors: 0, confined: true, switch_from: START }));
  info();
  act(() => useStore.getState().noteSwitch("r", SOL));
  apply({ type: "model_switch_result", code: "build_failed", request: "r" });
  const shown = within(screen.getByTestId("shown"));
  await userEvent.setup().click(shown.getByRole("button", { name: en["model.retry"] }));
  await waitFor(() => expect(screen.getByTestId("shown").querySelector('[data-chip="task-model"]')).toHaveFocus());
});

it("says the check did not work, not that the task keeps its model", () => {
  info({ switch_from: undefined, switch_unchecked: true });
  chat();
  expect(chip()).toHaveAccessibleDescription(en["model.unchecked"]);
});
