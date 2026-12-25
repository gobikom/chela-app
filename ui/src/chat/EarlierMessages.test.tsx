import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act, fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../i18n";
import en from "../i18n/en.json";
import { EARLIER_SHOWN, EarlierMessages } from "./EarlierMessages";

beforeEach(async () => { await i18n.changeLanguage("en"); });
afterEach(cleanup);

const make = (n: number) => Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" as const : "assistant" as const, text: `message ${i + 1}` }));
const texts = () => [...document.querySelectorAll("[data-earlier-message]")].map((el) => el.textContent ?? "");

it("shows the last three, a count button for the rest, and a divider; Show fewer collapses back", async () => {
  const user = userEvent.setup();
  render(<EarlierMessages earlier={{ messages: make(8), omitted: true }} source="claude-code" />);
  expect(screen.getByRole("region", { name: en["chat.earlier_label"] })).toBeInTheDocument();
  expect(texts()).toHaveLength(EARLIER_SHOWN);
  expect(texts()[0]).toContain("message 6");
  expect(screen.getByText(en["chat.earlier_omitted"])).toBeInTheDocument();
  expect(screen.getByText(en["chat.earlier_hint"])).toBeInTheDocument();
  // The divider's words are read by a screen reader (a plain line, not a separator); only its rules are decorative.
  expect(screen.queryByRole("separator")).toBeNull();
  expect(screen.getByText(en["chat.earlier_new"])).toBeVisible();
  const button = screen.getByRole("button", { name: "Show 5 earlier messages" });
  expect(button).toHaveAttribute("aria-expanded", "false");
  button.focus();
  await user.keyboard("{Enter}");
  expect(texts()).toHaveLength(8);
  const less = screen.getByRole("button", { name: en["chat.earlier_less"] });
  expect(less).toBe(button);
  expect(less).toHaveAttribute("aria-expanded", "true");
  expect(less).toHaveFocus();
  await user.keyboard(" ");
  expect(texts()).toHaveLength(3);
  expect(button).toHaveAttribute("aria-expanded", "false");
});

it("says chela read it only once the prompt is receipted; before that the hint makes no claim", () => {
  const { rerender } = render(<EarlierMessages earlier={{ messages: make(2), omitted: false }} source="closed" status="pending" />);
  expect(screen.getByText(en["chat.earlier_hint_unsure"])).toBeInTheDocument();
  expect(screen.queryByText(en["chat.earlier_hint"])).toBeNull();
  rerender(<EarlierMessages earlier={{ messages: make(2), omitted: false }} source="closed" status="unknown" />);
  expect(screen.getByText(en["chat.earlier_hint_unsure"])).toBeInTheDocument();
  rerender(<EarlierMessages earlier={{ messages: make(2), omitted: false }} source="closed" status="queued" />);
  expect(screen.getByText(en["chat.earlier_hint"])).toBeInTheDocument();
  expect(en["chat.earlier_hint"]).not.toMatch(/read the recent/);
});

it("a focused list keeps its tab stop when it stops overflowing; an unfocused one loses it", () => {
  let callback: () => void = () => {};
  vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { callback = cb; } observe() {} disconnect() {} });
  let overflow = true;
  const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => (overflow ? 500 : 100));
  const clientHeight = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(250);
  try {
    render(<EarlierMessages earlier={{ messages: make(5), omitted: false }} source="closed" />);
    const group = screen.getByRole("group", { name: en["chat.earlier_region"] });
    expect(group).toHaveAttribute("tabindex", "0");
    group.focus();
    overflow = false;
    act(() => callback());
    expect(group).toHaveFocus();
    expect(group).toHaveAttribute("tabindex", "0");
    group.blur();
    act(() => callback());
    expect(group).not.toHaveAttribute("tabindex");
  } finally {
    scrollHeight.mockRestore();
    clientHeight.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("#527: the list shows ScrollFade's bottom cue while more is below, ending on the chat surface, and keeps its group role", () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(500);
  const clientHeight = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(250);
  try {
    render(<EarlierMessages earlier={{ messages: make(5), omitted: false }} source="closed" />);
    const group = screen.getByRole("group", { name: en["chat.earlier_region"] });
    const fade = group.querySelector("[data-scroll-fade]") as HTMLElement;
    expect(fade).not.toBeNull();
    expect(fade).not.toHaveAttribute("hidden");
    expect(fade).toHaveAttribute("aria-hidden", "true");
    expect(fade.className).toContain("to-bg");
    expect(fade.className).not.toContain("to-raised");
    // At the end of the list the cue is gone, and the group still has its tab stop while it overflows.
    Object.defineProperty(group, "scrollTop", { configurable: true, value: 250 });
    fireEvent.scroll(group);
    expect(fade).toHaveAttribute("hidden");
    expect(group).toHaveAttribute("tabindex", "0");
  } finally {
    scrollHeight.mockRestore();
    clientHeight.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("#527: a list that fits has no cue and no tab stop", () => {
  render(<EarlierMessages earlier={{ messages: make(2), omitted: false }} source="closed" />);
  const group = screen.getByRole("group", { name: en["chat.earlier_region"] });
  expect(group.querySelector("[data-scroll-fade]")).toHaveAttribute("hidden");
  expect(group).not.toHaveAttribute("tabindex");
});

it("the list is a labelled group inside one region, and takes a tab stop only when it overflows", () => {
  render(<EarlierMessages earlier={{ messages: make(2), omitted: false }} source="closed" />);
  expect(screen.getAllByRole("region")).toHaveLength(1);
  const group = screen.getByRole("group", { name: en["chat.earlier_region"] });
  expect(group).not.toHaveAttribute("tabindex");
});

it("uses the singular for one remaining message, and no button when 3 or fewer were sent", () => {
  const { rerender } = render(<EarlierMessages earlier={{ messages: make(4), omitted: false }} source="codex" />);
  expect(screen.getByRole("button", { name: "Show 1 earlier message" })).toBeInTheDocument();
  expect(screen.queryByText(en["chat.earlier_omitted"])).toBeNull();
  rerender(<EarlierMessages earlier={{ messages: make(3), omitted: false }} source="codex" />);
  expect(screen.queryByRole("button")).toBeNull();
  expect(within(document.querySelector("[data-earlier]") as HTMLElement).getAllByText("Codex")).toHaveLength(1);
});

it("dims with a colour token, never opacity", () => {
  render(<EarlierMessages earlier={{ messages: make(2), omitted: false }} source="closed" />);
  const el = document.querySelector("[data-earlier-message]") as HTMLElement;
  expect(el.className).toContain("text-muted");
  expect(document.querySelector("[data-earlier]")!.innerHTML).not.toMatch(/opacity/);
});
