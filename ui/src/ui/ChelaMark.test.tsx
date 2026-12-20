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
