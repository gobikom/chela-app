// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { App } from "../App";
import { ManagedApp } from "../ManagedApp";
import en from "../i18n/en.json";
import th from "../i18n/th.json";

class FixtureSocket {
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: ((event?: { code: number }) => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  sent: string[] = [];
  send(value: string) { this.sent.push(value); }
  close() { this.onclose?.(); }
  frame(value: object) { this.onmessage?.({ data: JSON.stringify(value) }); }
}

const first = "0000000000000001";
const second = "0000000000000002";
const initial = { task: first, request: null, phase: "ready" };
const other = { task: second, request: "001122aabbccddee", phase: "ready" };

function managed() {
  const sockets = new Map<string, FixtureSocket>();
  const open = (url: string) => {
    const socket = new FixtureSocket();
    sockets.set(url, socket);
    return socket as unknown as WebSocket;
  };
  return {
    open,
    management: () => sockets.get("ws://127.0.0.1:44125/manage")!,
    task: (id: string) => sockets.get(`ws://127.0.0.1:44125/task/${id}/ws`)!,
  };
}

const snapshot = (extra: object = {}) => ({ type: "snapshot", tasks: [initial], ...extra });
// Every task draws its own bar in its own panel; the one on screen is the one not inside a hidden panel.
const bar = () => [...document.querySelectorAll("[data-folder-bar]")].find((el) => !el.closest("[hidden]")) ?? null;
const user = () => userEvent.setup();

beforeEach(async () => {
  await i18n.changeLanguage("en");
});
afterEach(() => { delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__; });

it("returns focus to the folder chip when a blank outside press dismisses its dialog", async () => {
  const { open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame(snapshot({ tasks: [], recent_folders: ["~/shop"], sandbox_choice: true })));
  const u = user();
  const chip = screen.getByRole("button", { name: /^Folder for this task:/ });
  await u.click(chip);
  expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
  await u.click(screen.getByRole("heading", { name: en["home.title"] }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  await waitFor(() => expect(chip).toHaveFocus());
});

it("shows the selected task's folder and level in the top bar, even on Settings, and nothing before task_info", async () => {
  const { open, management, task } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame(snapshot({ tasks: [initial, other] })));
  act(() => { task(first).onopen?.(); task(second).onopen?.(); });
  expect(bar()).toBeNull();
  act(() => task(first).frame({ type: "task_info", folder: "~/Downloads", sandbox: "workspace-write" }));
  expect(bar()).toHaveTextContent("Folder: ~/Downloads · Edits in folder");
  expect(bar()).toHaveAttribute("title", "~/Downloads");
  expect(bar()).not.toHaveAttribute("role");
  act(() => task(second).frame({ type: "task_info", folder: "~/Documents/shop", sandbox: "read-only" }));
  expect(bar()).toHaveTextContent("Folder: ~/Downloads · Edits in folder");
  const u = user();
  await u.click(screen.getByRole("tab", { name: /^Task 2/ }));
  expect(bar()).toHaveTextContent("Folder: ~/Documents/shop · Read only");
  // The bar is part of the task view: behind Settings it is hidden with the rest of the task.
  await u.click(screen.getByRole("button", { name: "Settings" }));
  expect(bar()).toBeNull();
});

it("shows the folder only when no preset was passed, and Full access in words with the warn colour", () => {
  const { open, management, task } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame(snapshot()));
  act(() => task(first).onopen?.());
  act(() => task(first).frame({ type: "task_info", folder: "/srv/work", sandbox: null }));
  expect(bar()).toHaveTextContent(/^Folder: \/srv\/work$/);
  act(() => task(first).frame({ type: "task_info", folder: "/srv/work", sandbox: "danger-full-access" }));
  expect(bar()).toHaveTextContent("Folder: /srv/work · Full access");
  expect(within(bar() as HTMLElement).getByText("· Full access")).toHaveClass("text-warn");
});

it("the single-task page shows the folder bar and a read-only Safety line", async () => {
  const sockets: FixtureSocket[] = [];
  const open = () => { const s = new FixtureSocket(); sockets.push(s); return s as unknown as WebSocket; };
  render(<App token="tok" open={open} />);
  expect(bar()).toBeNull();
  act(() => sockets[0]!.onopen?.());
  act(() => sockets[0]!.frame({ type: "task_info", folder: "/private/var/x", sandbox: "workspace-write" }));
  expect(bar()).toHaveTextContent("Folder: /private/var/x · Edits in folder");
  const u = user();
  await u.click(screen.getByRole("button", { name: "Settings" }));
  await u.click(screen.getByRole("tab", { name: "Safety" }));
  expect(screen.queryAllByRole("radio").filter((r) => (r as HTMLInputElement).name === "safety")).toHaveLength(0);
  expect(screen.getByText("Safety: Edits in folder")).toBeVisible();
  expect(screen.getByText("Set when this task started.")).toBeVisible();
});

it("Settings Safety: two radio cards, Recommended preselected, described, hint, no Full access", async () => {
  const { open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame(snapshot({ sandbox_choice: true, recent_folders: ["~/Downloads"] })));
  const u = user();
  await u.click(screen.getByRole("button", { name: "Settings" }));
  await u.click(screen.getByRole("tab", { name: "Safety" }));
  expect(screen.getAllByRole("heading").map((h) => h.textContent)).toEqual(["Settings"]);
  const group = screen.getByRole("radiogroup", { name: "Safety" });
  const radios = within(group).getAllByRole("radio");
  expect(radios).toHaveLength(2);
  const recommended = within(group).getByRole("radio", { name: "Edit inside the work folder Recommended" });
  expect(recommended).toBeChecked();
  expect(recommended).toHaveAccessibleDescription("Can change files only in the folder you chose. Commands have no internet access.");
  expect(within(group).getByRole("radio", { name: "Read only" })).toHaveAccessibleDescription(
    "Can read files in the work folder, but can't create, edit, move or delete them. Commands have no internet access.");
  expect(screen.getByText("Applies to new tasks. To change an open chat, use its Safety button.")).toHaveClass("text-muted");
  expect(document.body).not.toHaveTextContent("Full access");
  await u.click(within(group).getByRole("radio", { name: "Read only" }));
  expect(within(group).getByRole("radio", { name: "Read only" })).toBeChecked();
});

const boundary = () => document.querySelector("[data-safety-boundary]") as HTMLElement;

it("Settings Safety: the info box follows the selected level, never mentions Full access (#406)", async () => {
  const { open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame(snapshot({ sandbox_choice: true })));
  const u = user();
  await u.click(screen.getByRole("button", { name: "Settings" }));
  await u.click(screen.getByRole("tab", { name: "Safety" }));
  const group = screen.getByRole("radiogroup", { name: "Safety" });
  expect(boundary()).toHaveTextContent(en["settings.never_outside"]);
  await u.click(within(group).getByRole("radio", { name: "Read only" }));
  expect(boundary()).toHaveTextContent(en["settings.never_outside_read_only"]);
  expect(boundary()).not.toHaveTextContent(en["settings.never_outside"]);
  expect(boundary()).toHaveTextContent(/read files/);
  expect(boundary()).not.toHaveTextContent(/full access/i);
  await u.click(within(group).getByRole("radio", { name: "Edit inside the work folder Recommended" }));
  expect(boundary()).toHaveTextContent(en["settings.never_outside"]);
  expect(boundary()).not.toHaveTextContent(/full access/i);
});

it("Settings Safety (Thai): the info box follows the selected level (#406)", async () => {
  const { open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame(snapshot({ sandbox_choice: true })));
  await act(async () => { await i18n.changeLanguage("th"); });
  const u = user();
  await u.click(screen.getByRole("button", { name: th["settings.title"] }));
  await u.click(screen.getByRole("tab", { name: th["settings.tab.safety"] }));
  expect(boundary()).toHaveTextContent(th["settings.never_outside"]);
  await u.click(screen.getByRole("radio", { name: th["safety.read_only"] }));
  expect(boundary()).toHaveTextContent(th["settings.never_outside_read_only"]);
  expect(boundary()).not.toHaveTextContent(th["settings.never_outside"]);
});

it("the single-task page shows the read-only boundary for a read-only task, and none for Full access (#406)", async () => {
  const sockets: FixtureSocket[] = [];
  const open = () => { const s = new FixtureSocket(); sockets.push(s); return s as unknown as WebSocket; };
  render(<App token="tok" open={open} />);
  act(() => sockets[0]!.onopen?.());
  act(() => sockets[0]!.frame({ type: "task_info", folder: "/srv/work", sandbox: "read-only", confined: true }));
  const u = user();
  await u.click(screen.getByRole("button", { name: "Settings" }));
  await u.click(screen.getByRole("tab", { name: "Safety" }));
  expect(boundary()).toHaveTextContent(en["settings.never_outside_read_only"]);
  act(() => sockets[0]!.frame({ type: "task_info", folder: "/srv/work", sandbox: "danger-full-access", confined: true }));
  expect(boundary()).toBeNull();
});

it("Settings Safety says it is unavailable, with no radios, when the host has no choice", async () => {
  const { open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame(snapshot({ sandbox_choice: false })));
  const u = user();
  await u.click(screen.getByRole("button", { name: "Settings" }));
  await u.click(screen.getByRole("tab", { name: "Safety" }));
  expect(screen.getByText("Safety levels can't be chosen on this computer yet.")).toBeVisible();
  expect(screen.queryByRole("radiogroup", { name: "Safety" })).toBeNull();
});

it("keeps the two catalogues in step for the keys this feature uses", () => {
  const wanted = (catalogue: Record<string, string>) => Object.keys(catalogue).filter((key) => /^(safety|folder|newtask)\./.test(key) || key.startsWith("settings.safety")).sort();
  expect(wanted(th)).toEqual(wanted(en));
  expect(Object.keys(en).filter((key) => /^safety\.(full_access|confirm_)|^newtask\.home_hint$/.test(key))).toEqual([]);
});

function folderBar(folder: string) {
  const { open, management, task } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame(snapshot()));
  act(() => task(first).onopen?.());
  act(() => task(first).frame({ type: "task_info", folder, sandbox: "workspace-write" }));
}

it("folder bar wraps the path in an LTR bdi and does not draw a spoofable path", () => {
  folderBar("~/Downloads");
  expect(bar()?.querySelector("bdi")).toHaveAttribute("dir", "ltr");
  expect(bar()?.querySelector("bdi")).toHaveTextContent("~/Downloads");
  document.body.innerHTML = "";
  folderBar("~/evil\u202Efdp.exe");
  expect(bar()).not.toHaveTextContent("evil");
  expect(bar()?.querySelector("bdi")).toBeNull();
  expect(bar()).not.toHaveAttribute("title");
  expect(bar()).toHaveTextContent("Edits in folder");
  // A fixed label stands in for the name, so the bar never silently drops the folder.
  expect(bar()).toHaveTextContent(en["ctx.folder_unshown"]);
  expect(bar()).toHaveAttribute("data-unshown", "true");
});

it("folder bar at narrow widths hides the label visually and shows the basename; the title keeps the full path", () => {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: true, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  try {
    folderBar("~/Documents/shop");
    expect(screen.getByText("Folder:")).toHaveClass("sr-only");
    expect(bar()?.querySelector("bdi")).toHaveTextContent(/^shop$/);
    expect(bar()?.querySelector("bdi")?.parentElement).toHaveClass("truncate");
    expect(bar()).toHaveAttribute("title", "~/Documents/shop");
  } finally {
    window.matchMedia = original;
  }
});

it("lets the folder bar and its Safety label wrap at 720px or narrower, so main has no sideways scroll (F8)", () => {
  const { open, management, task } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame(snapshot()));
  act(() => task(first).onopen?.());
  act(() => task(first).frame({ type: "task_info", folder: "~/Downloads", sandbox: "workspace-write" }));
  const classes = bar()!.className;
  expect(classes).toContain("max-[720px]:flex-wrap");
  expect(classes).toContain("max-[720px]:whitespace-normal");
  expect(classes).toContain("max-[720px]:max-w-full");
  expect(within(bar() as HTMLElement).getByText("Edits in folder", { exact: false }).className).toContain("max-[720px]:shrink");
});
