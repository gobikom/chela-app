// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ManagedApp } from "../ManagedApp";
import i18n from "../i18n";
import th from "../i18n/th.json";
import { expectNoA11yViolations } from "../test/axe";
import { FixtureSocket } from "../test/fixture-socket";

const task = "0000000000000001";
const checks = {
  chela: { state: "ok", code: "works", version: { major: 1, minor: 51, patch: 0 } },
  config: { state: "ok", code: "complete" },
  sign_in: { state: "ok", code: "no_problem_seen" },
  folder: { state: "ok", code: "ok" },
};
const snapshot = { type: "snapshot", tasks: [{ task, request: null, phase: "ready" }] };
const withChecks = { ...snapshot, setup_check: checks };
const panel = () => within(screen.getByRole("tabpanel", { name: i18n.t("settings.tab.setup") }));

beforeEach(async () => { await i18n.changeLanguage("en"); });

afterEach(() => vi.unstubAllGlobals());

async function settings(frame?: object) {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(new URL(url).pathname, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  const manager = sockets.get("/manage")!;
  if (frame) act(() => manager.frame(frame));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  return { user, manager, taskSocket: sockets.get(`/task/${task}/ws`) };
}

async function setup(frame = withChecks) {
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: vi.fn() });
  const view = await settings(frame);
  await view.user.click(screen.getByRole("tab", { name: "Setup check" }));
  return view;
}

it.each([snapshot, withChecks])("shows four tabs in web Settings even if the host publishes results ($setup_check)", async (frame) => {
  const { manager } = await settings(frame);
  expect(within(screen.getByRole("tablist", { name: "Settings" })).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["AI services", "Safety", "Language & display", "About"]);
  act(() => manager.close());
  expect(within(screen.getByRole("tablist", { name: "Settings" })).getAllByRole("tab")).toHaveLength(4);
});

it("ends Checking on a native host whose snapshots omit setup check, but accepts a later publication", async () => {
  const invoke = vi.fn();
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  const { manager, user } = await settings();
  await user.click(screen.getByRole("tab", { name: "Setup check" }));
  expect(panel().getByText("Checking…")).toBeVisible();
  act(() => manager.onopen?.());
  expect(panel().getByText("Checking…")).toBeVisible();
  expect(panel().queryByText(/These checks ran when chela app started/)).toBeNull();

  act(() => manager.frame(snapshot));
  expect(panel().queryByText("Checking…")).toBeNull();
  expect(panel().getByText("Setup check results aren't available.")).toBeVisible();
  expect(panel().queryByText(/These checks ran when chela app started/)).toBeNull();
  expect(panel().getByText("chela app is connected.")).toBeVisible();

  act(() => manager.frame(withChecks));
  expect(panel().getAllByRole("listitem")).toHaveLength(5);
  expect(panel().getByText(/These checks ran when chela app started/)).toBeVisible();
  expect(invoke.mock.calls.filter(([command]) => command !== "preferences_notice")).toHaveLength(0);
});

it("shows Checking, not unavailable, before the first snapshot, then the real state", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: vi.fn() });
  const { manager, user } = await settings();
  await user.click(screen.getByRole("tab", { name: "Setup check" }));
  expect(panel().getByText("Checking…")).toBeVisible();
  expect(panel().queryByText("Setup check results aren't available.")).toBeNull();
  act(() => manager.frame(withChecks));
  expect(panel().queryByText("Checking…")).toBeNull();
  expect(panel().getAllByRole("listitem")).toHaveLength(5);
});

it("ends Checking and shows the lost connection if the socket closes before the first snapshot", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: vi.fn() });
  const { manager, user } = await settings();
  act(() => manager.onopen?.());
  await user.click(screen.getByRole("tab", { name: "Setup check" }));
  expect(panel().getByText("Checking…")).toBeVisible();
  act(() => manager.close());
  expect(panel().queryByText("Checking…")).toBeNull();
  expect(panel().getByText("chela app lost its connection.")).toBeVisible();
});

it("shows unavailable, not Checking, if the socket cannot even be created", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: vi.fn() });
  render(<ManagedApp token="fixture" open={() => { throw new Error("refused"); }} />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  await user.click(screen.getByRole("tab", { name: "Setup check" }));
  expect(panel().queryByText("Checking…")).toBeNull();
  expect(panel().getByText("Setup check results aren't available.")).toBeVisible();
});

it("lets the keyboard reach a read-only Setup check panel and return to its tab", async () => {
  const { user } = await setup();
  await user.click(screen.getByRole("tab", { name: "Language & display" }));
  await user.keyboard("{ArrowRight}");
  const tab = screen.getByRole("tab", { name: "Setup check", selected: true });
  const readOnlyPanel = screen.getByRole("tabpanel", { name: "Setup check" });
  expect(tab).toHaveFocus();
  await user.tab();
  expect(readOnlyPanel).toHaveFocus();
  await user.tab({ shift: true });
  expect(tab).toHaveFocus();
});

it("shows five passing rows in order, then translates the open panel to Thai", async () => {
  await setup();
  expect(within(screen.getByRole("tablist", { name: "Settings" })).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["AI services", "Safety", "Language & display", "Setup check", "About"]);
  expect(panel().getByText("chela 1.51.0 works with this app.")).toBeVisible();
  expect(panel().getAllByText("Passed:")).toHaveLength(5);
  expect(panel().queryByRole("button")).toBeNull();
  await act(() => i18n.changeLanguage("th"));
  const rows = panel().getAllByRole("listitem");
  const expected = [th["setup_check.chela.works"].replace("{{version}}", "1.51.0"), th["setup_check.config.complete"],
    th["setup_check.sign_in.no_problem_seen"], th["setup_check.folder.ok"], th["setup_check.bridge.ready"]];
  rows.forEach((row, index) => expect(row).toHaveTextContent(expected[index]!));
});

it("keeps the Japanese Grok capability warning separate from sign-in status", async () => {
  await setup({ ...withChecks, setup_check: {
    ...checks,
    chela: { state: "warn", code: "no_grok_login", version: { major: 1, minor: 50, patch: 0 } },
  } });
  await act(() => i18n.changeLanguage("ja"));
  const [chelaRow, , signInRow] = panel().getAllByRole("listitem");
  expect(chelaRow).toHaveTextContent(i18n.t("setup_check.chela.no_grok_login", { version: "1.50.0" }));
  expect(signInRow).toHaveTextContent(i18n.t("setup_check.sign_in.no_problem_seen"));
});

it("keeps launch facts on socket close and updates the live connection row", async () => {
  const { manager } = await setup();
  const before = panel().getAllByRole("listitem").slice(0, 4).map((row) => row.textContent);
  act(() => manager.close());
  expect(panel().getByText("chela app lost its connection.")).toBeVisible();
  expect(panel().queryByRole("status")).toBeNull();
  expect(screen.getAllByRole("status").filter((notice) => notice.textContent?.includes("Reconnecting to task controls…"))).toHaveLength(1);
  expect(panel().getAllByRole("listitem").slice(0, 4).map((row) => row.textContent)).toEqual(before);
});

it("warns for the visible task's sign-in failure; the button only selects and focuses AI services", async () => {
  const { user, manager, taskSocket } = await setup();
  act(() => {
    taskSocket!.onopen?.();
    taskSocket!.frame({ type: "turn_started" });
    taskSocket!.frame({ type: "turn_failed", reason: "sign_in_required" });
  });
  const button = panel().getByRole("button", { name: "Open AI services" });
  const row = button.closest("li")!;
  expect(row).toHaveTextContent("Warning:");
  expect(row.querySelector("svg")).not.toBeNull();
  expect(row).toHaveTextContent("Your last task needed a sign-in.");
  screen.getByRole("tab", { name: "Setup check" }).focus();
  await user.tab();
  expect(screen.getByRole("tabpanel", { name: "Setup check" })).toHaveFocus();
  await user.tab();
  expect(button).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(screen.getByRole("tabpanel", { name: "AI services" })).toBeVisible();
  expect(screen.getByRole("tab", { name: "AI services" })).toHaveFocus();
  expect(manager.sent).toEqual([]);
  expect(taskSocket!.sent).toEqual([]);
});

it("shows warnings and failure hints without destructive advice; passes axe", async () => {
  await setup({ ...withChecks, setup_check: {
    ...checks,
    chela: { state: "warn", code: "no_grok_login", version: { major: 1, minor: 50, patch: 0 } },
    config: { state: "warn", code: "changed" }, folder: { state: "fail", code: "missing" },
  } });
  expect(panel().getByText("To use Grok, update chela.")).toBeVisible();
  expect(panel().getByText("If the setup window opens next time, follow its steps to review your settings.")).toBeVisible();
  expect(panel().getByText("Reopen chela app. If the setup window opens, choose an existing work folder.")).toBeVisible();
  expect(panel().getByText("Problem:")).toBeInTheDocument();
  expect(panel().queryByRole("button")).toBeNull();
  await expectNoA11yViolations(document.body);
});

it.each(["en", "th", "ja", "zh-Hans"])("says the settings file couldn't be checked, not that it changed (%s)", async (lang) => {
  await setup({ ...withChecks, setup_check: { ...checks, config: { state: "warn", code: "unknown" } } });
  await act(() => i18n.changeLanguage(lang));
  const [, configRow] = panel().getAllByRole("listitem");
  expect(configRow).toHaveTextContent(i18n.t("setup_check.state.warn"));
  expect(configRow).toHaveTextContent(i18n.t("setup_check.config.unknown"));
  expect(configRow).toHaveTextContent(i18n.t("setup_check.config.unknown_fix"));
  expect(configRow).not.toHaveTextContent(i18n.t("setup_check.config.changed"));
  expect(i18n.t("setup_check.config.unknown")).not.toBe("setup_check.config.unknown");
});

it("rejects a frame with a synthetic marker in each diagnostic string field and version part", async () => {
  const { manager } = await setup();
  const marker = "ac21_marker";
  const marked = { state: marker, code: marker };
  act(() => manager.frame({ ...withChecks, setup_check: {
    chela: { ...marked, version: { major: marker, minor: marker, patch: marker } },
    config: marked, sign_in: marked, folder: marked,
  } }));
  expect(manager.closed).toBe(true);
  expect(panel().getByText("chela 1.51.0 works with this app.")).toBeVisible();
  expect(document.body).not.toHaveTextContent(marker);
});
