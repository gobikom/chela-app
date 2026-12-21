import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Segmented } from "./Segmented";

const OPTIONS = [{ value: "a", label: "Alpha" }, { value: "b", label: "Beta" }, { value: "c", label: "Gamma" }] as const;

function Toggle({ onChange = () => {} }: { onChange?: (v: string) => void }) {
  const [v, setV] = useState("a");
  return <Segmented kind="toggle" aria-label="View" value={v} onChange={(x) => { setV(x); onChange(x); }} options={OPTIONS} />;
}

describe("Segmented", () => {
  it("S1: radio renders a radiogroup of native radios, the checked one selected and styled", () => {
    render(<Segmented kind="radio" name="g" aria-label="Pick" value="b" onChange={() => {}} options={OPTIONS} />);
    const group = screen.getByRole("radiogroup", { name: "Pick" });
    expect(group).toHaveClass("rounded-xl", "bg-seg", "p-0.5", "gap-0.5");
    expect(screen.getByRole("radio", { name: "Beta" })).toBeChecked();
    const label = screen.getByRole("radio", { name: "Beta" }).closest("label")!;
    expect(label).toHaveClass("seg-option", "rounded-md", "min-h-[32px]", "text-12.5", "bg-seg-pill", "font-semibold", "shadow-pill-edge");
    expect(screen.getByRole("radio", { name: "Alpha" }).closest("label")).toHaveClass("font-medium", "text-muted");
  });
  it("S2: radio calls onChange with the value and moves with the arrow keys", async () => {
    const onChange = vi.fn();
    render(<Segmented kind="radio" name="g" aria-label="Pick" value="a" onChange={onChange} options={OPTIONS} />);
    await userEvent.click(screen.getByRole("radio", { name: "Gamma" }));
    expect(onChange).toHaveBeenLastCalledWith("c");
    screen.getByRole("radio", { name: "Alpha" }).focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(onChange).toHaveBeenLastCalledWith("b");
  });
  it("S3: the focus ring is inset, in the ring colour when unselected and the pill ink when selected", () => {
    render(<Segmented kind="radio" name="g" aria-label="Pick" value="b" onChange={() => {}} options={OPTIONS} />);
    const on = screen.getByRole("radio", { name: "Beta" }).closest("label")!;
    const off = screen.getByRole("radio", { name: "Alpha" }).closest("label")!;
    expect(on).toHaveClass("has-[input:focus-visible]:-outline-offset-2", "has-[input:focus-visible]:outline-seg-pill-fg");
    expect(off).toHaveClass("has-[input:focus-visible]:-outline-offset-2", "has-[input:focus-visible]:outline-ring");
    expect(off.className).not.toMatch(/(?<!-)outline-offset-2/);
  });
  it("S4: fixed gives the S/M/L box and an aria-label as the name", () => {
    render(<Segmented kind="radio" name="g" aria-label="Size" fixed value="s" onChange={() => {}} options={[{ value: "s", label: "S", ariaLabel: "Small" }]} />);
    expect(screen.getByRole("radio", { name: "Small" }).closest("label")).toHaveClass("grid", "h-8", "w-9");
  });
  it("S5: toggle uses aria-pressed buttons in a group", async () => {
    const onChange = vi.fn();
    render(<Toggle onChange={onChange} />);
    expect(screen.getByRole("group", { name: "View" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Alpha" })).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(screen.getByRole("button", { name: "Beta" }));
    expect(screen.getByRole("button", { name: "Beta" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Alpha" })).toHaveAttribute("aria-pressed", "false");
    expect(onChange).toHaveBeenLastCalledWith("b");
  });
  const pressed = () => screen.getAllByRole("button").filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.textContent);
  const at = async (name: string, key: string) => {
    await userEvent.keyboard(key);
    expect(screen.getByRole("button", { name })).toHaveFocus();
    expect(pressed()).toEqual([name]);
  };
  it("S6: toggle arrows, Home and End each move focus AND selection together, wrapping at the ends", async () => {
    render(<Toggle />);
    screen.getByRole("button", { name: "Alpha" }).focus();
    await at("Gamma", "{ArrowLeft}");
    await at("Alpha", "{ArrowRight}");
    await at("Beta", "{ArrowRight}");
    await at("Gamma", "{End}");
    await at("Alpha", "{Home}");
  });
  it("S7: toggle keeps every button in the Tab order (no roving tabindex), selected or not", async () => {
    render(<Toggle />);
    for (const b of screen.getAllByRole("button")) expect(b).not.toHaveAttribute("tabindex", "-1");
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Alpha" })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Beta" })).toHaveFocus();
    expect(pressed()).toEqual(["Alpha"]);
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Gamma" })).toHaveFocus();
    await userEvent.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Beta" })).toHaveFocus();
  });
  it("S8: modified arrows are ignored", async () => {
    render(<Toggle />);
    screen.getByRole("button", { name: "Alpha" }).focus();
    await userEvent.keyboard("{Control>}{ArrowRight}{/Control}");
    expect(screen.getByRole("button", { name: "Alpha" })).toHaveFocus();
    expect(pressed()).toEqual(["Alpha"]);
  });
});
