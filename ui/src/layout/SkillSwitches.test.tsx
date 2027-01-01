import { StrictMode, type ReactNode } from "react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskOwner } from "../bridge/owner";
import { createTaskStore } from "../bridge/store";
import { canSwitchSkills, listSkills, setSkill, type ChangeResult, type SkillListing } from "../bridge/skills-switch";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import ja from "../i18n/ja.json";
import zh from "../i18n/zh-Hans.json";
import { parseEvent } from "../protocol";
import { Skills } from "./Skills";

vi.mock("../bridge/skills-switch", async (original) => ({
  ...(await original<typeof import("../bridge/skills-switch")>()),
  canSwitchSkills: vi.fn(), listSkills: vi.fn(), setSkill: vi.fn(),
}));

const useStore = createTaskStore();
const wrapper = ({ children }: { children: ReactNode }) => <TaskOwner store={useStore}>{children}</TaskOwner>;

const LISTING: SkillListing = {
  skills: [
    { name: "weekly-report", source: "project_skills", enabled: true },
    { name: "release-notes", source: "project_skills", enabled: false },
    { name: "deploy:staging", source: "project_commands", enabled: true },
  ],
  builtins: [{ name: "plan", enabled: true }, { name: "implement", enabled: true }],
  unknown: ["old-importer", "legacy-report"],
  hidden: 2,
  truncated: false,
};
const taskInfo = () => {
  const event = parseEvent(JSON.stringify({
    type: "task_info", folder: "~/shop", sandbox: "workspace-write", confined: true, model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
    skills: 3, connectors: 0, skill_details: true,
    skill_list: { items: [{ name: "weekly-report", source: "project_skills" }], hidden: 0 },
  }));
  act(() => { if (event) useStore.getState().apply(event); });
};
const deferred = () => { let resolve!: (value: ChangeResult) => void; const promise = new Promise<ChangeResult>((r) => { resolve = r; }); return { promise, resolve }; };
const done = (enabled: boolean, changed = true): ChangeResult => ({ kind: "done", enabled, changed });

async function open(listing: SkillListing = LISTING) {
  vi.mocked(listSkills).mockResolvedValue({ kind: "ok", listing });
  taskInfo();
  render(<Skills />, { wrapper });
  await screen.findByRole("switch", { name: "weekly-report" });
}
const sw = (name: string) => screen.getByRole("switch", { name });

beforeEach(async () => {
  useStore.setState(useStore.getInitialState(), true);
  await i18n.changeLanguage("en");
  vi.mocked(canSwitchSkills).mockReturnValue(true);
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe("Skills on/off switches (#225, option A)", () => {
  it("lists the folder's skills with a switch and On/Off in words on every row, and says the setting is global", async () => {
    await open();
    expect(listSkills).toHaveBeenCalledWith("~/shop");
    expect(sw("weekly-report")).toHaveAttribute("aria-checked", "true");
    expect(sw("release-notes")).toHaveAttribute("aria-checked", "false");
    expect(sw("deploy:staging")).toHaveAttribute("aria-checked", "true");
    // The words, not colour alone: the switch is described by its row's state.
    expect(sw("weekly-report")).toHaveAccessibleDescription(en["skills.sw.on"]);
    expect(sw("release-notes")).toHaveAccessibleDescription(en["skills.sw.off"]);
    expect(screen.getByText(en["skills.sw.global_title"])).toBeVisible();
    expect(screen.getByText(en["skills.sw.global_note"])).toBeVisible();
    const hidden = screen.getByText(en["skills.sw.hidden_other"].replace("{{count}}", "2"));
    expect(hidden).toBeVisible();
    expect(hidden).toHaveTextContent("Rename their files or folders");
  });

  it("built-in skills have no switch: a lock, 'Always on' and one line of why", async () => {
    await open();
    expect(screen.queryByRole("switch", { name: "plan" })).toBeNull();
    expect(screen.getAllByText(en["skills.sw.always_on"])).toHaveLength(2);
    expect(screen.getByText(en["skills.sw.builtin_why"])).toBeVisible();
    expect(screen.getByText("plan")).toBeVisible();
  });

  it("names that are off but not installed sit in their own group with Remove from list", async () => {
    await open();
    const group = screen.getByRole("button", { name: new RegExp(`^${en["skills.sw.g_unknown"]}`) });
    expect(group).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(en["skills.sw.unknown_help"])).toBeVisible();
    expect(screen.getAllByRole("button", { name: en["skills.sw.remove"] })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: en["skills.sw.remove"] })[0]).toHaveAccessibleDescription("old-importer");
  });

  it("turning a skill off moves the switch at once, shows Saving…, keeps focus on it and does not let a second change start", async () => {
    await open();
    const pending = deferred();
    vi.mocked(setSkill).mockReturnValue(pending.promise);
    const target = sw("weekly-report");
    await userEvent.click(target);
    expect(setSkill).toHaveBeenCalledWith("~/shop", "weekly-report", false);
    expect(target).toHaveAttribute("aria-checked", "false");
    expect(target).toHaveAttribute("aria-busy", "true");
    expect(target).toHaveAttribute("aria-disabled", "true");
    expect(target).toHaveAccessibleDescription(en["skills.sw.saving"]);
    expect(document.activeElement).toBe(target);
    // One change at a time: another switch is inert while this one saves.
    await userEvent.click(sw("deploy:staging"));
    expect(setSkill).toHaveBeenCalledTimes(1);
    expect(sw("deploy:staging")).toHaveAttribute("aria-checked", "true");
    act(() => target.focus());
    await act(async () => pending.resolve(done(false)));
    expect(target).not.toHaveAttribute("aria-busy");
    expect(target).toHaveAttribute("aria-checked", "false");
    expect(document.activeElement).toBe(target);
  });

  it("confirms with a name-free sentence and Undo; Undo turns it back on and puts focus on the switch", async () => {
    await open();
    vi.mocked(setSkill).mockResolvedValueOnce(done(false));
    await userEvent.click(sw("weekly-report"));
    const status = document.querySelector("[data-skill-status]") as HTMLElement;
    await waitFor(() => expect(status).toHaveTextContent(en["skills.sw.done_off"]));
    expect(status).toHaveAttribute("role", "status");
    expect(status).toHaveTextContent(en["skills.sw.done_off_note"]);
    // The name is shown, but never inside the sentence.
    expect(within(status).getByText("weekly-report").tagName).toBe("BDI");
    expect(status.textContent).not.toMatch(/weekly-report\s+(is|was|has)/);
    vi.mocked(setSkill).mockResolvedValueOnce(done(true));
    await userEvent.click(within(status).getByRole("button", { name: en["skills.sw.undo"] }));
    expect(setSkill).toHaveBeenLastCalledWith("~/shop", "weekly-report", true);
    await waitFor(() => expect(sw("weekly-report")).toHaveAttribute("aria-checked", "true"));
    await waitFor(() => expect(document.activeElement).toBe(sw("weekly-report")));
    expect(status).toHaveTextContent(en["skills.sw.done_on"]);
    // An undo is not itself undoable.
    expect(within(status).queryByRole("button", { name: en["skills.sw.undo"] })).toBeNull();
  });

  it("a change chela says was already so is said plainly, without Undo", async () => {
    await open();
    vi.mocked(setSkill).mockResolvedValueOnce(done(false, false));
    await userEvent.click(sw("weekly-report"));
    const status = document.querySelector("[data-skill-status]") as HTMLElement;
    await waitFor(() => expect(status).toHaveTextContent(en["skills.sw.already_off"]));
    expect(status).toHaveTextContent(en["skills.sw.already_note"]);
    expect(within(status).queryByRole("button")).toBeNull();
  });

  it("turning a skill on uses the same path", async () => {
    await open();
    vi.mocked(setSkill).mockResolvedValueOnce(done(true));
    await userEvent.click(sw("release-notes"));
    expect(setSkill).toHaveBeenCalledWith("~/shop", "release-notes", true);
    await waitFor(() => expect(document.querySelector("[data-skill-status]")).toHaveTextContent(en["skills.sw.done_on"]));
    expect(sw("release-notes")).toHaveAttribute("aria-checked", "true");
  });

  it("a name that is off and not installed is removed from the list by turning it 'on', and focus moves to the next Remove button", async () => {
    await open();
    vi.mocked(setSkill).mockResolvedValueOnce(done(true));
    await userEvent.click(screen.getAllByRole("button", { name: en["skills.sw.remove"] })[0]!);
    expect(setSkill).toHaveBeenCalledWith("~/shop", "old-importer", true);
    await waitFor(() => expect(screen.getAllByRole("button", { name: en["skills.sw.remove"] })).toHaveLength(1));
    const status = document.querySelector("[data-skill-status]") as HTMLElement;
    expect(status).toHaveTextContent(en["skills.sw.removed"]);
    expect(status).toHaveTextContent(en["skills.sw.removed_note"]);
    expect(within(status).queryByRole("button")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: en["skills.sw.remove"] })));
    // The last one takes the group with it, and focus goes to the list's heading, not to the page body.
    vi.mocked(setSkill).mockResolvedValueOnce(done(true));
    await userEvent.click(screen.getByRole("button", { name: en["skills.sw.remove"] }));
    await waitFor(() => expect(screen.queryByText(en["skills.sw.g_unknown"])).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector("[data-skill-switches-heading]")));
  });

  describe("errors", () => {
    const CASES: [string, string, boolean][] = [
      ["config_locked", "e_locked", true],
      ["config_changed", "e_changed", true],
      ["io_error", "e_io", true],
      ["invalid_config", "e_invalid_config", false],
      ["home_unresolved", "e_home", false],
      ["cwd_unresolved", "e_cwd", false],
      ["not_found", "e_not_found", false],
      ["usage", "e_generic", false],
      ["invalid_name", "e_generic", false],
      ["not_toggleable", "e_generic", false],
    ];
    it.each(CASES)("%s: the switch goes back, a role=alert message says what happened, Try again only where it can help", async (code, key, retry) => {
      await open();
      vi.mocked(setSkill).mockResolvedValueOnce({ kind: "refused", code: code as never });
      await userEvent.click(sw("weekly-report"));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(en["skills.sw.err_turn_off"]);
      expect(alert).toHaveTextContent(en[`skills.sw.${key}` as keyof typeof en]);
      expect(alert.textContent).not.toContain("weekly-report");
      expect(alert.textContent).not.toContain(code);
      expect(sw("weekly-report")).toHaveAttribute("aria-checked", "true");
      expect(sw("weekly-report")).not.toHaveAttribute("aria-busy");
      expect(!!within(alert).queryByRole("button", { name: en["skills.sw.retry"] })).toBe(retry);
      await userEvent.click(within(alert).getByRole("button", { name: en["skills.sw.dismiss"] }));
      expect(screen.queryByRole("alert")).toBeNull();
    });
    it("a failure that is not a named code says it could not save, and can be retried", async () => {
      await open();
      vi.mocked(setSkill).mockResolvedValueOnce({ kind: "failed" });
      await userEvent.click(sw("release-notes"));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(en["skills.sw.err_turn_on"]);
      expect(alert).toHaveTextContent(en["skills.sw.e_failed"]);
      expect(sw("release-notes")).toHaveAttribute("aria-checked", "false");
      vi.mocked(setSkill).mockResolvedValueOnce(done(true));
      await userEvent.click(within(alert).getByRole("button", { name: en["skills.sw.retry"] }));
      expect(setSkill).toHaveBeenLastCalledWith("~/shop", "release-notes", true);
      await waitFor(() => expect(sw("release-notes")).toHaveAttribute("aria-checked", "true"));
      expect(screen.queryByRole("alert")).toBeNull();
    });
    it("config_changed and not_found read the list again so the rows are true", async () => {
      await open();
      vi.mocked(setSkill).mockResolvedValueOnce({ kind: "refused", code: "config_changed" });
      vi.mocked(listSkills).mockResolvedValue({ kind: "ok", listing: { ...LISTING, skills: LISTING.skills.map((s) => (s.name === "weekly-report" ? { ...s, enabled: false } : s)) } });
      await userEvent.click(sw("weekly-report"));
      await screen.findByRole("alert");
      await waitFor(() => expect(listSkills).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(sw("weekly-report")).toHaveAttribute("aria-checked", "false"));
    });
    it("too_many states the limit and has a way to the not-installed names", async () => {
      await open();
      vi.mocked(setSkill).mockResolvedValueOnce({ kind: "refused", code: "too_many" });
      await userEvent.click(sw("weekly-report"));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(en["skills.sw.e_too_many_t"]);
      expect(alert).toHaveTextContent(en["skills.sw.e_too_many"]);
      expect(sw("weekly-report")).toHaveAttribute("aria-checked", "true");
      expect(within(alert).queryByRole("button", { name: en["skills.sw.retry"] })).toBeNull();
      await userEvent.click(within(alert).getByRole("button", { name: en["skills.sw.e_too_many_go"] }));
      await waitFor(() => expect(document.activeElement).toBe(screen.getAllByRole("button", { name: en["skills.sw.remove"] })[0]));
    });
    it("a failed removal says so and keeps the name", async () => {
      await open();
      vi.mocked(setSkill).mockResolvedValueOnce({ kind: "refused", code: "io_error" });
      await userEvent.click(screen.getAllByRole("button", { name: en["skills.sw.remove"] })[0]!);
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(en["skills.sw.err_remove"]);
      expect(screen.getAllByRole("button", { name: en["skills.sw.remove"] })).toHaveLength(2);
    });
  });

  describe("details", () => {
    it("the details have their own switch; it changes the same setting, and Back returns to the row", async () => {
      await open();
      await userEvent.click(screen.getByRole("button", { name: "weekly-report" }));
      const details = await screen.findByRole("region", { name: en["skills.detail_label"] });
      const own = within(details).getByRole("switch", { name: en["skills.sw.use_label"] });
      expect(own).toHaveAttribute("aria-checked", "true");
      expect(own).toHaveAccessibleDescription(en["skills.sw.use_on"]);
      expect(within(details).getByText(en["skills.sw.global_note"])).toBeVisible();
      vi.mocked(setSkill).mockResolvedValueOnce(done(false));
      await userEvent.click(own);
      expect(setSkill).toHaveBeenCalledWith("~/shop", "weekly-report", false);
      await waitFor(() => expect(own).toHaveAttribute("aria-checked", "false"));
      expect(own).toHaveAccessibleDescription(en["skills.sw.use_off"]);
      await waitFor(() => expect(details.querySelector("[data-skill-status]")).toHaveTextContent(en["skills.sw.done_off"]));
      await userEvent.click(within(details).getByRole("button", { name: en["skills.back"] }));
      expect(sw("weekly-report")).toHaveAttribute("aria-checked", "false");
    });
    it("an error in the details reverts its switch and says why", async () => {
      await open();
      await userEvent.click(screen.getByRole("button", { name: "weekly-report" }));
      const details = await screen.findByRole("region", { name: en["skills.detail_label"] });
      vi.mocked(setSkill).mockResolvedValueOnce({ kind: "refused", code: "config_locked" });
      await userEvent.click(within(details).getByRole("switch", { name: en["skills.sw.use_label"] }));
      expect(await within(details).findByRole("alert")).toHaveTextContent(en["skills.sw.e_locked"]);
      expect(within(details).getByRole("switch", { name: en["skills.sw.use_label"] })).toHaveAttribute("aria-checked", "true");
    });
  });

  describe("no fake capability", () => {
    it.each([["an older chela or a failed list", false], ["plain web (no desktop)", true]])("%s: the read-only screen stays, with no switch", async (_, hasDesktop) => {
      vi.mocked(canSwitchSkills).mockReturnValue(hasDesktop);
      vi.mocked(listSkills).mockResolvedValue({ kind: "unsupported" });
      taskInfo();
      render(<Skills />, { wrapper });
      await waitFor(() => expect(screen.getByRole("button", { name: "weekly-report" })).toBeVisible());
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByRole("switch")).toBeNull();
      expect(screen.queryByText(en["skills.sw.global_title"])).toBeNull();
      expect(screen.getByText(en["skills.names_title"])).toBeVisible();
    });
    it("outside the desktop chela is never asked", async () => {
      vi.mocked(canSwitchSkills).mockReturnValue(false);
      taskInfo();
      render(<Skills />, { wrapper });
      await act(async () => { await Promise.resolve(); });
      expect(listSkills).not.toHaveBeenCalled();
      expect(screen.queryByRole("switch")).toBeNull();
    });
    it("a task that has not reported its folder has no switches", async () => {
      vi.mocked(listSkills).mockResolvedValue({ kind: "ok", listing: LISTING });
      render(<Skills />, { wrapper });
      await act(async () => { await Promise.resolve(); });
      expect(listSkills).not.toHaveBeenCalled();
      expect(screen.queryByRole("switch")).toBeNull();
    });
  });

  it("the words are in every language", async () => {
    for (const [lang, strings] of [["th", th], ["ja", ja], ["zh-Hans", zh]] as const) {
      cleanup();
      await i18n.changeLanguage(lang);
      await open();
      expect(sw("release-notes")).toHaveAccessibleDescription(strings["skills.sw.off"]);
      expect(screen.getByText(strings["skills.sw.global_title"])).toBeVisible();
      expect(screen.getAllByText(strings["skills.sw.always_on"])).toHaveLength(2);
      vi.mocked(setSkill).mockResolvedValueOnce({ kind: "refused", code: "config_locked" });
      await userEvent.click(sw("weekly-report"));
      expect(await screen.findByRole("alert")).toHaveTextContent(strings["skills.sw.e_locked"]);
      useStore.setState(useStore.getInitialState(), true);
    }
  });
});

describe("overlapping reads (r1)", () => {
  const other: SkillListing = { ...LISTING, skills: [{ name: "other-skill", source: "project_skills", enabled: true }], unknown: [] };

  it("under StrictMode's double mount the switches still end up shown", async () => {
    vi.mocked(listSkills).mockResolvedValue({ kind: "ok", listing: LISTING });
    taskInfo();
    render(<StrictMode><Skills /></StrictMode>, { wrapper });
    expect(await screen.findByRole("switch", { name: "weekly-report" })).toBeVisible();
    expect(vi.mocked(listSkills).mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("a busy answer is never read as 'unsupported': the switches stay, and the read is asked again", async () => {
    vi.mocked(listSkills).mockResolvedValueOnce({ kind: "ok", listing: LISTING }).mockResolvedValueOnce({ kind: "busy" }).mockResolvedValue({ kind: "ok", listing: LISTING });
    taskInfo();
    render(<StrictMode><Skills /></StrictMode>, { wrapper });
    // Even when the later of the two reads is the busy one, the page ends with its switches.
    expect(await screen.findByRole("switch", { name: "weekly-report" })).toBeVisible();
    expect(screen.queryByText(en["skills.names_title"])).toBeNull();
  });

  it("a busy read during a save keeps the switches, and the save's own error still shows", async () => {
    await open();
    vi.mocked(listSkills).mockResolvedValueOnce({ kind: "busy" }).mockResolvedValue({ kind: "ok", listing: LISTING });
    vi.mocked(setSkill).mockResolvedValueOnce({ kind: "refused", code: "config_changed" });
    await userEvent.click(sw("weekly-report"));
    expect(await screen.findByRole("alert")).toHaveTextContent(en["skills.sw.e_changed"]);
    expect(screen.getByRole("switch", { name: "weekly-report" })).toBeVisible();
    await waitFor(() => expect(listSkills).toHaveBeenCalledTimes(3));
    expect(screen.getByRole("switch", { name: "weekly-report" })).toHaveAttribute("aria-checked", "true");
  });

  it("only the latest read updates the page: an earlier one that lands late is dropped", async () => {
    let first!: (value: Awaited<ReturnType<typeof listSkills>>) => void;
    vi.mocked(listSkills).mockImplementationOnce(() => new Promise((resolve) => { first = resolve; })).mockResolvedValue({ kind: "ok", listing: other });
    taskInfo();
    render(<StrictMode><Skills /></StrictMode>, { wrapper });
    await screen.findByRole("switch", { name: "other-skill" });
    await act(async () => first({ kind: "ok", listing: LISTING }));
    expect(screen.queryByRole("switch", { name: "weekly-report" })).toBeNull();
    expect(screen.getByRole("switch", { name: "other-skill" })).toBeVisible();
  });

  it("the folder changing mid-save waits for the save, then reads the new folder (it is not refused as busy)", async () => {
    await open();
    const pending = deferred();
    vi.mocked(setSkill).mockReturnValue(pending.promise);
    await userEvent.click(sw("weekly-report"));
    vi.mocked(listSkills).mockResolvedValue({ kind: "ok", listing: other });
    const event = parseEvent(JSON.stringify({
      type: "task_info", folder: "~/other", sandbox: "workspace-write", confined: true, model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
      skills: 1, connectors: 0, skill_details: true,
    }));
    act(() => { if (event) useStore.getState().apply(event); });
    // While the save is in flight no read is made, and the switches stay.
    expect(listSkills).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("switch", { name: "weekly-report" })).toBeVisible();
    await act(async () => pending.resolve(done(false)));
    await waitFor(() => expect(listSkills).toHaveBeenLastCalledWith("~/other"));
    expect(await screen.findByRole("switch", { name: "other-skill" })).toBeVisible();
  });

  it("a list chela refused with a reason keeps the read-only screen and says why", async () => {
    vi.mocked(listSkills).mockResolvedValue({ kind: "error", code: "invalid_config" });
    taskInfo();
    render(<Skills />, { wrapper });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(en["skills.sw.list_error_title"]);
    expect(alert).toHaveTextContent(en["skills.sw.e_invalid_config"]);
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getByRole("button", { name: "weekly-report" })).toBeVisible();
  });
});
