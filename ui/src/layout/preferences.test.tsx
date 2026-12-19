// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot, Preferences } from "../bridge/management";
import type { RestoredRecord } from "../bridge/desktop";
import type { PreferenceOutcome } from "../bridge/manager-client";
import { applyAppearance, type Theme, type TextSize } from "../appearance";
import { PreferencesProvider, usePreferences } from "./preferences";
import { ModelCatalogProvider } from "./model-choice";
import { SafetyModeProvider } from "./safety";
import i18n, { OFFERED } from "../i18n";
import { plusButton } from "../test/header";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { ManagedApp } from "../ManagedApp";

class FixtureSocket {
  readyState = 1;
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
type Prefs = { language: string | null; sandbox: string | null; model: string | null; model_reset: boolean; first_run?: boolean; theme?: Theme | null; text_size?: TextSize | null; notifications?: boolean | null };
const NONE: Prefs = { language: null, sandbox: null, model: null, model_reset: false };
/** The wire object: `first_run` defaults to false (item 7). */
const wire = (prefs: Prefs) => ({ first_run: false, theme: null, text_size: null, notifications: null, ...prefs });

function setup(preferences: Prefs | null = NONE, sandboxChoice = true) {
  let socket: FixtureSocket | undefined;
  const open = () => (socket = new FixtureSocket()) as unknown as WebSocket;
  render(<ManagedApp token="fixture" open={open} />);
  const management = socket!;
  const snapshot = (next: Prefs | null) => management.frame({
    type: "snapshot", tasks: [initial], recent_folders: ["~/shop"], sandbox_choice: sandboxChoice,
    models: [CLAUDE, GPT], default_model: CLAUDE.id, ...(next && { preferences: wire(next) }),
  });
  act(() => snapshot(preferences));
  return { management, snapshot: (next: Prefs | null) => act(() => snapshot(next)) };
}
const saves = (management: FixtureSocket) =>
  management.sent.map((line) => JSON.parse(line) as Record<string, unknown>).filter((c) => c.type === "preferences");
const answer = (management: FixtureSocket, disposition: string) => act(() => management.frame({
  type: "result", operation: "preferences", id: saves(management).at(-1)!.request, disposition,
}));
const go = (name: string) => userEvent.setup().click(screen.getByRole("button", { name }));
/** A Settings page tab: Safety, Language & display, and AI services each live in their own. */
const tab = (name: string) => userEvent.setup().click(screen.getByRole("tab", { name }));

beforeEach(async () => {
  localStorage.clear();
  await i18n.changeLanguage("en");
});

afterEach(() => applyAppearance({ theme: null, size: null }));

it("fills appearance from snapshots and defaults a missing saved theme to Dark", () => {
  const { snapshot } = setup({ ...NONE, theme: "light", text_size: "l", notifications: true });
  const html = document.documentElement;
  expect(html).toHaveAttribute("data-theme", "light");
  expect(html).toHaveAttribute("data-text-size", "l");
  snapshot({ ...NONE, theme: "system", text_size: "s" });
  expect(html).toHaveAttribute("data-theme", "system");
  expect(html).toHaveAttribute("data-text-size", "s");
  snapshot(NONE);
  expect(html).toHaveAttribute("data-theme", "dark");
  expect(html).not.toHaveAttribute("data-text-size");
});

it("applies local appearance immediately, saves it, and keeps touched fields after stale snapshots and denial", async () => {
  function Controls() {
    const prefs = usePreferences()!;
    return <>
      <button onClick={() => prefs.change({ theme: "light" })}>Theme fixture</button>
      <button onClick={() => prefs.change({ textSize: "s" })}>Size fixture</button>
      {prefs.notSavedSettings && <output>{en["settings.not_saved"]}</output>}
    </>;
  }
  const save = vi.fn(() => "sent" as const);
  const host: Preferences = { language: null, sandbox: null, model: GPT.id, modelReset: false, firstRun: false, theme: "dark", textSize: "m", notifications: null };
  const tree = (preferences = host, outcome: PreferenceOutcome | null = null) => (
    <SafetyModeProvider mode="choose">
      <ModelCatalogProvider models={[{ ...GPT, provider: "chatgpt" }]} defaultModel={GPT.id}>
        <PreferencesProvider preferences={preferences} saving={false} inFlight={false} outcome={outcome} save={save}>
          <Controls />
        </PreferencesProvider>
      </ModelCatalogProvider>
    </SafetyModeProvider>
  );
  const { rerender } = render(tree());
  const html = document.documentElement;
  await go("Theme fixture");
  expect(html).toHaveAttribute("data-theme", "light");
  expect(save).toHaveBeenCalledExactlyOnceWith({ language: null, sandbox: null, model: GPT.id, theme: "light", textSize: "m", notifications: null });
  rerender(tree({ ...host, textSize: "l" }, "denied"));
  expect(html).toHaveAttribute("data-theme", "light");
  expect(html).toHaveAttribute("data-text-size", "l");
  expect(screen.getByText(en["settings.not_saved"])).toBeVisible();
  await go("Size fixture");
  expect(html).toHaveAttribute("data-text-size", "s");
  expect(save).toHaveBeenLastCalledWith({ language: null, sandbox: null, model: GPT.id, theme: "light", textSize: "s", notifications: null });
  rerender(tree(host, "accepted"));
  expect(html).toHaveAttribute("data-theme", "light");
  expect(html).toHaveAttribute("data-text-size", "s");
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
});

it("applies the Theme radio immediately, sends the full save, and keeps the choice after a stale snapshot and failure", async () => {
  const { management, snapshot } = setup({ ...NONE, text_size: "m" });
  await go("Settings");
  await tab("Language & display");
  expect(screen.getByRole("radio", { name: "Dark" })).toBeChecked();
  snapshot({ ...NONE, theme: "system", text_size: "m" });
  expect(screen.getByRole("radio", { name: "System" })).toBeChecked();
  await userEvent.setup().click(screen.getByRole("radio", { name: "Light" }));
  expect(document.documentElement).toHaveAttribute("data-theme", "light");
  expect(saves(management)).toEqual([{ type: "preferences", request: expect.any(String), language: null, sandbox: null, model: null, theme: "light", text_size: "m", notifications: null }]);
  snapshot(NONE);
  answer(management, "denied");
  expect(screen.getByRole("radio", { name: "Light" })).toBeChecked();
  expect(document.documentElement).toHaveAttribute("data-theme", "light");
  expect(screen.getByText(en["settings.not_saved"])).toBeVisible();
});

it("queues the latest notifications choice and keeps it after a stale snapshot and denial", async () => {
  function Control() {
    const prefs = usePreferences()!;
    return <>
      <button onClick={() => prefs.change({ notifications: !prefs.notifications })}>{prefs.notifications ? "On" : "Off"}</button>
      {prefs.notSavedSettings && <output>{en["settings.not_saved"]}</output>}
    </>;
  }
  const host: Preferences = { language: null, sandbox: null, model: null, theme: null, textSize: null, notifications: null, modelReset: false, firstRun: false };
  const save = vi.fn<() => "busy" | "sent">().mockReturnValue("busy");
  const tree = (notifications: boolean | null, inFlight = false, outcome: PreferenceOutcome | null = null) => (
    <PreferencesProvider preferences={{ ...host, notifications }} saving={false} inFlight={inFlight} outcome={outcome} save={save}>
      <Control />
    </PreferencesProvider>
  );
  const { rerender } = render(tree(null));
  expect(screen.getByRole("button", { name: "Off" })).toBeVisible();
  rerender(tree(true, true));
  await go("On");
  await go("Off");
  await go("On");
  save.mockClear().mockReturnValue("sent");
  rerender(tree(true));
  expect(save).toHaveBeenCalledExactlyOnceWith({ language: null, sandbox: null, model: null, theme: null, textSize: null, notifications: false });
  rerender(tree(true, false, "denied"));
  expect(screen.getByRole("button", { name: "Off" })).toBeVisible();
  expect(screen.getByText(en["settings.not_saved"])).toBeVisible();
});

it("applies the Text size radio immediately and preserves it through a stale snapshot and failed save", async () => {
  const { management, snapshot } = setup({ ...NONE, theme: "light", text_size: "s" });
  await go("Settings");
  await tab("Language & display");
  expect(screen.getByRole("radio", { name: "Small" })).toBeChecked();
  snapshot(NONE);
  expect(screen.getByRole("radio", { name: "Medium" })).toBeChecked();
  snapshot({ ...NONE, theme: "light", text_size: "s" });
  await userEvent.setup().click(screen.getByRole("radio", { name: "Large" }));
  expect(document.documentElement).toHaveAttribute("data-text-size", "l");
  expect(saves(management)).toEqual([{ type: "preferences", request: expect.any(String), language: null, sandbox: null, model: null, theme: "light", text_size: "l", notifications: null }]);
  snapshot(NONE);
  answer(management, "denied");
  expect(screen.getByRole("radio", { name: "Large" })).toBeChecked();
  expect(document.documentElement).toHaveAttribute("data-text-size", "l");
  expect(screen.getByText(en["settings.not_saved"])).toBeVisible();
});

it("fills language, Safety and model from the first snapshot", async () => {
  setup({ language: "th", sandbox: "read-only", model: GPT.id, model_reset: false });
  await act(async () => {});
  expect(i18n.language).toBe("th");
  expect(localStorage.getItem("lang")).toBe("th");
  await go("ตั้งค่า");
  await tab("ความปลอดภัย");
  expect(screen.getByRole("radio", { name: /ดูได้อย่างเดียว/ })).toBeChecked();
  await tab("บริการ AI");
  expect(screen.getByRole("combobox", { name: /^(Model for new tasks|โมเดลสำหรับงานใหม่)$/ })).toHaveValue(GPT.id);
});

it("preserves an untouched host language across an unrelated Safety save", async () => {
  const { management, snapshot } = setup({ ...NONE, language: "zh-Hans", theme: "light" });
  expect(document.documentElement).toHaveAttribute("data-theme", "light");
  await go(i18n.t("rail.settings"));
  await tab(i18n.t("settings.tab.safety"));
  await userEvent.setup().click(screen.getByRole("radio", { name: /仅查看/ }));
  expect(saves(management)).toMatchObject([{ language: "zh-Hans", sandbox: "read-only" }]);
  answer(management, "accepted");
  snapshot({ ...NONE, language: "zh-Hans", sandbox: "read-only", theme: "light" });
  expect(i18n.language).toBe("zh-Hans");
  expect(document.documentElement).toHaveAttribute("lang", "zh-Hans");
  expect(localStorage.getItem("lang")).toBe("zh-Hans");
});

it("does not apply an unoffered host locale but still round-trips it on unrelated saves", async () => {
  // Model an older UI build with fewer offered locales, without changing the wire catalogue.
  const offered = OFFERED as string[];
  const index = offered.indexOf("zh-Hans");
  expect(index).toBeGreaterThanOrEqual(0);
  offered.splice(index, 1);
  try {
    const { management, snapshot } = setup({ ...NONE, language: "th" });
    snapshot({ ...NONE, language: "zh-Hans", theme: "light" });
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
    expect(i18n.language).toBe("th");
    expect(localStorage.getItem("lang")).toBe("th");
    await go(th["rail.settings"]);
    await tab(th["settings.tab.display"]);
    expect(screen.getByRole("radiogroup", { name: th["lang.label"] })).toBeVisible();
    expect(screen.getByRole("radio", { name: "ภาษาไทย" })).toBeChecked();
    expect(screen.queryByRole("radio", { name: "简体中文" })).not.toBeInTheDocument();
    await tab(th["settings.tab.safety"]);
    await userEvent.setup().click(screen.getByRole("radio", { name: /ดูได้อย่างเดียว/ }));
    expect(saves(management)).toMatchObject([{ language: "zh-Hans", sandbox: "read-only" }]);
  } finally {
    offered.splice(index, 0, "zh-Hans");
  }
});

it("applies saved Japanese from the host", () => {
  setup({ ...NONE, language: "ja" });
  expect(document.documentElement).toHaveAttribute("lang", "ja");
  expect(localStorage.getItem("lang")).toBe("ja");
});

it("does not override a control the user changed; later snapshots still fill the untouched ones", async () => {
  const { snapshot } = setup();
  await go("Settings");
  await tab("Safety");
  const u = userEvent.setup();
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  snapshot({ language: "th", sandbox: "workspace-write", model: null, model_reset: false });
  await act(async () => {});
  expect(screen.getByRole("radio", { name: /ดูได้อย่างเดียว/ })).toBeChecked();
  expect(i18n.language).toBe("th");
});

it("saves the full set on each change, with untouched fields taken from the snapshot", async () => {
  const { management } = setup({ language: "th", sandbox: "read-only", model: GPT.id, model_reset: false, theme: "light", text_size: "l", notifications: true });
  await go("ตั้งค่า");
  await tab("ความปลอดภัย");
  await userEvent.setup().click(screen.getByRole("radio", { name: /แก้ไขได้เฉพาะในโฟลเดอร์งาน/ }));
  const [save] = saves(management);
  expect(Object.keys(save!).sort()).toEqual(["language", "model", "notifications", "request", "sandbox", "text_size", "theme", "type"]);
  expect(save).toMatchObject({ language: "th", sandbox: "workspace-write", model: GPT.id, theme: "light", text_size: "l", notifications: true });
});

it("sends the default model as null and a language change as its code", async () => {
  const { management } = setup();
  await go("Settings");
  await tab("AI services");
  const u = userEvent.setup();
  await u.selectOptions(screen.getByRole("combobox", { name: /^(Model for new tasks|โมเดลสำหรับงานใหม่)$/ }), GPT.id);
  expect(saves(management).at(-1)).toMatchObject({ model: GPT.id, language: null, sandbox: null });
  answer(management, "accepted");
  await u.selectOptions(screen.getByRole("combobox", { name: /^(Model for new tasks|โมเดลสำหรับงานใหม่)$/ }), CLAUDE.id);
  expect(saves(management).at(-1)).toMatchObject({ model: null });
});

it("queues changes behind one in flight and sends only the latest", async () => {
  const { management } = setup();
  await go("Settings");
  const u = userEvent.setup();
  await tab("Language & display");
  await u.click(screen.getByRole("radio", { name: "ภาษาไทย" }));
  await u.click(screen.getByRole("radio", { name: "English" }));
  await tab("Safety");
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  expect(saves(management)).toHaveLength(1);
  answer(management, "accepted");
  expect(saves(management)).toHaveLength(2);
  expect(saves(management).at(-1)).toMatchObject({ language: "en", sandbox: "read-only" });
});

it("ignores Safety when the host does not let a task choose it", async () => {
  const { management } = setup({ language: null, sandbox: "read-only", model: null, model_reset: false }, false);
  await go("Settings");
  await tab("Safety");
  expect(screen.queryByRole("radio", { name: /Read only/ })).toBeNull();
  await tab("Language & display");
  await userEvent.setup().click(screen.getByRole("radio", { name: "ภาษาไทย" }));
  expect(saves(management)[0]).toMatchObject({ language: "th", sandbox: null });
});

it("shows settings.remembered only when the host can save, and never sends without preferences", async () => {
  const { management } = setup(null);
  await go("Settings");
  await tab("Safety");
  expect(screen.queryByText(en["settings.remembered"])).toBeNull();
  await tab("Language & display");
  await userEvent.setup().click(screen.getByRole("radio", { name: "ภาษาไทย" }));
  expect(saves(management)).toHaveLength(0);
});

it("shows settings.remembered with preferences", async () => {
  setup();
  await go("Settings");
  await tab("Safety");
  expect(screen.getByText(en["settings.remembered"])).toBeInTheDocument();
});

it("shows not_saved after a denied save (polite status, no task status line) and clears it when a later save is accepted", async () => {
  const { management } = setup();
  await go("Settings");
  await tab("Safety");
  const u = userEvent.setup();
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  answer(management, "denied");
  const note = screen.getByText(en["settings.not_saved"]);
  expect(note).toHaveAttribute("role", "status");
  expect(document.body).not.toHaveTextContent(en["tabs.manager.denied"]);
  await u.click(screen.getByRole("radio", { name: /Edit inside the work folder/ }));
  answer(management, "accepted");
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
});

it("shows not_saved in AI services when the model was the change", async () => {
  const { management } = setup();
  await go("Settings");
  await tab("AI services");
  await userEvent.setup().selectOptions(screen.getByRole("combobox", { name: /^(Model for new tasks|โมเดลสำหรับงานใหม่)$/ }), GPT.id);
  answer(management, "denied");
  expect(screen.getByText(en["settings.not_saved"])).toBeInTheDocument();
  await tab("Safety");
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
});

it("shows the model-gone note until the user picks a model, and Home's model picker shows the default", async () => {
  const { snapshot } = setup({ language: null, sandbox: null, model: GPT.id, model_reset: false });
  await act(async () => {});
  await userEvent.setup().click(plusButton());
  expect(screen.getByRole("button", { name: "Model: gpt-6.2, ChatGPT" })).toBeVisible();
  snapshot({ language: null, sandbox: null, model: null, model_reset: true });
  expect(screen.getByRole("button", { name: "Model: claude-sonnet-5, Claude (Claude Code)" })).toBeVisible();
  await go("Settings");
  await tab("AI services");
  expect(screen.getByText(en["ai.saved_model_gone"])).toBeInTheDocument();
  await userEvent.setup().selectOptions(screen.getByRole("combobox", { name: /^(Model for new tasks|โมเดลสำหรับงานใหม่)$/ }), GPT.id);
  expect(screen.queryByText(en["ai.saved_model_gone"])).toBeNull();
});

it("keeps a model the user picked when a later snapshot says otherwise", async () => {
  const { snapshot } = setup();
  await go("Settings");
  await tab("AI services");
  await userEvent.setup().selectOptions(screen.getByRole("combobox", { name: /^(Model for new tasks|โมเดลสำหรับงานใหม่)$/ }), GPT.id);
  snapshot({ language: null, sandbox: null, model: null, model_reset: false });
  await act(async () => {});
  expect(screen.getByRole("combobox", { name: /^(Model for new tasks|โมเดลสำหรับงานใหม่)$/ })).toHaveValue(GPT.id);
});

it("holds a save behind a create in flight and sends exactly one after it ends", async () => {
  const { management } = setup();
  const u = userEvent.setup();
  await userEvent.setup().click(plusButton());
  await u.type(screen.getByRole("textbox", { name: "Message to chela" }), "Tidy this folder");
  await u.click(screen.getByRole("button", { name: "Send" }));
  const create = JSON.parse(management.sent.at(-1)!) as { type: string; request: string };
  expect(create.type).toBe("create");
  await go("Settings");
  await tab("Safety");
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  expect(saves(management)).toHaveLength(0);
  act(() => management.frame({ type: "result", operation: "create", id: create.request, disposition: "accepted" }));
  expect(saves(management)).toHaveLength(1);
  expect(saves(management)[0]).toMatchObject({ sandbox: "read-only" });
});

it("does not send a model the catalog dropped with a later language save", async () => {
  const { management, snapshot } = setup();
  const u = userEvent.setup();
  await go("Settings");
  await tab("AI services");
  await u.selectOptions(screen.getByRole("combobox", { name: /^(Model for new tasks|โมเดลสำหรับงานใหม่)$/ }), GPT.id);
  answer(management, "accepted");
  act(() => management.frame({
    type: "snapshot", tasks: [initial], recent_folders: ["~/shop"], sandbox_choice: true,
    models: [CLAUDE], default_model: CLAUDE.id, preferences: wire(NONE),
  }));
  snapshot(NONE);
  await tab("Language & display");
  await u.click(screen.getByRole("radio", { name: "ภาษาไทย" }));
  expect(saves(management).at(-1)).toMatchObject({ language: "th", model: null });
});

it("keeps a language chosen before the first preferences arrive and sends one save once they do", async () => {
  const { management, snapshot } = setup(null);
  await go("Settings");
  await tab("Language & display");
  await userEvent.setup().click(screen.getByRole("radio", { name: "ภาษาไทย" }));
  expect(i18n.language).toBe("th");
  expect(saves(management)).toHaveLength(0);
  snapshot({ language: "en", sandbox: null, model: null, model_reset: false });
  await act(async () => {});
  expect(i18n.language).toBe("th");
  expect(saves(management)).toHaveLength(1);
  expect(saves(management)[0]).toMatchObject({ language: "th", sandbox: null, model: null });
});

it("renders the three new strings in Thai", async () => {
  await i18n.changeLanguage("th");
  const { management } = setup({ language: null, sandbox: null, model: null, model_reset: true });
  await go("ตั้งค่า");
  await tab("ความปลอดภัย");
  expect(screen.getByText(th["settings.remembered"])).toBeInTheDocument();
  await userEvent.setup().click(screen.getByRole("radio", { name: /ดูได้อย่างเดียว/ }));
  answer(management, "denied");
  expect(screen.getByText(th["settings.not_saved"])).toBeInTheDocument();
  await tab("บริการ AI");
  expect(screen.getByText(th["ai.saved_model_gone"])).toBeInTheDocument();
});

it("shows the save-failure notice outside Settings, only once on Settings, and clears it after a later accepted save", async () => {
  const { management } = setup();
  const u = userEvent.setup();
  await go("Settings");
  await tab("Safety");
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  answer(management, "denied");
  // On Settings its own line is the only one.
  expect(screen.getAllByText(en["settings.not_saved"])).toHaveLength(1);
  await go("Changes");
  // On another screen the app-level notice carries it (it is mounted under the providers it needs).
  const notice = screen.getByText(en["settings.not_saved"]);
  expect(notice.closest("p")).toHaveClass("text-warn");
  expect(screen.getAllByText(en["settings.not_saved"])).toHaveLength(1);
  await go("Settings");
  expect(screen.getAllByText(en["settings.not_saved"])).toHaveLength(1);
  await tab("Safety");
  await u.click(screen.getByRole("radio", { name: /Edit inside the work folder/ }));
  answer(management, "accepted");
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
  await go("Changes");
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
});

it("shows no save-failure notice when the host cannot save preferences", async () => {
  setup(null);
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
});

const UNSET = { language: null, sandbox: null, model: null, theme: null, textSize: null, notifications: null, modelReset: false, firstRun: false } satisfies Preferences;

/** What the host says it restored, and the snapshot that carries it. */
const restoredRecord = (over: Partial<RestoredRecord> = {}): RestoredRecord => ({ language: null, sandbox: null, model: null, theme: null, textSize: null, notifications: null, bots: [], ...over });
const BOT: Bot = { id: "one", name: "One", emoji: "🤖", folder: "/work/one", model: null };

function RestoreControls({ record }: { record: RestoredRecord }) {
  const prefs = usePreferences()!;
  return <>
    <button onClick={() => prefs.beginRestore()}>begin</button>
    <button onClick={() => prefs.endRestore(record)}>restored</button>
    <button onClick={() => prefs.endRestore(null)}>failed</button>
    <button onClick={() => prefs.change({ theme: "light" })}>edit</button>
    <output aria-label="restoring">{String(prefs.restoring)}</output>
  </>;
}

function mountRestore(record: RestoredRecord, save: () => "sent" = () => "sent") {
  const view = (preferences: Preferences, bots: Bot[]) => (
    <PreferencesProvider preferences={preferences} bots={bots} inFlight={false} saving={false} outcome={null} save={save}><RestoreControls record={record} /></PreferencesProvider>
  );
  const utils = render(view(UNSET, []));
  return { ...utils, show: (preferences: Preferences, bots: Bot[] = []) => utils.rerender(view(preferences, bots)) };
}

it("a restored record with no language resets the UI language and its cache, whichever of the reply and the snapshot comes first", async () => {
  for (const snapshotFirst of [false, true]) {
    localStorage.setItem("lang", "th");
    await i18n.changeLanguage("th");
    const { show, unmount } = mountRestore(restoredRecord({ theme: "light" }));
    const user = userEvent.setup();
    // A launch with no saved language never changes the UI by itself.
    expect(i18n.language).toBe("th");
    await user.click(screen.getByRole("button", { name: "begin" }));
    if (snapshotFirst) show({ ...UNSET, theme: "light" });
    await user.click(screen.getByRole("button", { name: "restored" }));
    // The reply alone is not enough: the matching snapshot must have arrived.
    if (!snapshotFirst) {
      expect(screen.getByLabelText("restoring")).toHaveTextContent("true");
      show({ ...UNSET, theme: "light" });
    }
    await vi.waitFor(() => expect(i18n.language).toBe("en"));
    expect(localStorage.getItem("lang")).toBeNull();
    await vi.waitFor(() => expect(document.documentElement.dataset.theme ?? "light").toBe("light"));
    expect(screen.getByLabelText("restoring")).toHaveTextContent("false");
    unmount();
  }
});

it("a restored language that arrives after the Restore's reply is applied when its snapshot arrives", async () => {
  localStorage.setItem("lang", "th");
  await i18n.changeLanguage("th");
  const { show } = mountRestore(restoredRecord({ language: "ja" }));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "begin" }));
  await user.click(screen.getByRole("button", { name: "restored" }));
  expect(screen.getByLabelText("restoring")).toHaveTextContent("true");
  show({ ...UNSET, language: "ja" });
  await vi.waitFor(() => expect(i18n.language).toBe("ja"));
  expect(localStorage.getItem("lang")).toBe("ja");
});

it("an edit made after the Restore's reply but before its snapshot is held and never overwrites the restored values", async () => {
  const save = vi.fn(() => "sent" as const);
  const { show } = mountRestore(restoredRecord({ language: "ja", theme: "dark" }), save);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "begin" }));
  await user.click(screen.getByRole("button", { name: "edit" }));
  await user.click(screen.getByRole("button", { name: "restored" }));
  // Reply first: the page still holds the old snapshot, and an edit now would build a full payload from it.
  await user.click(screen.getByRole("button", { name: "edit" }));
  expect(save).not.toHaveBeenCalled();
  show({ ...UNSET, theme: "light" });
  expect(save).not.toHaveBeenCalled();
  expect(screen.getByLabelText("restoring")).toHaveTextContent("true");
  // The restored snapshot arrives: it is applied as it is, the edits made against the old state are gone.
  show({ ...UNSET, language: "ja", theme: "dark" });
  await vi.waitFor(() => expect(i18n.language).toBe("ja"));
  expect(save).not.toHaveBeenCalled();
  expect(document.documentElement.dataset.theme ?? "dark").toBe("dark");
  expect(screen.getByLabelText("restoring")).toHaveTextContent("false");
  // From here edits go out, built from the restored values.
  await user.click(screen.getByRole("button", { name: "edit" }));
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ language: "ja", theme: "light" }));
});

it("a Restore that changes only the bots keeps saves held until the snapshot carries those bots", async () => {
  const save = vi.fn(() => "sent" as const);
  const { show } = mountRestore(restoredRecord({ bots: [BOT] }), save);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "begin" }));
  await user.click(screen.getByRole("button", { name: "restored" }));
  // The old snapshot has identical preferences but no bots: not the restored one.
  show(UNSET, []);
  await user.click(screen.getByRole("button", { name: "edit" }));
  expect(save).not.toHaveBeenCalled();
  expect(screen.getByLabelText("restoring")).toHaveTextContent("true");
  show(UNSET, [BOT]);
  await vi.waitFor(() => expect(screen.getByLabelText("restoring")).toHaveTextContent("false"));
  expect(save).not.toHaveBeenCalled();
});

it("a Restore whose snapshot already holds the restored record finishes at once", async () => {
  const { show } = mountRestore(restoredRecord({ language: "ja" }));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "begin" }));
  show({ ...UNSET, language: "ja" });
  await user.click(screen.getByRole("button", { name: "restored" }));
  await vi.waitFor(() => expect(screen.getByLabelText("restoring")).toHaveTextContent("false"));
});

it("a failed Restore sends the edits made while it ran", async () => {
  const save = vi.fn(() => "sent" as const);
  mountRestore(restoredRecord(), save);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "begin" }));
  await user.click(screen.getByRole("button", { name: "edit" }));
  expect(save).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "failed" }));
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ theme: "light" }));
});

it("a language-reset failure logs a fixed line, never the error object", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const failing = vi.spyOn(i18n, "changeLanguage").mockRejectedValue(new Error("secret /Users/a/path"));
  try {
    localStorage.setItem("lang", "th");
    const { show } = mountRestore(restoredRecord({ language: "ja" }));
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "begin" }));
    await user.click(screen.getByRole("button", { name: "restored" }));
    show({ ...UNSET, language: "ja" });
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    for (const call of warn.mock.calls) expect(call).toEqual(["language change failed"]);
  } finally {
    failing.mockRestore();
    warn.mockRestore();
  }
});
