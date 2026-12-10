// @vitest-environment-options {"url":"http://127.0.0.1:44125"}
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { plusButton } from "../test/header";
import { App } from "../App";
import { tabStops as tabStopsOf } from "./NewTaskDialog";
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
  expect(recommended).toHaveAccessibleDescription("Can change files only in the folder you chose. The rest of your computer stays protected.");
  expect(within(group).getByRole("radio", { name: "Read only" })).toHaveAccessibleDescription(
    "Can look at files in the work folder, but can't change, move or delete them.");
  expect(screen.getByText("Applies to new tasks. Tasks already open keep their setting.")).toHaveClass("text-muted");
  expect(document.body).not.toHaveTextContent("Full access");
  await u.click(within(group).getByRole("radio", { name: "Read only" }));
  expect(within(group).getByRole("radio", { name: "Read only" })).toBeChecked();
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

it("+ opens a labelled modal dialog on the first recent folder; Esc closes it and returns focus to +", async () => {
  const { open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame(snapshot({ sandbox_choice: true, recent_folders: ["~/Downloads", "~/Documents/shop"] })));
  const u = user();
  const plus = plusButton();
  expect(plus).toHaveAttribute("data-task-action", "new");
  await u.click(plus);
  const dialog = screen.getByRole("dialog", { name: "Start a new task" });
  expect(dialog).toHaveAttribute("aria-modal", "true");
  expect(within(dialog).getByRole("radio", { name: "~/Downloads" })).toBeChecked();
  expect(within(dialog).getByRole("radio", { name: "~/Downloads" })).toHaveFocus();
  expect(within(dialog).getByText("Safety: Edits in folder")).toBeVisible();
  await u.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(plus).toHaveFocus();
});

it("traps Tab inside the dialog", async () => {
  const { open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame(snapshot({ sandbox_choice: true })));
  const u = user();
  await u.click(plusButton());
  const dialog = screen.getByRole("dialog");
  const start = within(dialog).getByRole("button", { name: "Start task" });
  start.focus();
  await u.tab();
  expect(dialog).toContainElement(document.activeElement as HTMLElement);
  expect(document.activeElement).toBe(within(dialog).getByRole("textbox"));
  await u.tab({ shift: true });
  expect(document.activeElement).toBe(start);
});

it("starts the selected recent folder with the chosen Safety level, and closes once accepted", async () => {
  const { open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame(snapshot({ sandbox_choice: true, recent_folders: ["~/Downloads"] })));
  const u = user();
  await u.click(screen.getByRole("button", { name: "Settings" }));
  await u.click(screen.getByRole("tab", { name: "Safety" }));
  await u.click(screen.getByRole("radio", { name: "Read only" }));
  await u.click(plusButton());
  await u.click(screen.getByRole("button", { name: "Start task" }));
  const sent = JSON.parse(management().sent[0]!) as Record<string, string>;
  expect(sent).toMatchObject({ type: "create", folder: "~/Downloads", sandbox: "read-only" });
  expect(screen.getByRole("dialog")).toBeVisible();
  act(() => management().frame({ type: "result", operation: "create", id: sent.request, disposition: "accepted" }));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("omits sandbox when the host has no choice, and sends the typed path", async () => {
  const { open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame(snapshot({ sandbox_choice: false })));
  const u = user();
  await u.click(plusButton());
  expect(screen.queryByText(/^Safety:/)).toBeNull();
  await u.type(screen.getByRole("textbox", { name: "Or type a folder path" }), "  ~/Documents/proj ");
  await u.click(screen.getByRole("button", { name: "Start task" }));
  expect(JSON.parse(management().sent[0]!)).toMatchObject({ type: "create", folder: "~/Documents/proj" });
  expect(JSON.parse(management().sent[0]!)).not.toHaveProperty("sandbox");
});

it("an empty typed path shows the local error and sends nothing", async () => {
  const { open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame(snapshot()));
  const u = user();
  await u.click(plusButton());
  await u.click(screen.getByRole("button", { name: "Start task" }));
  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent("Type a folder path or pick one above.");
  const field = screen.getByRole("textbox", { name: "Or type a folder path" });
  expect(field).toHaveFocus();
  expect(field).toHaveAccessibleDescription("Type a folder path or pick one above.");
  expect(management().sent).toHaveLength(0);
});

it.each([
  ["folder_missing", "This folder doesn't exist. Check the path and try again."],
  ["folder_not_a_folder", "That's a file, not a folder. Choose a folder."],
  ["folder_not_allowed", "This location can't be used as a work folder. Choose another folder."],
  ["folder_unavailable", "chela app can't open this folder. On a Mac, check System Settings → Privacy & Security → Files and Folders."],
  ["folder_busy", "chela app is still checking another folder. Try again in a moment."],
])("%s shows its own inline error, keeps the dialog open and focuses the field", async (reason, message) => {
  const { open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame(snapshot({ sandbox_choice: true })));
  const u = user();
  await u.click(plusButton());
  await u.type(screen.getByRole("textbox", { name: "Or type a folder path" }), "/nope");
  await u.click(screen.getByRole("button", { name: "Start task" }));
  act(() => management().frame({ type: "rejected", reason }));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByRole("alert")).toHaveTextContent(message);
  expect(within(dialog).getByRole("textbox")).toHaveFocus();
  // The management status line does not repeat it.
  expect(screen.getByText("Task controls connected")).toBeVisible();
  expect(document.body).not.toHaveTextContent("The task action was invalid");
});

it("Change in Settings closes the dialog and shows Settings", async () => {
  const { open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame(snapshot({ sandbox_choice: true })));
  const u = user();
  await u.click(plusButton());
  await u.click(screen.getByRole("button", { name: "Change in Settings" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Settings");
  expect(screen.getByRole("tab", { name: "Safety" })).toHaveAttribute("aria-selected", "true");
});

it("renders Settings Safety, the dialog and a folder error in Thai", async () => {
  const { open, management } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame(snapshot({ sandbox_choice: true, recent_folders: ["~/Downloads"] })));
  await act(() => i18n.changeLanguage("th"));
  const u = user();
  await u.click(screen.getByRole("button", { name: "ตั้งค่า" }));
  await u.click(screen.getByRole("tab", { name: "ความปลอดภัย" }));
  expect(screen.getByRole("radiogroup", { name: "ความปลอดภัย" })).toBeVisible();
  expect(screen.getByText("แนะนำ")).toBeVisible();
  await u.click(plusButton());
  const dialog = screen.getByRole("dialog", { name: "เริ่มงานใหม่" });
  expect(within(dialog).getByText("ความปลอดภัย: แก้ในโฟลเดอร์")).toBeVisible();
  await u.click(within(dialog).getByRole("button", { name: "เริ่มงาน" }));
  const sent = JSON.parse(management().sent[0]!) as { request: string };
  expect(sent).toBeTruthy();
  act(() => management().frame({ type: "rejected", reason: "folder_not_allowed" }));
  expect(within(dialog).getByRole("alert")).toHaveTextContent("ใช้ตำแหน่งนี้เป็นโฟลเดอร์งานไม่ได้");
});

it("keeps the two catalogues in step for the keys this feature uses", () => {
  const wanted = (catalogue: Record<string, string>) => Object.keys(catalogue).filter((key) => /^(safety|folder|newtask)\./.test(key) || key.startsWith("settings.safety")).sort();
  expect(wanted(th)).toEqual(wanted(en));
  expect(Object.keys(en).filter((key) => /^safety\.(full_access|confirm_)|^newtask\.home_hint$/.test(key))).toEqual([]);
});

const recents = ["~/Downloads", "~/Documents/shop"];
async function openDialog(extra: object = {}) {
  const { open, management, task } = managed();
  render(<ManagedApp token="fixture" open={open} />);
  act(() => management().frame(snapshot({ sandbox_choice: true, recent_folders: recents, ...extra })));
  const u = user();
  await u.click(plusButton());
  return { u, management, task, dialog: screen.getByRole("dialog") };
}

it("Tab trap uses the real tab stops: with the second recent selected, Shift+Tab from it wraps to Start", async () => {
  const { u, dialog } = await openDialog();
  await u.keyboard("{ArrowDown}");
  const second = within(dialog).getByRole("radio", { name: "~/Documents/shop" });
  expect(second).toBeChecked();
  expect(second).toHaveFocus();
  await u.tab({ shift: true });
  expect(within(dialog).getByRole("button", { name: "Start task" })).toHaveFocus();
  await u.tab();
  expect(second).toHaveFocus();
});

it("makes the background inert while the dialog is open, and restores it after", async () => {
  const { u, dialog } = await openDialog();
  const plus = plusButton();
  expect(plus.closest("[inert]")).not.toBeNull();
  expect(dialog.closest("[inert]")).toBeNull();
  await u.keyboard("{Escape}");
  expect(document.querySelector("[inert]")).toBeNull();
  expect(plus).toHaveFocus();
});

it("ignores Esc, backdrop and Cancel while the create is in flight, then closes on accepted", async () => {
  const { u, management, dialog } = await openDialog();
  await u.click(within(dialog).getByRole("button", { name: "Start task" }));
  const cancel = within(dialog).getByRole("button", { name: "Cancel" });
  expect(cancel).toHaveAttribute("aria-disabled", "true");
  await u.keyboard("{Escape}");
  await u.click(cancel);
  fireEvent.mouseDown(dialog.parentElement as HTMLElement);
  expect(screen.getByRole("dialog")).toBeVisible();
  expect(dialog.contains(document.activeElement)).toBe(true);
  const sent = JSON.parse(management().sent[0]!) as { request: string };
  act(() => management().frame({ type: "result", operation: "create", id: sent.request, disposition: "accepted" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).not.toBe(document.body);
});

it("Cancel and backdrop close when idle; focus lands on + and never on the page when + is disabled", async () => {
  const { u, management, dialog } = await openDialog();
  // false = default prevented, so a real browser does not move focus to <body> after the dialog closes.
  expect(fireEvent.mouseDown(dialog.parentElement as HTMLElement)).toBe(false);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(plusButton()).toHaveFocus();
  await u.click(plusButton());
  // The control link drops while the dialog is open: "+" is disabled when Cancel closes it.
  act(() => management().onclose?.());
  expect(plusButton()).toBeDisabled();
  await u.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).not.toBe(document.body);
  expect(document.activeElement).toHaveAttribute("role", "tab");
});

it("an unconfirmed outcome shows its own message (EN and TH) and Start stays available", async () => {
  const { u, management, dialog } = await openDialog();
  await u.click(within(dialog).getByRole("button", { name: "Start task" }));
  act(() => management().onclose?.());
  expect(within(dialog).getByRole("alert")).toHaveTextContent(
    "chela app couldn't confirm that the new task started. Check the task list before you try again.");
  expect(within(dialog).getByRole("button", { name: "Start task" })).toBeEnabled();
  expect(en["folder.error.unconfirmed"]).toBe("chela app couldn't confirm that the new task started. Check the task list before you try again.");
  expect(th["folder.error.unconfirmed"]).toBe("chela app ยืนยันไม่ได้ว่าเริ่มงานใหม่แล้วหรือยัง ตรวจดูรายการงานก่อนลองอีกครั้ง");
});

it("after a bridge folder error with a recent selected, focus goes to the checked radio and the group points at the error", async () => {
  const { u, management, dialog } = await openDialog();
  await u.click(within(dialog).getByRole("button", { name: "Start task" }));
  act(() => management().frame({ type: "rejected", reason: "folder_missing" }));
  const radio = within(dialog).getByRole("radio", { name: "~/Downloads" });
  expect(radio).toHaveFocus();
  const group = within(dialog).getByRole("radiogroup");
  expect(group).toHaveAccessibleDescription("This folder doesn't exist. Check the path and try again.");
});

it("recent rows show the basename in bold over the muted full path; the radio keeps the full path as its name", async () => {
  const { dialog } = await openDialog();
  const radio = within(dialog).getByRole("radio", { name: "~/Documents/shop" });
  const row = radio.closest("label") as HTMLElement;
  expect(within(row).getByText("shop")).toHaveClass("font-semibold", "truncate");
  expect(within(row).getByText("~/Documents/shop")).toHaveClass("text-muted", "text-xs", "truncate");
  expect(row.querySelector("[title]")).toHaveAttribute("title", "~/Documents/shop");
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
  expect(screen.getByText("Edits in folder", { exact: false }).className).toContain("max-[720px]:shrink");
});

const stubIpc = (invoke: () => Promise<unknown>) => {
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke };
};

it("shows no picker button without desktop IPC", async () => {
  const { dialog } = await openDialog();
  expect(within(dialog).queryByRole("button", { name: "Choose a folder…" })).toBeNull();
});

it("the picker button fills the typed field, selects it, and sits in the focus trap", async () => {
  stubIpc(() => Promise.resolve("/Users/a/shop"));
  const { u, dialog } = await openDialog();
  const choose = within(dialog).getByRole("button", { name: "Choose a folder…" });
  const field = within(dialog).getByRole("textbox");
  expect(tabStopsOf(dialog)).toContain(choose);
  await u.click(choose);
  expect(field).toHaveValue("/Users/a/shop");
  expect(field).toHaveFocus();
  const typedRadio = within(dialog).getAllByRole("radio").filter((r) => (r as HTMLInputElement).checked);
  expect(typedRadio).toHaveLength(0);
});

it("a cancelled picker changes nothing", async () => {
  stubIpc(() => Promise.resolve(null));
  const { u, dialog } = await openDialog();
  const field = within(dialog).getByRole("textbox");
  await u.type(field, "~/x");
  await u.click(within(dialog).getByRole("button", { name: "Choose a folder…" }));
  expect(field).toHaveValue("~/x");
  expect(within(dialog).getByRole("radio", { name: recents[0]! })).not.toBeChecked();
});

it("the picker label is translated to Thai", async () => {
  stubIpc(() => Promise.resolve(null));
  const { dialog } = await openDialog();
  await act(async () => { await i18n.changeLanguage("th"); });
  expect(within(dialog).getByRole("button", { name: th["newtask.choose"] })).toBeVisible();
  expect(en["newtask.choose"]).toBe("Choose a folder…");
});

it("a failed picker shows the fixed error (not a cancel), with no path or system text, and keeps the field", async () => {
  stubIpc(() => Promise.reject(new Error("Command pick_folder not allowed by ACL /Users/secret")));
  const { u, dialog } = await openDialog();
  const field = within(dialog).getByRole("textbox");
  await u.type(field, "~/x");
  await u.click(within(dialog).getByRole("button", { name: "Choose a folder…" }));
  const alert = within(dialog).getByRole("alert");
  expect(alert).toHaveTextContent(en["newtask.picker_failed"]);
  expect(alert.textContent).not.toMatch(/ACL|\/Users/);
  expect(field).toHaveValue("~/x");
  expect(field).toHaveFocus();
  expect(field).toHaveAccessibleDescription(en["newtask.picker_failed"]);
  // Typing again clears it, like any field error.
  await u.type(field, "y");
  expect(within(dialog).queryByRole("alert")).toBeNull();
});

it("a picked folder goes out through the same create as a typed path", async () => {
  stubIpc(() => Promise.resolve("/Users/a/shop"));
  const { u, dialog, management } = await openDialog();
  await u.click(within(dialog).getByRole("button", { name: "Choose a folder…" }));
  await u.click(within(dialog).getByRole("button", { name: "Start task" }));
  const sent = JSON.parse(management().sent[0]!) as Record<string, string>;
  expect(sent).toMatchObject({ type: "create", folder: "/Users/a/shop" });
});

it("the picker button is disabled while a pick is open", async () => {
  let resolve: (value: unknown) => void = () => {};
  stubIpc(() => new Promise((r) => { resolve = r; }));
  const { u, dialog } = await openDialog();
  const choose = within(dialog).getByRole("button", { name: "Choose a folder…" });
  await u.click(choose);
  expect(choose).toBeDisabled();
  await act(async () => { resolve(null); });
  expect(choose).toBeEnabled();
});
