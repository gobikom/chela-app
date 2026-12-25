import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { TaskOwner } from "../bridge/owner";
import { createTaskStore, type Step } from "../bridge/store";
import i18n from "../i18n";
import en from "../i18n/en.json";
import th from "../i18n/th.json";
import { AppShell, useSection } from "../layout/AppShell";
import { expectNoA11yViolations } from "../test/axe";
import { TurnSteps } from "./TurnSteps";

// "Loaded skill: name" (chela's skill_loaded): a step that opens to the skill's description and leads to the Skills page.
const useStore = createTaskStore();
const SKILLS = { items: [{ name: "deploy", source: "project_skills" as const }, { name: "plan", source: "other" as const }, { name: "lint", source: "project_commands" as const }], hidden: 0 };
const apply = (event: Parameters<ReturnType<typeof useStore.getState>["apply"]>[0]) => act(() => useStore.getState().apply(event));
const loaded = (subject: string, over: Partial<Step> = {}): Step => ({ id: `skill_loaded-${subject}`, name: "skill_loaded", detail: { kind: "skill", subject }, status: "ok", startedAt: 1, endedAt: 2, ...over });
const answer = (body: object) => apply({ type: "skill_info", id: useStore.getState().skillOut!.id, ...body } as never);

function Where() {
  const { section, show } = useSection();
  return <><p data-testid="where">{section}</p><button type="button" onClick={() => show("skills")}>rail skills</button><button type="button" onClick={() => show("tasks")}>rail tasks</button></>;
}
const view = (steps: Step[], running = true) => render(
  <AppShell><TaskOwner store={useStore}>
    <TurnSteps steps={steps} summary={running ? null : { seconds: 2, steps: steps.length, failed: 0 }} running={running} since={running ? 1 : null} status={null} clean />
    <Where />
  </TaskOwner></AppShell>,
);

beforeEach(async () => {
  await i18n.changeLanguage("en");
  useStore.setState(useStore.getInitialState(), true);
  apply({ type: "task_info", folder: "~/shop", sandbox: null, model: "gpt-6.2-sol", provider: "chatgpt", skills: 3, connectors: 0, confined: true, skill_list: SKILLS, skill_details: true });
});

describe("Loaded skill step", () => {
  it("reads 'Loaded skill: name' and starts closed", () => {
    view([loaded("deploy")]);
    const row = screen.getByRole("button", { name: "Loaded skill: deploy" });
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(useStore.getState().skillOut).toBeNull();
    expect(screen.queryByText(en["chat.step.skill_loaded_open"])).toBeNull();
  });

  it("opening it reads the description the way the Skills page does, then shows it as text with its source", async () => {
    const u = userEvent.setup();
    view([loaded("deploy")]);
    await u.click(screen.getByRole("button", { name: "Loaded skill: deploy" }));
    expect(useStore.getState().skillOut).toMatchObject({ name: "deploy" });
    expect(screen.getByText(en["skills.desc_loading"])).toBeInTheDocument();
    answer({ status: "ok", description: "Build it <b>and</b> ship it to staging." });
    expect(await screen.findByText("Build it <b>and</b> ship it to staging.")).toBeInTheDocument();
    expect(document.querySelector("b")).toBeNull();
    expect(screen.getByText(en["skills.source_project_skills"])).toBeInTheDocument();
    expect(screen.getByText(en["skills.desc_note"])).toBeInTheDocument();
    // Closing it frees the shared slot.
    await u.click(screen.getByRole("button", { name: "Loaded skill: deploy" }));
    expect(useStore.getState().skillDetail).toBeNull();
  });

  it("says so when the skill has no description, cannot be read, or has no known file", async () => {
    const u = userEvent.setup();
    view([loaded("deploy"), loaded("plan"), loaded("lint")]);
    await u.click(screen.getByRole("button", { name: "Loaded skill: deploy" }));
    answer({ status: "none" });
    expect(await screen.findByText(en["skills.desc_none"])).toBeInTheDocument();
    await u.click(screen.getByRole("button", { name: "Loaded skill: lint" }));
    answer({ status: "unavailable" });
    expect(await screen.findByText(en["chat.step.skill_loaded_unavailable"])).toBeInTheDocument();
    // A skill chela listed from "another source" has no file this app can read: no request is made.
    await u.click(screen.getByRole("button", { name: "Loaded skill: plan" }));
    expect(useStore.getState().skillOut).toBeNull();
    expect(screen.getByText(en["skills.desc_other"])).toBeInTheDocument();
  });

  it("'Open in Skills' leads to the Skills page with this skill's details open", async () => {
    const u = userEvent.setup();
    view([loaded("deploy")]);
    expect(screen.getByTestId("where")).toHaveTextContent("tasks");
    await u.click(screen.getByRole("button", { name: "Loaded skill: deploy" }));
    answer({ status: "ok", description: "Ships it." });
    await u.click(screen.getByRole("button", { name: en["chat.step.skill_loaded_open"] }));
    expect(screen.getByTestId("where")).toHaveTextContent("skills");
    expect(useStore.getState().skillDetail).toMatchObject({ name: "deploy" });
  });

  it("when the turn ends and the row folds away, the details view this row asked for is closed", async () => {
    const u = userEvent.setup();
    const steps = [loaded("deploy")];
    const { rerender } = view(steps);
    await u.click(screen.getByRole("button", { name: "Loaded skill: deploy" }));
    expect(useStore.getState().skillDetail).toMatchObject({ name: "deploy" });
    const done = (running: boolean) => (
      <AppShell><TaskOwner store={useStore}>
        <TurnSteps steps={steps} summary={running ? null : { seconds: 2, steps: 1, failed: 0 }} running={running} since={running ? 1 : null} status={null} clean />
        <Where />
      </TaskOwner></AppShell>
    );
    rerender(done(false));
    expect(useStore.getState().skillDetail).toBeNull();
  });

  it("a details view handed to the Skills page survives the row folding away", async () => {
    const u = userEvent.setup();
    const steps = [loaded("deploy")];
    const tree = (running: boolean) => (
      <AppShell><TaskOwner store={useStore}>
        <TurnSteps steps={steps} summary={running ? null : { seconds: 2, steps: 1, failed: 0 }} running={running} since={running ? 1 : null} status={null} clean />
      </TaskOwner></AppShell>
    );
    const { rerender } = render(tree(true));
    await u.click(screen.getByRole("button", { name: "Loaded skill: deploy" }));
    await u.click(screen.getByRole("button", { name: en["chat.step.skill_loaded_open"] }));
    rerender(tree(false));
    expect(useStore.getState().skillDetail).toMatchObject({ name: "deploy" });
  });

  it("does not close a details view the Skills page opened after this row's own (even for the same skill)", async () => {
    const u = userEvent.setup();
    view([loaded("deploy"), loaded("lint")]);
    await u.click(screen.getByRole("button", { name: "Loaded skill: deploy" }));
    answer({ status: "ok", description: "Ships it." });
    // The Skills page opens the same skill afresh.
    act(() => useStore.getState().skillAsk("deploy"));
    await u.click(screen.getByRole("button", { name: "Loaded skill: deploy" }));
    expect(useStore.getState().skillDetail).toMatchObject({ name: "deploy" });
    // A request of another row stays too, whichever row folds.
    await u.click(screen.getByRole("button", { name: "Loaded skill: lint" }));
    act(() => useStore.getState().skillAsk("deploy"));
    await u.click(screen.getByRole("button", { name: "Loaded skill: lint" }));
    expect(useStore.getState().skillDetail).toMatchObject({ name: "deploy" });
  });

  it("opening again after handing over to Skills is a request of the row's own, and closes with it", async () => {
    const u = userEvent.setup();
    view([loaded("deploy")]);
    const row = () => screen.getByRole("button", { name: "Loaded skill: deploy" });
    await u.click(row());
    await u.click(screen.getByRole("button", { name: en["chat.step.skill_loaded_open"] }));
    await u.click(screen.getByRole("button", { name: "rail tasks" })); // back on the task
    await u.click(row()); // fold
    expect(useStore.getState().skillDetail).toMatchObject({ name: "deploy" }); // the Skills page's
    await u.click(row()); // open again: a new request of its own
    await u.click(row());
    expect(useStore.getState().skillDetail).toBeNull();
  });

  it("keeps what it read when the shared slot moves to another skill", async () => {
    const u = userEvent.setup();
    view([loaded("deploy")]);
    await u.click(screen.getByRole("button", { name: "Loaded skill: deploy" }));
    answer({ status: "ok", description: "Ships it." });
    expect(await screen.findByText("Ships it.")).toBeInTheDocument();
    act(() => useStore.getState().skillAsk("lint"));
    expect(screen.getByText("Ships it.")).toBeInTheDocument();
  });

  describe("a skill from another source (no file to read: the ask is not sent, but it is still an ask)", () => {
    const fold = (steps: Step[]) => (
      <AppShell><TaskOwner store={useStore}>
        <TurnSteps steps={steps} summary={{ seconds: 2, steps: steps.length, failed: 0 }} running={false} since={null} status={null} clean />
        <Where />
      </TaskOwner></AppShell>
    );

    it("its own ask is closed on fold and when the turn ends", async () => {
      const u = userEvent.setup();
      const steps = [loaded("plan")];
      view(steps);
      await u.click(screen.getByRole("button", { name: "Loaded skill: plan" }));
      expect(useStore.getState().skillDetail).toMatchObject({ name: "plan", status: "none" });
      await u.click(screen.getByRole("button", { name: "Loaded skill: plan" }));
      expect(useStore.getState().skillDetail).toBeNull();
      await u.click(screen.getByRole("button", { name: "Loaded skill: plan" }));
      expect(useStore.getState().skillDetail).not.toBeNull();
    });

    it("never closes the same skill's view the Skills page opened after it, on fold or on turn end", async () => {
      const u = userEvent.setup();
      const steps = [loaded("plan")];
      const { rerender } = view(steps);
      await u.click(screen.getByRole("button", { name: "Loaded skill: plan" }));
      act(() => useStore.getState().skillAsk("plan", false)); // the Skills page opens the same skill
      await u.click(screen.getByRole("button", { name: "Loaded skill: plan" }));
      expect(useStore.getState().skillDetail).toMatchObject({ name: "plan" });
      await u.click(screen.getByRole("button", { name: "Loaded skill: plan" }));
      act(() => useStore.getState().skillAsk("plan", false));
      rerender(fold(steps)); // the turn ended: the open row folds away
      expect(useStore.getState().skillDetail).toMatchObject({ name: "plan" });
    });
  });

  it("when another screen is up, the row folding away leaves the slot alone even if the row opened it", async () => {
    const u = userEvent.setup();
    const steps = [loaded("deploy")];
    const { rerender } = view(steps);
    await u.click(screen.getByRole("button", { name: "Loaded skill: deploy" }));
    await u.click(screen.getByRole("button", { name: "rail skills" }));
    expect(screen.getByTestId("where")).toHaveTextContent("skills");
    rerender(
      <AppShell><TaskOwner store={useStore}>
        <TurnSteps steps={steps} summary={{ seconds: 2, steps: 1, failed: 0 }} running={false} since={null} status={null} clean />
        <Where />
      </TaskOwner></AppShell>,
    );
    expect(useStore.getState().skillDetail).toMatchObject({ name: "deploy" });
  });

  it("an ordinary skill tool call stays a plain 'Used the deploy skill' row", () => {
    view([{ id: "s", name: "skill", detail: { kind: "skill", subject: "deploy" }, status: "ok", startedAt: 1, endedAt: 2 }]);
    expect(screen.getByText("Used the deploy skill")).toBeInTheDocument();
    expect(within(screen.getByRole("list", { name: "Steps" })).queryByRole("button")).toBeNull();
  });

  it("is worded in Thai and has no axe violations, closed or open", async () => {
    const u = userEvent.setup();
    await i18n.changeLanguage("th");
    const { container } = view([loaded("deploy")]);
    await u.click(screen.getByRole("button", { name: `${th["chat.step.skill_loaded"].replace("{{subject}}", "deploy")}` }));
    answer({ status: "ok", description: "สร้างแล้วส่งขึ้นไซต์ staging" });
    expect(await screen.findByRole("button", { name: th["chat.step.skill_loaded_open"] })).toBeInTheDocument();
    await expectNoA11yViolations(container);
  });
});
