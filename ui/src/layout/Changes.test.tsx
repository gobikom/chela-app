import { useMemo } from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import { AppShell, useChangesRegistry } from "./AppShell";
import { Changes } from "./Changes";
import type { ChangesGroup } from "./changes-data";

const none = { files: [] as string[], more: 0, outside: 0, unshown: 0, unlisted: false };
type Over = Partial<Omit<ChangesGroup, "changes">> & { changes?: Partial<typeof none> | null };
const g = (id: string, number: number, over: Over = {}): ChangesGroup => {
  const { changes, ...rest } = over;
  return { id, number, folder: "shop", state: "done", readOnly: false, changes: changes === null ? null : { ...none, ...changes }, ...rest };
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

const TWO = [
  g("a", 1, { folder: "shop", changes: { files: ["menu.txt", "docs/price list.txt", "docs/notes/a.md"], more: 2 } }),
  g("b", 2, { folder: "blog", state: "run", changes: { files: ["post.md"] } }),
];

it("shows the page title, intro, the Files/Folders control and no invented kinds", async () => {
  await open(TWO);
  expect(screen.getByRole("heading", { level: 1, name: "Changes" })).toBeVisible();
  expect(screen.getByText("Files chela saved or edited with its file tools.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Files" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Folders" })).toHaveAttribute("aria-pressed", "false");
  const main = screen.getByRole("main");
  for (const word of [/created/i, /moved/i, /deleted/i, /\+\d/, /lines?\b/i]) expect(main).not.toHaveTextContent(word);
});

it("counts: the screen total, each group header and the rail badge are the same sum (files + more)", async () => {
  await open(TWO);
  expect(screen.getByRole("status")).toHaveTextContent("6 files changed in your open tasks.");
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
  expect(screen.getByRole("status")).toHaveTextContent("6 files");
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

it("a name that could spoof another path is never drawn and is counted as unshown", async () => {
  await open([g("a", 1, { changes: { files: ["ok.txt", "bad‮gpj.exe"], unshown: 1 } })]);
  expect(screen.getByText("ok.txt")).toBeInTheDocument();
  expect(screen.getByRole("main")).not.toHaveTextContent("gpj");
  expect(screen.getByText("2 file names can't be shown safely")).toBeInTheDocument();
});

it("Undo all is disabled but focusable, with its reason described; Preview says it needs a chela update", async () => {
  const { user } = await open(TWO);
  const undo = screen.getAllByRole("button", { name: "Undo all from this task" });
  expect(undo).toHaveLength(2);
  for (const button of undo) {
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription("Undo needs a chela update");
    await user.click(button);
  }
  const preview = within(screen.getByRole("complementary", { name: "Preview" }));
  expect(preview.getByText("Preview needs a chela update")).toBeInTheDocument();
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
  expect(screen.getByRole("status")).toHaveTextContent("No files changed yet.");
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
  expect(screen.getByRole("status")).toHaveTextContent("มีไฟล์ที่เปลี่ยนในงานที่เปิดอยู่ 6 ไฟล์");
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
  expect(screen.getByRole("status")).not.toHaveTextContent("No files changed yet");
  expect(screen.getByRole("status")).toHaveTextContent("0 files changed in your open tasks.");
  expect(screen.getByText("2 changes outside the work folder (not shown)")).toBeInTheDocument();
  expect(screen.queryByText("chela hasn't changed any files in this task yet.")).toBeNull();
});

it("nothing known at all still says 'No files changed yet'", async () => {
  await open([g("a", 1)]);
  expect(screen.getByRole("status")).toHaveTextContent("No files changed yet.");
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

it("single inner spaces are kept; double, edge-space and all-space names are counted as unshown, never drawn", async () => {
  await open([g("a", 1, { changes: { files: ["a  b", "a b", "   ", " lead", "trail ", "d /x", "\u3000", "c d"] } })]);
  const names = screen.getAllByRole("listitem").map((li) => li.querySelector("bdi")!);
  expect(names.map((n) => n.textContent)).toEqual(["a b", "c d"]);
  for (const n of names) expect(n.className).toContain("whitespace-pre");
  expect(screen.getByText("6 file names can't be shown safely")).toBeInTheDocument();
  expect(screen.getByRole("main")).not.toHaveTextContent("␣");
});

it.each([["U+034F", "a\u034Fb.txt"], ["U+FE0E", "a\uFE0Eb.txt"], ["U+200B", "a\u200Bb.txt"], ["U+2060", "a\u2060b.txt"], ["U+E0100", "a\u{E0100}b.txt"],
  ["U+2028", "a\u2028b.txt"], ["U+2029", "a\u2029b.txt"], ["U+00A0", "a\u00A0b.txt"], ["U+3000", "a\u3000b.txt"], ["U+E000 (private use)", "a\uE000b.txt"], ["a tab", "a\tb.txt"],
  ["U+2800 (braille blank)", "a\u2800b.txt"], ["U+3164 (Hangul filler)", "a\u3164b.txt"], ["U+115F", "a\u115Fb.txt"], ["U+1160", "a\u1160b.txt"],
  ["U+FFA0", "a\uFFA0b.txt"], ["U+180E", "a\u180Eb.txt"], ["U+2062", "a\u2062b.txt"], ["U+2063", "a\u2063b.txt"], ["U+2064", "a\u2064b.txt"]])("a name with %s is never drawn and is counted as unshown", async (_n, name) => {
  await open([g("a", 1, { changes: { files: ["ab.txt", name] } })]);
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByText("ab.txt")).toBeInTheDocument();
  expect(screen.getByText("1 file name can't be shown safely")).toBeInTheDocument();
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
