import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import { AppShell } from "./AppShell";

const NAMES = ["Tasks", "Skills", "Instructions", "AI services", "Connectors", "Changed files", "Settings"];
const rail = () => within(screen.getByRole("navigation", { name: "App sections" })).getAllByRole("button");

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

it("shows the chela brand in the banner and the body inside main", () => {
  render(<AppShell><p>body</p></AppShell>);
  const banner = screen.getByRole("banner");
  const main = screen.getByRole("main");
  expect(banner).toHaveTextContent("chela");
  expect(main).toHaveTextContent("body");
  expect(banner.parentElement).toBe(main.parentElement);
});

it("lists the 7 app sections in order with only Tasks current", () => {
  render(<AppShell><p>body</p></AppShell>);
  const buttons = rail();
  expect(buttons.map((b) => b.textContent)).toEqual(NAMES);
  buttons.forEach((button, i) => expect(button).toHaveAccessibleName(NAMES[i]));
  expect(buttons[0]).toHaveAttribute("aria-current", "page");
  expect(buttons[0]).not.toHaveAttribute("aria-disabled");
  for (const button of buttons.slice(1)) {
    expect(button).not.toHaveAttribute("aria-current");
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription("Coming soon");
  }
});

it("a not-yet-available section does nothing when activated", async () => {
  render(<AppShell><p>body</p></AppShell>);
  const user = userEvent.setup();
  const main = screen.getByRole("main");
  const skills = screen.getByRole("button", { name: "Skills" });
  await user.click(skills);
  await user.keyboard("{Enter}");
  expect(skills).toHaveFocus();
  expect(screen.getByRole("button", { name: "Tasks" })).toHaveAttribute("aria-current", "page");
  expect(skills).not.toHaveAttribute("aria-current");
  expect(main).toHaveTextContent(/^body$/);
});

it("is one tab stop with vertical arrow, Home and End navigation", async () => {
  render(<AppShell><button type="button">after</button></AppShell>);
  const user = userEvent.setup();
  const byName = (name: string) => screen.getByRole("button", { name });
  await user.tab();
  expect(byName("Tasks")).toHaveFocus();
  for (const [key, name] of [
    ["{ArrowDown}", "Skills"], ["{End}", "Settings"], ["{ArrowDown}", "Tasks"],
    ["{Home}", "Tasks"], ["{ArrowUp}", "Settings"],
  ] as const) {
    await user.keyboard(key);
    expect(byName(name)).toHaveFocus();
    expect(rail().filter((b) => b.getAttribute("tabindex") === "0")).toEqual([byName(name)]);
  }
  await user.tab();
  expect(byName("after")).toHaveFocus();
});

it("is localized in Thai", async () => {
  render(<AppShell><p>body</p></AppShell>);
  await act(() => i18n.changeLanguage("th"));
  const nav = screen.getByRole("navigation", { name: "เมนูของแอป" });
  expect(within(nav).getAllByRole("button")[0]).toHaveAccessibleName("งาน");
  expect(within(nav).getAllByRole("button")[1]).toHaveAccessibleDescription("เร็ว ๆ นี้");
});

it("names the rail once, on the navigation landmark only", () => {
  render(<AppShell><p>body</p></AppShell>);
  expect(screen.getByRole("navigation", { name: "App sections" })).toBeInTheDocument();
  expect(screen.getByRole("toolbar")).not.toHaveAccessibleName();
});

it("leaves modified arrow keys to the browser", async () => {
  render(<AppShell><p>body</p></AppShell>);
  const user = userEvent.setup();
  await user.tab();
  for (const modifier of ["Alt", "Control", "Meta"]) {
    await user.keyboard(`{${modifier}>}{ArrowDown}{/${modifier}}`);
    expect(screen.getByRole("button", { name: "Tasks" })).toHaveFocus();
  }
});
