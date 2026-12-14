import { useMemo } from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTaskStore } from "../bridge/store";
import i18n from "../i18n";
import { AppShell, useChangesRegistry } from "./AppShell";
import { Changes } from "./Changes";
import type { ChangesGroup } from "./changes-data";

const none = { files: [] as string[], more: 0, outside: 0, unshown: 0, unlisted: false };
type Over = Partial<Omit<ChangesGroup, "changes">> & { changes?: Partial<typeof none> | null };
const g = (id: string, number: number, over: Over = {}): ChangesGroup => {
  const { changes, ...rest } = over;
  return { id, number, folder: "shop", state: "done", readOnly: false, preview: null, openPreview: () => {}, changes: changes === null ? null : { ...none, ...changes }, ...rest };
};

function Registry({ groups }: { groups: ChangesGroup[] }) {
  useChangesRegistry(useMemo(() => groups, [groups]));
  return null;
}
const tree = (groups: ChangesGroup[], showPaths = true) => <AppShell><Registry groups={groups} /><Changes showPaths={showPaths} /></AppShell>;
async function open(groups: ChangesGroup[], showPaths = true) {
  const view = render(tree(groups, showPaths));
  return { view, user: userEvent.setup() };
}

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(async () => { await i18n.changeLanguage("en"); });

const totalStatus = () => screen.getAllByRole("status").find((node) => !screen.getByRole("complementary", { name: i18n.t("changes.preview_label") }).contains(node));

const TWO = [
  g("a", 1, { folder: "shop", changes: { files: ["menu.txt", "docs/price list.txt", "docs/notes/a.md"], more: 2 } }),
  g("b", 2, { folder: "blog", state: "run", changes: { files: ["post.md"] } }),
];

it("shows the page title, intro, the Files/Folders control and no invented kinds", async () => {
  await open(TWO);
  expect(screen.getByRole("heading", { level: 1, name: "Changes" })).toBeVisible();
  expect(screen.getByText("Files that changed in this folder while chela worked.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Files" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Folders" })).toHaveAttribute("aria-pressed", "false");
  const main = screen.getByRole("main");
  for (const word of [/created/i, /moved/i, /deleted/i, /\+\d/, /lines?\b/i]) expect(main).not.toHaveTextContent(word);
});

it("counts: the screen total, each group header and the rail badge are the same sum (files + more)", async () => {
  await open(TWO);
  expect(totalStatus()).toHaveTextContent("6 files changed in your open tasks.");
  expect(screen.getByRole("button", { name: "Changes, 6 files" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { level: 2, name: /^Task 1 · shop/ }).parentElement).toHaveTextContent("5 files");
  expect(screen.getByRole("heading", { level: 2, name: /^Task 2 · blog/ }).parentElement).toHaveTextContent("1 file");
});

it("group header: status icon and words, 'Task N · folder', count", async () => {
  await open(TWO);
  const header = screen.getByRole("heading", { level: 2, name: /^Task 2 · blog/ });
  expect(header).toHaveAccessibleName("Task 2 · blog, Working");
  expect(header.parentElement?.querySelector("[data-state=run]")).not.toBeNull();
});

it("lists names in <bdi dir=ltr> with their relative folder and 'Changed', and the 'and N more' line", async () => {
  await open(TWO);
  expect(screen.getAllByRole("listitem")).toHaveLength(4);
  const row = within(screen.getByText("price list.txt").closest("li")!);
  expect(row.getByText("price list.txt").closest("bdi")).toHaveAttribute("dir", "ltr");
  expect(row.getByText("docs").closest("bdi")).toHaveAttribute("dir", "ltr");
  expect(row.getByText("Changed")).toBeInTheDocument();
  expect(screen.getByText("menu.txt").closest("li")).toHaveTextContent("Top of the work folder");
  expect(screen.getByText("…and 2 more")).toBeInTheDocument();
});

it("task filter: All tasks plus each open task; picking one shows only its group, and a closed pick falls back", async () => {
  const { view, user } = await open(TWO);
  const select = screen.getByRole("combobox", { name: "Task" });
  expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual(["All tasks", "Task 1 · shop", "Task 2 · blog"]);
  await user.selectOptions(select, "b");
  expect(screen.queryByRole("heading", { level: 2, name: /Task 1/ })).toBeNull();
  expect(screen.getByRole("heading", { level: 2, name: /Task 2/ })).toBeVisible();
  expect(screen.getByText("post.md")).toBeInTheDocument();
  // The totals stay the sum over all open tasks.
  expect(totalStatus()).toHaveTextContent("6 files");
  view.rerender(tree([TWO[0]!]));
  expect(screen.getByRole("combobox", { name: "Task" })).toHaveValue("all");
  expect(screen.getByRole("heading", { level: 2, name: /Task 1/ })).toBeVisible();
});

it("Folders view groups the listed names by parent folder text", async () => {
  const { user } = await open(TWO);
  await user.click(screen.getByRole("button", { name: "Folders" }));
  expect(screen.getByRole("button", { name: "Folders" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByText("price list.txt")).toBeNull();
  const cards = within(screen.getByRole("list", { name: /Task 1/ })).getAllByRole("listitem");
  expect(cards.map((c) => c.textContent)).toEqual(["Top of the work folder1 file", "docs1 file", "docs/notes1 file"]);
  expect(cards[1]!.querySelector("bdi")).toHaveAttribute("dir", "ltr");
  await user.click(screen.getByRole("button", { name: "Files" }));
  expect(screen.getByText("price list.txt")).toBeInTheDocument();
});

it("SHOW_PATHS off: no name or folder reaches the DOM, only counts and fixed lines", async () => {
  await open([g("a", 1, { changes: { files: ["secret/SYNTHETIC_name.txt"], more: 4, unlisted: true, outside: 1 } })], false);
  const main = screen.getByRole("main");
  expect(main).not.toHaveTextContent("SYNTHETIC_name");
  expect(main).not.toHaveTextContent("secret");
  expect(main.querySelector("bdi")).toBeNull();
  expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  expect(screen.getByRole("heading", { level: 2, name: /^Task 1/ }).parentElement).toHaveTextContent("5 files");
  expect(screen.queryByText(/and 4 more/)).toBeNull();
  expect(screen.getByText(/ran commands or other tools/)).toBeInTheDocument();
  expect(screen.getByText("1 change outside the work folder (not shown)")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Folders" }));
  expect(main).not.toHaveTextContent("secret");
});

it("a Read only task says so and lists nothing", async () => {
  await open([g("a", 1, { readOnly: true, changes: { files: ["x.txt"], unlisted: true } })]);
  expect(screen.getByText("This task is Read only, so chela can't change files.")).toBeInTheDocument();
  expect(screen.queryByText("x.txt")).toBeNull();
  expect(screen.queryByText(/ran commands/)).toBeNull();
});

it("fixed lines: unlisted, outside, unshown, and 'nothing yet' only when nothing is known", async () => {
  await open([
    g("a", 1, { changes: { unlisted: true, outside: 2, unshown: 1 } }),
    g("b", 2, { folder: "blog" }),
    g("c", 3, { folder: null, changes: null }),
  ]);
  expect(screen.getByText(/ran commands or other tools/)).toBeInTheDocument();
  expect(screen.getByText("2 changes outside the work folder (not shown)")).toBeInTheDocument();
  expect(screen.getByText("1 file name can't be shown safely")).toBeInTheDocument();
  expect(screen.getAllByText("chela hasn't changed any files in this task yet.")).toHaveLength(1);
  expect(screen.getByRole("heading", { level: 2, name: /^Task 3,/ })).toBeVisible();
});

it("Undo all is disabled but focusable, with its reason described; Preview invites a pick", async () => {
  const { user } = await open(TWO);
  const undo = screen.getAllByRole("button", { name: "Undo all from this task" });
  expect(undo).toHaveLength(2);
  for (const button of undo) {
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription("Undo needs a chela update");
    await user.click(button);
  }
  const preview = within(screen.getByRole("complementary", { name: "Preview" }));
  expect(preview.getByText("Select a file to preview it.")).toBeInTheDocument();
  const main = screen.getByRole("main");
  for (const name of [/^undo$/i, /^redo/i, /quick look/i, /diff/i, /reveal/i]) expect(within(main).queryByRole("button", { name })).toBeNull();
  expect(main).not.toHaveTextContent(/can be undone|can't be undone/);
});

it("a task with no changed files has no Undo all; one with files does", async () => {
  await open([g("a", 1, { changes: { files: ["a.txt"] } }), g("b", 2, { folder: "blog" })]);
  expect(screen.getAllByRole("button", { name: "Undo all from this task" })).toHaveLength(1);
  expect(within(screen.getByRole("region", { name: /^Task 2/ })).queryByRole("button", { name: "Undo all from this task" })).toBeNull();
});

it("no open task: an honest empty line and a zero count", async () => {
  await open([]);
  expect(totalStatus()).toHaveTextContent("No files changed yet.");
  expect(screen.getByText("Open a task and the files chela changes will show up here.")).toBeInTheDocument();
});

it("the list is its own focusable scroll region", async () => {
  await open(TWO);
  expect(screen.getByRole("region", { name: "Changed files by task" })).toHaveAttribute("tabindex", "0");
});

it("Thai: every string is Thai, with paths still left to right", async () => {
  await act(async () => { await i18n.changeLanguage("th"); });
  render(tree(TWO));
  expect(screen.getByRole("heading", { level: 1, name: "การเปลี่ยนแปลง" })).toBeVisible();
  expect(totalStatus()).toHaveTextContent("มีไฟล์ที่เปลี่ยนในงานที่เปิดอยู่ 6 ไฟล์");
  expect(screen.getByRole("button", { name: "โฟลเดอร์" })).toBeInTheDocument();
  expect(screen.getByRole("combobox", { name: "งาน" })).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: "ย้อนกลับทั้งงานนี้" })[0]).toHaveAccessibleDescription("การย้อนกลับต้องรอ chela เวอร์ชันถัดไป");
  expect(screen.getByText("price list.txt").closest("bdi")).toHaveAttribute("dir", "ltr");
});

it("Changes alone (no shell) renders without a registry", () => {
  render(<Changes />);
  expect(screen.getByRole("heading", { level: 1, name: "Changes" })).toBeVisible();
});

it("defaults to showing names (SHOW_PATHS on, v6 plan Q2 = A)", () => {
  render(<AppShell><Registry groups={TWO} /><Changes /></AppShell>);
  expect(screen.getByText("menu.txt")).toBeInTheDocument();
});

it("a backslash is an ordinary filename character: it never splits or merges names (macOS)", async () => {
  // "a\\b.txt" (one file at the top) and "a/b.txt" (b.txt inside a) are different files: the old rule drew both as a / b.txt.
  const { user } = await open([g("a", 1, { changes: { files: ["a\\b.txt", "a/b.txt"] } })]);
  const rows = screen.getAllByRole("listitem");
  expect(rows[0]).toHaveTextContent("a\\b.txt");
  expect(rows[0]).toHaveTextContent("Top of the work folder");
  expect(rows[1]).toHaveTextContent("b.txt");
  expect(rows[1]).toHaveTextContent("a");
  expect(rows[1]).not.toHaveTextContent("Top of the work folder");
  await user.click(screen.getByRole("button", { name: "Folders" }));
  expect(within(screen.getByRole("list", { name: /Task 1/ })).getAllByRole("listitem").map((c) => c.textContent)).toEqual(["Top of the work folder1 file", "a1 file"]);
});

it("outside / unshown / unlisted changes alone never read as 'No files changed yet'", async () => {
  await open([g("a", 1, { changes: { outside: 2 } })]);
  expect(totalStatus()).not.toHaveTextContent("No files changed yet");
  expect(totalStatus()).toHaveTextContent("0 files changed in your open tasks.");
  expect(screen.getByText("2 changes outside the work folder (not shown)")).toBeInTheDocument();
  expect(screen.queryByText("chela hasn't changed any files in this task yet.")).toBeNull();
});

it("nothing known at all still says 'No files changed yet'", async () => {
  await open([g("a", 1)]);
  expect(totalStatus()).toHaveTextContent("No files changed yet.");
});

it("a long name is truncated with its full text in a title", async () => {
  const long = `${"x".repeat(200)}.md`;
  await open([g("a", 1, { changes: { files: [long] } })]);
  expect(screen.getByTitle(long)).toBeInTheDocument();
});

it("arrow keys, Home and End move between Files and Folders and switch the view", async () => {
  const { user } = await open(TWO);
  screen.getByRole("button", { name: "Files" }).focus();
  await user.keyboard("{ArrowRight}");
  expect(screen.getByRole("button", { name: "Folders" })).toHaveFocus();
  expect(screen.getByRole("button", { name: "Folders" })).toHaveAttribute("aria-pressed", "true");
  await user.keyboard("{ArrowRight}");
  expect(screen.getByRole("button", { name: "Files" })).toHaveFocus();
  await user.keyboard("{End}");
  expect(screen.getByRole("button", { name: "Folders" })).toHaveAttribute("aria-pressed", "true");
  await user.keyboard("{Home}");
  expect(screen.getByRole("button", { name: "Files" })).toHaveAttribute("aria-pressed", "true");
});

it("follows the bridge's verdict on `file\\ノート.txt`: the bridge's own platform decides, the UI never splits or re-judges it", async () => {
  // Unix bridge: one name with a backslash next to a look-alike letter, so it sends no name and counts it (unshown 1).
  // Windows bridge: a backslash separates, so it sends `file/ノート.txt`. The UI draws the first frame's empty list and the second's name as given.
  await open([g("a", 1, { changes: { files: [], unshown: 1 } }), g("b", 2, { changes: { files: ["file/ノート.txt"] } })]);
  expect(screen.getByText("1 file name can't be shown safely")).toBeInTheDocument();
  expect(screen.getAllByRole("listitem").map((li) => li.querySelector("bdi")!.textContent)).toEqual(["ノート.txt"]);
  expect(screen.getByRole("main")).not.toHaveTextContent("file\\");
});

it("draws every name the bridge sends, even one that would not pass a UI rule (the bridge is the only judge)", async () => {
  await open([g("a", 1, { changes: { files: ["a b", "x:y"] } })]);
  expect(screen.getAllByRole("listitem").map((li) => li.querySelector("bdi")!.textContent)).toEqual(["a b", "x:y"]);
  expect(screen.queryByText(/can't be shown safely/)).toBeNull();
});

it("Thai names with tone marks and emoji names still show", async () => {
  const thai = "รายงานประจำเดือน-ก๊อป.txt";
  await open([g("a", 1, { changes: { files: [thai, "party-🎉.md", "dir/ไฟล์ที่ 2.md"] } })]);
  const names = screen.getAllByRole("listitem").map((li) => li.querySelector("bdi")!.textContent);
  expect(names).toContain(thai);
  expect(names).toContain("party-🎉.md");
  expect(names).toContain("ไฟล์ที่ 2.md");
  expect(screen.queryByText(/can't be shown safely/)).toBeNull();
});

it("a long task folder is truncated in its header with the full title", async () => {
  const folder = "f".repeat(240);
  await open([g("a", 1, { folder, changes: { files: ["x.md"] } })]);
  const h2 = screen.getByRole("heading", { level: 2 });
  expect(h2).toHaveAttribute("title", `Task 1 · ${folder}`);
  expect(h2.className).toContain("truncate");
});

// ---- file preview (#214) ----
const previewTree = (groups: ChangesGroup[]) => tree(groups);
const pane = () => within(screen.getByRole("complementary", { name: i18n.t("changes.preview_label") }));

it("rows are buttons: focusable, Enter and Space ask for that file, and the picked row is marked", async () => {
  const openPreview = vi.fn();
  const { user } = await open([g("a", 1, { changes: { files: ["menu.txt", "docs/a.md"] }, openPreview })]);
  const row = screen.getByRole("button", { name: /^menu\.txt/ });
  row.focus();
  await user.keyboard("{Enter}");
  expect(openPreview).toHaveBeenLastCalledWith("menu.txt");
  expect(row).toHaveAttribute("aria-current", "true");
  const other = screen.getByRole("button", { name: /^a\.md/ });
  other.focus();
  await user.keyboard(" ");
  expect(openPreview).toHaveBeenLastCalledWith("docs/a.md");
  expect(other).toHaveAttribute("aria-current", "true");
  expect(row).not.toHaveAttribute("aria-current");
  expect(openPreview).toHaveBeenCalledTimes(2);
});

it("picking a file again asks again, except while its answer is still loading", async () => {
  const openPreview = vi.fn();
  const files = ["menu.txt"];
  const { view, user } = await open([g("a", 1, { changes: { files }, openPreview, preview: { path: "menu.txt", status: "loading" } })]);
  await user.click(screen.getByRole("button", { name: /^menu\.txt/ }));
  expect(openPreview).not.toHaveBeenCalled();
  view.rerender(previewTree([g("a", 1, { changes: { files }, openPreview, preview: { path: "menu.txt", status: "text", text: "hi" } })]));
  await user.click(screen.getByRole("button", { name: /^menu\.txt/ }));
  expect(openPreview).toHaveBeenCalledTimes(1);
});

it("the pane has an accessible label, invites a pick, then shows loading", async () => {
  const { view, user } = await open([g("a", 1, { changes: { files: ["menu.txt"] } })]);
  expect(screen.getByRole("complementary", { name: "Preview" })).toBeInTheDocument();
  const status = pane().getByRole("status");
  expect(status).toBeEmptyDOMElement();
  expect(pane().getByText("Select a file to preview it.")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: /^menu\.txt/ }));
  expect(pane().getByText("Loading the preview…")).toBe(status);
  view.unmount();
});

it("a socket that ends while a preview loads drops the pick: the pane invites a pick again, never stays loading (#304)", async () => {
  const store = createTaskStore();
  const list = () => store.getState().apply({ type: "changed_files", ...none, files: ["menu.txt"] });
  const groups = () => {
    const { changes, preview } = store.getState();
    return [g("a", 1, { changes, preview })];
  };
  store.getState().setConnection("open");
  list();
  store.getState().previewAsk("menu.txt");
  const { view, user } = await open(groups());
  await user.click(screen.getByRole("button", { name: /^menu\.txt/ }));
  expect(pane().getByText("Loading the preview…")).toBeVisible();

  store.getState().setConnection("closed");
  view.rerender(previewTree(groups()));
  expect(pane().getByText("Select a file to preview it.")).toBeVisible();
  expect(pane().queryByText("Loading the preview…")).toBeNull();
  expect(pane().getByRole("status")).toBeEmptyDOMElement();

  store.getState().setConnection("open");
  list();
  view.rerender(previewTree(groups()));
  expect(screen.getByRole("button", { name: /^menu\.txt/ })).toBeVisible();
  expect(pane().getByText("Select a file to preview it.")).toBeVisible();
  expect(pane().queryByText("Loading the preview…")).toBeNull();
});

it("Must 1: the text is a plain text node: no markup, no link, no image, no raw bidi character", async () => {
  const html = '<img src=x onerror="alert(1)"><a href="https://example.com">link</a> **bold** [m](http://e.com)';
  const text = html + "\n\u202Eoverride\u200B\u0007";
  const { user } = await open([g("a", 1, { changes: { files: ["menu.txt"] }, preview: { path: "menu.txt", status: "text", text } })]);
  await user.click(screen.getByRole("button", { name: /^menu\.txt/ }));
  const region = pane().getByRole("region");
  const pre = region.querySelector("pre")!;
  expect(pre.querySelector("img, a, b, strong, script")).toBeNull();
  expect([...pre.querySelectorAll("*")].every((el) => el.tagName === "SPAN")).toBe(true);
  expect(pre.textContent).toBe(html + "\n⟨U+202E⟩override⟨U+200B⟩⟨U+0007⟩");
  for (const raw of ["\u202E", "\u200B", "\u0007"]) expect(pre.textContent).not.toContain(raw);
  expect(screen.getByRole("complementary").querySelector("a, img, script")).toBeNull();
  expect(pre.className).toMatch(/whitespace-pre-wrap/);
  expect(pre.className).toMatch(/font-mono/);
  expect(pane().getByText("Showing the file as it is now.")).toBeInTheDocument();
});

it("an empty file says so, and a name that is not listed any more drops the pick", async () => {
  const { view, user } = await open([g("a", 1, { changes: { files: ["menu.txt"] }, preview: { path: "menu.txt", status: "text", text: "" } })]);
  await user.click(screen.getByRole("button", { name: /^menu\.txt/ }));
  expect(pane().getByText("This file is empty.")).toBeInTheDocument();
  view.rerender(previewTree([g("a", 1, { changes: { files: ["other.txt"] }, preview: { path: "menu.txt", status: "text", text: "kept?" } })]));
  expect(pane().getByText("Select a file to preview it.")).toBeInTheDocument();
  expect(screen.queryByText("kept?")).toBeNull();
  // The name coming back later does not bring the old pick back.
  view.rerender(previewTree([g("a", 1, { changes: { files: ["menu.txt"] }, preview: null })]));
  expect(pane().getByText("Select a file to preview it.")).toBeInTheDocument();
});

const REASONS = {
  too_large: ["This file is over 64 KB, too large to preview.", "ไฟล์นี้ใหญ่เกิน 64 KB จึงแสดงตัวอย่างไม่ได้"],
  binary: ["This file isn't text, so it can't be previewed.", "ไฟล์นี้ไม่ใช่ข้อความ จึงแสดงตัวอย่างไม่ได้"],
  secret: ["Hidden for safety. This file may contain passwords or keys.", "ซ่อนไว้เพื่อความปลอดภัย ไฟล์นี้อาจมีรหัสผ่านหรือคีย์"],
  not_found: ["This file has moved or was deleted.", "ไฟล์นี้ถูกย้ายหรือลบไปแล้ว"],
  not_listed: ["This file is no longer in the list.", "ไฟล์นี้ไม่อยู่ในรายการแล้ว"],
  busy: ["Still loading another preview. Try again in a moment.", "กำลังโหลดตัวอย่างอื่นอยู่ ลองใหม่อีกสักครู่"],
  unavailable: ["Couldn't load a preview of this file. Try again later.", "โหลดตัวอย่างไฟล์นี้ไม่ได้ ลองใหม่ภายหลัง"],
} as const;

for (const [code, [en, th]] of Object.entries(REASONS)) {
  it("reason " + code + ": the reviewed words in English and Thai, from a fixed key", async () => {
    const group = g("a", 1, { changes: { files: ["menu.txt"] }, preview: { path: "menu.txt", status: "refused", code: code as keyof typeof REASONS } });
    const { view, user } = await open([group]);
    await user.click(screen.getByRole("button", { name: /^menu\.txt/ }));
    expect(pane().getByRole("status")).toHaveTextContent(en);
    expect(pane().queryByRole("region")).toBeNull();
    await act(async () => { await i18n.changeLanguage("th"); });
    expect(pane().getByRole("status")).toHaveTextContent(th);
    view.unmount();
  });
}

it("the header note is the reviewed words in both languages", async () => {
  const { user } = await open([g("a", 1, { changes: { files: ["menu.txt"] }, preview: { path: "menu.txt", status: "text", text: "x" } })]);
  await user.click(screen.getByRole("button", { name: /^menu\.txt/ }));
  expect(pane().getByText("Showing the file as it is now.")).toBeInTheDocument();
  await act(async () => { await i18n.changeLanguage("th"); });
  expect(screen.getByText("แสดงไฟล์ตามที่เป็นอยู่ตอนนี้")).toBeInTheDocument();
});

it("a pick follows its own task: another task's preview is not shown for it", async () => {
  const { user } = await open([
    g("a", 1, { changes: { files: ["same.txt"] }, preview: { path: "same.txt", status: "text", text: "from A" } }),
    g("b", 2, { folder: "blog", changes: { files: ["same.txt"] }, preview: null }),
  ]);
  await user.click(screen.getAllByRole("button", { name: /^same\.txt/ })[1]!);
  expect(screen.queryByText("from A")).toBeNull();
  expect(pane().getByRole("status")).toHaveTextContent("Loading the preview…");
});
