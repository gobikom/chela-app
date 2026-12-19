import { act, render, screen } from "@testing-library/react";
import type { ContextType } from "react";
import { beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import { AppShell, useSection } from "./AppShell";
import { PreferencesContext } from "./preferences";
import { PreferenceSaveNotice } from "./SaveNotice";

type Api = NonNullable<ContextType<typeof PreferencesContext>>;
const base: Api = {
  theme: "dark", change: () => {}, textSize: "m", notifications: false, available: true,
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

it("LOWS2: a model failure that began on another Settings tab is announced after leaving Settings", () => {
  const update = mount({});
  go("settings");
  update({ notSavedModel: true }); // only AiServices on the AI tab announces this, so Settings did not
  expect(live()).toBeEmptyDOMElement();
  go("tasks");
  expect(live()).toHaveTextContent(i18n.t(NOT_SAVED));
  expect(banner()).toBeVisible();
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
