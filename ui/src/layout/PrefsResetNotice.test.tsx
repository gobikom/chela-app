import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ContextType } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { PrefsResetNotice } from "./PrefsResetNotice";
import { PreferencesContext } from "./preferences";

type Api = NonNullable<ContextType<typeof PreferencesContext>>;
const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
const t = (key: string) => i18n.t(key);

function api(adopt: () => void): Api {
  return {
    theme: "dark", change: () => {}, textSize: "m", notifications: false, available: true,
    notSavedSettings: false, notSavedModel: false, modelGone: false, firstRun: false, markSeen: () => {},
    replaying: false, replay: () => {}, opener: null, adopt,
  };
}

/** `answers`: what `preferences_notice` says per action, in order for repeated actions. */
function host(answers: Record<string, string | string[]>) {
  const queue = Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, Array.isArray(v) ? [...v] : [v]]));
  const invoke = vi.fn(async (_command: string, args?: { action?: string }) => {
    const next = queue[args?.action ?? ""];
    return next && next.length > 1 ? next.shift() : next?.[0];
  });
  w.__TAURI_INTERNALS__ = { invoke };
  return invoke;
}

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(() => { delete w.__TAURI_INTERNALS__; });

it("shows nothing on plain web or when nothing was reset", async () => {
  const none = render(<PreferencesContext.Provider value={api(() => {})}><PrefsResetNotice /></PreferencesContext.Provider>);
  expect(none.container.querySelector("button")).toBeNull();
  none.unmount();
  const invoke = host({ get: "none" });
  const view = render(<PreferencesContext.Provider value={api(() => {})}><PrefsResetNotice /></PreferencesContext.Provider>);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("preferences_notice", { action: "get" }));
  expect(view.container.querySelector("button")).toBeNull();
});

it("offers Restore only when a readable copy exists", async () => {
  host({ get: "no_copy" });
  render(<PreferencesContext.Provider value={api(() => {})}><PrefsResetNotice /></PreferencesContext.Provider>);
  expect((await screen.findAllByText(new RegExp(t("prefs_reset.text").slice(0, 20)))).length).toBeGreaterThan(0);
  expect(screen.getAllByText(new RegExp(t("prefs_reset.no_copy"))).length).toBeGreaterThan(0);
  expect(screen.queryByRole("button", { name: t("prefs_reset.restore") })).toBeNull();
  expect(screen.getByRole("button", { name: t("prefs_reset.dismiss") })).toBeVisible();
});

it("not_saved says changes will not be saved and still has no Restore", async () => {
  host({ get: "not_saved" });
  render(<PreferencesContext.Provider value={api(() => {})}><PrefsResetNotice /></PreferencesContext.Provider>);
  expect((await screen.findAllByText(t("prefs_reset.not_saved"))).length).toBeGreaterThan(0);
  expect(screen.queryByRole("button", { name: t("prefs_reset.restore") })).toBeNull();
});

it("Restore forgets local choices before asking the host, then announces and closes", async () => {
  const order: string[] = [];
  const invoke = host({ get: "restorable", restore: "restored" });
  invoke.mockImplementation(async (_c: string, args?: { action?: string }) => {
    order.push(`invoke:${args?.action}`);
    return args?.action === "get" ? "restorable" : "restored";
  });
  render(<PreferencesContext.Provider value={api(() => order.push("adopt"))}><PrefsResetNotice /></PreferencesContext.Provider>);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: t("prefs_reset.restore") }));
  expect(await screen.findByText(t("prefs_reset.restored"))).toBeInTheDocument();
  expect(order.indexOf("adopt")).toBeGreaterThan(order.indexOf("invoke:get"));
  expect(order.indexOf("adopt")).toBeLessThan(order.indexOf("invoke:restore"));
  expect(screen.queryByRole("button", { name: t("prefs_reset.dismiss") })).toBeNull();
});

it("a failed Restore keeps the notice, says so, and asks the host again", async () => {
  const invoke = host({ get: ["restorable", "no_copy"], restore: "restore_failed" });
  render(<PreferencesContext.Provider value={api(() => {})}><PrefsResetNotice /></PreferencesContext.Provider>);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: t("prefs_reset.restore") }));
  expect((await screen.findAllByText(new RegExp(t("prefs_reset.restore_failed")))).length).toBeGreaterThan(0);
  await vi.waitFor(() => expect(screen.queryByRole("button", { name: t("prefs_reset.restore") })).toBeNull());
  expect(invoke).toHaveBeenCalledTimes(3);
});

it("Dismiss closes the banner and tells the host", async () => {
  const invoke = host({ get: "restorable", dismiss: "none" });
  render(<PreferencesContext.Provider value={api(() => {})}><PrefsResetNotice /></PreferencesContext.Provider>);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: t("prefs_reset.dismiss") }));
  expect(screen.queryByRole("button", { name: t("prefs_reset.dismiss") })).toBeNull();
  expect(invoke).toHaveBeenCalledWith("preferences_notice", { action: "dismiss" });
});
