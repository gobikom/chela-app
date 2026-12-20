// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Preferences, Revision } from "../bridge/management";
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
import { FIXTURE_REVISION, FixtureSocket } from "../test/fixture-socket";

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
  const snapshot = (next: Prefs | null, revision: string = FIXTURE_REVISION) => management.frame({
    type: "snapshot", tasks: [initial], recent_folders: ["~/shop"], sandbox_choice: sandboxChoice,
    models: [CLAUDE, GPT], default_model: CLAUDE.id, ...(next && { preferences: wire(next), preferences_revision: revision }),
  });
  act(() => snapshot(preferences));
  return { management, snapshot: (next: Prefs | null, revision?: string) => act(() => snapshot(next, revision)) };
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
  expect(save).toHaveBeenCalledExactlyOnceWith({ language: null, sandbox: null, model: GPT.id, theme: "light", textSize: "m", notifications: null }, undefined);
  rerender(tree({ ...host, textSize: "l" }, "denied"));
  expect(html).toHaveAttribute("data-theme", "light");
  expect(html).toHaveAttribute("data-text-size", "l");
  expect(screen.getByText(en["settings.not_saved"])).toBeVisible();
  await go("Size fixture");
  expect(html).toHaveAttribute("data-text-size", "s");
  expect(save).toHaveBeenLastCalledWith({ language: null, sandbox: null, model: GPT.id, theme: "light", textSize: "s", notifications: null }, undefined);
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
  expect(saves(management)).toEqual([{ type: "preferences", request: expect.any(String), base: FIXTURE_REVISION, language: null, sandbox: null, model: null, theme: "light", text_size: "m", notifications: null }]);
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
  expect(save).toHaveBeenCalledExactlyOnceWith({ language: null, sandbox: null, model: null, theme: null, textSize: null, notifications: false }, undefined);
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
  expect(saves(management)).toEqual([{ type: "preferences", request: expect.any(String), base: FIXTURE_REVISION, language: null, sandbox: null, model: null, theme: "light", text_size: "l", notifications: null }]);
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
  expect(Object.keys(save!).sort()).toEqual(["base", "language", "model", "notifications", "request", "sandbox", "text_size", "theme", "type"]);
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

it("a stale refusal shows the host value again, says so once, and sends nothing more (#369)", async () => {
  const { management } = setup({ ...NONE, sandbox: "workspace-write" });
  await go("Settings");
  await tab("Safety");
  const u = userEvent.setup();
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  expect(screen.getByRole("radio", { name: /Read only/ })).toBeChecked();
  answer(management, "stale");
  const note = screen.getByText(en["settings.stale"]);
  expect(note).toHaveAttribute("role", "status");
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
  expect(screen.getByRole("radio", { name: /Edit inside the work folder/ })).toBeChecked(); // the host's value
  expect(saves(management)).toHaveLength(1); // dropped, not resent
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  answer(management, "accepted");
  expect(screen.queryByText(en["settings.stale"])).toBeNull();
  expect(screen.getByRole("radio", { name: /Read only/ })).toBeChecked();
});

it("a stale refusal drops only the refused control; an edit made meanwhile goes out over the host's values (#369)", async () => {
  const { management, snapshot } = setup({ ...NONE, theme: "dark", text_size: "m" });
  management.manual = true;
  await go("Settings");
  await tab("Language & display");
  const u = userEvent.setup();
  await u.click(screen.getByRole("radio", { name: "Light" }));
  await u.click(screen.getByRole("radio", { name: "Large" })); // waits behind the first save
  expect(saves(management)).toHaveLength(1);
  const R2 = "0000000000000002";
  act(() => management.frame({ type: "result", operation: "preferences", id: saves(management)[0]!.request, disposition: "stale" }));
  expect(saves(management)).toHaveLength(1); // the snapshot after the result has not arrived
  snapshot({ ...NONE, theme: "dark", text_size: "m" }, R2);
  expect(saves(management)).toHaveLength(2);
  expect(saves(management)[1]).toMatchObject({ base: R2, theme: "dark", text_size: "l" });
  expect(screen.getByRole("radio", { name: "Dark" })).toBeChecked();
});

it("an accepted save keeps the local value and the next edit waits for the snapshot after the result (#369)", async () => {
  const { management, snapshot } = setup({ ...NONE, theme: "dark", text_size: "m" });
  management.manual = true;
  await go("Settings");
  await tab("Language & display");
  const u = userEvent.setup();
  await u.click(screen.getByRole("radio", { name: "Light" }));
  act(() => management.frame({ type: "result", operation: "preferences", id: saves(management)[0]!.request, disposition: "accepted" }));
  await u.click(screen.getByRole("radio", { name: "Large" }));
  expect(saves(management)).toHaveLength(1); // the result's snapshot has not arrived yet
  const R2 = "0000000000000002";
  snapshot({ ...NONE, theme: "light", text_size: "m" }, R2);
  expect(saves(management)).toHaveLength(2);
  expect(saves(management)[1]).toMatchObject({ base: R2, theme: "light", text_size: "l" });
  expect(screen.getByRole("radio", { name: "Light" })).toBeChecked();
  expect(screen.queryByText(en["settings.stale"])).toBeNull();
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
});

it("a refused language follows the host's language again, with one save (#369)", async () => {
  const { management } = setup({ ...NONE, language: "en" });
  await go("Settings");
  await tab("Language & display");
  await userEvent.setup().click(screen.getByRole("radio", { name: "ภาษาไทย" }));
  expect(i18n.language).toBe("th");
  answer(management, "stale");
  await act(async () => {});
  expect(i18n.language).toBe("en");
  expect(saves(management)).toHaveLength(1);
});

it("a refused language goes back to the language in effect before, and its cache, when the host holds none (#369)", async () => {
  const { management } = setup(); // the host has no language
  await go("Settings");
  await tab("Language & display");
  await userEvent.setup().click(screen.getByRole("radio", { name: "ภาษาไทย" }));
  expect(i18n.language).toBe("th");
  expect(localStorage.getItem("lang")).toBe("th");
  answer(management, "stale");
  await waitFor(() => expect(i18n.language).toBe("en"));
  expect(localStorage.getItem("lang")).toBe("en");
  expect(saves(management)).toHaveLength(1);
});

it("a refused language goes back to the language before that save, not before the first switch (#369)", async () => {
  const { management } = setup(); // the host has no language
  await go("Settings");
  await tab("Language & display");
  const u = userEvent.setup();
  await u.click(screen.getByRole("radio", { name: "ภาษาไทย" }));
  answer(management, "denied"); // refused for another reason: Thai stays active and cached
  expect(i18n.language).toBe("th");
  await u.click(screen.getByRole("radio", { name: "日本語" }));
  expect(i18n.language).toBe("ja");
  expect(saves(management)).toHaveLength(2);
  answer(management, "stale");
  await waitFor(() => expect(i18n.language).toBe("th"));
  expect(localStorage.getItem("lang")).toBe("th");
});

it("#369: the values and the base of a save come from the same render", () => {
  function Control() {
    const prefs = usePreferences()!;
    return <button onClick={() => prefs.change({ theme: "light" })}>Light fixture</button>;
  }
  const R1 = "0000000000000001" as Revision;
  const R2 = "0000000000000002" as Revision;
  const host: Preferences = { language: "en", sandbox: null, model: null, theme: "dark", textSize: null, notifications: null, modelReset: false, firstRun: false };
  const save = vi.fn<() => "busy" | "sent">().mockReturnValue("busy");
  const tree = (preferences: Preferences, revision: Revision, inFlight: boolean) => (
    <PreferencesProvider preferences={preferences} revision={revision} saving={false} inFlight={inFlight} outcome={null} save={save}>
      <Control />
    </PreferencesProvider>
  );
  const { rerender } = render(tree(host, R1, true));
  act(() => screen.getByRole("button", { name: "Light fixture" }).click());
  save.mockClear().mockReturnValue("sent");
  rerender(tree({ ...host, language: "th" }, R2, false));
  expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ language: "th", theme: "light" }), R2);
});

it("shows not_saved in AI services when the model was the change", async () => {
  const { management } = setup();
  await go("Settings");
  await tab("AI services");
  await userEvent.setup().selectOptions(screen.getByRole("combobox", { name: /^(Model for new tasks|โมเดลสำหรับงานใหม่)$/ }), GPT.id);
  answer(management, "denied");
  expect(screen.getAllByText(en["settings.not_saved"])).toHaveLength(1);
  await tab("Safety");
  expect(screen.getAllByText(en["settings.not_saved"])).toHaveLength(1); // the Settings line covers every tab
});

it("a stale model save is said on whichever Settings tab is open when the result arrives (#369)", async () => {
  const { management } = setup();
  await go("Settings");
  await tab("AI services");
  await userEvent.setup().selectOptions(screen.getByRole("combobox", { name: /^(Model for new tasks|โมเดลสำหรับงานใหม่)$/ }), GPT.id);
  await tab("Safety"); // left the AI tab before the result
  answer(management, "stale");
  expect(screen.getByText(en["settings.stale"])).toHaveAttribute("role", "status");
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
  expect(saves(management)).toHaveLength(1);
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
  expect(notice.closest("[data-notice]")).toHaveAttribute("data-notice", "warn");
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

it("a language-change failure logs a fixed line, never the error object", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const failing = vi.spyOn(i18n, "changeLanguage").mockRejectedValue(new Error("secret /Users/a/path"));
  try {
    render(<PreferencesProvider preferences={{ ...UNSET, language: "ja" }} inFlight={false} saving={false} outcome={null} save={() => "sent"}><span /></PreferencesProvider>);
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    for (const call of warn.mock.calls) expect(call).toEqual(["language change failed"]);
  } finally {
    failing.mockRestore();
    warn.mockRestore();
  }
});
