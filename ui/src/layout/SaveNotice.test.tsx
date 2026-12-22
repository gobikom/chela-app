import { act, render, screen } from "@testing-library/react";
import type { ContextType } from "react";
import { beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import { AppShell, useSection } from "./AppShell";
import { PreferencesContext } from "./preferences";
import { PreferenceSaveNotice } from "./SaveNotice";

type Api = NonNullable<ContextType<typeof PreferencesContext>>;
const base: Api = {
  theme: "dark", change: () => {}, textSize: "m", notifications: false, sidebarCollapsed: null, available: true,
  notSavedSettings: false, notSavedModel: false, modelGone: false, firstRun: false, markSeen: () => {},
  replaying: false, replay: () => {}, opener: null,
};
const NOT_SAVED = "settings.not_saved";
let go: (section: "settings" | "tasks") => void = () => {};
function Probe() {
  const { show } = useSection();
  go = (section) => act(() => show(section));
  return null;
}
const mount = (prefs: Partial<Api>) => {
  const tree = (p: Partial<Api>) => (
    <PreferencesContext.Provider value={{ ...base, ...p }}><AppShell><Probe /><PreferenceSaveNotice /></AppShell></PreferencesContext.Provider>
  );
  const view = render(tree(prefs));
  return (p: Partial<Api>) => view.rerender(tree(p));
};
// The notice's live region is the always-mounted sr-only status; the banner is a plain element.
const live = () => document.querySelector<HTMLElement>("p.sr-only[role=status]")!; // Settings has its own status line
const banner = () => screen.queryByText(i18n.t(NOT_SAVED), { selector: "span" });

beforeEach(() => i18n.changeLanguage("en"));

it("LOWS2: a failure that began in Settings is not announced again after leaving Settings", () => {
  const update = mount({});
  go("settings");
  update({ notSavedSettings: true });
  expect(live()).toBeEmptyDOMElement(); // Settings announces it with its own line
  go("tasks");
  expect(banner()).toBeVisible(); // still shown...
  expect(live()).toBeEmptyDOMElement(); // ...but announced once, not twice
});

it("LOWS2: a failure that began outside Settings is announced once by the notice", () => {
  const update = mount({});
  update({ notSavedSettings: true });
  expect(live()).toHaveTextContent(i18n.t(NOT_SAVED));
  expect(banner()).toBeVisible();
});

it("LOWS2: a model save failure takes the same path outside Settings", () => {
  const update = mount({});
  update({ notSavedModel: true });
  expect(live()).toHaveTextContent(i18n.t(NOT_SAVED));
  expect(banner()).toBeVisible();
});

it("LOWS2: a model failure that began in Settings is announced there (on any tab), so leaving shows it without announcing again", () => {
  const update = mount({});
  go("settings");
  update({ notSavedModel: true });
  expect(live()).toBeEmptyDOMElement();
  go("tasks");
  expect(banner()).toBeVisible();
  expect(live()).toBeEmptyDOMElement();
});

it("LOWS2: a new failure after the old one cleared is announced again", () => {
  const update = mount({});
  go("settings");
  update({ notSavedSettings: true });
  go("tasks");
  update({});
  expect(banner()).toBeNull();
  update({ notSavedSettings: true });
  expect(live()).toHaveTextContent(i18n.t(NOT_SAVED));
});

it("#369: a stale refusal shows its own line, announced once outside Settings, never the disk-failure one", () => {
  const update = mount({});
  update({ notSavedSettings: true, notSavedStale: true });
  expect(live()).toHaveTextContent(i18n.t("settings.stale"));
  expect(screen.getByText(i18n.t("settings.stale"), { selector: "span" })).toBeVisible();
  expect(banner()).toBeNull();
});

// ---- #404: the strip offers Apply my change again outside Settings ----

it("#404: outside Settings the strip offers one action that applies every offered control, on click only", () => {
  const calls: (readonly string[])[] = [];
  const update = mount({});
  update({ notSavedSettings: true, notSavedStale: true, offered: ["theme", "sandbox"], canApplyAgain: true, applyAgain: (controls) => { calls.push(controls); } });
  expect(live()).toHaveTextContent(i18n.t("settings.stale"));
  expect(calls).toEqual([]); // nothing is applied by showing it
  act(() => screen.getByRole("button", { name: i18n.t("settings.apply_again") }).click());
  expect(calls).toEqual([["theme", "sandbox"]]);
});

it("#404: the strip's action is aria-disabled while it cannot work or is applying, and a click does nothing", () => {
  const calls: unknown[] = [];
  const update = mount({});
  const props = { notSavedSettings: true, notSavedStale: true, offered: ["theme"] as const, applyAgain: () => { calls.push(1); } };
  update({ ...props, canApplyAgain: false });
  act(() => screen.getByRole("button", { name: i18n.t("settings.apply_again") }).click());
  expect(screen.getByRole("button", { name: i18n.t("settings.apply_again") })).toHaveAttribute("aria-disabled", "true");
  update({ ...props, canApplyAgain: true, applying: ["theme"] });
  expect(screen.getByRole("button", { name: i18n.t("settings.applying") })).toHaveAttribute("aria-disabled", "true");
  act(() => screen.getByRole("button", { name: i18n.t("settings.applying") }).click());
  expect(calls).toEqual([]);
});

it("#404: a refused re-apply shows the can-no-longer-apply line with no button", () => {
  const update = mount({});
  update({ notSavedSettings: true, notSavedStale: true, gone: ["theme"], offered: [], canApplyAgain: true });
  expect(screen.getByText(i18n.t("settings.stale_gone"), { selector: "span" })).toBeVisible();
  expect(screen.queryByRole("button", { name: i18n.t("settings.apply_again") })).toBeNull();
});

it("#404: a refused re-apply is said for its controls only; the controls still offered keep their one action", () => {
  const update = mount({});
  update({ notSavedSettings: true, notSavedStale: true, failedControls: ["textSize", "theme"], gone: ["textSize"], offered: ["theme"], canApplyAgain: true, applyAgain: () => {} });
  expect(screen.getByText(i18n.t("settings.stale_gone"), { selector: "span" })).toBeVisible();
  expect(screen.getByRole("button", { name: i18n.t("settings.apply_again") })).toBeVisible();
  expect(screen.getByText(i18n.t("settings.stale"), { selector: "span" })).toBeVisible();
});

const AFTER: [string, Partial<Api>][] = [
  ["applied", { offered: [], applied: ["theme"] }],
  ["refused again (gone)", { offered: [], gone: ["theme"], notSavedSettings: true, failedControls: ["theme"] }],
  ["result lost (unknown)", { offered: [], notSavedUnconfirmed: true, unconfirmedControls: ["theme"] }],
  ["withdrawn (the offer cleared)", { offered: [], notSavedSettings: false, notSavedStale: false }],
];
it.each(AFTER)("#404: when the strip's focused action goes away because it was %s, focus moves to the strip's status, never the body", (_name, after) => {
  const update = mount({});
  update({ notSavedSettings: true, notSavedStale: true, failedControls: ["theme"], offered: ["theme"], canApplyAgain: true, applyAgain: () => {} });
  const button = screen.getByRole("button", { name: i18n.t("settings.apply_again") });
  act(() => button.focus());
  expect(button).toHaveFocus();
  update({ notSavedSettings: false, notSavedStale: false, offered: [], canApplyAgain: true, ...after });
  expect(screen.queryByRole("button", { name: i18n.t("settings.apply_again") })).toBeNull();
  expect(document.activeElement).toBe(live());
});

it("#404: focus the person put elsewhere is never taken", () => {
  const update = mount({});
  update({ notSavedSettings: true, failedControls: ["theme"], offered: ["theme"], canApplyAgain: true, applyAgain: () => {} });
  act(() => screen.getByRole("button", { name: i18n.t("settings.apply_again") }).focus());
  const other = document.createElement("button");
  document.body.append(other);
  act(() => other.focus());
  update({ notSavedSettings: false, offered: [], applied: ["theme"] });
  expect(other).toHaveFocus();
  other.remove();
});

it("#404: a stale refusal with the action that Settings announced is shown by the strip after leaving, but not announced again; a new outcome is", () => {
  const update = mount({});
  const stale = { notSavedSettings: true, notSavedStale: true, failedControls: ["theme"], offered: ["theme"], canApplyAgain: true, applyAgain: () => {} } as const;
  go("settings");
  update(stale);
  expect(live()).toBeEmptyDOMElement(); // Settings' own live region says it
  go("tasks");
  expect(screen.getByRole("button", { name: i18n.t("settings.apply_again") })).toBeVisible(); // still shown
  expect(live()).toBeEmptyDOMElement(); // but not said a second time
  update({ ...stale, notSavedUnconfirmed: true, unconfirmedControls: ["sandbox"], notSavedControls: ["theme", "sandbox"] });
  expect(live()).toHaveTextContent(i18n.t("settings.unconfirmed")); // a genuinely new outcome is announced
  expect(live()).not.toHaveTextContent(i18n.t("settings.stale"));
});

it("#404: Apply again on the strip is announced as Applying…, and so is every later result", () => {
  const update = mount({});
  const offered = { notSavedSettings: true, notSavedStale: true, failedControls: ["theme"], offered: ["theme"], canApplyAgain: true, applyAgain: () => {} } as const;
  update(offered);
  expect(live()).toHaveTextContent(i18n.t("settings.stale"));
  update({ ...offered, applying: ["theme"] });
  expect(live()).toHaveTextContent(i18n.t("settings.applying"));
  update({ notSavedSettings: true, notSavedStale: true, failedControls: ["theme"], gone: ["theme"] });
  expect(live()).toHaveTextContent(i18n.t("settings.stale_gone"));
  expect(live()).not.toHaveTextContent(i18n.t("settings.applying"));
});

it("#404: the same result said twice in a row is still announced the second time (a new outcome after the old one went away)", () => {
  const update = mount({});
  const gone = { notSavedSettings: true, notSavedStale: true, failedControls: ["theme"], gone: ["theme"] } as const;
  update(gone);
  const first = live().firstElementChild;
  update({});
  expect(live()).toBeEmptyDOMElement();
  update(gone);
  expect(live()).toHaveTextContent(i18n.t("settings.stale_gone"));
  expect(live().firstElementChild).not.toBe(first);
});

it("#404: a group that shrinks from {A,B} to {A} with A unchanged is not announced, and nothing is said for a removal", () => {
  const update = mount({});
  const base = { notSavedSettings: true, notSavedStale: true, canApplyAgain: true, applyAgain: () => {} } as const;
  go("settings");
  update({ ...base, failedControls: ["theme", "sandbox"], offered: ["theme", "sandbox"] });
  go("tasks");
  expect(live()).toBeEmptyDOMElement(); // Settings said it; the strip shows it without replaying
  update({ ...base, failedControls: ["theme"], offered: ["theme"] });
  expect(live()).toBeEmptyDOMElement(); // A is unchanged; B going away is not announced
  expect(screen.getByRole("button", { name: i18n.t("settings.apply_again") })).toBeVisible();
});
