import type { ReactNode } from "react";
import { act, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { TaskOwner } from "../bridge/owner";
import { createTaskStore } from "../bridge/store";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { parseEvent } from "../protocol";
import { Instructions } from "./Instructions";
import { SHOW_SKILL_NAMES, Skills } from "./Skills";

const useStore = createTaskStore();
const wrapper = ({ children }: { children: ReactNode }) => <TaskOwner store={useStore}>{children}</TaskOwner>;

const SKILLS = {
  items: [
    { name: "review:quick", source: "project_commands" },
    { name: "format", source: "project_skills" },
    { name: "x", source: "other" },
  ],
  hidden: 2,
};
const LAYERS = [
  { kind: "claude", loaded: true, file_count: 1 },
  { kind: "codex", loaded: false, file_count: 0, deduplicated: true },
  { kind: "folder", loaded: true, file_count: 2 },
];
const taskInfo = (extra: object = {}) => {
  const event = parseEvent(JSON.stringify({
    type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
    skills: 3, connectors: 2, ...extra,
  }));
  act(() => { if (event) useStore.getState().apply(event); });
};

beforeEach(async () => {
  useStore.setState(useStore.getInitialState(), true);
  await i18n.changeLanguage("en");
});

it("ships with skill names on (owner sign-off); connector names come from chela mcp list in the desktop only", () => {
  expect(SHOW_SKILL_NAMES).toBe(true);
});

describe("Skills names", () => {
  it("gate off: no name or source reaches the DOM even when chela sent them", () => {
    taskInfo({ skill_list: SKILLS });
    const { container } = render(<Skills showNames={false} />, { wrapper });
    for (const text of ["review:quick", "format", en["skills.source_project_commands"], en["skills.names_title"]]) {
      expect(container.textContent).not.toContain(text);
    }
    expect(container.querySelector("bdi")).toBeNull();
    expect(screen.getByText(en["skills.names_hidden"])).toBeInTheDocument();
  });
  it("defaults to the shipped constant", () => {
    taskInfo({ skill_list: SKILLS });
    const { container } = render(<Skills />, { wrapper });
    expect(container.querySelector("bdi") !== null).toBe(SHOW_SKILL_NAMES);
  });
  it("gate on: grouped by source, names in bdi dir=ltr, a count per group, Other starts collapsed, and the not-shown count", () => {
    taskInfo({ skill_list: SKILLS });
    const { container } = render(<Skills showNames />, { wrapper });
    // Project skills first, then project commands; "Other source" is collapsed, so its name is not in the DOM yet.
    const names = [...container.querySelectorAll("bdi")];
    expect(names.map((n) => n.textContent)).toEqual(["format", "review:quick"]);
    for (const n of names) expect(n).toHaveAttribute("dir", "ltr");
    const group = (label: string) => screen.getByRole("button", { name: new RegExp(`^${label}`) });
    expect(group(en["skills.group_project_skills"])).toHaveAttribute("aria-expanded", "true");
    expect(group(en["skills.group_project_commands"])).toHaveAttribute("aria-expanded", "true");
    expect(group(en["skills.group_other"])).toHaveAttribute("aria-expanded", "false");
    expect(within(group(en["skills.group_other"])).getByText("1")).toBeInTheDocument();
    const hidden = screen.getByText(en["skills.hidden_other"].replace("{{count}}", "2"));
    expect(hidden).toBeInTheDocument();
    expect(hidden).toHaveTextContent("rename their files or folders");
    expect(screen.queryByText(en["skills.names_hidden"])).toBeNull();
  });
  it("gate on, an older chela: no names and an honest line, still the count", () => {
    taskInfo();
    const { container } = render(<Skills showNames />, { wrapper });
    expect(container.querySelector("bdi")).toBeNull();
    expect(screen.getByText(en["skills.names_unavailable"])).toBeInTheDocument();
    expect(screen.getByText("chela found 3 skills in this task's folder.")).toBeInTheDocument();
  });
});

describe("Instructions loaded layers", () => {
  it("shows fixed labels, loaded state and file counts, and no path", () => {
    taskInfo({ instructions: [...LAYERS, { kind: "folder", loaded: false, file_count: 9, path: "/secret/CLAUDE.md" }] });
    const { container } = render(<Instructions />, { wrapper });
    const section = screen.getByText(en["instructions.loaded_title"]).nextElementSibling as HTMLElement;
    expect(within(section).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "Claude instructions (CLAUDE.md)Loaded · Files: 1",
      "Codex instructions (AGENTS.md)Not loaded · Same content as another layer",
      "This folder's instructions" + "Loaded · Files: 2",
    ]);
    expect(container.textContent).not.toContain("secret");
    // The existing guidance is still there.
    expect(screen.getByText("~/.claude/CLAUDE.md")).toBeInTheDocument();
  });
  it("an older chela: today's screen, no loaded list", () => {
    taskInfo();
    render(<Instructions />, { wrapper });
    expect(screen.queryByText(en["instructions.loaded_title"])).toBeNull();
    expect(screen.getByText(en["instructions.global"])).toBeInTheDocument();
  });
  it("reads in Thai without a path", async () => {
    await i18n.changeLanguage("th");
    taskInfo({ instructions: LAYERS });
    render(<Instructions />, { wrapper });
    expect(screen.getByText("คำสั่งของโฟลเดอร์นี้")).toBeInTheDocument();
  });
});
