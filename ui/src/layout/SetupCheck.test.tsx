// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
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

async function settings(frame: object) {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(new URL(url).pathname, socket);
    return socket as unknown as WebSocket;
  };
  render(<ManagedApp token="fixture" open={open} />);
  const manager = sockets.get("/manage")!;
  act(() => manager.frame(frame));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  return { user, manager, taskSocket: sockets.get(`/task/${task}/ws`) };
}

async function setup(frame = withChecks) {
  const view = await settings(frame);
  await view.user.click(screen.getByRole("tab", { name: "Setup check" }));
  return view;
}

it("shows four tabs on a managed web host without the key, even while disconnected", async () => {
  const { manager } = await settings(snapshot);
  expect(within(screen.getByRole("tablist", { name: "Settings" })).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["AI services", "Safety", "Language & display", "About"]);
  act(() => manager.close());
  expect(within(screen.getByRole("tablist", { name: "Settings" })).getAllByRole("tab")).toHaveLength(4);
});

it("shows a native waiting row until the second snapshot, without calling IPC", async () => {
  const invoke = vi.fn();
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  try {
    const { manager, user } = await settings(snapshot);
    await user.click(screen.getByRole("tab", { name: "Setup check" }));
    expect(panel().getByRole("status")).toHaveTextContent("Checking…");
    expect(panel().getAllByRole("listitem")).toHaveLength(1);
    act(() => manager.frame(withChecks));
    expect(panel().getAllByRole("listitem")).toHaveLength(5);
    expect(invoke).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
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

it("keeps launch facts on socket close and updates the live connection row", async () => {
  const { manager } = await setup();
  const before = panel().getAllByRole("listitem").slice(0, 4).map((row) => row.textContent);
  act(() => manager.close());
  expect(await panel().findByText("chela app lost its connection.")).toBeVisible();
  expect(panel().getByRole("status")).toHaveTextContent("❌Problem: Connection");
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
  expect(row).toHaveTextContent("⚠️Warning:");
  expect(row).toHaveTextContent("Your last task needed a sign-in.");
  await user.click(button);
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
