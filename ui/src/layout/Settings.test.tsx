import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useState } from "react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { applyAppearance } from "../appearance";
import i18n from "../i18n";
import { TaskOwner } from "../bridge/owner";
import { createTaskStore } from "../bridge/store";
import { AppShell } from "./AppShell";
import { SafetyModeProvider, type SafetyMode } from "./safety";
import { NotificationsRow, Settings } from "./Settings";
import { PreferencesProvider } from "./preferences";
import type { Preferences } from "../bridge/management";
import type { PreferenceOutcome } from "../bridge/manager-client";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { OffersHistory } from "../test/offers-history";

const { version } = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf8")) as { version: string };
const row = (label: string) => screen.getByText(label, { selector: "span" }).closest<HTMLElement>("[data-row]")!;

beforeEach(async () => {
  applyAppearance({ theme: null, size: null });
  localStorage.clear();
  await i18n.changeLanguage("en");
});

async function tab(name: string) {
  await userEvent.setup().click(screen.getByRole("tab", { name }));
}

it("has one h1 and five page tabs; the default tab is AI services, with no fake controls", () => {
  render(<AppShell><OffersHistory /><Settings /></AppShell>);
  expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual(["Settings"]);
  const tabs = screen.getAllByRole("tab");
  expect(tabs.map((t) => t.textContent)).toEqual(["AI services", "Instructions", "Safety", "Language & display", "Chat history", "About"]);
  expect(tabs.map((t) => t.getAttribute("aria-selected"))).toEqual(["true", "false", "false", "false", "false", "false"]);
  // Exactly one tab stop (roving), and the h1 is a programmatic focus target only.
  expect(tabs.filter((t) => t.tabIndex === 0)).toHaveLength(1);
  for (const role of ["switch", "combobox", "checkbox", "textbox"]) expect(screen.queryAllByRole(role), role).toHaveLength(0);
});

it("Language & display: a native Language dropdown and segmented Theme and Text size controls", async () => {
  render(<AppShell><OffersHistory /><Settings /></AppShell>);
  await tab("Language & display");
  expect(screen.getByRole("radio", { name: "English" })).toBeChecked();
  const theme = screen.getByRole("radiogroup", { name: "Theme" });
  expect(theme).toHaveAccessibleDescription("System follows your computer's appearance.");
  expect(within(theme).getAllByRole("radio")).toHaveLength(3);
  const textSize = screen.getByRole("radiogroup", { name: "Text size" });
  expect(textSize).toHaveAccessibleDescription("Changes the size of all text in the app.");
  expect(within(textSize).getAllByRole("radio").map((radio) => radio.getAttribute("aria-label"))).toEqual(["Small", "Medium", "Large"]);
  expect(textSize).toHaveTextContent("SML");
  expect(within(textSize).getByRole("radio", { name: "Medium" })).toBeChecked();
  expect(within(row("Text size")).getByText("Aa กขค")).toBeVisible();
  expect(screen.getByRole("radio", { name: "System" })).toBeChecked();
  expect(screen.getByRole("radio", { name: "Dark" })).not.toBeChecked();
  expect(screen.getByRole("radio", { name: "Light" })).not.toBeChecked();
  expect(screen.getByText("Changes every screen right away.")).toBeInTheDocument();
});

const notificationPrefs = { language: null, sandbox: null, model: null, theme: null, textSize: null, notifications: null, sidebarCollapsed: null, modelReset: false, firstRun: false };

it.each([["en", en], ["th", th]] as const)("isolated Notifications row (%s) has localized accessible copy and saves on and off", async (lang, copy) => {
  await i18n.changeLanguage(lang);
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: vi.fn() });
  try {
    const save = vi.fn(() => "sent" as const);
    const tree = (preferences: Preferences, outcome: PreferenceOutcome | null) => (
      <PreferencesProvider preferences={preferences} inFlight={false} saving={false} outcome={outcome} save={save}>
        <NotificationsRow />
      </PreferencesProvider>
    );
    const { rerender } = render(tree(notificationPrefs, null));
    const toggle = screen.getByRole("switch", { name: copy["settings.notifications"] });
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveAccessibleDescription(copy["settings.notifications_hint"]);
    const user = userEvent.setup();
    await user.tab();
    expect(toggle).toHaveFocus();
    await user.keyboard("[Space]");
    expect(toggle).toBeChecked();
    rerender(tree({ ...notificationPrefs, notifications: true }, "accepted")); // the first write is settled before the next goes out
    await user.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(save.mock.calls).toEqual([true, false].map((notifications) => [{
      language: null, sandbox: null, model: null, theme: null, textSize: null, notifications, sidebarCollapsed: null,
    }, undefined])); // no `revision` given to this isolated provider, so no base
  } finally {
    vi.unstubAllGlobals();
  }
});

it("does not show the isolated row without native IPC", () => {
  render(<PreferencesProvider preferences={notificationPrefs} inFlight={false} saving={false} outcome={null} save={() => "sent"}>
    <NotificationsRow />
  </PreferencesProvider>);
  expect(screen.queryByRole("switch")).toBeNull();
});

it("#277: desktop Settings › Language & display shows the saved Notifications toggle after Text size", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: vi.fn() });
  try {
    render(<PreferencesProvider preferences={{ ...notificationPrefs, notifications: true }} inFlight={false} saving={false} outcome={null} save={() => "sent"}>
      <AppShell><OffersHistory /><Settings /></AppShell>
    </PreferencesProvider>);
    await tab("Language & display");
    const toggle = screen.getByRole("switch", { name: en["settings.notifications"] });
    expect(toggle).toBeChecked();
    expect(toggle).toHaveAccessibleDescription(en["settings.notifications_hint"]);
    // After Text size, the last row of the tab.
    const textSize = screen.getByText(en["settings.text_size"]);
    expect(textSize.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("#277: the browser page's Settings has no Notifications toggle, even when saved on", async () => {
  render(<PreferencesProvider preferences={{ ...notificationPrefs, notifications: true }} inFlight={false} saving={false} outcome={null} save={() => "sent"}>
    <AppShell><OffersHistory /><Settings /></AppShell>
  </PreferencesProvider>);
  await tab("Language & display");
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByText(en["settings.notifications_hint"])).toBeNull();
});

it("About: Version from ui/package.json, then one muted, non-focusable 'more soon' line and no fake controls", async () => {
  render(<AppShell><OffersHistory /><Settings /></AppShell>);
  await tab("About");
  expect(row("Version")).toHaveTextContent(`Versionchela app ${version}`);
  const soon = screen.getByText("More settings are coming soon.");
  expect(soon.tagName).toBe("P");
  expect(soon).not.toHaveAttribute("tabindex");
  expect(soon).toHaveClass("text-muted");
  for (const text of ["Full access", "Always show technical details",
    "Hooks", "Task history", "Open log folder", "Replay setup"]) {
    expect(document.body).not.toHaveTextContent(text);
  }
});

it("changes the CLI theme with native arrow keys and keeps the choice across tabs", async () => {
  render(<AppShell><OffersHistory /><Settings /></AppShell>);
  await tab("Language & display");
  screen.getByRole("radio", { name: "System" }).focus();
  await userEvent.setup().keyboard("{ArrowLeft}");
  expect(screen.getByRole("radio", { name: "Light" })).toBeChecked();
  expect(document.documentElement).toHaveAttribute("data-theme", "light");
  await tab("About");
  await tab("Language & display");
  expect(screen.getByRole("radio", { name: "Light" })).toBeChecked();
});

it("changes CLI text size with native arrow keys and keeps the choice across tabs", async () => {
  render(<AppShell><OffersHistory /><Settings /></AppShell>);
  await tab("Language & display");
  screen.getByRole("radio", { name: "Medium" }).focus();
  await userEvent.setup().keyboard("{ArrowRight}");
  expect(screen.getByRole("radio", { name: "Large" })).toBeChecked();
  expect(document.documentElement).toHaveAttribute("data-text-size", "l");
  await tab("About");
  await tab("Language & display");
  expect(screen.getByRole("radio", { name: "Large" })).toBeChecked();
});

it.each(["en", "th"])("starts each %s text-size radio name with its visible letter", async (lang) => {
  await i18n.changeLanguage(lang);
  render(<AppShell><OffersHistory /><Settings /></AppShell>);
  await tab(i18n.t("settings.tab.display"));
  const group = screen.getByRole("radiogroup", { name: i18n.t("settings.text_size") });
  const radios = within(group).getAllByRole("radio");
  expect(radios).toHaveLength(3);
  for (const radio of radios) {
    const letter = within(radio.closest("label")!).getByText(/^[SML]$/);
    expect(letter).toBeVisible();
    expect(radio).toHaveAccessibleName(new RegExp(`^${letter.textContent}`));
  }
});

it("renders fully in Thai", async () => {
  render(<AppShell><OffersHistory /><Settings /></AppShell>);
  await act(() => i18n.changeLanguage("th"));
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("ตั้งค่า");
  expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["บริการ AI", "คำสั่งประจำ", "ความปลอดภัย", "ภาษาและการแสดงผล", "ประวัติแชท", "เกี่ยวกับ"]);
  await tab("ภาษาและการแสดงผล");
  expect(screen.getByRole("radio", { name: "ภาษาไทย" })).toBeChecked();
  expect(screen.getByRole("radiogroup", { name: "ธีม" })).toHaveAccessibleDescription(/เลือกตามเครื่อง/);
  expect(screen.getByRole("radio", { name: "ตามเครื่อง" })).toBeChecked();
  expect(screen.getByRole("radiogroup", { name: "ขนาดตัวอักษร" })).toHaveAccessibleDescription("ปรับขนาดตัวอักษรทั้งแอป");
  expect(screen.getByRole("radio", { name: "M กลาง" })).toBeChecked();
  await tab("เกี่ยวกับ");
  expect(row("เวอร์ชัน").lastChild).toHaveTextContent(/^chela app /);
  expect(screen.getByText("การตั้งค่าอื่น ๆ จะมีเพิ่มเร็ว ๆ นี้")).toBeInTheDocument();
});

it("outside managed mode (single-task page) promises nothing is remembered and shows no save status", async () => {
  render(<AppShell><OffersHistory /><Settings /></AppShell>);
  await tab("Safety");
  expect(document.body).not.toHaveTextContent("remembers these choices");
  expect(within(screen.getByRole("main")).queryByRole("status")).toBeNull();
});

// The "only changes files inside the task folder" line must hold for every state it is shown in.
function safetyPage(mode: SafetyMode, sandbox?: "read-only" | "workspace-write" | "danger-full-access" | null, confined?: unknown) {
  const store = createTaskStore();
  if (sandbox !== undefined) {
    store.setState({ taskInfo: { folder: "~/shop", sandbox, model: null, provider: "chatgpt-codex", skills: [], connectors: [], confined } } as never);
  }
  render(
    <SafetyModeProvider mode={mode}>
      <TaskOwner store={store}><AppShell><OffersHistory /><Settings /></AppShell></TaskOwner>
    </SafetyModeProvider>,
  );
}
const BOUNDARY = "With Edit inside the work folder, chela can create, edit and move files only in the folder you choose for a task.";

it("Safety: the folder-boundary line shows where levels are chosen (both are sandboxed)", async () => {
  safetyPage("choose");
  await tab("Safety");
  expect(screen.getByText(BOUNDARY)).toBeInTheDocument();
});

it("Safety: single-task page shows the line for a sandboxed task and never for Full access or an unknown level", async () => {
  safetyPage("fixed", "workspace-write", true);
  await tab("Safety");
  expect(screen.getByText(BOUNDARY)).toBeInTheDocument();
  cleanup();
  safetyPage("fixed", "danger-full-access", true);
  await tab("Safety");
  expect(screen.getByText("Safety: Full access")).toBeInTheDocument();
  expect(screen.queryByText(BOUNDARY)).toBeNull();
  cleanup();
  safetyPage("fixed", null, true);
  await tab("Safety");
  expect(screen.queryByText(BOUNDARY)).toBeNull();
});

// #239: the line follows the bridge's `confined` flag, not the preset alone (fail closed).
it("Safety: single-task page hides the line unless the bridge said confined is true", async () => {
  for (const confined of [false, undefined, "yes", 1]) {
    safetyPage("fixed", "workspace-write", confined);
    await tab("Safety");
    expect(screen.getByText("Safety: Edits in folder"), String(confined)).toBeInTheDocument();
    expect(screen.queryByText(BOUNDARY), String(confined)).toBeNull();
    cleanup();
  }
});

it("Safety: levels the host cannot set make no boundary claim", async () => {
  safetyPage("unavailable");
  await tab("Safety");
  expect(screen.getByText("Safety levels can't be chosen on this computer yet.")).toBeInTheDocument();
  expect(screen.queryByText(BOUNDARY)).toBeNull();
});

it("Safety: nothing says the rest of the computer is protected or that chela never leaves the folder", async () => {
  safetyPage("choose");
  await tab("Safety");
  expect(document.body.textContent).not.toMatch(/stays protected|never works outside/i);
});

// ---- #366 item 2: the test notice and its honest status line ----

function notificationsHost(answers: { test?: () => Promise<unknown>; open?: () => Promise<unknown> }) {
  const invoke = vi.fn((command: string) => {
    if (command === "notify_test") return (answers.test ?? (() => Promise.resolve("attempted_settings")))();
    if (command === "open_notification_settings") return (answers.open ?? (() => Promise.resolve(undefined)))();
    return Promise.resolve(null);
  });
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  // The host answers the save the moment it is sent. The answer arrives with the snapshot that holds the saved value, as it does
  // from the real host (#400), and the test notice goes out only after an accepted one (#411).
  function Host({ outcome, result }: { outcome: PreferenceOutcome; result: "sent" | "offline" }) {
    const [state, setState] = useState<{ prefs: Preferences; outcome: PreferenceOutcome | null }>({ prefs: notificationPrefs, outcome: null });
    return <PreferencesProvider preferences={state.prefs} inFlight={false} saving={false} outcome={state.outcome} save={(saved) => {
      if (result === "sent") setState({ prefs: outcome === "accepted" ? { ...notificationPrefs, notifications: saved.notifications } : notificationPrefs, outcome });
      return result;
    }}>
      <NotificationsRow />
    </PreferencesProvider>;
  }
  const row = (outcome: PreferenceOutcome = "accepted", result: "sent" | "offline" = "sent") => render(<Host outcome={outcome} result={result} />);
  return { invoke, row };
}

it("turning notifications on sends the test notice and says only that the app can't check delivery", async () => {
  await i18n.changeLanguage("en");
  const { invoke, row } = notificationsHost({});
  try {
    row();
    const user = userEvent.setup();
    await user.click(screen.getByRole("switch", { name: en["settings.notifications"] }));
    expect(invoke).toHaveBeenCalledWith("notify_test", { lang: "en" });
    const line = await screen.findByText(en["settings.notifications_test_attempted_settings"]);
    expect(line).toHaveAttribute("role", "status");
    expect(line.textContent).not.toMatch(/working|enabled|will appear/i);
    expect(line).toHaveTextContent("Tried to send a test notice. Notices pop up only while chela app is in the background, so look for it in Notification Center. Not there? Allow notifications for chela app in System Settings.");
    const open = screen.getByRole("button", { name: en["settings.notifications_open"] });
    expect(open).toBeVisible();
    // The line and the button sit in the description column, beside the hint: one place, one muted style.
    const hint = screen.getByText(en["settings.notifications_hint"]);
    expect(hint.parentElement).toContainElement(line);
    expect(hint.parentElement).toContainElement(open);
    expect(line.className).toContain("text-muted");
    expect(open.className).not.toMatch(/\bw-full\b/);
    // The delivery caveat is said once, in the test line only.
    expect(hint.textContent).not.toMatch(/can't check|system|macOS/i);
    // Turning it off clears the line and the button.
    await user.click(screen.getByRole("switch", { name: en["settings.notifications"] }));
    expect(screen.queryByText(en["settings.notifications_test_attempted_settings"])).toBeNull();
    expect(screen.queryByRole("button", { name: en["settings.notifications_open"] })).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("offers the settings button only when the host says it can open them", async () => {
  await i18n.changeLanguage("en");
  const { row } = notificationsHost({ test: () => Promise.resolve("attempted") });
  try {
    row();
    await userEvent.setup().click(screen.getByRole("switch", { name: en["settings.notifications"] }));
    const line = await screen.findByText(en["settings.notifications_test_attempted"]);
    // Platform-neutral: no macOS, and it says only what to do if the notice did not appear.
    expect(line).toHaveTextContent("Tried to send a test notice. If you didn't see it, check your system's notification settings.");
    expect(line.textContent).not.toMatch(/macOS|chela app|shown|working/i);
    expect(screen.queryByRole("button", { name: en["settings.notifications_open"] })).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("a refused test notice says notices may not appear, and a failed open says so in fixed words", async () => {
  await i18n.changeLanguage("en");
  const refused = notificationsHost({ test: () => Promise.resolve("unavailable") });
  try {
    refused.row();
    await userEvent.setup().click(screen.getByRole("switch", { name: en["settings.notifications"] }));
    await screen.findByText(en["settings.notifications_test_failed"]);
    expect(screen.queryByRole("button", { name: en["settings.notifications_open"] })).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
  cleanup();
  const failedOpen = notificationsHost({ open: () => Promise.reject("open_failed") });
  try {
    failedOpen.row();
    const user = userEvent.setup();
    await user.click(screen.getByRole("switch", { name: en["settings.notifications"] }));
    await user.click(await screen.findByRole("button", { name: en["settings.notifications_open"] }));
    expect(await screen.findByText(en["settings.notifications_open_failed"])).toBeVisible();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("a cooling-down test notice (not shown) adds no line", async () => {
  await i18n.changeLanguage("en");
  const { invoke, row } = notificationsHost({ test: () => Promise.reject("notify_not_shown") });
  try {
    row();
    await userEvent.setup().click(screen.getByRole("switch", { name: en["settings.notifications"] }));
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("notify_test", { lang: "en" }));
    expect(document.querySelector("p[role=status]")).toBeEmptyDOMElement();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("a resolved value that is not an explicit word shows no test line (an old host's `true` is not a success)", async () => {
  await i18n.changeLanguage("en");
  const { invoke, row } = notificationsHost({ test: () => Promise.resolve(true) });
  try {
    row();
    await userEvent.setup().click(screen.getByRole("switch", { name: en["settings.notifications"] }));
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("notify_test", { lang: "en" }));
    expect(document.querySelector("p[role=status]")).toBeEmptyDOMElement();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("the notification result region is in the accessibility tree from the first render and the switch has its own line", async () => {
  await i18n.changeLanguage("th");
  const { row } = notificationsHost({});
  try {
    row();
    const status = screen.getByRole("status");
    expect(status).toBeEmptyDOMElement();
    expect(status.className).not.toMatch(/\bhidden\b|empty:hidden/);
    // Same place in every language: the switch is beside the text, never wrapped below it.
    const sw = screen.getByRole("switch", { name: th["settings.notifications"] });
    expect(sw.closest("[data-pref-control]")!.parentElement!.className).not.toMatch(/wrap/);
  } finally {
    vi.unstubAllGlobals();
    await i18n.changeLanguage("en");
  }
});

// ---- #411: the test notice goes out only after the host accepted the save ----

it.each(["denied", "stale", "invalid", "unknown"] as const)("#411: no test notice after a %s save", async (outcome) => {
  await i18n.changeLanguage("en");
  const { invoke, row } = notificationsHost({});
  try {
    row(outcome);
    await userEvent.setup().click(screen.getByRole("switch", { name: en["settings.notifications"] }));
    if (outcome !== "unknown") await waitFor(() => expect(screen.getByRole("switch", { name: en["settings.notifications"] })).not.toBeChecked());
    expect(invoke).not.toHaveBeenCalledWith("notify_test", expect.anything());
  } finally {
    vi.unstubAllGlobals();
  }
});

it("#411: no test notice when the save never left the app (offline)", async () => {
  await i18n.changeLanguage("en");
  const { invoke, row } = notificationsHost({});
  try {
    row("accepted", "offline");
    await userEvent.setup().click(screen.getByRole("switch", { name: en["settings.notifications"] }));
    await waitFor(() => expect(screen.getByRole("switch", { name: en["settings.notifications"] })).not.toBeChecked());
    expect(invoke).not.toHaveBeenCalledWith("notify_test", expect.anything());
  } finally {
    vi.unstubAllGlobals();
  }
});

it("#411: the test notice waits for the result and goes out once after an accepted save", async () => {
  await i18n.changeLanguage("en");
  const { invoke, row } = notificationsHost({});
  const sentTests = () => invoke.mock.calls.filter(([command]) => command === "notify_test").length;
  try {
    // A host that has not answered yet: nothing is sent.
    const pending = render(<PreferencesProvider preferences={notificationPrefs} inFlight={false} saving={false} outcome={null} save={() => "sent"}><NotificationsRow /></PreferencesProvider>);
    await userEvent.setup().click(screen.getByRole("switch", { name: en["settings.notifications"] }));
    expect(sentTests()).toBe(0);
    pending.unmount();
    row();
    await userEvent.setup().click(screen.getByRole("switch", { name: en["settings.notifications"] }));
    await screen.findByText(en["settings.notifications_test_attempted_settings"]);
    expect(sentTests()).toBe(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("#411: a test notice belongs to the write that carries it: off then on before the first result pings only after the second is accepted", async () => {
  await i18n.changeLanguage("en");
  const { invoke } = notificationsHost({});
  const sentTests = () => invoke.mock.calls.filter(([command]) => command === "notify_test").length;
  const on: Preferences = { ...notificationPrefs, notifications: true };
  const off: Preferences = { ...notificationPrefs, notifications: false };
  const save = vi.fn(() => "sent" as const);
  const tree = (preferences: Preferences, saving: boolean, outcome: PreferenceOutcome | null) => (
    <PreferencesProvider preferences={preferences} saving={saving} inFlight={false} outcome={outcome} save={save}>
      <NotificationsRow />
    </PreferencesProvider>
  );
  try {
    const { rerender } = render(tree(on, false, null)); // one mounted row for every step
    const user = userEvent.setup();
    const toggle = () => screen.getByRole("switch", { name: en["settings.notifications"] });
    await user.click(toggle()); // write 1: off
    await user.click(toggle()); // on again before write 1 settles
    expect(save).toHaveBeenCalledTimes(1);
    rerender(tree(off, false, "accepted")); // write 1 accepted; write 2 (on) goes out
    expect(save).toHaveBeenCalledTimes(2);
    expect(sentTests()).toBe(0); // write 1 carried no ping
    rerender(tree(off, true, null));
    rerender(tree(off, false, "denied")); // write 2 refused: still no ping, the switch is back off
    expect(sentTests()).toBe(0);
    await waitFor(() => expect(toggle()).not.toBeChecked());
  } finally {
    vi.unstubAllGlobals();
  }
});

it("#411: one ping for the queued enable, and none when another snapshot arrives on the same mount", async () => {
  await i18n.changeLanguage("en");
  const { invoke } = notificationsHost({});
  const sentTests = () => invoke.mock.calls.filter(([command]) => command === "notify_test").length;
  const on: Preferences = { ...notificationPrefs, notifications: true };
  const tree = (preferences: Preferences, outcome: PreferenceOutcome | null, snapshotSeq: number) => (
    <PreferencesProvider preferences={preferences} snapshotSeq={snapshotSeq} saving={false} inFlight={false} outcome={outcome} save={() => "sent"}>
      <NotificationsRow />
    </PreferencesProvider>
  );
  try {
    const { rerender } = render(tree(notificationPrefs, null, 1));
    await userEvent.setup().click(screen.getByRole("switch", { name: en["settings.notifications"] }));
    rerender(tree(on, "accepted", 2));
    await screen.findByText(en["settings.notifications_test_attempted_settings"]);
    rerender(tree({ ...on }, "accepted", 3)); // another snapshot, same outcome
    expect(sentTests()).toBe(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("#427: a failed save is said on the tab of its control (display, safety, AI services) and nowhere else", async () => {
  const { PreferencesContext } = await import("./preferences");
  const api = { theme: "dark", change: () => {}, textSize: "m", notifications: false, available: true, notSavedSettings: true, notSavedModel: false, modelGone: false, firstRun: false, markSeen: () => {}, replaying: false, replay: () => {}, opener: null } as const;
  const notice = () => screen.queryByText(en["settings.not_saved"]);
  const cases = [
    { controls: ["theme"], shown: "Language & display" },
    { controls: ["sandbox"], shown: "Safety" },
    { controls: ["model"], shown: "AI services" },
  ] as const;
  for (const { controls, shown } of cases) {
    let node: HTMLElement | null = null;
    let text = "";
    render(<PreferencesContext.Provider value={{ ...api, notSavedSettings: !controls.includes("model" as never), notSavedModel: controls.includes("model" as never), notSavedControls: controls } as never}><AppShell><OffersHistory /><Settings /></AppShell></PreferencesContext.Provider>);
    for (const name of ["AI services", "Instructions", "Safety", "Language & display", "Chat history", "About"]) {
      await tab(name);
      // The one live region stays in the page with the same text, so the failure is announced once and never again on a tab switch.
      const status = notice()!;
      node ??= status;
      text = text || status.textContent!;
      expect(status).toBe(node);
      expect(status.textContent).toBe(text);
      if (name === shown) expect(notice(), `${controls[0]} on ${name}`).not.toHaveClass("sr-only");
      else expect(notice(), `${controls[0]} on ${name}`).toHaveClass("sr-only"); // announced, not shown
    }
    cleanup();
  }
});

it("#427: a save with no changed control (Welcome skip) whose result is lost still shows the unconfirmed notice, on any tab", async () => {
  const { usePreferences } = await import("./preferences");
  function Skip() {
    const prefs = usePreferences()!;
    return <button onClick={() => prefs.change({})}>Skip fixture</button>;
  }
  const host: Preferences = { language: null, sandbox: null, model: null, modelReset: false, firstRun: true, theme: null, textSize: null, notifications: null, sidebarCollapsed: null };
  const tree = (outcome: PreferenceOutcome | null) => (
    <SafetyModeProvider mode="choose">
      <PreferencesProvider preferences={host} snapshotSeq={1} saving={false} inFlight={false} outcome={outcome} save={() => "sent"}>
        <AppShell><OffersHistory /><Skip /><Settings /></AppShell>
      </PreferencesProvider>
    </SafetyModeProvider>
  );
  const { rerender } = render(tree(null));
  await userEvent.setup().click(screen.getByRole("button", { name: "Skip fixture" }));
  rerender(tree("unknown")); // the link dropped before the reply
  for (const name of ["AI services", "Instructions", "Safety", "Language & display", "Chat history", "About"]) {
    await tab(name);
    expect(screen.getByText(en["settings.unconfirmed"]), name).not.toHaveClass("sr-only");
  }
});

it("#404: one tab's refusal never shows on another, and a lost result on one tab does not hide a refusal on a different one", async () => {
  const { PreferencesContext } = await import("./preferences");
  const api = { theme: "dark", change: () => {}, textSize: "m", notifications: false, available: true, notSavedSettings: true, notSavedModel: false, notSavedStale: true, modelGone: false, firstRun: false, markSeen: () => {}, replaying: false, replay: () => {}, opener: null,
    failedControls: ["sandbox"], gone: ["sandbox"], notSavedUnconfirmed: true, unconfirmedControls: ["theme"], notSavedControls: ["sandbox", "theme"] } as const;
  render(<PreferencesContext.Provider value={api as never}><AppShell><OffersHistory /><Settings /></AppShell></PreferencesContext.Provider>);
  const status = () => screen.getAllByRole("status").find((el) => el.textContent?.includes(en["settings.unconfirmed"]))!;
  await tab("Safety");
  expect(screen.getByText(en["settings.stale_gone"], { selector: "[data-notice] *" })).toBeVisible();
  expect(screen.queryByText(en["settings.unconfirmed"], { selector: "p:not(.sr-only)" })).toBeNull();
  await tab("Language & display");
  expect(screen.getByText(en["settings.unconfirmed"], { selector: "p:not(.sr-only)" })).toBeVisible();
  expect(document.querySelector("[data-notice]")).toBeNull(); // the Safety refusal is not shown here
  expect(status().textContent).toContain(en["settings.stale_gone"]); // but it is announced, once, by the one live region
  await tab("AI services");
  expect(document.querySelector("[data-notice]")).toBeNull();
  expect(screen.queryByText(en["settings.unconfirmed"], { selector: "p:not(.sr-only)" })).toBeNull();
});
