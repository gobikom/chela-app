import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { ChelaMark } from "./ChelaMark";

it("is a decorative svg of the requested size, with no text or title", () => {
  const { container } = render(<ChelaMark size={22} className="extra" />);
  const svg = container.querySelector("svg[aria-hidden='true'][data-chela-mark]")!;
  expect(svg).not.toBeNull();
  expect(svg.getAttribute("width")).toBe("22");
  expect(svg.getAttribute("height")).toBe("22");
  expect(svg.getAttribute("focusable")).toBe("false");
  expect(svg.getAttribute("style")).toBeNull();
  expect(svg.querySelector("title")).toBeNull();
  expect(svg.querySelector("rect")).toBeNull();
  expect(svg.textContent).toBe("");
  expect(svg.getAttribute("class")).toContain("extra");
});

it("draws the quiet finger above 16px and a full-colour finger at 16px and below", () => {
  const finger = (size: number) => render(<ChelaMark size={size} />).container.querySelectorAll("path")[1]!;
  expect(finger(22).classList.contains("chela-mark-finger")).toBe(true);
  expect(finger(17).classList.contains("chela-mark-finger")).toBe(true);
  expect(finger(16).classList.contains("chela-mark-finger")).toBe(false);
  expect(finger(14).classList.contains("chela-mark-finger")).toBe(false);
});

it("pinch marks the svg and the finger at every size, keeping the small full-colour finger", () => {
  for (const size of [14, 16, 20, 22]) {
    const svg = render(<ChelaMark size={size} pinch />).container.querySelector("svg")!;
    const paths = svg.querySelectorAll("path");
    expect(svg.classList.contains("chela-pinch")).toBe(true);
    expect(paths[1]!.classList.contains("chela-pinch-finger")).toBe(true);
    expect(paths[0]!.classList.contains("chela-pinch-finger")).toBe(false);
    expect(paths[1]!.classList.contains("chela-mark-finger")).toBe(size > 16);
    expect(svg.getAttribute("style")).toBeNull();
  }
});

it("without pinch nothing animates", () => {
  for (const size of [14, 22, 56]) {
    const { container } = render(<ChelaMark size={size} />);
    expect(container.querySelector(".chela-pinch, .chela-pinch-finger")).toBeNull();
  }
});

it("only the author line of a working turn pinches (#481)", () => {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      if (e.isDirectory()) walk(path);
      else if (/\.tsx$/.test(e.name) && !/\.test\.tsx$/.test(e.name) && /<ChelaMark\b[^>]*\bpinch\b/.test(readFileSync(path, "utf8"))) found.push(path);
    }
  };
  walk("src");
  expect(found).toEqual([join("src", "chat", "Chat.tsx")]);
});
