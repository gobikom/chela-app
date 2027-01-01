import { StrictMode, type ReactNode } from "react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskOwner } from "../bridge/owner";
import { createTaskStore } from "../bridge/store";
import { canImportSkills, IMPORT_CODES, importSkill, pickSkill, type ImportCode, type ImportOutcome } from "../bridge/skills-import";
import { canSwitchSkills, listSkills, setSkill, type SkillListing } from "../bridge/skills-switch";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { parseEvent } from "../protocol";
import { useEndedImport } from "./ImportSkill";
import { Skills } from "./Skills";

vi.mock("../bridge/skills-switch", async (original) => ({
  ...(await original<typeof import("../bridge/skills-switch")>()),
  canSwitchSkills: vi.fn(), listSkills: vi.fn(), setSkill: vi.fn(),
}));
vi.mock("../bridge/skills-import", async (original) => ({
  ...(await original<typeof import("../bridge/skills-import")>()),
  canImportSkills: vi.fn(), pickSkill: vi.fn(), importSkill: vi.fn(),
}));

const useStore = createTaskStore();
const wrapper = ({ children }: { children: ReactNode }) => <StrictMode><TaskOwner store={useStore}>{children}</TaskOwner></StrictMode>;

const listing = (...skills: SkillListing["skills"]): SkillListing => ({ skills, builtins: [], unknown: [], hidden: 0, truncated: false });
const BASE = listing({ name: "review-pr", source: "project_skills", enabled: true }, { name: "deploy", source: "project_commands", enabled: true });
const withNew = (name: string, enabled = true) => listing(...BASE.skills, { name, source: "project_skills", enabled });
const taskInfo = (folder: string | null = "~/shop") => {
  const event = parseEvent(JSON.stringify({
    type: "task_info", folder, sandbox: "workspace-write", confined: true, model: "chatgpt-codex/gpt-6.2", provider: "chatgpt",
    skills: 2, connectors: 0, skill_details: true, skill_list: { items: [{ name: "review-pr", source: "project_skills" }], hidden: 0 },
  }));
  act(() => { if (event) useStore.getState().apply(event); });
};
const imported = (over: Partial<Extract<ImportOutcome, { kind: "imported" }>> = {}): ImportOutcome => ({ kind: "imported", files: 3, replaced: false, enabled: true, ...over });
const refused = (code: ImportCode): ImportOutcome => ({ kind: "refused", code });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const field = () => screen.getByRole("textbox", { name: en["skills.imp.name_label"] });
const dialog = () => screen.queryByRole("dialog");

async function show(label = "weekly-report", kind: "folder" | "file" = "folder") {
  vi.mocked(pickSkill).mockResolvedValue({ kind: "picked", pick: 7, label });
  taskInfo();
  render(<Skills />, { wrapper });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: en["skills.imp.btn"] }));
  await user.click(button(new RegExp(`^${en[`skills.imp.pick_${kind}`]}`)));
  await screen.findByRole("dialog");
  return user;
}

beforeEach(async () => {
  useStore.setState(useStore.getInitialState(), true);
  useEndedImport.setState({ ended: null });
  await i18n.changeLanguage("en");
  vi.mocked(canSwitchSkills).mockReturnValue(true);
  vi.mocked(canImportSkills).mockResolvedValue(true);
  vi.mocked(listSkills).mockResolvedValue({ kind: "ok", listing: BASE });
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe("Import skill… (#225, option A)", () => {
  it("is not drawn where chela can't import", async () => {
    vi.mocked(canImportSkills).mockResolvedValue(false);
    taskInfo();
    render(<Skills />, { wrapper });
    await screen.findByRole("switch", { name: "review-pr" });
    expect(screen.queryByRole("button", { name: en["skills.imp.btn"] })).toBeNull();
  });

  it("mounts the result live region empty before support is known or a result arrives", async () => {
    vi.mocked(canImportSkills).mockReturnValue(new Promise<boolean>(() => {}));
    taskInfo();
    render(<Skills />, { wrapper });
    const status = document.querySelector("[data-import-status]");
    expect(status).not.toBeNull();
    expect(status).toBeEmptyDOMElement();
  });

  it("without a task folder is shown disabled, with the reason as text, and opens nothing", async () => {
    taskInfo(null);
    render(<Skills />, { wrapper });
    const trigger = await screen.findByRole("button", { name: en["skills.imp.btn"] });
    expect(trigger).toHaveAttribute("aria-disabled", "true");
    expect(trigger).toHaveAccessibleDescription(en["skills.imp.btn_why"]);
    expect(screen.getByText(en["skills.imp.btn_why"])).toBeVisible();
    await userEvent.setup().click(trigger);
    expect(screen.queryByRole("button", { name: new RegExp(en["skills.imp.pick_folder"]) })).toBeNull();
  });

  it("imports: the sheet, importing with focus kept, then the notice focused and the new row highlighted", async () => {
    let release!: (value: ImportOutcome) => void;
    vi.mocked(importSkill).mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const user = await show("weekly-report.md", "file");
    expect(pickSkill).toHaveBeenCalledWith("file");
    expect(field()).toHaveValue("weekly-report");
    expect(field()).toHaveFocus();
    expect(within(dialog()!).getByText(en["skills.imp.scope_title"])).toBeVisible();
    await user.click(button(en["skills.imp.do_import"]));
    const go = button(en["skills.imp.importing"]);
    expect(go).toHaveAttribute("aria-busy", "true");
    expect(go).toHaveFocus();
    expect(field()).toHaveAttribute("readonly");
    await user.keyboard("{Escape}");
    await user.click(button(en["skills.imp.cancel"]));
    expect(dialog()).not.toBeNull();
    expect(importSkill).toHaveBeenCalledTimes(1);
    expect(importSkill).toHaveBeenCalledWith("~/shop", 7, "weekly-report", false);
    vi.mocked(listSkills).mockResolvedValue({ kind: "ok", listing: withNew("weekly-report") });
    await act(async () => release(imported()));
    expect(dialog()).toBeNull();
    const status = document.querySelector("[data-import-status]")!;
    expect(status).toHaveTextContent(`${en["skills.imp.done"]} · weekly-report`);
    expect(status).toHaveTextContent(en["skills.imp.done_note"]);
    expect(status).toHaveFocus();
    await screen.findByRole("switch", { name: "weekly-report" });
    const row = document.querySelector("[data-imported]")!;
    expect(row).toHaveTextContent(en["skills.imp.new_badge"]);
    expect(row).toHaveTextContent("3 files");
    await user.click(button(en["skills.imp.dismiss"]));
    expect(document.querySelector("[data-imported]")).toBeNull();
    expect(button(en["skills.imp.btn"])).toHaveFocus();
  });

  it("says when the imported skill is off and goes to its switch", async () => {
    vi.mocked(importSkill).mockResolvedValue(imported({ enabled: false }));
    const user = await show();
    vi.mocked(listSkills).mockResolvedValue({ kind: "ok", listing: withNew("weekly-report", false) });
    await user.click(button(en["skills.imp.do_import"]));
    await screen.findByText(en["skills.imp.done_off"]);
    await screen.findByRole("switch", { name: "weekly-report" });
    await user.click(button(en["skills.imp.goto_switch"]));
    expect(screen.getByRole("switch", { name: "weekly-report" })).toHaveFocus();
  });

  it("checks the name before running and keeps typing where it is", async () => {
    vi.mocked(importSkill).mockResolvedValue(imported());
    const user = await show();
    await user.clear(field());
    await user.type(field(), "My Skill");
    await user.click(button(en["skills.imp.do_import"]));
    expect(importSkill).not.toHaveBeenCalled();
    expect(field()).toHaveFocus();
    expect(field()).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent(en["skills.imp.e_invalid_name"]);
    // The first good character clears the problem; the text is not reselected under the typing.
    await user.clear(field());
    await user.type(field(), "my-skill");
    expect(field()).toHaveValue("my-skill");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.keyboard("{Enter}");
    expect(importSkill).toHaveBeenCalledWith("~/shop", 7, "my-skill", false);
  });

  const EXPECTED: Record<Exclude<ImportCode, "exists" | "name_link">, [message: keyof typeof en, action: keyof typeof en]> = {
    invalid_name: ["skills.imp.e_refused", "skills.imp.do_import"],
    reserved: ["skills.imp.e_reserved", "skills.imp.do_import"],
    invalid_skill: ["skills.imp.e_invalid_skill", "skills.imp.choose_another"],
    too_large: ["skills.imp.e_too_large", "skills.imp.choose_another"],
    symlink: ["skills.imp.e_links", "skills.imp.choose_another"],
    hardlink: ["skills.imp.e_links", "skills.imp.choose_another"],
    not_found: ["skills.imp.e_not_found", "skills.imp.choose_again"],
    io_error: ["skills.imp.e_io", "skills.imp.retry"],
    invalid_config: ["skills.imp.e_config", "skills.imp.close"],
    home_unresolved: ["skills.imp.e_home", "skills.imp.close"],
    cwd_unresolved: ["skills.imp.e_cwd", "skills.imp.close"],
    folder_link: ["skills.imp.e_folder_link", "skills.imp.close"],
    usage: ["skills.imp.e_generic", "skills.imp.close"],
    unknown: ["skills.imp.e_generic", "skills.imp.close"],
  };
  it.each(IMPORT_CODES.filter((code) => code !== "exists" && code !== "name_link"))("%s: its message and action in the sheet, never the code", async (code) => {
    vi.mocked(importSkill).mockResolvedValue(refused(code));
    const user = await show();
    await user.click(button(en["skills.imp.do_import"]));
    const [message, action] = EXPECTED[code as Exclude<ImportCode, "exists" | "name_link">];
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(en[message]));
    expect(button(en[action])).toBeVisible();
    expect(dialog()).not.toHaveTextContent(code);
    expect(document.querySelector("[data-imported]")).toBeNull();
  });

  it("tries again with the same item, and a failed run says so", async () => {
    vi.mocked(importSkill).mockResolvedValueOnce({ kind: "failed" }).mockResolvedValue(imported());
    const user = await show();
    await user.click(button(en["skills.imp.do_import"]));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(en["skills.imp.e_failed"]));
    expect(button(en["skills.imp.retry"])).toHaveFocus();
    await user.click(button(en["skills.imp.retry"]));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(pickSkill).toHaveBeenCalledTimes(1);
    expect(importSkill).toHaveBeenCalledTimes(2);
  });

  it("chooses another item from the sheet; cancelling the dialog keeps the sheet", async () => {
    vi.mocked(importSkill).mockResolvedValue(refused("too_large"));
    const user = await show();
    await user.click(button(en["skills.imp.do_import"]));
    await screen.findByRole("button", { name: en["skills.imp.choose_another"] });
    vi.mocked(pickSkill).mockResolvedValueOnce({ kind: "cancelled" }).mockResolvedValue({ kind: "picked", pick: 8, label: "smaller" });
    await user.click(button(en["skills.imp.choose_another"]));
    expect(dialog()).toHaveTextContent(en["skills.imp.e_too_large"]);
    await user.click(button(en["skills.imp.choose_another"]));
    await waitFor(() => expect(field()).toHaveValue("smaller"));
  });

  it("offers Replace for a project skill, in two steps with the old one kept by default", async () => {
    vi.mocked(importSkill).mockResolvedValueOnce(refused("exists")).mockResolvedValue(imported({ replaced: true }));
    const user = await show("review-pr");
    await user.click(button(en["skills.imp.do_import"]));
    await screen.findByText(en["skills.imp.exists_b"]);
    expect(button(en["skills.imp.other_name"])).toHaveFocus();
    await user.click(button(en["skills.imp.replace"]));
    expect(dialog()).toHaveTextContent(en["skills.imp.rep_b"]);
    expect(button(en["skills.imp.rep_keep"])).toHaveFocus();
    await user.keyboard("{Escape}");
    await user.click(button(en["skills.imp.replace"]));
    await user.click(button(en["skills.imp.rep_do"]));
    await screen.findByText(en["skills.imp.done_rep"]);
    expect(importSkill).toHaveBeenLastCalledWith("~/shop", 7, "review-pr", true);
  });

  it.each(["deploy", "not-listed"])("does not offer Replace for %s (a command, or not a listed skill)", async (name) => {
    vi.mocked(importSkill).mockResolvedValue(refused("exists"));
    const user = await show(name);
    await user.click(button(en["skills.imp.do_import"]));
    await screen.findByText(en["skills.imp.exists_b_other"]);
    expect(screen.queryByRole("button", { name: en["skills.imp.replace"] })).toBeNull();
    await user.click(button(en["skills.imp.other_name"]));
    expect(field()).toHaveFocus();
  });

  it("cancelling the native dialog changes nothing; one that could not open is said", async () => {
    taskInfo();
    render(<Skills />, { wrapper });
    const user = userEvent.setup();
    const trigger = await screen.findByRole("button", { name: en["skills.imp.btn"] });
    for (const [outcome, text] of [["cancelled", null], ["failed", en["skills.imp.e_failed"]], ["wait", en["skills.imp.wait"]]] as const) {
      vi.mocked(pickSkill).mockResolvedValue({ kind: outcome });
      await user.click(trigger);
      await user.click(button(new RegExp(`^${en["skills.imp.pick_folder"]}`)));
      expect(trigger).toHaveFocus();
      expect(dialog()).toBeNull();
      if (text) expect(screen.getByRole("alert")).toHaveTextContent(text);
      else expect(screen.queryByRole("alert")).toBeNull();
    }
  });

  it.each([
    ["moved_added", "an import", imported()], ["moved_added", "a replace that leaves it off", imported({ replaced: true, enabled: false })],
    ["moved_unfinished", "a refusal", refused("exists")], ["moved_unfinished", "a run that did not finish", { kind: "failed" } as ImportOutcome],
  ] as const)("says %s after %s ended in the earlier task's folder, naming nothing and taking no focus", async (key, _what, outcome) => {
    let release!: (value: ImportOutcome) => void;
    vi.mocked(importSkill).mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const user = await show();
    await user.click(button(en["skills.imp.do_import"]));
    taskInfo("~/other");
    // Still importing: nothing is known yet.
    expect(screen.queryByText(en[`skills.imp.${key}`])).toBeNull();
    vi.mocked(listSkills).mockResolvedValue({ kind: "ok", listing: withNew("weekly-report") });
    const status = document.querySelector("[data-import-status]")!;
    expect(status.closest("[inert]")).not.toBeNull();
    const order: ("inert" | "text")[] = [];
    const seen = new MutationObserver((records) => {
      for (const record of records) {
        const at = record.target as Element;
        const what = record.type === "attributes"
          ? (at.contains(status) && !at.hasAttribute("inert") ? "inert" : null)
          : (status.contains(at) && record.addedNodes.length > 0 ? "text" : null);
        if (what && !order.includes(what)) order.push(what);
      }
    });
    seen.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["inert"] });
    await act(async () => release(outcome));
    seen.disconnect();
    expect(dialog()).toBeNull();
    // Added to a live region that was there before, once the page was live again.
    expect(order).toEqual(["inert", "text"]);
    expect(status).toHaveAttribute("role", "status");
    expect(status.textContent).toBe(`${en[`skills.imp.${key}`]}${en["skills.imp.dismiss"]}`);
    expect(status).not.toHaveFocus();
    expect(document.querySelector("[data-imported]")).toBeNull();
    await user.click(button(en["skills.imp.dismiss"]));
    expect(status).toBeEmptyDOMElement();
    expect(button(en["skills.imp.btn"])).toHaveFocus();
  });

  it("drops the notice about the earlier task when the folder changes again", async () => {
    let release!: (value: ImportOutcome) => void;
    vi.mocked(importSkill).mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const user = await show();
    await user.click(button(en["skills.imp.do_import"]));
    taskInfo("~/other");
    await act(async () => release(imported()));
    screen.getByText(en["skills.imp.moved_added"]);
    taskInfo("~/shop");
    expect(screen.queryByText(en["skills.imp.moved_added"])).toBeNull();
  });

  it("opening the import choices clears the notice about the earlier task", async () => {
    let release!: (value: ImportOutcome) => void;
    vi.mocked(importSkill).mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const user = await show();
    await user.click(button(en["skills.imp.do_import"]));
    taskInfo("~/other");
    await act(async () => release(imported()));
    screen.getByText(en["skills.imp.moved_added"]);
    await user.click(button(en["skills.imp.btn"]));
    expect(screen.queryByText(en["skills.imp.moved_added"])).toBeNull();
  });

  describe("an import that ends while no Skills screen is up", () => {
    const start = async () => {
      let release!: (value: ImportOutcome) => void;
      vi.mocked(importSkill).mockReturnValue(new Promise((resolve) => { release = resolve; }));
      const user = await show();
      await user.click(button(en["skills.imp.do_import"]));
      cleanup();
      return (outcome: ImportOutcome) => act(async () => release(outcome));
    };
    const mount = async () => {
      render(<Skills />, { wrapper });
      await screen.findByRole("button", { name: en["skills.imp.btn"] });
      await screen.findByRole("switch", { name: "review-pr" });
      return document.querySelector<HTMLElement>("[data-import-status]")!;
    };

    it.each([["moved_added", imported()], ["moved_unfinished", { kind: "failed" } as ImportOutcome]] as const)("is said once by the next one, naming nothing: %s", async (key, outcome) => {
      const end = await start();
      await end(outcome);
      const status = await mount();
      await waitFor(() => expect(status.textContent).toBe(`${en[`skills.imp.${key}`]}${en["skills.imp.dismiss"]}`));
      expect(status).not.toHaveFocus();
      expect(document.querySelector("[data-imported]")).toBeNull();
      cleanup();
      expect(await mount()).toBeEmptyDOMElement();
    });

    it("is said by a screen that is already up again when it ends", async () => {
      const end = await start();
      const status = await mount();
      expect(status).toBeEmptyDOMElement();
      expect(screen.queryByRole("switch", { name: "weekly-report" })).toBeNull();
      vi.mocked(listSkills).mockResolvedValue({ kind: "ok", listing: withNew("weekly-report") });
      await end(imported());
      expect(status).toHaveTextContent(en["skills.imp.moved_added"]);
      await screen.findByRole("switch", { name: "weekly-report" });
      expect(document.querySelector("[data-imported]")).toBeNull();
    });

    it("stays when the task's folder only becomes known after the screen is up", async () => {
      const end = await start();
      await end(imported());
      useStore.setState(useStore.getInitialState(), true);
      render(<Skills />, { wrapper });
      await screen.findByText(en["skills.imp.moved_added"]);
      taskInfo();
      await screen.findByRole("switch", { name: "review-pr" });
      expect(screen.getByText(en["skills.imp.moved_added"])).toBeVisible();
      taskInfo("~/other");
      expect(screen.queryByText(en["skills.imp.moved_added"])).toBeNull();
    });
  });

  it("gives the normal result when the folder changes and comes back before the import ends", async () => {
    let release!: (value: ImportOutcome) => void;
    vi.mocked(importSkill).mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const user = await show();
    await user.click(button(en["skills.imp.do_import"]));
    taskInfo("~/other");
    taskInfo("~/shop");
    await act(async () => release(imported()));
    expect(document.querySelector("[data-import-status]")).toHaveTextContent(`${en["skills.imp.done"]} · weekly-report`);
    expect(screen.queryByText(en["skills.imp.moved_added"])).toBeNull();
  });

  it.each(["cancel", "Escape"])("closing the sheet by %s never puts its could-not-open alert on the page", async (way) => {
    vi.mocked(importSkill).mockResolvedValue(refused("too_large"));
    const user = await show();
    await user.click(button(en["skills.imp.do_import"]));
    await screen.findByRole("button", { name: en["skills.imp.choose_another"] });
    vi.mocked(pickSkill).mockResolvedValue({ kind: "failed" });
    await user.click(button(en["skills.imp.choose_another"]));
    await within(dialog()!).findByText(en["skills.imp.e_failed"]);
    const flashed: string[] = [];
    const seen = new MutationObserver((records) => {
      for (const node of records.flatMap((record) => [...record.addedNodes])) {
        if (node.textContent?.includes(en["skills.imp.e_failed"])) flashed.push(node.textContent);
      }
    });
    seen.observe(document.body, { childList: true, subtree: true });
    if (way === "cancel") await user.click(button(en["skills.imp.cancel"]));
    else await user.keyboard("{Escape}");
    seen.disconnect();
    expect(dialog()).toBeNull();
    expect(flashed).toEqual([]);
  });

  it("suggests a free name for a folder named like a built-in skill chela listed", async () => {
    vi.mocked(listSkills).mockResolvedValue({ kind: "ok", listing: { ...BASE, builtins: [{ name: "plan", enabled: true }] } });
    await show("plan");
    expect(field()).toHaveValue("plan-skill");
    expect(screen.getByText(en["skills.imp.name_adjusted"])).toBeVisible();
  });

  const imports = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(button(en["skills.imp.do_import"]));
    await waitFor(() => expect(dialog()).toBeNull());
  };

  it("a link holding the name is taken, with no Replace even for a listed project skill", async () => {
    vi.mocked(importSkill).mockResolvedValue(refused("name_link"));
    const user = await show("review-pr");
    await user.click(button(en["skills.imp.do_import"]));
    await screen.findByText(en["skills.imp.exists_b_other"]);
    expect(screen.queryByRole("button", { name: en["skills.imp.replace"] })).toBeNull();
  });

  it("says a dialog that did not open inside the sheet, and drops it with the sheet", async () => {
    vi.mocked(importSkill).mockResolvedValue(refused("too_large"));
    const user = await show();
    await user.click(button(en["skills.imp.do_import"]));
    await screen.findByRole("button", { name: en["skills.imp.choose_another"] });
    for (const [kind, text] of [["wait", en["skills.imp.wait"]], ["failed", en["skills.imp.e_failed"]]] as const) {
      vi.mocked(pickSkill).mockResolvedValue({ kind });
      await user.click(button(en["skills.imp.choose_another"]));
      expect(within(dialog()!).getByText(text)).toBeVisible();
      expect(screen.getAllByText(text)).toHaveLength(1);
    }
    await user.click(button(en["skills.imp.cancel"]));
    expect(screen.queryByText(en["skills.imp.e_failed"])).toBeNull();
  });

  it("a slow list never pulls focus from the notice", async () => {
    vi.mocked(importSkill).mockResolvedValue(imported());
    const user = await show();
    let listed!: () => void;
    vi.mocked(listSkills).mockReturnValue(new Promise((resolve) => { listed = () => resolve({ kind: "ok", listing: withNew("weekly-report") }); }));
    await imports(user);
    const status = document.querySelector("[data-import-status]");
    expect(status).toHaveFocus();
    await act(async () => listed());
    await screen.findByRole("switch", { name: "weekly-report" });
    expect(status).toHaveFocus();
  });

  it("says why a long name is refused before running, and how to fix it", async () => {
    const user = await show();
    for (const [name, key] of [["monthlysalesreport", "e_long_run"], ["monthly-sales-report-2026", "e_long_number"], ["123e4567-e89b-12d3-a456-426614174000", "e_uuid"]] as const) {
      await user.clear(field());
      await user.type(field(), name);
      await user.click(button(en["skills.imp.do_import"]));
      expect(screen.getByRole("alert")).toHaveTextContent(en[`skills.imp.${key}`]);
    }
    expect(importSkill).not.toHaveBeenCalled();
  });

  it("suggests a usable name and says so until it is changed", async () => {
    const user = await show("My Weekly Report");
    expect(field()).toHaveValue("my-weekly-report");
    expect(field()).toHaveAccessibleDescription(expect.stringContaining(en["skills.imp.name_adjusted"]) as unknown as string);
    await user.type(field(), "x");
    expect(screen.queryByText(en["skills.imp.name_adjusted"])).toBeNull();
  });

  it("notes that a chosen SKILL.md is copied alone, and names it after its folder", async () => {
    vi.mocked(pickSkill).mockResolvedValue({ kind: "picked", pick: 7, label: "SKILL.md", parent: "weekly-report" });
    taskInfo();
    render(<Skills />, { wrapper });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: en["skills.imp.btn"] }));
    await user.click(button(new RegExp(`^${en["skills.imp.pick_file"]}`)));
    expect(field()).toHaveValue("weekly-report");
    expect(within(dialog()!).getByText(en["skills.imp.only_this_file"])).toBeVisible();
    expect(dialog()!.querySelector("[data-scope-folder]")).toHaveTextContent(/^shop$/);
  });

  it("an import result clears the older on/off confirmation", async () => {
    vi.mocked(importSkill).mockResolvedValue(imported());
    vi.mocked(setSkill).mockResolvedValue({ kind: "done", enabled: false, changed: true });
    taskInfo();
    const user = await show();
    await user.click(button(en["skills.imp.cancel"]));
    await user.click(screen.getByRole("switch", { name: "review-pr" }));
    await screen.findByText(en["skills.sw.done_off"]);
    await user.click(button(en["skills.imp.btn"]));
    await user.click(button(new RegExp(`^${en["skills.imp.pick_folder"]}`)));
    await imports(user);
    expect(screen.queryByText(en["skills.sw.done_off"])).toBeNull();
  });

  it("a double click leaves the choices open, and a click on the scrim while importing keeps focus in the dialog", async () => {
    vi.mocked(importSkill).mockReturnValue(new Promise(() => {}));
    taskInfo();
    render(<Skills />, { wrapper });
    const user = userEvent.setup();
    await user.dblClick(await screen.findByRole("button", { name: en["skills.imp.btn"] }));
    vi.mocked(pickSkill).mockResolvedValue({ kind: "picked", pick: 7, label: "weekly-report" });
    await user.click(button(new RegExp(`^${en["skills.imp.pick_folder"]}`)));
    await user.click(await screen.findByRole("button", { name: en["skills.imp.do_import"] }));
    await user.click(document.querySelector("[data-dialog-scrim]")!);
    expect(button(en["skills.imp.importing"])).toHaveFocus();
  });

  it("Go to its switch works after the group was collapsed", async () => {
    vi.mocked(importSkill).mockResolvedValue(imported({ enabled: false }));
    const user = await show();
    vi.mocked(listSkills).mockResolvedValue({ kind: "ok", listing: withNew("weekly-report", false) });
    await imports(user);
    await screen.findByRole("switch", { name: "weekly-report" });
    await user.click(button(new RegExp(`^${en["skills.group_project_skills"]}`)));
    expect(screen.queryByRole("switch", { name: "weekly-report" })).toBeNull();
    await user.click(button(en["skills.imp.goto_switch"]));
    expect(screen.getByRole("switch", { name: "weekly-report" })).toHaveFocus();
  });

  it("says both that the old copy was replaced and that the skill is off", async () => {
    vi.mocked(importSkill).mockResolvedValue(imported({ replaced: true, enabled: false }));
    const user = await show("review-pr");
    await imports(user);
    const status = document.querySelector("[data-import-status]")!;
    expect(status).toHaveTextContent(en["skills.imp.done_rep_off"]);
    expect(status).toHaveTextContent(en["skills.imp.done_rep_off_note"]);
    expect(button(en["skills.imp.goto_switch"])).toBeVisible();
  });

  it.each([["a run that did not finish", { kind: "failed" } as ImportOutcome], ["exists", refused("exists")]])("reads the list again after %s", async (_name, outcome) => {
    vi.mocked(importSkill).mockResolvedValue(outcome);
    const user = await show();
    const before = vi.mocked(listSkills).mock.calls.length;
    await user.click(button(en["skills.imp.do_import"]));
    await waitFor(() => expect(vi.mocked(listSkills).mock.calls.length).toBeGreaterThan(before));
  });

  it("closes the sheet when the task's folder changes", async () => {
    await show();
    taskInfo("~/other");
    expect(dialog()).toBeNull();
  });

  it("ignores a choice that arrives after the task's folder changed", async () => {
    let choose!: () => void;
    vi.mocked(pickSkill).mockReturnValue(new Promise((resolve) => { choose = () => resolve({ kind: "picked", pick: 7, label: "late" }); }));
    taskInfo();
    render(<Skills />, { wrapper });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: en["skills.imp.btn"] }));
    await user.click(button(new RegExp(`^${en["skills.imp.pick_folder"]}`)));
    taskInfo("~/other");
    await act(async () => choose());
    expect(dialog()).toBeNull();
  });

  it("a switch change ends the New highlight", async () => {
    vi.mocked(importSkill).mockResolvedValue(imported());
    vi.mocked(setSkill).mockResolvedValue({ kind: "done", enabled: false, changed: true });
    const user = await show();
    vi.mocked(listSkills).mockResolvedValue({ kind: "ok", listing: withNew("weekly-report") });
    await imports(user);
    await screen.findByRole("switch", { name: "weekly-report" });
    expect(document.querySelector("[data-imported]")).not.toBeNull();
    await user.click(screen.getByRole("switch", { name: "review-pr" }));
    expect(document.querySelector("[data-imported]")).toBeNull();
  });

  it("marks only the project skill as New, not a command of the same name", async () => {
    vi.mocked(importSkill).mockResolvedValue(imported());
    const user = await show("deploy");
    vi.mocked(listSkills).mockResolvedValue({ kind: "ok", listing: withNew("deploy") });
    await imports(user);
    await waitFor(() => expect(screen.getAllByRole("switch", { name: "deploy" })).toHaveLength(2));
    expect(document.querySelectorAll("[data-imported]")).toHaveLength(1);
  });

  it.each([[true, "skills.imp.add", "skills.add"], [false, "skills.add", "skills.imp.add"]] as const)("how to add a skill, import supported %s", async (can, shown, hidden) => {
    vi.mocked(canImportSkills).mockResolvedValue(can);
    taskInfo();
    render(<Skills />, { wrapper });
    await screen.findByRole("switch", { name: "review-pr" });
    await waitFor(() => expect(screen.getByText(en[shown])).toBeVisible());
    expect(screen.queryByText(en[hidden])).toBeNull();
  });
});
