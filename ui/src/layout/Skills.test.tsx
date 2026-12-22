import type { ReactNode } from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { TaskOwner } from "../bridge/owner";
import { createTaskStore } from "../bridge/store";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { parseEvent } from "../protocol";
import { Skills } from "./Skills";

const useStore = createTaskStore();
const wrapper = ({ children }: { children: ReactNode }) => <TaskOwner store={useStore}>{children}</TaskOwner>;

const SKILLS = {
  items: [
    { name: "review:quick", source: "project_commands" },
    { name: "lint", source: "project_commands" },
    { name: "format", source: "project_skills" },
    { name: "x", source: "other" },
  ],
  hidden: 0,
};
const taskInfo = (skill_list: object | undefined = SKILLS) => {
  const event = parseEvent(JSON.stringify({
    type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
    skills: 4, connectors: 0, skill_details: true, ...(skill_list && { skill_list }),
  }));
  act(() => { if (event) useStore.getState().apply(event); });
};
const answer = (body: object) => act(() => {
  const id = useStore.getState().skillOut!.id;
  useStore.getState().apply({ type: "skill_info", id, ...body } as never);
});

beforeEach(async () => {
  useStore.setState(useStore.getInitialState(), true);
  await i18n.changeLanguage("en");
});

describe("Skills grouping (G-A)", () => {
  it("groups by the real source with a count, leaves empty groups out, and opens and closes a group", async () => {
    taskInfo({ items: SKILLS.items.filter((item) => item.source !== "other"), hidden: 0 });
    render(<Skills />, { wrapper });
    const heads = screen.getAllByRole("button", { expanded: true }).map((b) => b.textContent);
    expect(heads).toEqual([`${en["skills.group_project_skills"]}1`, `${en["skills.group_project_commands"]}2`]);
    expect(screen.queryByRole("button", { name: new RegExp(en["skills.group_other"]) })).toBeNull();
    const commands = screen.getByRole("button", { name: new RegExp(`^${en["skills.group_project_commands"]}`) });
    expect(screen.getByRole("button", { name: "lint" })).toBeInTheDocument();
    await userEvent.click(commands);
    expect(commands).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "lint" })).toBeNull();
    await userEvent.click(commands);
    expect(screen.getByRole("button", { name: "lint" })).toBeInTheDocument();
  });
  it("the Other source group starts collapsed and opens on demand", async () => {
    taskInfo();
    render(<Skills />, { wrapper });
    expect(screen.queryByRole("button", { name: "x" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: new RegExp(`^${en["skills.group_other"]}`) }));
    expect(screen.getByRole("button", { name: "x" })).toBeInTheDocument();
  });
  it("is a group header in Thai too", async () => {
    await i18n.changeLanguage("th");
    taskInfo();
    render(<Skills />, { wrapper });
    expect(screen.getByRole("button", { name: new RegExp(`^${th["skills.group_project_skills"]}`) })).toBeInTheDocument();
  });
});

describe("Skill details (D2)", () => {
  it("an older bridge (no skill_details): unavailable at once, and no request is made", async () => {
    const event = parseEvent(JSON.stringify({
      type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: "m", provider: "chatgpt",
      skills: 1, connectors: 0, skill_list: SKILLS,
    }));
    act(() => { if (event) useStore.getState().apply(event); });
    render(<Skills />, { wrapper });
    await userEvent.click(screen.getByRole("button", { name: "format" }));
    expect(screen.getByText(en["skills.desc_unavailable"])).toBeInTheDocument();
    expect(useStore.getState().skillOut).toBeNull();
  });
  it("leaving the Skills tab closes the open details, and a mounted live region announces the description", async () => {
    taskInfo();
    const { unmount } = render(<Skills />, { wrapper });
    await userEvent.click(screen.getByRole("button", { name: "format" }));
    const live = screen.getByRole("region", { name: en["skills.detail_label"] }).querySelector('[role="status"]')!;
    expect(live).toHaveAttribute("aria-live", "polite");
    answer({ status: "ok", description: "Formats code" });
    expect(live).toHaveTextContent("Formats code");
    unmount();
    expect(useStore.getState().skillDetail).toBeNull();
    render(<Skills />, { wrapper });
    expect(screen.getByRole("button", { name: "format" })).toBeInTheDocument();
  });

  const openSkill = async (name: string) => { await userEvent.click(screen.getByRole("button", { name })); };

  it("opens on click: name, source, fixed where text, loading, and one request out", async () => {
    taskInfo();
    const { container } = render(<Skills />, { wrapper });
    await openSkill("format");
    const view = screen.getByRole("region", { name: en["skills.detail_label"] });
    expect(within(view).getByRole("heading", { name: "format" })).toHaveFocus();
    expect(container.querySelector("bdi")).toHaveAttribute("dir", "ltr");
    expect(within(view).getByText(en["skills.source_project_skills"])).toBeInTheDocument();
    expect(within(view).getByText(en["skills.where_project_skills"])).toBeInTheDocument();
    expect(within(view).getByText(en["skills.desc_loading"])).toBeInTheDocument();
    expect(useStore.getState().skillOut).toEqual({ id: "s1", name: "format" });
    // The list is replaced while the details are open.
    expect(screen.queryByRole("button", { name: new RegExp(`^${en["skills.group_project_skills"]}`) })).toBeNull();
  });
  it("loaded: the description is plain text, never markup", async () => {
    taskInfo();
    const { container } = render(<Skills />, { wrapper });
    await openSkill("format");
    answer({ status: "ok", description: "Formats <b>code</b> & <img src=x onerror=alert(1)>" });
    expect(screen.getByText("Formats <b>code</b> & <img src=x onerror=alert(1)>")).toBeInTheDocument();
    expect(container.querySelector("b, img")).toBeNull();
    expect(screen.getByText(en["skills.desc_note"])).toBeInTheDocument();
  });
  it("none and error read as fixed text, with no detail", async () => {
    taskInfo();
    render(<Skills />, { wrapper });
    await openSkill("format");
    answer({ status: "none" });
    expect(screen.getByText(en["skills.desc_none"])).toBeInTheDocument();
    expect(screen.getByText(en["skills.desc_none_hint"])).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: en["skills.back"] }));
    await openSkill("lint");
    answer({ status: "unavailable" });
    expect(screen.getByText(en["skills.desc_unavailable"])).toBeInTheDocument();
    expect(screen.getByText(en["skills.where_project_commands"])).toBeInTheDocument();
  });
  it("a skill from Other source reads no file: fixed text, no request", async () => {
    taskInfo();
    render(<Skills />, { wrapper });
    await userEvent.click(screen.getByRole("button", { name: new RegExp(`^${en["skills.group_other"]}`) }));
    await openSkill("x");
    expect(screen.getByText(en["skills.desc_other"])).toBeInTheDocument();
    expect(screen.getByText(en["skills.where_other"])).toBeInTheDocument();
    expect(useStore.getState().skillOut).toBeNull();
  });
  it("Back returns to the list and gives focus to the row; so does Esc", async () => {
    taskInfo();
    render(<Skills />, { wrapper });
    await openSkill("format");
    await userEvent.click(screen.getByRole("button", { name: en["skills.back"] }));
    expect(screen.getByRole("button", { name: "format" })).toHaveFocus();
    expect(useStore.getState().skillDetail).toBeNull();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("region", { name: en["skills.detail_label"] })).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("region", { name: en["skills.detail_label"] })).toBeNull();
    expect(screen.getByRole("button", { name: "format" })).toHaveFocus();
  });
  it("a reply that arrives after Back changes nothing", async () => {
    taskInfo();
    render(<Skills />, { wrapper });
    await openSkill("format");
    const id = useStore.getState().skillOut!.id;
    await userEvent.click(screen.getByRole("button", { name: en["skills.back"] }));
    act(() => useStore.getState().apply({ type: "skill_info", id, status: "ok", description: "late" }));
    expect(screen.queryByText("late")).toBeNull();
  });
});
