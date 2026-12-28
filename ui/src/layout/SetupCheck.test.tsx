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

it.each([snapshot, withChecks])("shows six tabs in web Settings even if the host publishes results ($setup_check)", async (frame) => {
  const { manager } = await settings(frame);
  expect(within(screen.getByRole("tablist", { name: "Settings" })).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["AI services", "Instructions", "Safety", "Language & display", "Chat history", "About"]);
  act(() => manager.close());
  expect(within(screen.getByRole("tablist", { name: "Settings" })).getAllByRole("tab")).toHaveLength(6);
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
  // Only the AI services tab (open first) asks the host, for its status (#469) and whether it can sign in (#434); the Setup check page calls nothing.
  expect(invoke.mock.calls.filter(([command]) => command !== "preferences_notice" && command !== "ai_services" && command !== "ai_login" && command !== "chat_history" && command !== "job_lists")).toHaveLength(0);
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
  expect(within(screen.getByRole("tablist", { name: "Settings" })).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["AI services", "Instructions", "Safety", "Language & display", "Setup check", "Chat history", "About"]);
  expect(panel().getByText("chela 1.51.0 works with this app.")).toBeVisible();
  // The sign-in row is information, not a pass: four passes and one Info.
  expect(panel().getAllByText("Passed:")).toHaveLength(4);
  expect(panel().getAllByText("Info:")).toHaveLength(1);
  expect(panel().getAllByRole("button").map((button) => button.textContent)).toEqual(["Check again"]);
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
  // The panel's only live region is Check again's, and it stays empty: the notice above announces the connection.
  expect(panel().queryAllByRole("status").every((region) => region.textContent === "")).toBe(true);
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
  expect(panel().getByRole("button", { name: "Check again" })).toHaveFocus();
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
  expect(panel().getAllByRole("button").map((button) => button.textContent)).toEqual(["Check again"]);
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

it("shows the sign-in row as information with a neutral icon, never the green tick (#366 item 6)", async () => {
  await setup();
  const row = panel().getAllByRole("listitem")[2]!;
  expect(row).toHaveTextContent("Info:");
  expect(row).not.toHaveTextContent("Passed:");
  const icon = row.querySelector("span[aria-hidden=true]")!;
  expect(icon.className).toContain("text-muted");
  expect(icon.className).not.toContain("text-ok");
  const checkMark = document.createElement("div");
  checkMark.innerHTML = '<svg></svg>';
  // The other passing rows keep the tick; this one must not share its drawing.
  const passing = panel().getAllByRole("listitem")[0]!.querySelector("span[aria-hidden=true] svg")!.innerHTML;
  expect(icon.querySelector("svg")!.innerHTML).not.toBe(passing);
});

it("Check again runs the host recheck, announces the result and ignores a second click while busy (#366 item 5)", async () => {
  let finish: () => void = () => {};
  const invoke = vi.fn((command: string) => command === "recheck_setup" ? new Promise<void>((resolve) => { finish = resolve; }) : Promise.resolve(null));
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  const view = await settings(withChecks);
  await view.user.click(screen.getByRole("tab", { name: "Setup check" }));
  await view.user.click(panel().getByRole("button", { name: "Check again" }));
  const busy = panel().getByRole("button", { name: "Checking…" });
  expect(busy).toHaveAttribute("aria-disabled", "true");
  await view.user.click(busy);
  expect(invoke.mock.calls.filter(([command]) => command === "recheck_setup")).toHaveLength(1);
  await act(async () => finish());
  expect(await panel().findByText("Checked again.")).toHaveAttribute("role", "status");
  expect(panel().getByRole("button", { name: "Check again" })).not.toHaveAttribute("aria-disabled", "true");
});

it("the Check again result region exists, empty and not display:none, before any result (so it is announced)", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: vi.fn() });
  const view = await settings(withChecks);
  await view.user.click(screen.getByRole("tab", { name: "Setup check" }));
  const regions = panel().getAllByRole("status").filter((region) => region.textContent === "" && region.closest("div")?.querySelector("button"));
  expect(regions.length).toBeGreaterThan(0);
  for (const region of regions) expect(region.className).not.toMatch(/(^|\s)(empty:)?hidden(\s|$)/);
});

it("a failed Check again says so in fixed words and can be retried", async () => {
  const invoke = vi.fn((command: string) => command === "recheck_setup" ? Promise.reject("failed") : Promise.resolve(null));
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  const view = await settings(withChecks);
  await view.user.click(screen.getByRole("tab", { name: "Setup check" }));
  await view.user.click(panel().getByRole("button", { name: "Check again" }));
  expect(await panel().findByText("Couldn't check again. Try again in a moment.")).toBeVisible();
  await view.user.click(panel().getByRole("button", { name: "Check again" }));
  await vi.waitFor(() => expect(invoke.mock.calls.filter(([command]) => command === "recheck_setup")).toHaveLength(2));
});

it("has no Check again button before the first results", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: vi.fn() });
  const { user } = await settings();
  await user.click(screen.getByRole("tab", { name: "Setup check" }));
  expect(panel().queryByRole("button", { name: "Check again" })).toBeNull();
});
