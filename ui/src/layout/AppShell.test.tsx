import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it } from "vitest";
import i18n from "../i18n";
import { AppShell, TaskView } from "./AppShell";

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

it("lists the 7 app sections in order with Tasks current and AI services and Settings available", () => {
  render(<AppShell><p>body</p></AppShell>);
  const buttons = rail();
  expect(buttons.map((b) => b.textContent)).toEqual(NAMES);
  buttons.forEach((button, i) => expect(button).toHaveAccessibleName(NAMES[i]));
  expect(buttons[0]).toHaveAttribute("aria-current", "page");
  expect(buttons[0]).not.toHaveAttribute("aria-disabled");
  const settings = buttons[6]!;
  expect(settings).not.toHaveAttribute("aria-current");
  expect(settings).not.toHaveAttribute("aria-disabled");
  expect(settings).not.toHaveAttribute("aria-describedby");
  expect(settings).not.toHaveAccessibleDescription("Coming soon");
  expect(settings).toHaveAttribute("title", "Settings");
  const ai = buttons[3]!;
  expect(ai).not.toHaveAttribute("aria-disabled");
  expect(ai).not.toHaveAttribute("aria-current");
  expect(ai).toHaveAttribute("title", "AI services");
  for (const button of [buttons[1]!, buttons[2]!, buttons[4]!]) {
    expect(button).not.toHaveAttribute("aria-disabled");
    expect(button).not.toHaveAttribute("aria-current");
  }
  expect(buttons[5]).toHaveAttribute("aria-disabled", "true");
  expect(buttons[5]).toHaveAccessibleDescription("Coming soon");
});

it.each([["Skills", "Skills"], ["Instructions", "Instructions"], ["Connectors", "Connectors"]])("%s opens its screen from the rail", async (name, heading) => {
  render(<AppShell><TaskView><p>body</p></TaskView></AppShell>);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name }));
  expect(screen.getByRole("button", { name })).toHaveAttribute("aria-current", "page");
  expect(screen.getByRole("heading", { name: heading, level: 1 })).toBeInTheDocument();
});

it("Changed files does nothing when activated", async () => {
  render(<AppShell><p>body</p></AppShell>);
  const user = userEvent.setup();
  const main = screen.getByRole("main");
  const item = screen.getByRole("button", { name: "Changed files" });
  await user.click(item);
  await user.keyboard("{Enter}");
  expect(item).toHaveFocus();
  expect(screen.getByRole("button", { name: "Tasks" })).toHaveAttribute("aria-current", "page");
  expect(item).not.toHaveAttribute("aria-current");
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
  expect(within(nav).getAllByRole("button")[5]).toHaveAccessibleDescription("เร็ว ๆ นี้");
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

const current = () => rail().filter((b) => b.getAttribute("aria-current") === "page");

it.each(["click", "{Enter}", "{ }"])("opens Settings with %s and returns to Tasks without unmounting them", async (how) => {
  render(<AppShell><TaskView><input aria-label="draft" /></TaskView></AppShell>);
  const user = userEvent.setup();
  const tasks = screen.getByRole("button", { name: "Tasks" });
  const settings = screen.getByRole("button", { name: "Settings" });
  const draft = screen.getByRole("textbox", { name: "draft" });
  await user.type(draft, "kept");
  const activate = async (button: HTMLElement) => {
    if (how === "click") await user.click(button);
    else { button.focus(); await user.keyboard(how); }
  };
  await activate(settings);
  expect(current()).toEqual([settings]);
  expect(settings).toHaveFocus();
  expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  expect(draft).toBeInTheDocument();
  expect(draft).not.toBeVisible();
  expect(screen.queryByRole("textbox", { name: "draft" })).toBeNull();
  await activate(tasks);
  expect(current()).toEqual([tasks]);
  expect(tasks).toHaveFocus();
  expect(screen.getByRole("heading", { level: 1, name: "Tasks" })).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "draft" })).toBe(draft);
  expect(draft).toBeVisible();
  expect(draft).toHaveValue("kept");
});

it("navigates without touching the URL, history or storage", async () => {
  const before = { href: location.href, length: history.length, storage: localStorage.length };
  render(<AppShell><TaskView><p>body</p></TaskView></AppShell>);
  await userEvent.click(screen.getByRole("button", { name: "Settings" }));
  expect({ href: location.href, length: history.length, storage: localStorage.length }).toEqual(before);
});

it("one Tab from the rail on Settings reaches the checked Language radio", async () => {
  render(<AppShell><TaskView><button type="button">hidden task control</button></TaskView></AppShell>);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Settings" }));
  await user.tab();
  expect(screen.getByRole("radio", { name: "English" })).toHaveFocus();
  expect(screen.getByRole("radio", { name: "English" })).toBeChecked();
});

it("keeps the Changed files rail item disabled while the panel section lives in the task pane", () => {
  render(<AppShell><p>body</p></AppShell>);
  const item = screen.getByRole("button", { name: "Changed files" });
  expect(item).toHaveAttribute("aria-disabled", "true");
  expect(item).toHaveAccessibleDescription("Coming soon");
});
