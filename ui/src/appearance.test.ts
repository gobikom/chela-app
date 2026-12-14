import { afterEach, expect, it } from "vitest";
import { applyAppearance, currentTextSize, currentTheme, readAppearance } from "./appearance";

afterEach(() => applyAppearance({ theme: null, size: null }));

it.each([
  ["#t=fixture&th=light&ts=l", { theme: "light", size: "l" }],
  ["#th=dark&ts=m", { theme: "dark", size: "m" }],
  ["th=system&ts=s", { theme: "system", size: "s" }],
  ["#t=fixture", { theme: null, size: null }],
  ["", { theme: null, size: null }],
  ["#th=%3Cscript%3E&ts=s", { theme: null, size: "s" }],
  ["#th=light;x&ts=xl", { theme: null, size: null }],
  ["#th=Light&ts=L", { theme: null, size: null }],
])("reads only the closed appearance values from %s", (hash, expected) => {
  expect(readAppearance(hash)).toEqual(expected);
});

it("reads the active closed sizes, falling back to Medium", () => {
  expect(currentTextSize()).toBe("m");
  applyAppearance({ size: "l" });
  expect(currentTextSize()).toBe("l");
  document.documentElement.dataset.textSize = "invalid";
  expect(currentTextSize()).toBe("m");
});

it("reads the active theme, falling back to System", () => {
  expect(currentTheme()).toBe("system");
  applyAppearance({ theme: "light" });
  expect(currentTheme()).toBe("light");
});

it("sets, preserves and removes the HTML appearance attributes independently", () => {
  const html = document.documentElement;
  applyAppearance({ theme: "system", size: "l" });
  expect(html).toHaveAttribute("data-theme", "system");
  expect(html).toHaveAttribute("data-text-size", "l");
  applyAppearance({ theme: null });
  expect(html).not.toHaveAttribute("data-theme");
  expect(html).toHaveAttribute("data-text-size", "l");
  applyAppearance({ theme: "dark" });
  applyAppearance({ size: null });
  expect(html).toHaveAttribute("data-theme", "dark");
  expect(html).not.toHaveAttribute("data-text-size");
});
