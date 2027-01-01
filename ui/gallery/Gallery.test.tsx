import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import "../src/i18n";
import { Gallery } from "./Gallery";

// A primitive added to ui/src/ui without a gallery section fails here. Files that are not components are exempt by extension (taskTab.ts).
const primitives = Object.keys(import.meta.glob(["../src/ui/*.tsx", "!../src/ui/*.test.tsx"]))
  .map((path) => /\/([^/]+)\.tsx$/.exec(path)![1]!);

describe("dev gallery", () => {
  it("has a section for every primitive file in ui/src/ui", () => {
    const { container } = render(<Gallery />);
    const shown = new Set([...container.querySelectorAll("[data-primitive]")].map((el) => el.getAttribute("data-primitive")));
    expect(primitives.length).toBeGreaterThan(10);
    // `icons` is the Icons section; every other section is named after its file.
    expect(primitives.filter((name) => !shown.has(name))).toEqual([]);
  });
  it("shows the token swatches and the states of the controls", () => {
    const { container } = render(<Gallery />);
    expect(container.querySelector('[data-primitive="tokens"]')).not.toBeNull();
    expect(container.querySelectorAll('[aria-invalid="true"]').length).toBeGreaterThan(0);
    expect(container.querySelectorAll("button[disabled], button[aria-disabled='true']").length).toBeGreaterThan(0);
    expect(container.querySelectorAll('[data-primitive="Notice"] [data-notice]').length).toBe(12);
    expect(container.querySelector('[aria-selected="true"]')).not.toBeNull();
    // Switch: both sizes, on / off, disabled, with a label; Card: every variant.
    const switches = [...container.querySelectorAll('[data-primitive="Switch"] [role="switch"]')];
    expect(switches.some((el) => el.getAttribute("aria-checked") === "true")).toBe(true);
    expect(switches.some((el) => el.getAttribute("aria-checked") === "false")).toBe(true);
    expect(switches.some((el) => el.hasAttribute("disabled"))).toBe(true);
    expect(switches.some((el) => el.className.includes("w-9") && el.firstElementChild!.className.includes("w-9"))).toBe(true);
    expect(container.querySelector('[data-primitive="Switch"] label')).not.toBeNull();
    // Checkbox: on / off, disabled, aria-disabled, with a label and a hint.
    const boxes = [...container.querySelectorAll<HTMLInputElement>('[data-primitive="Checkbox"] input[type=checkbox]')];
    expect(boxes.some((el) => el.checked)).toBe(true);
    expect(boxes.some((el) => !el.checked)).toBe(true);
    expect(boxes.some((el) => el.disabled)).toBe(true);
    expect(boxes.some((el) => el.getAttribute("aria-disabled") === "true")).toBe(true);
    expect(container.querySelector('[data-primitive="Checkbox"] [id$="-desc"]')).not.toBeNull();
    // Disclosure: open and closed, with and without a count; RowButton: enabled and disabled rows.
    const disclosure = container.querySelector('[data-primitive="Disclosure"]')!;
    expect(disclosure.querySelector('button[aria-expanded="true"]')).not.toBeNull();
    expect(disclosure.querySelector('button[aria-expanded="false"]')).not.toBeNull();
    const rows = container.querySelectorAll('[data-primitive="RowButton"] li > button');
    expect(rows.length).toBeGreaterThan(1);
    expect([...rows].some((el) => el.hasAttribute("disabled"))).toBe(true);
    const cards = container.querySelector('[data-primitive="Card"]')!;
    expect(cards.querySelector("ul.divide-y")).not.toBeNull();
    expect(cards.querySelector("button.hover\\:border-ring\\/45")).not.toBeNull();
    expect(cards.querySelector("label input[type=radio]:checked")).not.toBeNull();
    expect(cards.querySelector(".border-dashed")).not.toBeNull();
  });
});
