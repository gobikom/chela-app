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
import { Agents } from "./Agents";

const useStore = createTaskStore();
const wrapper = ({ children }: { children: ReactNode }) => <TaskOwner store={useStore}>{children}</TaskOwner>;

const AGENTS = {
  items: [
    { name: "code-reviewer", source: "project", description: "Reviews a change for bugs. Reads only." },
    { name: "release-notes", source: "project", description: "Writes <b>release</b> notes." },
    { name: "my-researcher", source: "user", description: "Looks things up on the web." },
    { name: "general-purpose", source: "built_in", description: "A general helper." },
    { name: "quiet", source: "built_in" },
  ],
  hidden: 2,
};
const taskInfo = (agent_list: object | null = AGENTS) => {
  const event = parseEvent(JSON.stringify({
    type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
    skills: 0, connectors: 0, ...(agent_list && { agent_list }),
  }));
  act(() => { if (event) useStore.getState().apply(event); });
};

beforeEach(async () => {
  useStore.setState(useStore.getInitialState(), true);
  await i18n.changeLanguage("en");
});

describe("Agents list", () => {
  it("groups by chela's source with a count, names in bdi dir=ltr, the description per row and no source pill; Built-in starts collapsed", async () => {
    taskInfo();
    const { container } = render(<Agents />, { wrapper });
    const heads = screen.getAllByRole("button", { expanded: true }).map((b) => b.textContent?.replace(/Project$|Your agents$/, ""));
    expect(heads.some((h) => h?.startsWith(en["agents.group_project"]))).toBe(true);
    const builtIn = screen.getByRole("button", { name: new RegExp(`^${en["agents.group_built_in"]}`) });
    expect(builtIn).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: /general-purpose/ })).toBeNull();
    const row = screen.getByRole("button", { name: /code-reviewer/ });
    expect(within(row).getByText("Reviews a change for bugs. Reads only.")).toBeInTheDocument();
    // The group's title already names the source, so the row carries no pill (the details view still names it).
    expect(within(row).queryByText(en["agents.source_project"])).toBeNull();
    expect(container.querySelector('bdi[dir="ltr"]')?.textContent).toBe("code-reviewer");
    await userEvent.click(builtIn);
    expect(screen.getByRole("button", { name: /general-purpose/ })).toBeInTheDocument();
    expect(screen.getByText(en["agents.hidden_other"].replace("{{count}}", "2"))).toBeInTheDocument();
    expect(en["agents.hidden_other"]).toContain("names can't be used");
  });
  it("one agent that is not shown reads in the singular", () => {
    taskInfo({ items: [{ name: "general-purpose", source: "built_in", description: "A general helper." }], hidden: 1 });
    render(<Agents />, { wrapper });
    expect(screen.getByText(en["agents.hidden_one"])).toBeInTheDocument();
  });
  it("the details view still names the source", async () => {
    taskInfo();
    render(<Agents />, { wrapper });
    await userEvent.click(screen.getByRole("button", { name: /code-reviewer/ }));
    const region = screen.getByRole("region", { name: en["agents.detail_label"] });
    expect(within(region).getByText(en["agents.source_project"])).toBeInTheDocument();
  });
  it("a description is text, never markup, in the list and in the details", async () => {
    taskInfo();
    const { container } = render(<Agents />, { wrapper });
    expect(screen.getByText("Writes <b>release</b> notes.")).toBeInTheDocument();
    expect(container.querySelector("b")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /^release-notes/ }));
    const region = screen.getByRole("region", { name: en["agents.detail_label"] });
    expect(within(region).getByText("Writes <b>release</b> notes.")).toBeInTheDocument();
    expect(region.querySelector("b")).toBeNull();
  });
  it("names stay short: the description is the row's description, not part of its name", () => {
    taskInfo();
    render(<Agents />, { wrapper });
    const row = screen.getByRole("button", { name: /^code-reviewer/ });
    expect(row).toHaveAccessibleDescription(expect.stringContaining("Reviews a change for bugs"));
  });
  it("a task with only built-in agents shows them open", () => {
    taskInfo({ items: [{ name: "general-purpose", source: "built_in", description: "A general helper." }], hidden: 0 });
    render(<Agents />, { wrapper });
    expect(screen.getByRole("button", { name: new RegExp(`^${en["agents.group_built_in"]}`) })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: /^general-purpose/ })).toBeInTheDocument();
  });
  it("with Claude Code models it says chela's agents are not available; otherwise the version-neutral line", () => {
    const frame = (provider: string) => parseEvent(JSON.stringify({ type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: "agent/claude-sonnet-5", provider, skills: 0, connectors: 0 }));
    act(() => { useStore.getState().apply(frame("claude_code")!); });
    const { unmount } = render(<Agents />, { wrapper });
    expect(screen.getByText(en["agents.agent_model"])).toBeInTheDocument();
    expect(screen.queryByText(en["agents.unavailable"])).toBeNull();
    unmount();
    useStore.setState(useStore.getInitialState(), true);
    taskInfo(null);
    render(<Agents />, { wrapper });
    expect(screen.getByText(en["agents.unavailable"])).toBeInTheDocument();
    expect(screen.queryByText(en["agents.agent_model"])).toBeNull();
    expect(th["agents.unavailable"]).not.toContain("เวอร์ชันนี้");
  });
  it("says so when chela sent no agent list, and offers nothing to start", () => {
    taskInfo(null);
    render(<Agents />, { wrapper });
    expect(screen.getByText(en["agents.unavailable"])).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /start|run|use/i })).toBeNull();
  });
  it("is Thai too", async () => {
    await i18n.changeLanguage("th");
    taskInfo();
    render(<Agents />, { wrapper });
    expect(screen.getByRole("button", { name: new RegExp(`^${th["agents.group_project"]}`) })).toBeInTheDocument();
  });
});

describe("Agent details", () => {
  it("opens read-only details with the description, where it comes from and no way to start it; Back and Esc return focus to the row", async () => {
    taskInfo();
    render(<Agents />, { wrapper });
    await userEvent.click(screen.getByRole("button", { name: /code-reviewer/ }));
    const region = screen.getByRole("region", { name: en["agents.detail_label"] });
    expect(within(region).getByRole("heading", { level: 2 })).toHaveFocus();
    expect(within(region).getByText("Reviews a change for bugs. Reads only.")).toBeInTheDocument();
    expect(within(region).getByText(en["agents.desc_note"])).toBeInTheDocument();
    expect(within(region).getByText(en["agents.where_project"])).toBeInTheDocument();
    expect(within(region).getByText(en["agents.use"])).toBeInTheDocument();
    expect(within(region).getByText(en["agents.change"])).toBeInTheDocument();
    expect(within(region).getAllByRole("button").map((b) => b.textContent)).toEqual([en["agents.back"]]);
    await userEvent.click(within(region).getByRole("button", { name: en["agents.back"] }));
    expect(screen.getByRole("button", { name: /code-reviewer/ })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("region", { name: en["agents.detail_label"] })).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("region", { name: en["agents.detail_label"] })).toBeNull();
    expect(screen.getByRole("button", { name: /code-reviewer/ })).toHaveFocus();
  });
  it("a built-in agent says it is chela's and cannot be changed; one without a description says so", async () => {
    taskInfo();
    render(<Agents />, { wrapper });
    await userEvent.click(screen.getByRole("button", { name: new RegExp(`^${en["agents.group_built_in"]}`) }));
    await userEvent.click(screen.getByRole("button", { name: /^general-purpose/ }));
    expect(screen.getByText(en["agents.desc_note_built_in"])).toBeInTheDocument();
    expect(screen.getByText(en["agents.where_built_in"])).toBeInTheDocument();
    expect(screen.getByText(en["agents.change_built_in"])).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: en["agents.back"] }));
    await userEvent.click(screen.getByRole("button", { name: /^quiet/ }));
    expect(screen.getByText(en["agents.desc_none"])).toBeInTheDocument();
  });
  it("a selection that left the list does not come back when the name is listed again", async () => {
    taskInfo();
    render(<Agents />, { wrapper });
    await userEvent.click(screen.getByRole("button", { name: /^my-researcher/ }));
    taskInfo({ items: [{ name: "other", source: "user" }], hidden: 0 });
    taskInfo();
    expect(screen.queryByRole("region", { name: en["agents.detail_label"] })).toBeNull();
    expect(screen.getByRole("button", { name: /^my-researcher/ })).toBeInTheDocument();
  });
  it("returns to the list when the agent is no longer listed", async () => {
    taskInfo();
    render(<Agents />, { wrapper });
    await userEvent.click(screen.getByRole("button", { name: /my-researcher/ }));
    taskInfo({ items: [{ name: "other", source: "user" }], hidden: 0 });
    expect(screen.queryByRole("region", { name: en["agents.detail_label"] })).toBeNull();
    expect(screen.getByRole("button", { name: /^other/ })).toBeInTheDocument();
  });
});
