import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { PrefsResetNotice } from "./PrefsResetNotice";

const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
const t = (key: string) => i18n.t(key);

/** `answers`: what `preferences_notice` says per action, in order for repeated actions. */
function host(answers: Record<string, unknown>) {
  const queue = Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, Array.isArray(v) ? [...(v as unknown[])] : [v]]));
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
  const none = render(<PrefsResetNotice />);
  expect(none.container.querySelector("button")).toBeNull();
  none.unmount();
  const invoke = host({ get: "none" });
  const view = render(<PrefsResetNotice />);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("preferences_notice", { action: "get" }));
  expect(view.container.querySelector("button")).toBeNull();
});

it("a reset launch shows the one-line notice with Dismiss only", async () => {
  host({ get: "reset" });
  render(<PrefsResetNotice />);
  expect((await screen.findAllByText(t("prefs_reset.text"))).find((node) => !node.closest(".sr-only"))).toBeVisible();
  expect(screen.getAllByRole("button")).toHaveLength(1);
  expect(screen.getByRole("button", { name: t("prefs_reset.dismiss") })).toBeVisible();
  expect(t("prefs_reset.text")).toBe("Your app preferences couldn't be read, so defaults were loaded.");
});

it("not_saved shows only the reopen guidance: no Dismiss, since nothing can be saved this session", async () => {
  const invoke = host({ get: "not_saved" });
  render(<PrefsResetNotice />);
  expect((await screen.findAllByText(t("prefs_reset.not_saved"))).length).toBeGreaterThan(0);
  expect(screen.queryByRole("button")).toBeNull();
  expect(invoke).not.toHaveBeenCalledWith("preferences_notice", { action: "dismiss" });
});

it("an unknown answer shows nothing", async () => {
  const invoke = host({ get: "restorable" });
  const view = render(<PrefsResetNotice />);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
  expect(view.container.querySelector("button")).toBeNull();
});

it("Dismiss closes the banner and tells the host", async () => {
  const invoke = host({ get: "reset", dismiss: "dismissed" });
  render(<PrefsResetNotice />);
  await userEvent.setup().click(await screen.findByRole("button", { name: t("prefs_reset.dismiss") }));
  await vi.waitFor(() => expect(screen.queryByRole("button", { name: t("prefs_reset.dismiss") })).toBeNull());
  expect(invoke).toHaveBeenCalledWith("preferences_notice", { action: "dismiss" });
});

it("a Dismiss the desktop could not finish keeps the banner, says so visibly and in the live region, and can be retried", async () => {
  const invoke = host({ get: "reset", dismiss: ["dismiss_failed", "dismissed"] });
  render(<PrefsResetNotice />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: t("prefs_reset.dismiss") }));
  await vi.waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(t("prefs_reset.dismiss_failed")));
  expect(screen.getByText(new RegExp(t("prefs_reset.dismiss_failed")), { selector: "[data-notice-body]" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: t("prefs_reset.dismiss") }));
  await vi.waitFor(() => expect(screen.queryByRole("button", { name: t("prefs_reset.dismiss") })).toBeNull());
  expect(invoke.mock.calls.filter(([, args]) => (args as { action?: string }).action === "dismiss")).toHaveLength(2);
});

it("a rejected or unknown Dismiss answer counts as failed", async () => {
  host({ get: "reset", dismiss: "none" });
  render(<PrefsResetNotice />);
  await userEvent.setup().click(await screen.findByRole("button", { name: t("prefs_reset.dismiss") }));
  await vi.waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(t("prefs_reset.dismiss_failed")));
});

it("the banner says app preferences, not settings, in every language, and no Restore copy is left", async () => {
  for (const lang of ["en", "th", "ja", "zh-Hans"]) {
    await i18n.changeLanguage(lang);
    for (const key of ["text", "not_saved", "dismiss", "dismiss_failed"]) {
      if (lang === "en" && key !== "dismiss") expect(t(`prefs_reset.${key}`)).toMatch(/app preferences|this notice/i);
      expect(t(`prefs_reset.${key}`)).not.toBe(`prefs_reset.${key}`);
    }
    for (const key of ["restore", "no_copy", "unprotected", "restored", "restored_not_saved", "restore_failed"]) {
      expect(i18n.exists(`prefs_reset.${key}`)).toBe(false);
    }
  }
});
