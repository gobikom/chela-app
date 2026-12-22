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
type Prefs = { language: string | null; sandbox: string | null; model: string | null; model_reset: boolean; first_run?: boolean; theme?: Theme | null; text_size?: TextSize | null; notifications?: boolean | null; sidebar_collapsed?: boolean | null };
const NONE: Prefs = { language: null, sandbox: null, model: null, model_reset: false };
/** The wire object: `first_run` defaults to false (item 7). */
const wire = (prefs: Prefs) => ({ first_run: false, theme: null, text_size: null, notifications: null, sidebar_collapsed: null, ...prefs });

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

it("fills appearance from snapshots and defaults a missing saved theme to System", () => {
  const { snapshot } = setup({ ...NONE, theme: "light", text_size: "l", notifications: true, sidebar_collapsed: null });
  const html = document.documentElement;
  expect(html).toHaveAttribute("data-theme", "light");
  expect(html).toHaveAttribute("data-text-size", "l");
  snapshot({ ...NONE, theme: "system", text_size: "s" });
  expect(html).toHaveAttribute("data-theme", "system");
  expect(html).toHaveAttribute("data-text-size", "s");
  snapshot(NONE);
  expect(html).toHaveAttribute("data-theme", "system");
  expect(html).not.toHaveAttribute("data-text-size");
});

it("applies local appearance immediately, saves it, and undoes a denied change while an edit made since is kept", async () => {
  function Controls() {
    const prefs = usePreferences()!;
    return <>
      <button onClick={() => prefs.change({ theme: "light" })}>Theme fixture</button>
      <button onClick={() => prefs.change({ textSize: "s" })}>Size fixture</button>
      {prefs.notSavedSettings && <output>{en["settings.not_saved"]}</output>}
    </>;
  }
  const save = vi.fn(() => "sent" as const);
  const host: Preferences = { language: null, sandbox: null, model: GPT.id, modelReset: false, firstRun: false, theme: "dark", textSize: "m", notifications: null, sidebarCollapsed: null };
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
  expect(save).toHaveBeenCalledExactlyOnceWith({ language: null, sandbox: null, model: GPT.id, theme: "light", textSize: "m", notifications: null, sidebarCollapsed: null }, undefined);
  rerender(tree({ ...host, textSize: "l" }, "denied"));
  expect(html).toHaveAttribute("data-theme", "dark"); // the refused change is undone: the host's theme again (#395)
  expect(html).toHaveAttribute("data-text-size", "l");
  expect(screen.getByText(en["settings.not_saved"])).toBeVisible();
  await go("Size fixture");
  expect(html).toHaveAttribute("data-text-size", "s");
  expect(save).toHaveBeenLastCalledWith({ language: null, sandbox: null, model: GPT.id, theme: "dark", textSize: "s", notifications: null, sidebarCollapsed: null }, undefined);
  rerender(tree({ ...host, textSize: "s" }, "accepted")); // the host holds the accepted value in the snapshot with its result
  expect(html).toHaveAttribute("data-theme", "dark");
  expect(html).toHaveAttribute("data-text-size", "s");
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
});

it("applies the Theme radio immediately, sends the full save, and goes back to the saved theme after a failure (#395)", async () => {
  const { management, snapshot } = setup({ ...NONE, text_size: "m" });
  await go("Settings");
  await tab("Language & display");
  expect(screen.getByRole("radio", { name: "System" })).toBeChecked(); // nothing saved follows the OS
  snapshot({ ...NONE, theme: "dark", text_size: "m" });
  expect(screen.getByRole("radio", { name: "Dark" })).toBeChecked();
  await userEvent.setup().click(screen.getByRole("radio", { name: "Light" }));
  expect(document.documentElement).toHaveAttribute("data-theme", "light");
  expect(saves(management)).toEqual([{ type: "preferences", request: expect.any(String), base: FIXTURE_REVISION, language: null, sandbox: null, model: null, theme: "light", text_size: "m", notifications: null, sidebar_collapsed: null }]);
  snapshot(NONE);
  expect(screen.getByRole("radio", { name: "Light" })).toBeChecked(); // a stale snapshot never overrides a pending edit
  answer(management, "denied");
  expect(screen.getByRole("radio", { name: "System" })).toBeChecked(); // the host's snapshot is the saved value
  expect(document.documentElement).toHaveAttribute("data-theme", "system");
  expect(screen.getByText(en["settings.not_saved"])).toBeVisible();
});

it("#427: the not-saved notice in Settings shows only on the tab whose control failed", async () => {
  const { management } = setup({ ...NONE, text_size: "m" });
  await go("Settings");
  await tab("Language & display");
  await userEvent.setup().click(screen.getByRole("radio", { name: "Light" }));
  answer(management, "denied");
  expect(screen.getByText(en["settings.not_saved"])).not.toHaveClass("sr-only");
  await tab("Safety");
  expect(screen.getByText(en["settings.not_saved"])).toHaveClass("sr-only"); // announced once, not shown
  await tab("AI services");
  expect(screen.getByText(en["settings.not_saved"])).toHaveClass("sr-only"); // announced once, not shown
  await tab("About");
  expect(screen.getByText(en["settings.not_saved"])).toHaveClass("sr-only"); // announced once, not shown
  await tab("Language & display");
  expect(screen.getByText(en["settings.not_saved"])).not.toHaveClass("sr-only");
});

it("sidebar_collapsed round-trips: it is sent with the full record and shown again from the host (#468)", async () => {
  function Control() {
    const prefs = usePreferences()!;
    return <button onClick={() => prefs.change({ sidebarCollapsed: true })}>{String(prefs.sidebarCollapsed)}</button>;
  }
  const host: Preferences = { language: null, sandbox: null, model: null, theme: null, textSize: null, notifications: null, sidebarCollapsed: null, modelReset: false, firstRun: false };
  const save = vi.fn<() => "busy" | "sent">().mockReturnValue("sent");
  const tree = (sidebarCollapsed: boolean | null, outcome: PreferenceOutcome | null = null) => (
    <PreferencesProvider preferences={{ ...host, sidebarCollapsed }} saving={false} inFlight={false} outcome={outcome} save={save}>
      <Control />
    </PreferencesProvider>
  );
  const { rerender } = render(tree(null));
  expect(screen.getByRole("button", { name: "null" })).toBeVisible();
  await userEvent.setup().click(screen.getByRole("button"));
  expect(save).toHaveBeenCalledExactlyOnceWith({ language: null, sandbox: null, model: null, theme: null, textSize: null, notifications: null, sidebarCollapsed: true }, undefined);
  rerender(tree(null, "denied"));
  expect(screen.getByRole("button", { name: "null" })).toBeVisible(); // a refused save is undone
  rerender(tree(true));
  expect(screen.getByRole("button", { name: "true" })).toBeVisible();
});

it("queues the latest notifications choice and undoes it after a denial (#395)", async () => {
  function Control() {
    const prefs = usePreferences()!;
    return <>
      <button onClick={() => prefs.change({ notifications: !prefs.notifications })}>{prefs.notifications ? "On" : "Off"}</button>
      {prefs.notSavedSettings && <output>{en["settings.not_saved"]}</output>}
    </>;
  }
  const host: Preferences = { language: null, sandbox: null, model: null, theme: null, textSize: null, notifications: null, sidebarCollapsed: null, modelReset: false, firstRun: false };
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
  expect(save).toHaveBeenCalledExactlyOnceWith({ language: null, sandbox: null, model: null, theme: null, textSize: null, notifications: false, sidebarCollapsed: null }, undefined);
  rerender(tree(true, false, "denied"));
  expect(screen.getByRole("button", { name: "On" })).toBeVisible(); // the host's value again
  expect(screen.getByText(en["settings.not_saved"])).toBeVisible();
});

it("applies the Text size radio immediately and undoes it after a failed save (#395)", async () => {
  const { management, snapshot } = setup({ ...NONE, theme: "light", text_size: "s" });
  await go("Settings");
  await tab("Language & display");
  expect(screen.getByRole("radio", { name: "Small" })).toBeChecked();
  snapshot(NONE);
  expect(screen.getByRole("radio", { name: "Medium" })).toBeChecked();
  snapshot({ ...NONE, theme: "light", text_size: "s" });
  await userEvent.setup().click(screen.getByRole("radio", { name: "Large" }));
  expect(document.documentElement).toHaveAttribute("data-text-size", "l");
  expect(saves(management)).toEqual([{ type: "preferences", request: expect.any(String), base: FIXTURE_REVISION, language: null, sandbox: null, model: null, theme: "light", text_size: "l", notifications: null, sidebar_collapsed: null }]);
  snapshot(NONE);
  expect(screen.getByRole("radio", { name: "Large" })).toBeChecked();
  answer(management, "denied");
  expect(screen.getByRole("radio", { name: "Medium" })).toBeChecked();
  expect(document.documentElement).not.toHaveAttribute("data-text-size");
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
  const { management } = setup({ language: "th", sandbox: "read-only", model: GPT.id, model_reset: false, theme: "light", text_size: "l", notifications: true, sidebar_collapsed: null });
  await go("ตั้งค่า");
  await tab("ความปลอดภัย");
  await userEvent.setup().click(screen.getByRole("radio", { name: /แก้ไขได้เฉพาะในโฟลเดอร์งาน/ }));
  const [save] = saves(management);
  expect(Object.keys(save!).sort()).toEqual(["base", "language", "model", "notifications", "request", "sandbox", "sidebar_collapsed", "text_size", "theme", "type"]);
  expect(save).toMatchObject({ language: "th", sandbox: "workspace-write", model: GPT.id, theme: "light", text_size: "l", notifications: true, sidebar_collapsed: null });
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
  const { management, snapshot } = setup();
  await go("Settings");
  await tab("Safety");
  const u = userEvent.setup();
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  answer(management, "denied");
  const note = screen.getByText(en["settings.not_saved"]);
  expect(note).toHaveAttribute("role", "status");
  expect(document.body).not.toHaveTextContent(en["tabs.manager.denied"]);
  expect(screen.getByRole("radio", { name: /Edit inside the work folder/ })).toBeChecked(); // undone
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  snapshot({ ...NONE, sandbox: "read-only" }); // the host's snapshot after the accepted write holds it
  answer(management, "accepted");
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
  expect(screen.getByRole("radio", { name: /Read only/ })).toBeChecked();
});

it("a stale refusal shows the host value again, says so once, and sends nothing more (#369)", async () => {
  const { management, snapshot } = setup({ ...NONE, sandbox: "workspace-write" });
  await go("Settings");
  await tab("Safety");
  const u = userEvent.setup();
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  expect(screen.getByRole("radio", { name: /Read only/ })).toBeChecked();
  answer(management, "stale");
  // The one live region carries the text; the visible copy is the Notice that holds Apply my change again (#404).
  const [note] = screen.getAllByText(en["settings.stale"]).filter((el) => el.getAttribute("role") === "status");
  expect(note).toBeDefined();
  expect(screen.getAllByText(en["settings.stale"])).toHaveLength(2);
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
  expect(screen.getByRole("radio", { name: /Edit inside the work folder/ })).toBeChecked(); // the host's value
  expect(saves(management)).toHaveLength(1); // dropped, not resent
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  snapshot({ ...NONE, sandbox: "read-only" });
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

it("a refused language goes back to the language in effect before, and never reaches the cache, when the host holds none (#369)", async () => {
  const { management } = setup(); // the host has no language
  await go("Settings");
  await tab("Language & display");
  await userEvent.setup().click(screen.getByRole("radio", { name: "ภาษาไทย" }));
  expect(i18n.language).toBe("th");
  expect(localStorage.getItem("lang")).toBeNull(); // the cache only follows an accepted save (#395)
  answer(management, "stale");
  await waitFor(() => expect(i18n.language).toBe("en"));
  expect(localStorage.getItem("lang")).toBeNull();
  expect(saves(management)).toHaveLength(1);
});

it("a denied language goes back to the last saved one; a later refusal goes back to it too, never to an unsaved pick (#369, #395)", async () => {
  const { management } = setup(); // the host has no language
  await go("Settings");
  await tab("Language & display");
  const u = userEvent.setup();
  await u.click(screen.getByRole("radio", { name: "ภาษาไทย" }));
  answer(management, "denied");
  await waitFor(() => expect(i18n.language).toBe("en"));
  expect(localStorage.getItem("lang")).toBeNull();
  await u.click(screen.getByRole("radio", { name: "日本語" }));
  expect(i18n.language).toBe("ja");
  expect(saves(management)).toHaveLength(2);
  answer(management, "stale");
  await waitFor(() => expect(i18n.language).toBe("en"));
  expect(localStorage.getItem("lang")).toBeNull();
});

it("a host that holds a language gets it back after a denial (#395)", async () => {
  const { management } = setup({ ...NONE, language: "ja" });
  await go(i18n.t("rail.settings"));
  await tab(i18n.t("settings.tab.display"));
  await userEvent.setup().click(screen.getByRole("radio", { name: "ภาษาไทย" }));
  expect(i18n.language).toBe("th");
  answer(management, "denied");
  await waitFor(() => expect(i18n.language).toBe("ja"));
  expect(screen.getByRole("radio", { name: "日本語" })).toBeChecked();
  expect(localStorage.getItem("lang")).toBe("ja"); // what the host holds, not the refused pick
});

it("an accepted language reaches the cache only once the host accepted it (#395)", async () => {
  const { management } = setup();
  await go("Settings");
  await tab("Language & display");
  await userEvent.setup().click(screen.getByRole("radio", { name: "ภาษาไทย" }));
  expect(i18n.language).toBe("th");
  expect(localStorage.getItem("lang")).toBeNull();
  answer(management, "accepted");
  expect(localStorage.getItem("lang")).toBe("th");
  expect(i18n.language).toBe("th");
});

it("a change made while the link is closed is undone at once, with the not-saved line and no cache (#395)", async () => {
  const { management } = setup({ ...NONE, theme: "dark", sandbox: "workspace-write" });
  await go("Settings");
  await tab("Language & display");
  act(() => management.close());
  const u = userEvent.setup();
  await u.click(screen.getByRole("radio", { name: "ภาษาไทย" }));
  await waitFor(() => expect(i18n.language).toBe("en"));
  expect(screen.getByRole("radio", { name: "English" })).toBeChecked();
  expect(localStorage.getItem("lang")).toBeNull();
  expect(screen.getByText(en["settings.not_saved"])).toBeVisible();
  await u.click(screen.getByRole("radio", { name: "Light" }));
  expect(screen.getByRole("radio", { name: "Dark" })).toBeChecked();
  expect(document.documentElement).toHaveAttribute("data-theme", "dark");
  await tab("Safety");
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  expect(screen.getByRole("radio", { name: /Edit inside the work folder/ })).toBeChecked();
  expect(saves(management)).toHaveLength(0);
});

it("a lost result is never called saved or failed: the line says it could not be confirmed, and the next snapshot sets the value (#393)", async () => {
  function Control() {
    const prefs = usePreferences()!;
    return <>
      <button onClick={() => prefs.change({ theme: "light" })}>Theme fixture</button>
      <output data-testid="theme">{prefs.theme}</output>
      {prefs.notSavedSettings && <output>{en["settings.not_saved"]}</output>}
      {prefs.notSavedUnconfirmed && <output>{en["settings.unconfirmed"]}</output>}
    </>;
  }
  const save = vi.fn(() => "sent" as const);
  const host: Preferences = { language: null, sandbox: null, model: null, modelReset: false, firstRun: false, theme: "dark", textSize: "m", notifications: null, sidebarCollapsed: null };
  const tree = (preferences: Preferences, outcome: PreferenceOutcome | null, snapshotSeq: number) => (
    <PreferencesProvider preferences={preferences} snapshotSeq={snapshotSeq} saving={false} inFlight={false} outcome={outcome} save={save}>
      <Control />
    </PreferencesProvider>
  );
  const { rerender } = render(tree(host, null, 1));
  await go("Theme fixture");
  expect(screen.getByTestId("theme")).toHaveTextContent("light");
  rerender(tree(host, "unknown", 1)); // the link dropped before the result
  expect(screen.getByText(en["settings.unconfirmed"])).toBeVisible();
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
  expect(screen.getByTestId("theme")).toHaveTextContent("light"); // nothing newer to show yet
  rerender(tree({ ...host }, "unknown", 1)); // the old snapshot again is not an answer
  expect(screen.getByTestId("theme")).toHaveTextContent("light");
  // The reconnect snapshot already holds Light: shown because the host holds it, and still never "saved".
  rerender(tree({ ...host, theme: "light" }, "unknown", 2));
  expect(screen.getByTestId("theme")).toHaveTextContent("light");
  expect(document.documentElement).toHaveAttribute("data-theme", "light");
  expect(screen.getByText(en["settings.unconfirmed"])).toBeVisible();
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
});

it("a lost result whose snapshot lacks the value shows the host's value, not the pick, and still only says it could not be confirmed (#393)", async () => {
  function Control() {
    const prefs = usePreferences()!;
    return <>
      <button onClick={() => prefs.change({ theme: "light" })}>Theme fixture</button>
      <output data-testid="theme">{prefs.theme}</output>
      {prefs.notSavedSettings && <output>{en["settings.not_saved"]}</output>}
      {prefs.notSavedUnconfirmed && <output>{en["settings.unconfirmed"]}</output>}
    </>;
  }
  const host: Preferences = { language: null, sandbox: null, model: null, modelReset: false, firstRun: false, theme: "dark", textSize: "m", notifications: null, sidebarCollapsed: null };
  const tree = (preferences: Preferences, outcome: PreferenceOutcome | null, snapshotSeq: number) => (
    <PreferencesProvider preferences={preferences} snapshotSeq={snapshotSeq} saving={false} inFlight={false} outcome={outcome} save={() => "sent"}>
      <Control />
    </PreferencesProvider>
  );
  const { rerender } = render(tree(host, null, 1));
  await go("Theme fixture");
  rerender(tree(host, "unknown", 1));
  rerender(tree(host, "unknown", 2));
  expect(screen.getByTestId("theme")).toHaveTextContent("dark");
  expect(document.documentElement).toHaveAttribute("data-theme", "dark");
  expect(screen.getByText(en["settings.unconfirmed"])).toBeVisible();
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
});

it("a lost result is shown in Settings as the could-not-confirm line, never as not saved (#393)", async () => {
  const { management } = setup({ ...NONE, theme: "dark" });
  await go("Settings");
  await tab("Language & display");
  const u = userEvent.setup();
  await u.click(screen.getByRole("radio", { name: "Light" }));
  expect(saves(management)).toHaveLength(1);
  act(() => management.close()); // the link drops with the write unanswered
  expect(screen.getByText(en["settings.unconfirmed"])).toHaveAttribute("role", "status");
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
  expect(screen.getByRole("radio", { name: "Light" })).toBeChecked();
});

it("#369: the values and the base of a save come from the same render", () => {
  function Control() {
    const prefs = usePreferences()!;
    return <button onClick={() => prefs.change({ theme: "light" })}>Light fixture</button>;
  }
  const R1 = "0000000000000001" as Revision;
  const R2 = "0000000000000002" as Revision;
  const host: Preferences = { language: "en", sandbox: null, model: null, theme: "dark", textSize: null, notifications: null, sidebarCollapsed: null, modelReset: false, firstRun: false };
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
  expect(screen.getByText(en["settings.not_saved"])).toHaveClass("sr-only"); // shown on the tab of the control that failed, announced once (#427)
});

it("a stale model save is said on the AI services tab, wherever the person was when the result arrived (#369, #427)", async () => {
  const { management } = setup();
  await go("Settings");
  await tab("AI services");
  await userEvent.setup().selectOptions(screen.getByRole("combobox", { name: /^(Model for new tasks|โมเดลสำหรับงานใหม่)$/ }), GPT.id);
  await tab("Safety"); // left the AI tab before the result
  answer(management, "stale");
  // Not shown on Safety (the model lives on AI services), but announced there: the failure is never silent.
  expect(screen.getByText(en["settings.stale"])).toHaveAttribute("role", "status");
  expect(screen.getByText(en["settings.stale"])).toHaveClass("sr-only");
  expect(screen.queryByRole("button", { name: en["settings.apply_again"] })).toBeNull();
  await tab("AI services");
  // The status stays the single live region (screen-reader only); the visible copy is the Notice with the action (#404).
  expect(screen.getAllByText(en["settings.stale"]).filter((el) => el.getAttribute("role") === "status")[0]).toHaveClass("sr-only");
  expect(screen.getByRole("button", { name: en["settings.apply_again"] })).toBeInTheDocument();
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
  await u.click(screen.getByRole("radio", { name: /Read only/ })); // the denied one was undone, so this is a new change
  answer(management, "accepted");
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
  await go("Changes");
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
});

it("shows no save-failure notice when the host cannot save preferences", async () => {
  setup(null);
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
});

const UNSET = { language: null, sandbox: null, model: null, theme: null, textSize: null, notifications: null, sidebarCollapsed: null, modelReset: false, firstRun: false } satisfies Preferences;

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

// ---- #395 follow-ups: what a refused or lost save leaves on screen ----

function Probe() {
  const prefs = usePreferences()!;
  return <>
    <button onClick={() => prefs.change({ theme: "light" })}>Theme fixture</button>
    <button onClick={() => prefs.change({ textSize: "l" })}>Size fixture</button>
    <button onClick={() => prefs.change({ language: "th" })}>Language fixture</button>
    <output data-testid="theme">{prefs.theme}</output>
    <output data-testid="size">{prefs.textSize}</output>
    {prefs.notSavedSettings && <output>{en["settings.not_saved"]}</output>}
    {prefs.notSavedUnconfirmed && <output>{en["settings.unconfirmed"]}</output>}
  </>;
}
const HOST: Preferences = { language: null, sandbox: null, model: null, modelReset: false, firstRun: false, theme: "dark", textSize: "m", notifications: null, sidebarCollapsed: null };
type Wire = { preferences?: Preferences; outcome?: PreferenceOutcome | null; snapshotSeq?: number; preferencesUnknownAt?: number; saving?: boolean };
const probe = (save: () => "sent" | "busy" | "offline", { preferences = HOST, outcome = null, snapshotSeq = 1, preferencesUnknownAt, saving = false }: Wire = {}) => (
  <PreferencesProvider preferences={preferences} snapshotSeq={snapshotSeq} preferencesUnknownAt={preferencesUnknownAt}
    saving={saving} inFlight={false} outcome={outcome} save={save}>
    <Probe />
  </PreferencesProvider>
);

it("round 2: the edit queued behind a refused save is built from the current snapshot plus the newer edit only", async () => {
  const save = vi.fn<() => "sent" | "busy" | "offline">().mockReturnValueOnce("sent").mockReturnValue("busy");
  const { rerender } = render(probe(save));
  await go("Theme fixture"); // in flight
  await go("Size fixture"); // waits behind it
  rerender(probe(save, { saving: true })); // the host is answering: still busy
  save.mockReturnValue("sent");
  rerender(probe(save, { outcome: "denied", snapshotSeq: 2 }));
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ theme: "dark", textSize: "l" }), undefined);
  expect(screen.getByTestId("theme")).toHaveTextContent("dark");
});

it("round 2: a notifications toggle that is refused reads the snapshot value again", async () => {
  function Toggle() {
    const prefs = usePreferences()!;
    return <button onClick={() => prefs.change({ notifications: !prefs.notifications })}>{prefs.notifications ? "On" : "Off"}</button>;
  }
  const save = vi.fn<() => "sent">().mockReturnValue("sent");
  const tree = (preferences: Preferences, outcome: PreferenceOutcome | null) => (
    <PreferencesProvider preferences={preferences} saving={false} inFlight={false} outcome={outcome} save={save}><Toggle /></PreferencesProvider>
  );
  const { rerender } = render(tree({ ...HOST, notifications: false }, null));
  await go("Off");
  expect(screen.getByRole("button", { name: "On" })).toBeVisible();
  rerender(tree({ ...HOST, notifications: false }, "denied"));
  expect(screen.getByRole("button", { name: "Off" })).toBeVisible();
});

it("round 2: a refused language with a host that holds none goes back to English, and a clean snapshot after an offline edit still caches", async () => {
  const save = vi.fn<() => "sent" | "busy" | "offline">().mockReturnValue("offline");
  const { rerender } = render(probe(save));
  await go("Language fixture"); // never reached the host
  await waitFor(() => expect(i18n.language).toBe("en"));
  expect(localStorage.getItem("lang")).toBeNull();
  rerender(probe(save, { preferences: { ...HOST, language: "ja" }, snapshotSeq: 2 }));
  await waitFor(() => expect(i18n.language).toBe("ja"));
  expect(localStorage.getItem("lang")).toBe("ja"); // an edit that never left the app does not block caching
});

it("the language cache waits while a lost result is unsettled, and follows a clean snapshot once the first snapshot after it has settled", async () => {
  const save = vi.fn<() => "sent" | "busy" | "offline">().mockReturnValue("sent");
  const { rerender } = render(probe(save));
  await go("Language fixture");
  // Unknown, and no snapshot after it yet: a snapshot of the old link must not reach the cache.
  rerender(probe(save, { preferences: { ...HOST, language: "ja" }, outcome: "unknown", snapshotSeq: 1, preferencesUnknownAt: 1 }));
  expect(localStorage.getItem("lang")).toBeNull();
  // The first snapshot after it settles the controls (the host's language is shown) and the cache follows it.
  rerender(probe(save, { preferences: { ...HOST, language: "ja" }, outcome: "unknown", snapshotSeq: 2, preferencesUnknownAt: 1 }));
  await waitFor(() => expect(i18n.language).toBe("ja"));
  expect(localStorage.getItem("lang")).toBe("ja");
  // A later clean snapshot caches too, with no accepted save in between.
  rerender(probe(save, { preferences: { ...HOST, language: "th" }, outcome: "unknown", snapshotSeq: 3, preferencesUnknownAt: 1 }));
  await waitFor(() => expect(i18n.language).toBe("th"));
  expect(localStorage.getItem("lang")).toBe("th");
  expect(screen.getByText(en["settings.unconfirmed"])).toBeVisible(); // the line itself stays until an accepted save
});

it("round 3: an accepted save caches the language its payload carried, whichever control was edited", async () => {
  const save = vi.fn<() => "sent" | "busy" | "offline">().mockReturnValueOnce("sent").mockReturnValue("busy");
  const { rerender } = render(probe(save));
  await go("Language fixture"); // in flight
  await go("Size fixture"); // queued behind it
  rerender(probe(save, { saving: true }));
  save.mockReturnValue("sent");
  // The language save's result is lost, and the snapshot after it already holds the language.
  rerender(probe(save, { preferences: { ...HOST, language: "th" }, outcome: "unknown", snapshotSeq: 2, preferencesUnknownAt: 1 }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2)); // the queued size edit waited for the first result, then goes out carrying the snapshot's language
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ language: "th", textSize: "l" }), undefined);
  localStorage.clear(); // whatever the snapshot fill did meanwhile: the accepted save below is what must leave the cache right
  rerender(probe(save, { preferences: { ...HOST, language: "th" }, outcome: null, snapshotSeq: 2, saving: true }));
  rerender(probe(save, { preferences: { ...HOST, language: "th" }, outcome: "accepted", snapshotSeq: 3 })); // an identical snapshot: the fill has nothing new to do
  expect(i18n.language).toBe("th");
  expect(localStorage.getItem("lang")).toBe("th"); // the cache follows what the accepted save carried
});

it("round 3: the cache gate reopening on settle re-checks the cache even when the snapshot signature did not change", async () => {
  const save = vi.fn<() => "sent">().mockReturnValue("sent");
  const { rerender } = render(probe(save, { preferences: { ...HOST, language: "th" }, snapshotSeq: 1 }));
  await go("Language fixture");
  rerender(probe(save, { preferences: { ...HOST, language: "th" }, saving: true, snapshotSeq: 1 }));
  localStorage.clear();
  // The lost result arrives together with the first snapshot after it, which already holds what the host has.
  rerender(probe(save, { preferences: { ...HOST, language: "th" }, outcome: "unknown", snapshotSeq: 2, preferencesUnknownAt: 1 }));
  expect(localStorage.getItem("lang")).toBe("th");
});

it("round 3: an accepted save that carried no language clears the cache, and says it was handled", async () => {
  localStorage.setItem("lang", "en");
  delete document.documentElement.dataset.prefSettled;
  const save = vi.fn<() => "sent">().mockReturnValue("sent");
  const { rerender } = render(probe(save));
  await go("Size fixture");
  rerender(probe(save, { preferences: HOST, outcome: "accepted", snapshotSeq: 2 }));
  expect(localStorage.getItem("lang")).toBeNull();
  expect(document.documentElement.dataset.prefSettled).toBe("1");
});

it("I2: a lost result delivered together with its follow-up snapshot already follows that snapshot", async () => {
  const save = vi.fn<() => "sent" | "busy" | "offline">().mockReturnValue("sent");
  const { rerender } = render(probe(save));
  await go("Theme fixture");
  // The manager publishes the unknown and the snapshot after it in one update: seq 2, the unknown was reached at 1.
  rerender(probe(save, { preferences: HOST, outcome: "unknown", snapshotSeq: 2, preferencesUnknownAt: 1 }));
  expect(screen.getByTestId("theme")).toHaveTextContent("dark");
  expect(screen.getByText(en["settings.unconfirmed"])).toBeVisible();
  expect(screen.queryByText(en["settings.not_saved"])).toBeNull();
});

it("I2: the same through the app: a wire unknown and its snapshot, the controls follow the snapshot", async () => {
  const { management } = setup({ ...NONE, theme: "dark" });
  management.manual = true;
  await go("Settings");
  await tab("Language & display");
  await userEvent.setup().click(screen.getByRole("radio", { name: "Light" }));
  act(() => management.frame({ type: "result", operation: "preferences", id: saves(management)[0]!.request, disposition: "unknown" }));
  act(() => management.frame({
    type: "snapshot", tasks: [initial], recent_folders: ["~/shop"], sandbox_choice: true, models: [CLAUDE, GPT], default_model: CLAUDE.id,
    preferences: wire({ ...NONE, theme: "dark" }), preferences_revision: "0000000000000002",
  }));
  expect(screen.getByRole("radio", { name: "Dark" })).toBeChecked();
  expect(screen.getByText(en["settings.unconfirmed"])).toBeVisible();
});

it("I3: a queued edit that fails offline after the link dropped does not replace the could-not-confirm line", async () => {
  const { management } = setup({ ...NONE, theme: "dark", text_size: "m" });
  await go("Settings");
  await tab("Language & display");
  const u = userEvent.setup();
  await u.click(screen.getByRole("radio", { name: "Light" }));
  await u.click(screen.getByRole("radio", { name: "Large" })); // waits behind the first save
  expect(saves(management)).toHaveLength(1);
  act(() => management.close()); // the link drops before the first result
  // Independent notices (#404): the lost one is always said, and the queued edit that really was not saved is said beside it.
  const line = screen.getByText(en["settings.unconfirmed"], { exact: false });
  expect(line).toBeVisible();
  expect(line).toHaveTextContent(en["settings.not_saved"]);
  expect(screen.getByRole("radio", { name: "Medium" })).toBeChecked(); // the queued edit itself is undone
  expect(screen.getByRole("radio", { name: "Light" })).toBeChecked(); // the lost one waits for the host's word
});

// ---- Bundle B follow-ups (#394 #396 #398 #400 #405 #411) ----

const R2 = "0000000000000002";
const modelBox = () => screen.getByRole("combobox", { name: /^(Model for new tasks|โมเดลสำหรับงานใหม่)$/ });

it("an earlier accepted choice follows the host again and is not resent by an unrelated save (#400)", async () => {
  const { management, snapshot } = setup({ ...NONE, theme: "dark", text_size: "m" });
  management.manual = true;
  await go("Settings");
  await tab("Language & display");
  const u = userEvent.setup();
  await u.click(screen.getByRole("radio", { name: "Light" }));
  answer(management, "accepted");
  snapshot({ ...NONE, theme: "dark", text_size: "m" }, R2); // the host changed it elsewhere
  expect(screen.getByRole("radio", { name: "Dark" })).toBeChecked();
  await u.click(screen.getByRole("radio", { name: "Large" }));
  expect(saves(management).at(-1)).toMatchObject({ theme: "dark", text_size: "l" });
});

it("a control changed again after the send keeps its newer value when the first save is accepted (#400)", async () => {
  const { management, snapshot } = setup({ ...NONE, theme: "dark", text_size: "m" });
  management.manual = true;
  await go("Settings");
  await tab("Language & display");
  const u = userEvent.setup();
  await u.click(screen.getByRole("radio", { name: "Light" }));
  await u.click(screen.getByRole("radio", { name: "Dark" })); // queued behind the first save
  answer(management, "accepted");
  snapshot({ ...NONE, theme: "light", text_size: "m" }, R2);
  expect(saves(management)).toHaveLength(2);
  expect(saves(management)[1]).toMatchObject({ theme: "dark" });
});

it("an accepted model or Safety pick follows the host, and an unrelated save carries the host's value (#400)", async () => {
  const { management, snapshot } = setup({ ...NONE, model: CLAUDE.id, sandbox: "workspace-write" });
  management.manual = true;
  await go("Settings");
  const u = userEvent.setup();
  await tab("AI services");
  await u.selectOptions(modelBox(), GPT.id);
  answer(management, "accepted");
  await tab("Safety");
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  expect(saves(management)).toHaveLength(1); // waits for the snapshot after the result
  snapshot({ ...NONE, model: GPT.id, sandbox: "workspace-write" }, R2);
  expect(saves(management)).toHaveLength(2);
  answer(management, "accepted");
  snapshot({ ...NONE, model: CLAUDE.id, sandbox: "read-only" }, "0000000000000003"); // the host moved the model on
  await tab("Language & display");
  await u.click(screen.getByRole("radio", { name: "Large" }));
  expect(saves(management).at(-1)).toMatchObject({ model: CLAUDE.id, sandbox: "read-only", text_size: "l" });
});

it("a preference change made while a bots save is out is sent when the bots save settles (#398)", () => {
  function Control() {
    const prefs = usePreferences()!;
    return <button onClick={() => prefs.change({ theme: "light" })}>Light fixture</button>;
  }
  const R1 = "0000000000000001" as Revision;
  const R3 = "0000000000000003" as Revision;
  const host: Preferences = { language: null, sandbox: null, model: null, theme: "dark", textSize: null, notifications: null, sidebarCollapsed: null, modelReset: false, firstRun: false };
  const save = vi.fn((_: unknown, base: Revision | null | undefined) => (base === R1 ? "busy" : "sent") as "busy" | "sent");
  const tree = (revision: Revision, savingBots: boolean) => (
    <PreferencesProvider preferences={host} revision={revision} saving={false} savingBots={savingBots} inFlight={false} outcome={null} save={save}>
      <Control />
    </PreferencesProvider>
  );
  const { rerender } = render(tree(R1, true));
  act(() => screen.getByRole("button", { name: "Light fixture" }).click());
  expect(save).toHaveBeenCalledTimes(1);
  rerender(tree(R3, false));
  expect(save).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ theme: "light" }), R3);
});

it("a model the catalog dropped before it was saved is said with the fixed model-gone line (#394)", async () => {
  const { management } = setup();
  management.manual = true;
  await go("Settings");
  await tab("AI services");
  await userEvent.setup().selectOptions(modelBox(), GPT.id);
  expect(saves(management)).toHaveLength(1);
  act(() => management.frame({
    type: "snapshot", tasks: [initial], recent_folders: ["~/shop"], sandbox_choice: true,
    models: [CLAUDE], default_model: CLAUDE.id, preferences: wire(NONE), preferences_revision: R2,
  }));
  expect(screen.getByText(en["ai.saved_model_gone"])).toBeInTheDocument();
  expect(screen.queryByText(/gpt-6\.2/)).toBeNull(); // fixed text: no model id (rule #21)
  act(() => management.frame({
    type: "snapshot", tasks: [initial], recent_folders: ["~/shop"], sandbox_choice: true,
    models: [CLAUDE, GPT], default_model: CLAUDE.id, preferences: wire(NONE), preferences_revision: "0000000000000003",
  }));
  await userEvent.setup().selectOptions(modelBox(), GPT.id);
  expect(screen.queryByText(en["ai.saved_model_gone"])).toBeNull(); // picking again clears it
});

it("no model-gone line when the pick was accepted before the catalog dropped it (#394)", async () => {
  const { management, snapshot } = setup();
  management.manual = true;
  await go("Settings");
  await tab("AI services");
  const u = userEvent.setup();
  await u.selectOptions(modelBox(), GPT.id);
  answer(management, "accepted");
  snapshot({ ...NONE, model: GPT.id }, R2); // the snapshot after the result holds the pick
  act(() => management.frame({
    type: "snapshot", tasks: [initial], recent_folders: ["~/shop"], sandbox_choice: true,
    models: [CLAUDE], default_model: CLAUDE.id, preferences: wire(NONE), preferences_revision: "0000000000000003",
  }));
  expect(screen.queryByText(en["ai.saved_model_gone"])).toBeNull();
});

// Characterization pins: already fixed by #395/#422, green on arrival.
it("pin (#405): a denied model save puts the host's model back for the next task", async () => {
  const { management } = setup({ ...NONE, model: CLAUDE.id });
  const u = userEvent.setup();
  await go("Settings");
  await tab("AI services");
  await u.selectOptions(modelBox(), GPT.id);
  answer(management, "denied");
  expect(modelBox()).toHaveValue(CLAUDE.id);
  await u.click(plusButton());
  expect(screen.getByRole("button", { name: "Model: claude-sonnet-5, Claude (Claude Code)" })).toBeVisible();
});

it("pin (#405): a Safety pick that was refused, or made offline, is put back", async () => {
  const { management } = setup({ ...NONE, sandbox: "workspace-write" });
  const u = userEvent.setup();
  await go("Settings");
  await tab("Safety");
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  answer(management, "denied");
  expect(screen.getByRole("radio", { name: /Edit inside the work folder/ })).toBeChecked();
  act(() => management.close());
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  expect(screen.getByRole("radio", { name: /Edit inside the work folder/ })).toBeChecked();
});

it("pin (#396): a save queued behind a create is undone with the not-saved line when the link drops", async () => {
  const { management } = setup({ ...NONE, theme: "dark" });
  const u = userEvent.setup();
  await u.click(plusButton());
  await u.type(screen.getByRole("textbox", { name: "Message to chela" }), "Tidy this folder");
  await u.click(screen.getByRole("button", { name: "Send" }));
  await go("Settings");
  await tab("Language & display");
  await u.click(screen.getByRole("radio", { name: "Light" }));
  expect(saves(management)).toHaveLength(0);
  act(() => management.close());
  expect(screen.getByRole("radio", { name: "Dark" })).toBeChecked();
  expect(screen.getByText(en["settings.not_saved"])).toBeVisible();
  expect(saves(management)).toHaveLength(0);
});

// ---- Round 1 review: effects bound to the write that carries them (#400) ----

function Controls() {
  const prefs = usePreferences()!;
  return <>
    <button onClick={() => prefs.change({ theme: "light" })}>Light fixture</button>
    <button onClick={() => prefs.change({ textSize: "l" })}>Large fixture</button>
    <button onClick={() => prefs.change({ theme: "system" })}>System fixture</button>
    <output data-testid="theme">{prefs.theme}</output>
  </>;
}
const hostPrefs: Preferences = { language: null, sandbox: null, model: null, theme: "dark", textSize: "m", notifications: null, sidebarCollapsed: null, modelReset: false, firstRun: false };

it("an accepted save does not roll back when the link drops before its snapshot; the reconnect snapshot releases it (#400)", async () => {
  const save = vi.fn(() => "sent" as const);
  const tree = (preferences: Preferences, outcome: PreferenceOutcome | null, snapshotSeq: number, resultAt?: number) => (
    <PreferencesProvider preferences={preferences} snapshotSeq={snapshotSeq} preferencesResultAt={resultAt} saving={false} inFlight={false} outcome={outcome} save={save}>
      <Controls />
    </PreferencesProvider>
  );
  const { rerender } = render(tree(hostPrefs, null, 1));
  await go("Light fixture");
  rerender(tree(hostPrefs, "accepted", 1, 1)); // accepted, published on the close with the OLD snapshot
  expect(screen.getByTestId("theme")).toHaveTextContent("light");
  expect(document.documentElement).toHaveAttribute("data-theme", "light");
  rerender(tree({ ...hostPrefs, theme: "system" }, "accepted", 2, 1)); // the reconnect snapshot is the fresh one
  expect(screen.getByTestId("theme")).toHaveTextContent("system");
});

it("a second save waits until the first save's result has been consumed (#400 round 1)", async () => {
  const save = vi.fn(() => "sent" as const);
  const tree = (preferences: Preferences, outcome: PreferenceOutcome | null) => (
    <PreferencesProvider preferences={preferences} saving={false} inFlight={false} outcome={outcome} save={save}>
      <Controls />
    </PreferencesProvider>
  );
  const { rerender } = render(tree(hostPrefs, null));
  await go("Light fixture");
  await go("Large fixture"); // the manager would allow it, but the first result has not been handled yet
  expect(save).toHaveBeenCalledTimes(1);
  rerender(tree({ ...hostPrefs, theme: "light" }, "accepted"));
  expect(save).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ theme: "light", textSize: "l" }), undefined);
});

it("a queued edit goes out from the values the lost result's snapshot reconciled, not from the lost pick (#400 round 2)", async () => {
  const save = vi.fn(() => "sent" as const);
  const tree = (outcome: PreferenceOutcome | null, snapshotSeq: number) => (
    <PreferencesProvider preferences={hostPrefs} snapshotSeq={snapshotSeq} preferencesUnknownAt={outcome === "unknown" ? 1 : undefined} saving={false} inFlight={false} outcome={outcome} save={save}>
      <Controls />
    </PreferencesProvider>
  );
  const { rerender } = render(tree(null, 1));
  await go("Light fixture");
  await go("Large fixture"); // queued behind the Light save
  rerender(tree("unknown", 2)); // the result is lost; the snapshot with it still says Dark
  expect(save).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ theme: "dark", textSize: "l" }), undefined);
  expect(screen.getByTestId("theme")).toHaveTextContent("dark");
});

it("a failed edit rolls back to the accepted value that is being held, not to the stale snapshot (#400 round 2)", async () => {
  const save = vi.fn<() => "sent" | "offline">().mockReturnValueOnce("sent").mockReturnValue("offline");
  const tree = (preferences: Preferences, outcome: PreferenceOutcome | null, snapshotSeq: number, resultAt?: number) => (
    <PreferencesProvider preferences={preferences} snapshotSeq={snapshotSeq} preferencesResultAt={resultAt} saving={false} inFlight={false} outcome={outcome} save={save}>
      <Controls />
    </PreferencesProvider>
  );
  const { rerender } = render(tree(hostPrefs, null, 1));
  await go("Light fixture");
  await go("System fixture"); // queued behind Light
  rerender(tree(hostPrefs, "accepted", 1, 1)); // Light accepted, the link closed before its snapshot; System goes out offline and is undone
  expect(save).toHaveBeenCalledTimes(2);
  expect(screen.getByTestId("theme")).toHaveTextContent("light");
  expect(document.documentElement).toHaveAttribute("data-theme", "light");
  rerender(tree({ ...hostPrefs, theme: "light" }, "accepted", 2, 1)); // the reconnect snapshot releases the hold
  expect(screen.getByTestId("theme")).toHaveTextContent("light");
});

// ---- #404: Apply my change again after a stale refusal ----

const APPLY = en["settings.apply_again"];
const frameOf = (prefs: Prefs, revision: string, models: object[] = [CLAUDE, GPT]) => ({
  type: "snapshot", tasks: [initial], recent_folders: ["~/shop"], sandbox_choice: true, models, default_model: CLAUDE.id,
  preferences: wire(prefs), preferences_revision: revision,
});
const result = (management: FixtureSocket, disposition: string, which = -1) => act(() => management.frame({
  type: "result", operation: "preferences", id: saves(management).at(which)!.request, disposition,
}));
const applyButton = () => screen.getByRole("button", { name: APPLY });
/** Display tab, Large clicked, the host answers stale; the host's snapshot arrives with the result (the default carrier order). */
async function staleLarge() {
  const ctx = setup({ ...NONE, theme: "dark", text_size: "m" });
  await go("Settings");
  await tab("Language & display");
  await userEvent.setup().click(screen.getByRole("radio", { name: "Large" }));
  answer(ctx.management, "stale");
  return ctx;
}

it("#404: a stale refusal offers Apply my change again on the refused control's tab only, shows the host value, and resends nothing until clicked", async () => {
  const { management } = await staleLarge();
  expect(saves(management)).toHaveLength(1);
  expect(applyButton()).not.toHaveAttribute("aria-disabled");
  expect(screen.getByRole("radio", { name: "Medium" })).toBeChecked();
  expect(screen.getByRole("radio", { name: "Dark" })).toBeChecked();
  await tab("Safety");
  expect(screen.queryByRole("button", { name: APPLY })).toBeNull();
  await tab("Language & display");
  expect(applyButton()).toBeInTheDocument();
  expect(saves(management)).toHaveLength(1);
});

it("#404: clicking applies only the refused controls over the latest snapshot and its revision", async () => {
  const { management } = setup({ ...NONE, theme: "dark", text_size: "m" });
  management.manual = true;
  await go("Settings");
  await tab("Language & display");
  await userEvent.setup().click(screen.getByRole("radio", { name: "Large" }));
  result(management, "stale");
  act(() => management.frame(frameOf({ ...NONE, theme: "light", text_size: "m" }, R2))); // theme changed elsewhere
  await userEvent.setup().click(applyButton());
  expect(saves(management)).toHaveLength(2);
  expect(saves(management)[1]).toMatchObject({ base: R2, text_size: "l", theme: "light" });
});

it("#404: while applying the button is aria-disabled, keeps focus and reads Applying; once accepted it clears, says saved and focuses the control", async () => {
  const { management } = setup({ ...NONE, theme: "dark", text_size: "m" });
  management.manual = true;
  await go("Settings");
  await tab("Language & display");
  const u = userEvent.setup();
  await u.click(screen.getByRole("radio", { name: "Large" }));
  result(management, "stale");
  act(() => management.frame(frameOf({ ...NONE, theme: "dark", text_size: "m" }, R2)));
  await u.click(applyButton());
  const busy = screen.getByRole("button", { name: en["settings.applying"] });
  expect(busy).toHaveAttribute("aria-disabled", "true");
  expect(busy).toHaveFocus();
  await u.click(busy); // an aria-disabled click is a no-op
  expect(saves(management)).toHaveLength(2);
  result(management, "accepted");
  act(() => management.frame(frameOf({ ...NONE, theme: "dark", text_size: "l" }, "0000000000000003")));
  expect(screen.queryByRole("button", { name: /Apply|Applying/ })).toBeNull();
  expect(screen.getAllByText(en["settings.applied"]).length).toBeGreaterThan(0);
  expect(screen.getByRole("radio", { name: "Large" })).toBeChecked();
  expect(screen.getByRole("radio", { name: "Large" })).toHaveFocus();
});

it("#404: a re-apply refused stale again shows the host value and says it can no longer apply, with no button", async () => {
  const { management } = setup({ ...NONE, theme: "dark", text_size: "m" });
  management.manual = true;
  await go("Settings");
  await tab("Language & display");
  const u = userEvent.setup();
  await u.click(screen.getByRole("radio", { name: "Large" }));
  result(management, "stale");
  act(() => management.frame(frameOf({ ...NONE, theme: "dark", text_size: "m" }, R2)));
  await u.click(applyButton());
  result(management, "stale");
  act(() => management.frame(frameOf({ ...NONE, theme: "dark", text_size: "s" }, "0000000000000003")));
  expect(screen.queryByRole("button", { name: APPLY })).toBeNull();
  expect(screen.getAllByText(en["settings.stale_gone"]).length).toBeGreaterThan(0);
  expect(screen.getByRole("radio", { name: "Small" })).toBeChecked();
  expect(saves(management)).toHaveLength(2); // never resent
});

it("#404: editing the refused control by hand drops it from the offer: the newer edit wins", async () => {
  const { management } = await staleLarge();
  await userEvent.setup().click(screen.getByRole("radio", { name: "Large" }));
  expect(screen.queryByRole("button", { name: APPLY })).toBeNull();
  expect(saves(management)).toHaveLength(2);
});

it("#404: the action works only once the snapshot after the stale result is on the page (the link dropped between them), and while the link is up", async () => {
  function Again() {
    const prefs = usePreferences()!;
    return <>
      <button onClick={() => prefs.change({ textSize: "l" })}>Large fixture</button>
      <button onClick={() => prefs.applyAgain?.(prefs.offered ?? [])}>Again fixture</button>
      <output data-testid="state">{`${(prefs.offered ?? []).join()}|${String(prefs.canApplyAgain)}`}</output>
    </>;
  }
  const save = vi.fn(() => "sent" as const);
  const tree = (props: { preferences: Preferences; outcome: PreferenceOutcome | null; snapshotSeq: number; resultAt?: number; connected?: boolean }) => (
    <PreferencesProvider preferences={props.preferences} snapshotSeq={props.snapshotSeq} preferencesResultAt={props.resultAt} connected={props.connected} saving={false} inFlight={false} outcome={props.outcome} save={save}>
      <Again />
    </PreferencesProvider>
  );
  const { rerender } = render(tree({ preferences: hostPrefs, outcome: null, snapshotSeq: 1 }));
  await go("Large fixture");
  expect(save).toHaveBeenCalledTimes(1);
  // The stale result was published on the close with the OLD snapshot: seq 1, result at 1.
  rerender(tree({ preferences: hostPrefs, outcome: "stale", snapshotSeq: 1, resultAt: 1, connected: false }));
  expect(screen.getByTestId("state")).toHaveTextContent("textSize|false");
  await go("Again fixture");
  expect(save).toHaveBeenCalledTimes(1); // a click while it cannot work sends nothing
  rerender(tree({ preferences: hostPrefs, outcome: "stale", snapshotSeq: 1, resultAt: 1, connected: true }));
  expect(screen.getByTestId("state")).toHaveTextContent("textSize|false"); // linked again, but the snapshot is still the old one
  rerender(tree({ preferences: { ...hostPrefs, theme: "light" }, outcome: "stale", snapshotSeq: 2, resultAt: 1, connected: true }));
  expect(screen.getByTestId("state")).toHaveTextContent("textSize|true");
  await go("Again fixture");
  expect(save).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ theme: "light", textSize: "l" }), undefined);
});

it("#404: a model that left the catalog is not re-applied; the model-gone line shows", async () => {
  const { management } = setup();
  management.manual = true;
  await go("Settings");
  await tab("AI services");
  await userEvent.setup().selectOptions(screen.getByRole("combobox", { name: /^(Model for new tasks|โมเดลสำหรับงานใหม่)$/ }), GPT.id);
  result(management, "stale");
  act(() => management.frame(frameOf(NONE, R2, [CLAUDE])));
  await userEvent.setup().click(applyButton());
  expect(saves(management)).toHaveLength(1);
  expect(screen.getByText(en["ai.saved_model_gone"])).toBeInTheDocument();
});

it("#404: an unknown result offers no button (the #393 line is unchanged)", async () => {
  const { management } = setup({ ...NONE, theme: "dark", text_size: "m" });
  management.manual = true;
  await go("Settings");
  await tab("Language & display");
  await userEvent.setup().click(screen.getByRole("radio", { name: "Large" }));
  result(management, "unknown");
  act(() => management.frame(frameOf({ ...NONE, theme: "dark", text_size: "m" }, R2)));
  expect(screen.queryByRole("button", { name: APPLY })).toBeNull();
  expect(screen.getByText(en["settings.unconfirmed"])).toBeVisible();
});

it("#404: an accepted save on one tab keeps the offer on another tab", async () => {
  const { management } = setup({ ...NONE, sandbox: "workspace-write", theme: "dark", text_size: "m" });
  await go("Settings");
  await tab("Safety");
  const u = userEvent.setup();
  await u.click(screen.getByRole("radio", { name: /Read only/ }));
  answer(management, "stale");
  expect(applyButton()).toBeInTheDocument();
  await tab("Language & display");
  await u.click(screen.getByRole("radio", { name: "Large" }));
  answer(management, "accepted");
  await tab("Safety");
  expect(applyButton()).toBeInTheDocument();
});

/** The status region that takes focus when a retry action goes away (the Settings page's own, or the strip's). */
const onStatus = () => document.activeElement?.matches('p[role="status"][tabindex="-1"]') === true;

it("#404: a model retry still waiting behind another write is forgotten when the catalog drops the model, so nothing stays Applying", async () => {
  const { management } = setup();
  await go("Settings");
  await tab("AI services");
  const u = userEvent.setup();
  await u.selectOptions(screen.getByRole("combobox", { name: /^(Model for new tasks|โมเดลสำหรับงานใหม่)$/ }), GPT.id);
  answer(management, "stale"); // offered; the default carrier sends the old snapshot after it
  management.manual = true;
  await tab("Language & display");
  await u.click(screen.getByRole("radio", { name: "Light" })); // a write is now out and unanswered
  await tab("AI services");
  await u.click(applyButton());
  expect(screen.getByRole("button", { name: en["settings.applying"] })).toBeInTheDocument(); // queued behind it
  act(() => management.frame(frameOf(NONE, R2, [CLAUDE]))); // the next snapshot no longer lists the model
  expect(screen.queryByRole("button", { name: en["settings.applying"] })).toBeNull();
  expect(screen.queryByRole("button", { name: APPLY })).toBeNull();
  expect(screen.getByText(en["ai.saved_model_gone"])).toBeInTheDocument();
  expect(onStatus()).toBe(true); // the action that held focus was withdrawn: focus goes to the status, not the body
  // The blocking write settles: nothing is left to send, so no extra write goes out from the emptied queue.
  expect(saves(management)).toHaveLength(2);
  result(management, "accepted");
  act(() => management.frame(frameOf({ ...NONE, theme: "light" }, "0000000000000003", [CLAUDE])));
  expect(saves(management)).toHaveLength(2);
});

it("#404: a control whose re-apply was refused stays gone while another control offered again keeps its action, on the same tab", async () => {
  const { management } = setup({ ...NONE, theme: "dark", text_size: "m" });
  management.manual = true;
  await go("Settings");
  await tab("Language & display");
  const u = userEvent.setup();
  await u.click(screen.getByRole("radio", { name: "Large" }));
  result(management, "stale");
  act(() => management.frame(frameOf({ ...NONE, theme: "dark", text_size: "m" }, R2)));
  await u.click(applyButton()); // retry text size
  await u.click(screen.getByRole("radio", { name: "Light" })); // an edit while it is pending: queued
  result(management, "stale");
  act(() => management.frame(frameOf({ ...NONE, theme: "dark", text_size: "m" }, "0000000000000003"))); // text size is gone; the theme write goes out
  expect(saves(management)).toHaveLength(3);
  result(management, "stale");
  act(() => management.frame(frameOf({ ...NONE, theme: "dark", text_size: "m" }, "0000000000000004"))); // the theme is refused too: a fresh offer
  expect(screen.getAllByText(en["settings.stale_gone"]).length).toBeGreaterThan(0);
  expect(applyButton()).toBeInTheDocument();
  expect(saves(management)).toHaveLength(3);
});

it("#404: a second successful retry of the same control restores focus again", async () => {
  const { management } = setup({ ...NONE, theme: "dark", text_size: "m" });
  management.manual = true;
  await go("Settings");
  await tab("Language & display");
  const u = userEvent.setup();
  const round = async (pick: string, revisions: [string, string], shown: "m" | "l" | "s", saved: "l" | "s") => {
    await u.click(screen.getByRole("radio", { name: pick }));
    result(management, "stale");
    act(() => management.frame(frameOf({ ...NONE, theme: "dark", text_size: shown }, revisions[0])));
    await u.click(applyButton());
    result(management, "accepted");
    act(() => management.frame(frameOf({ ...NONE, theme: "dark", text_size: saved }, revisions[1])));
  };
  await round("Large", ["0000000000000002", "0000000000000003"], "m", "l");
  expect(screen.getByRole("radio", { name: "Large" })).toHaveFocus();
  await round("Small", ["0000000000000004", "0000000000000005"], "l", "s");
  expect(screen.getByRole("radio", { name: "Small" })).toHaveFocus();
});

for (const [name, disposition, expected] of [["refused stale again (gone)", "stale", "stale_gone"], ["result lost (unknown)", "unknown", "unconfirmed"]] as const) {
  it(`#404: when the focused Apply action goes away because it was ${name}, focus moves to the status, not the body`, async () => {
    const { management } = setup({ ...NONE, theme: "dark", text_size: "m" });
    management.manual = true;
    await go("Settings");
    await tab("Language & display");
    const u = userEvent.setup();
    await u.click(screen.getByRole("radio", { name: "Large" }));
    result(management, "stale");
    act(() => management.frame(frameOf({ ...NONE, theme: "dark", text_size: "m" }, R2)));
    await u.click(applyButton());
    expect(screen.getByRole("button", { name: en["settings.applying"] })).toHaveFocus();
    result(management, disposition);
    act(() => management.frame(frameOf({ ...NONE, theme: "dark", text_size: "m" }, "0000000000000003")));
    expect(screen.queryByRole("button", { name: APPLY })).toBeNull();
    expect(onStatus()).toBe(true);
    expect(document.activeElement).toHaveTextContent(en[`settings.${expected}`]);
  });
}

it("#404: a re-apply whose result is lost replaces the control's earlier stale refusal: only 'couldn't confirm' is said", async () => {
  const { management } = setup({ ...NONE, theme: "dark", text_size: "m" });
  management.manual = true;
  await go("Settings");
  await tab("Language & display");
  const u = userEvent.setup();
  await u.click(screen.getByRole("radio", { name: "Large" }));
  result(management, "stale");
  act(() => management.frame(frameOf({ ...NONE, theme: "dark", text_size: "m" }, R2)));
  await u.click(applyButton());
  result(management, "unknown");
  act(() => management.frame(frameOf({ ...NONE, theme: "dark", text_size: "m" }, "0000000000000003")));
  const line = screen.getByText(en["settings.unconfirmed"], { exact: false });
  expect(line).toBeVisible();
  expect(line).not.toHaveTextContent(en["settings.stale"]);
  expect(line).not.toHaveTextContent(en["settings.not_saved"]);
  expect(screen.queryByRole("button", { name: APPLY })).toBeNull();
});

it("#404: two outcomes handled in one batch never bring back an entry the first one removed (A refused, B failing to send, both were unconfirmed)", async () => {
  function Both() {
    const prefs = usePreferences()!;
    return <>
      <button onClick={() => prefs.change({ theme: "light" })}>Theme light</button>
      <button onClick={() => prefs.change({ theme: "system" })}>Theme system</button>
      <button onClick={() => prefs.change({ textSize: "l" })}>Size large</button>
      <output data-testid="state">{`failed=${(prefs.failedControls ?? []).join()};lost=${(prefs.unconfirmedControls ?? []).join()};flag=${String(prefs.notSavedUnconfirmed)}`}</output>
    </>;
  }
  const sends: ("sent" | "offline")[] = ["sent", "sent", "sent", "offline"];
  const save = vi.fn(() => sends.shift() ?? "sent");
  const tree = (saving: boolean, outcome: PreferenceOutcome | null) => (
    <PreferencesProvider preferences={hostPrefs} snapshotSeq={1} preferencesUnknownAt={1} saving={saving} inFlight={false} outcome={outcome} save={save}>
      <Both />
    </PreferencesProvider>
  );
  const { rerender } = render(tree(false, null));
  const lose = async (name: string) => {
    await go(name);
    rerender(tree(true, null));
    rerender(tree(false, "unknown"));
  };
  await lose("Theme light"); // A is unconfirmed
  await lose("Size large"); // B is unconfirmed
  expect(screen.getByTestId("state")).toHaveTextContent("lost=theme,textSize");
  await go("Theme system"); // A's new write is out
  rerender(tree(true, null));
  await go("Size large"); // B waits behind it, and will fail to send
  await act(async () => { rerender(tree(false, "denied")); }); // A refused, and B's send fails offline, in one batch
  expect(save).toHaveBeenCalledTimes(4);
  expect(screen.getByTestId("state")).toHaveTextContent("failed=theme,textSize;lost=;flag=false");
});
