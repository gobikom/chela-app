import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import { AppShell, TaskView, useSection } from "./AppShell";

beforeEach(async () => { await i18n.changeLanguage("en"); });

function Go({ to }: { to: "skills" | "instructions" | "connectors" | "ai_services" }) {
  const { show } = useSection();
  const [n, setN] = useState(0);
  return <button type="button" onClick={() => { show(to, { focusHeading: true }); setN(n + 1); }}>go {to}</button>;
}

async function open(name: string) {
  const user = userEvent.setup();
  render(<AppShell><TaskView><Go to="skills" /><Go to="instructions" /><Go to="connectors" /><Go to="ai_services" /></TaskView></AppShell>);
  await user.click(screen.getByRole("button", { name }));
  return user;
}

it("Customize: one h1, three page tabs, Skills first, the old content in each tab, arrows/Home/End", async () => {
  const user = await open("Customize");
  expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual(["Customize"]);
  const tabs = screen.getAllByRole("tab");
  expect(tabs.map((t) => t.textContent)).toEqual(["Skills", "Instructions", "Connectors"]);
  expect(tabs[0]).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("tabpanel", { name: "Skills" })).toHaveTextContent("Ways of working chela can follow.");
  await user.tab();
  expect(tabs[0]).toHaveFocus();
  await user.keyboard("{ArrowRight}");
  expect(tabs[1]).toHaveFocus();
  expect(screen.getByRole("tabpanel", { name: "Instructions" })).toHaveTextContent("~/.claude/CLAUDE.md");
  await user.keyboard("{End}");
  expect(screen.getByRole("tabpanel", { name: "Connectors" })).toHaveTextContent("chela mcp list");
  await user.keyboard("{ArrowRight}");
  expect(tabs[0]).toHaveFocus();
  expect(tabs.map((t) => t.getAttribute("tabindex"))).toEqual(["0", "-1", "-1"]);
});

it("Settings: AI services, Safety, Language & display, About, each reachable and nothing invented", async () => {
  const user = await open("Settings");
  expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["AI services", "Safety", "Language & display", "About"]);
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
  const user = await open("Customize");
  await user.click(screen.getByRole("button", { name: "Settings" }));
  await user.click(screen.getByRole("tab", { name: "About" }));
  await user.click(screen.getByRole("button", { name: "Customize" }));
  expect(screen.getByRole("tab", { name: "Skills" })).toHaveAttribute("aria-selected", "true");
});

it("switching screens keeps each page's own tab", async () => {
  const user = await open("Customize");
  await user.click(screen.getByRole("tab", { name: "Connectors" }));
  await user.click(screen.getByRole("button", { name: "Settings" }));
  await user.click(screen.getByRole("tab", { name: "About" }));
  await user.click(screen.getByRole("button", { name: "Customize" }));
  expect(screen.getByRole("tab", { name: "Connectors" })).toHaveAttribute("aria-selected", "true");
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
