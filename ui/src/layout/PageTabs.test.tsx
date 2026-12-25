import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import { AppShell, TaskView, useSection } from "./AppShell";
import { OffersHistory } from "../test/offers-history";

beforeEach(async () => { await i18n.changeLanguage("en"); });

function Go({ to }: { to: "skills" | "instructions" | "connectors" | "ai_services" }) {
  const { show } = useSection();
  const [n, setN] = useState(0);
  return <button type="button" onClick={() => { show(to, { focusHeading: true }); setN(n + 1); }}>go {to}</button>;
}

async function open(name: string) {
  const user = userEvent.setup();
  render(<AppShell><OffersHistory /><Go to="skills" /><Go to="instructions" /><Go to="connectors" /><Go to="ai_services" /><TaskView><p>task</p></TaskView></AppShell>);
  await user.click(within(screen.getByRole("navigation", { name: "App sections" })).getByRole("button", { name }));
  return user;
}

it("Settings: one h1, five page tabs with Instructions after AI services, arrows/Home/End", async () => {
  const user = await open("Settings");
  expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual(["Settings"]);
  const tabs = screen.getAllByRole("tab");
  expect(tabs.map((t) => t.textContent)).toEqual(["AI services", "Instructions", "Safety", "Language & display", "Chat history", "About"]);
  expect(tabs[0]).toHaveAttribute("aria-selected", "true");
  tabs[0]!.focus();
  await user.keyboard("{ArrowRight}");
  expect(tabs[1]).toHaveFocus();
  expect(screen.getByRole("tabpanel", { name: "Instructions" })).toHaveTextContent("~/.claude/CLAUDE.md");
  await user.keyboard("{End}");
  expect(tabs[5]).toHaveFocus();
  await user.keyboard("{ArrowRight}");
  expect(tabs[0]).toHaveFocus();
  expect(tabs.map((t) => t.getAttribute("tabindex"))).toEqual(["0", "-1", "-1", "-1", "-1", "-1"]);
});

it("Skills has a Skills and an Agents tab; Connectors is a screen of its own with one h1 and no page tabs", async () => {
  const user = await open("Skills");
  expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual(["Skills and agents"]);
  const tabs = screen.getAllByRole("tab");
  expect(tabs.map((t) => t.textContent)).toEqual(["Skills", "Agents"]);
  expect(tabs[0]).toHaveAttribute("aria-selected", "true");
  await user.click(tabs[1]!);
  expect(tabs[1]).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("tabpanel", { name: "Agents" })).toHaveTextContent("No agent list for this task.");
  await user.click(within(screen.getByRole("navigation", { name: "App sections" })).getByRole("button", { name: "Connectors" }));
  expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual(["Connectors"]);
  expect(screen.getByText("chela mcp list")).toBeInTheDocument();
});

it("Settings: AI services, Instructions, Safety, Language & display, About, each reachable and nothing invented", async () => {
  const user = await open("Settings");
  expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["AI services", "Instructions", "Safety", "Language & display", "Chat history", "About"]);
  expect(screen.getByRole("tabpanel", { name: "AI services" })).toHaveTextContent("Set up one or more services, then choose a model when you start a task.");
  await user.click(screen.getByRole("tab", { name: "Safety" }));
  expect(screen.getByRole("tabpanel", { name: "Safety" })).toHaveTextContent(/Safety levels can't be chosen on this computer yet\./);
  await user.click(screen.getByRole("tab", { name: "Language & display" }));
  expect(screen.getByRole("radiogroup", { name: "Language" })).toBeInTheDocument();
  expect(screen.getByText("Dark")).toBeInTheDocument();
  await user.click(screen.getByRole("tab", { name: "About" }));
  expect(screen.getByText(/chela app 0\./)).toBeInTheDocument();
  expect(screen.getByText("More settings are coming soon.")).toBeInTheDocument();
});

it("an in-page button opens the AI services tab of Settings and moves focus to the page heading", async () => {
  const user = await open("Skills");
  await user.click(screen.getByRole("button", { name: "go ai_services" }));
  expect(screen.getByRole("tab", { name: "AI services" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toHaveFocus();
  await user.click(screen.getByRole("button", { name: "go instructions" }));
  expect(screen.getByRole("tab", { name: "Instructions" })).toHaveAttribute("aria-selected", "true");
});

it("switching screens keeps Settings' own tab", async () => {
  const user = await open("Settings");
  await user.click(screen.getByRole("tab", { name: "About" }));
  await user.click(within(screen.getByRole("navigation", { name: "App sections" })).getByRole("button", { name: "Skills" }));
  expect(screen.getByRole("heading", { level: 1, name: "Skills and agents" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  expect(screen.getByRole("tab", { name: "About" })).toHaveAttribute("aria-selected", "true");
});

it("only the selected tab points at a panel, and that panel exists (no aria-controls to missing ids)", async () => {
  const user = await open("Settings");
  for (const tab of screen.getAllByRole("tab")) {
    const controls = tab.getAttribute("aria-controls");
    if (tab.getAttribute("aria-selected") === "true") expect(document.getElementById(controls!)).toHaveAttribute("role", "tabpanel");
    else expect(controls).toBeNull();
  }
  await user.click(screen.getByRole("tab", { name: "About" }));
  const about = screen.getByRole("tab", { name: "About" });
  expect(document.getElementById(about.getAttribute("aria-controls")!)).toHaveAccessibleName("About");
  expect(screen.getByRole("tab", { name: "AI services" })).not.toHaveAttribute("aria-controls");
});
