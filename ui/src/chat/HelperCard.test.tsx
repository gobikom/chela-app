import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Helper, Step } from "../bridge/store";
import i18n from "../i18n";
import { HelperAnnouncer, HelpersContext, type HelpersView } from "./HelperCard";
import { TurnSteps } from "./TurnSteps";

const NOW = 1_000_000;
const step = (id: string, over: Partial<Step> = {}): Step => ({ id, name: "agent", detail: { kind: "agent" }, status: "running", startedAt: NOW - 42_000, endedAt: null, ...over });
const helper = (number: number, over: Partial<Helper> = {}): Helper => ({
  number, kind: "explore", model: "agent/claude-sonnet-5", status: "running", startedAt: NOW - 42_000, endedAt: null, durationSecs: null,
  step: `t${number}`, agent: null, tools: null, last: null, description: "Find where totals are calculated", prompt: "Look in src/checkout.", answer: null, background: false, ...over,
});
const view = (helpers: Helper[], over: Partial<HelpersView> = {}): HelpersView => ({ helpers, request: null, consume: () => {}, model: (id) => (id === null ? "—" : id.replace("agent/", "")), ...over });
const turn = (steps: Step[], helpers: Helper[], over: Partial<HelpersView> = {}, running = true) => (
  <HelpersContext.Provider value={view(helpers, over)}>
    <TurnSteps steps={steps} summary={running ? null : { seconds: 3, steps: steps.length, failed: 0 }} running={running} since={running ? NOW - 12_000 : null} status={null} clean />
    <HelperAnnouncer />
  </HelpersContext.Provider>
);

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe("the live helper card", () => {
  it("shows what runs: the kind, the model's description and 'Running · N tools · last: search · 0:42'", () => {
    render(turn([step("t0")], [helper(0, { tools: 7, last: "search" })]));
    const card = screen.getByRole("button", { name: /Explore helper/ });
    expect(card).toHaveTextContent("Find where totals are calculated");
    expect(card).toHaveTextContent("Running · 7 tools · last: search · 0:42");
    expect(card).toHaveAttribute("aria-expanded", "false");
  });

  it("says only the state and the time before chela has reported any counts, and '1 tool' in the singular", () => {
    const { rerender } = render(turn([step("t0")], [helper(0)]));
    expect(screen.getByRole("button", { name: /Explore helper/ })).toHaveTextContent(/Running · 0:42$/);
    rerender(turn([step("t0")], [helper(0, { tools: 1, last: "read" })]));
    expect(screen.getByRole("button", { name: /Explore helper/ })).toHaveTextContent("Running · 1 tool · last: read · 0:42");
  });

  it("names a custom agent in its own words only when the bridge sent one, else 'Custom helper'", () => {
    render(turn([step("t0"), step("t1")], [helper(0, { kind: "custom", agent: "code-reviewer" }), helper(1, { kind: "custom" })]));
    expect(screen.getByRole("button", { name: /code-reviewer/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Custom helper/ })).toBeInTheDocument();
  });

  it("runs several helpers in parallel, each card with its own state", () => {
    render(turn([step("t0"), step("t1"), step("t2", { status: "ok", endedAt: NOW })], [
      helper(0, { tools: 2, last: "read" }), helper(1, { kind: "general", tools: 5, last: "web", description: "Check the docs" }),
      helper(2, { status: "ok", durationSecs: 73, tools: 9, answer: "done" }),
    ]));
    const cards = document.querySelectorAll("[data-helper-card]");
    expect([...cards].map((c) => c.getAttribute("data-helper-card"))).toEqual(["running", "running", "ok"]);
    // The name of a card is its kind and description only; the state and the clock are its description, so a ticking clock never renames it.
    const first = screen.getAllByRole("button", { name: /Explore helper/ })[0]!;
    expect(first).not.toHaveAccessibleName(/Running|0:/);
    expect(first).toHaveAccessibleDescription(/^Running/);
    const lines = [...document.querySelectorAll("[data-helper-line]")].map((l) => l.textContent);
    expect(lines.filter((l) => /^Running/.test(l ?? ""))).toHaveLength(2);
    expect(lines[2]).toMatch(/^Done · 1:13/);
  });

  it("shows the background copy, not 'pending', for a background helper", async () => {
    vi.useRealTimers();
    render(turn([step("t0")], [helper(0, { background: true })]));
    screen.getByRole("button", { name: /Explore helper/ }).focus();
    await userEvent.setup().keyboard("{Enter}");
    expect(screen.getByText("Runs in the background. Its answer goes back to chela, not here.")).toBeInTheDocument();
  });

  it("shows an answer whenever there is one, even when the helper did not end ok", async () => {
    vi.useRealTimers();
    render(turn([step("t0", { status: "ok", endedAt: NOW })], [helper(0, { status: "timeout", answer: "Partial result." })]));
    screen.getByRole("button", { name: /Explore helper/ }).focus();
    await userEvent.setup().keyboard("{Enter}");
    expect(screen.getByText("Partial result.")).toBeInTheDocument();
  });

  it("matches the newest helper when a step id was reused", () => {
    render(turn([step("t0")], [helper(0, { step: "t0", description: "Old one", answer: null }), helper(1, { step: "t0", description: "New one" })]));
    expect(screen.getByRole("button", { name: /New one/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Old one/ })).toBeNull();
  });

  it("every end state is said in words, not by colour alone", () => {
    const cases: [Helper["status"], string][] = [["error", "Failed"], ["timeout", "Timed out"], ["interrupted", "Stopped"], ["stopped", "Stopped"], ["other", "Unknown"]];
    for (const [status, word] of cases) {
      const { unmount } = render(turn([step("t0", { status: "error" })], [helper(0, { status, durationSecs: 20 })]));
      expect(screen.getByRole("button", { name: /Explore helper/ }), word).toHaveTextContent(`${word} · 0:20`);
      unmount();
    }
  });

  it("a background helper that is not known to have ended reads 'Moved to the background' with a still mark, not Stopped", async () => {
    vi.useRealTimers();
    const { container } = render(turn([step("t0", { status: "stopped" })], [helper(0, { status: "background", background: true, endedAt: NOW - 1_000 })], {}, false));
    await userEvent.setup().click(screen.getByRole("button", { name: /Worked for/ }));
    const card = screen.getByRole("button", { name: /Explore helper/ });
    expect(card).toHaveTextContent("Moved to the background");
    expect(card).not.toHaveTextContent("Stopped");
    expect(container.querySelector(".animate-spin")).toBeNull();
    expect(container.querySelector("[data-helper-card=background]")).not.toBeNull();
    // Its mark is neither the stopped square nor a spinner.
    const mark = card.querySelector("span[aria-hidden=true]")!;
    expect(mark.textContent).toBe("→");
    expect(mark.textContent).not.toBe("■");
  });

  it("the details show a model id the app does not list as sent, truncated with the whole id in a tooltip", async () => {
    vi.useRealTimers();
    const id = "agent/some-model-the-app-does-not-list-1234567890";
    render(turn([step("t0")], [helper(0, { model: id })], { model: (m) => (m === null ? "—" : m) }));
    await userEvent.setup().click(screen.getByRole("button", { name: /Explore helper/ }));
    const shown = screen.getByText(id);
    expect(shown).toHaveAttribute("title", id);
    expect(shown.className).toContain("truncate");
  });

  it("opens in place with Enter, keeps focus on the header and shows Asked, Answer, Model, Time, Tools used and Status", async () => {
    vi.useRealTimers();
    const user = userEvent.setup();
    render(turn([step("t0", { status: "ok", endedAt: NOW })], [helper(0, { status: "ok", durationSecs: 73, tools: 9, answer: "Found 5 TODOs." })], {}, false));
    await user.click(screen.getByRole("button", { name: /Worked for/ }));
    const head = screen.getByRole("button", { name: /Explore helper/ });
    head.focus();
    await user.keyboard("{Enter}");
    expect(head).toHaveAttribute("aria-expanded", "true");
    expect(head).toHaveFocus();
    const details = screen.getByRole("group", { name: "Helper details" });
    expect(within(details).getByText("Asked")).toBeInTheDocument();
    expect(within(details).getByText("Look in src/checkout.")).toBeInTheDocument();
    expect(within(details).getByText("Found 5 TODOs.")).toBeInTheDocument();
    const terms = [...details.querySelectorAll("dt")].map((d) => d.textContent);
    expect(terms).toEqual(["Model", "Time", "Tools used", "Status"]);
    expect([...details.querySelectorAll("dd")].map((d) => d.textContent)).toEqual(["claude-sonnet-5", "1:13", "9", "Done"]);
    await user.keyboard("{Enter}");
    expect(head).toHaveAttribute("aria-expanded", "false");
  });

  it("draws the model's text as text only, never as markup", async () => {
    vi.useRealTimers();
    const user = userEvent.setup();
    const evil = "<img src=x onerror=alert(1)> <b>bold</b> **md** [l](http://x)";
    render(turn([step("t0", { status: "ok" })], [helper(0, { status: "ok", description: evil, prompt: evil, answer: evil })]));
    await user.click(screen.getByRole("button", { name: /Explore helper/ }));
    expect(document.querySelector("[data-helper-card] img, [data-helper-card] b, [data-helper-card] a")).toBeNull();
    expect(screen.getAllByText(evil, { exact: false }).length).toBeGreaterThanOrEqual(3);
  });

  it("says why there is no answer: not yet, did not finish, or none sent", async () => {
    vi.useRealTimers();
    const user = userEvent.setup();
    const { rerender } = render(turn([step("t0")], [helper(0)]));
    await user.click(screen.getByRole("button", { name: /Explore helper/ }));
    expect(screen.getByText("No answer yet. It appears here when the helper finishes.")).toBeInTheDocument();
    rerender(turn([step("t0", { status: "error" })], [helper(0, { status: "error" })]));
    expect(screen.getByText("No answer: the helper did not finish.")).toBeInTheDocument();
    rerender(turn([step("t0", { status: "ok" })], [helper(0, { status: "ok" })]));
    expect(screen.getByText("No answer to show.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
  });

  it("a long prompt shows its first lines until Show all (aria-expanded, aria-controls)", async () => {
    vi.useRealTimers();
    const user = userEvent.setup();
    const prompt = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n");
    render(turn([step("t0")], [helper(0, { prompt })]));
    await user.click(screen.getByRole("button", { name: /Explore helper/ }));
    const toggle = screen.getByRole("button", { name: "Show all" });
    const text = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(text.className).toContain("line-clamp-4");
    await user.click(toggle);
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
    expect(text.className).not.toContain("line-clamp-4");
    expect(screen.getByRole("button", { name: "Show less" })).toHaveFocus();
  });

  it("a short prompt has no Show all", async () => {
    vi.useRealTimers();
    render(turn([step("t0")], [helper(0)]));
    screen.getByRole("button", { name: /Explore helper/ }).focus();
    await userEvent.setup().keyboard("{Enter}");
    expect(screen.queryByRole("button", { name: /Show/ })).toBeNull();
  });

  it("Copy puts the answer on the clipboard and says Copied once, politely", async () => {
    vi.useRealTimers();
    const user = userEvent.setup();
    const written: string[] = [];
    // userEvent.setup() installs its own clipboard stub: replace it after setup.
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (t: string) => { written.push(t); return Promise.resolve(); } } });
    render(turn([step("t0", { status: "ok" })], [helper(0, { status: "ok", answer: "Answer text\nline 2" })]));
    await user.click(screen.getByRole("button", { name: /Explore helper/ }));
    await user.click(screen.getByRole("button", { name: "Copy" }));
    expect(written).toEqual(["Answer text\nline 2"]);
    const status = await screen.findByText("Copied");
    expect(status).toHaveAttribute("role", "status");
  });

  it("Copy that the system refuses says so", async () => {
    vi.useRealTimers();
    const user = userEvent.setup();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: () => Promise.reject(new Error("no")) } });
    render(turn([step("t0", { status: "ok" })], [helper(0, { status: "ok", answer: "x" })]));
    await user.click(screen.getByRole("button", { name: /Explore helper/ }));
    await user.click(screen.getByRole("button", { name: "Copy" }));
    expect(await screen.findByText(/Couldn't copy/)).toBeInTheDocument();
  });

  it("a Show in chat request opens that card, puts focus on its header and is consumed", () => {
    const consume = vi.fn();
    const steps = [step("t0"), step("t1")];
    const helpers = [helper(0), helper(1, { description: "Second one" })];
    const { rerender } = render(turn(steps, helpers));
    rerender(turn(steps, helpers, { request: { id: "t1", n: 1 }, consume }));
    const second = screen.getByRole("button", { name: /Second one/ });
    expect(second).toHaveAttribute("aria-expanded", "true");
    expect(second).toHaveFocus();
    expect(consume).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /Find where totals/ })).toHaveAttribute("aria-expanded", "false");
  });

  it("a Show in chat request for a finished turn opens the summary first, then the card", () => {
    const consume = vi.fn();
    const steps = [step("t0", { status: "ok" })];
    const helpers = [helper(0, { status: "ok", durationSecs: 5 })];
    const { rerender } = render(turn(steps, helpers, {}, false));
    expect(screen.queryByRole("button", { name: /Explore helper/ })).toBeNull();
    rerender(turn(steps, helpers, { request: { id: "t0", n: 1 }, consume }, false));
    expect(screen.getByRole("button", { name: /Explore helper/ })).toHaveAttribute("aria-expanded", "true");
    expect(consume).toHaveBeenCalled();
  });

  it("an agent step with no helper stays a plain row", () => {
    render(turn([step("zz")], []));
    expect(screen.getByRole("listitem")).toHaveTextContent("Asking a helper");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("reads in Thai", async () => {
    await act(async () => { await i18n.changeLanguage("th"); });
    render(turn([step("t0")], [helper(0, { tools: 3, last: "search" })]));
    expect(screen.getByRole("button", { name: /ผู้ช่วยสำรวจ/ })).toHaveTextContent("กำลังทำงาน · 3 เครื่องมือ · ล่าสุด: ค้นหา · 0:42");
  });
});

describe("what a screen reader is told", () => {
  it("progress and the ticking clock are plain text: no live region sits inside a card", () => {
    render(turn([step("t0")], [helper(0, { tools: 7, last: "search" })]));
    expect(document.querySelector("[data-helper-card] [aria-live], [data-helper-card] [role=status], [data-helper-card] [role=timer]")).toBeNull();
  });

  it("announces a start and an end, once each, and never a progress update", async () => {
    const steps = [step("t0")];
    const { rerender } = render(turn(steps, []));
    const line = () => document.querySelector("[data-helper-announce]")!.textContent;
    expect(line()).toBe("");
    rerender(turn(steps, [helper(0)]));
    expect(line()).toBe("Helper started: Find where totals are calculated");
    for (let tools = 1; tools <= 4; tools++) rerender(turn(steps, [helper(0, { tools, last: "read" })]));
    expect(line()).toBe("Helper started: Find where totals are calculated");
    rerender(turn(steps, [helper(0, { tools: 4, last: "read", status: "ok", durationSecs: 7 })]));
    expect(line()).toBe("Helper finished: Find where totals are calculated");
    rerender(turn(steps, [helper(0, { tools: 4, status: "ok", durationSecs: 7, answer: "x" })]));
    expect(line()).toBe("Helper finished: Find where totals are calculated");
    expect(document.querySelector("[data-helper-announce]")).toHaveAttribute("role", "status");
  });

  it("says a failure and a time-out in their own words, and does not read helpers that were already there", () => {
    const steps = [step("t0"), step("t1")];
    const { rerender } = render(turn(steps, [helper(0)]));
    const line = () => document.querySelector("[data-helper-announce]")!.textContent;
    expect(line()).toBe("");
    rerender(turn(steps, [helper(0, { status: "error" }), helper(1)]));
    expect(line()).toBe("Helper failed: Find where totals are calculated Helper started: Find where totals are calculated");
    rerender(turn(steps, [helper(0, { status: "error" }), helper(1, { status: "timeout" })]));
    expect(line()).toBe("Helper timed out: Find where totals are calculated");
  });
});
