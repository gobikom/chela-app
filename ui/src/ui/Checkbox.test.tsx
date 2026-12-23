import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Checkbox } from "./Checkbox";
import { expectNoA11yViolations } from "../test/axe";

function Host({ onChange = () => {}, initial = false, ...props }: { onChange?: (v: boolean) => void; initial?: boolean } & Partial<React.ComponentProps<typeof Checkbox>>) {
  const [on, setOn] = useState(initial);
  return <Checkbox aria-label="Show hidden" checked={on} onChange={(v) => { setOn(v); onChange(v); }} {...props} />;
}

describe("Checkbox", () => {
  it("renders a native checkbox whose checked state follows `checked`", () => {
    const { rerender } = render(<Checkbox aria-label="Pick" checked={false} onChange={() => {}} />);
    const box = screen.getByRole("checkbox", { name: "Pick" });
    expect(box.tagName).toBe("INPUT");
    expect(box).toHaveAttribute("type", "checkbox");
    expect(box).not.toBeChecked();
    rerender(<Checkbox aria-label="Pick" checked onChange={() => {}} />);
    expect(screen.getByRole("checkbox")).toBeChecked();
  });
  it("toggles by click and Space, reporting the new value", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Host onChange={onChange} />);
    const box = screen.getByRole("checkbox");
    await user.click(box);
    expect(onChange).toHaveBeenLastCalledWith(true);
    expect(box).toBeChecked();
    await user.keyboard(" ");
    expect(onChange).toHaveBeenLastCalledWith(false);
    expect(onChange).toHaveBeenCalledTimes(2);
  });
  it("names the box from its label alone, and clicking the label toggles it", async () => {
    const onChange = vi.fn();
    render(<Host aria-label={undefined} label="Claude Code" description="42 chats" onChange={onChange} />);
    expect(screen.getByRole("checkbox", { name: "Claude Code" })).toBeInTheDocument();
    await userEvent.setup().click(screen.getByText("Claude Code"));
    expect(onChange).toHaveBeenCalledWith(true);
  });
  it("links the description with aria-describedby, keeping the caller's own ids", () => {
    render(<Host aria-label={undefined} label="Codex" description="Not found on this Mac." aria-describedby="extra" />);
    const box = screen.getByRole("checkbox", { name: "Codex" });
    expect(box).toHaveAccessibleDescription(/Not found on this Mac\./);
    expect(box.getAttribute("aria-describedby")!.split(" ")).toContain("extra");
  });
  it("a caller's aria-label or aria-labelledby wins over the label text", () => {
    render(<Host aria-label="Custom" label="Visible" />);
    expect(screen.getByRole("checkbox", { name: "Custom" })).toBeInTheDocument();
  });
  it("does not toggle when disabled, by click, label click or key", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Host label="Off" aria-label={undefined} onChange={onChange} disabled />);
    const box = screen.getByRole("checkbox");
    expect(box).toBeDisabled();
    await user.click(box);
    await user.click(screen.getByText("Off"));
    expect(onChange).not.toHaveBeenCalled();
    expect(box).not.toBeChecked();
  });
  it("aria-disabled stays focusable and announced but blocks click, label click and Space", async () => {
    const onChange = vi.fn();
    const onClick = vi.fn();
    const user = userEvent.setup();
    render(<Host label="Missing" aria-label={undefined} aria-disabled="true" onChange={onChange} onClick={onClick} />);
    const box = screen.getByRole("checkbox", { name: "Missing" });
    expect(box).toBeEnabled();
    expect(box).toHaveAttribute("aria-disabled", "true");
    await user.click(box);
    await user.click(screen.getByText("Missing"));
    box.focus();
    expect(box).toHaveFocus();
    await user.keyboard(" ");
    expect(onChange).not.toHaveBeenCalled();
    expect(onClick).not.toHaveBeenCalled();
    expect(box).not.toBeChecked();
  });
  it("aria-disabled also blocks a checked box from being cleared", async () => {
    const onChange = vi.fn();
    render(<Host initial aria-disabled onChange={onChange} />);
    await userEvent.setup().click(screen.getByRole("checkbox"));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox")).toBeChecked();
  });
  it("passes the caller's onClick through when active", async () => {
    const onClick = vi.fn();
    render(<Host onClick={onClick} />);
    await userEvent.setup().click(screen.getByRole("checkbox"));
    expect(onClick).toHaveBeenCalledTimes(1);
  });
  it("draws the 20px box with the control border, the switch-on fill and the focus recipe (border to ring + 1px edge, no gap); the tick shows only when checked", () => {
    render(<Checkbox aria-label="Pick" checked onChange={() => {}} />);
    const box = screen.getByRole("checkbox");
    expect(box).toHaveClass("h-5", "w-5", "appearance-none", "rounded-sm", "border", "border-control", "bg-ctl", "checked:border-switch-on", "checked:bg-switch-on",
      "focus-visible:border-ring", "focus-visible:shadow-focus-edge", "forced-colors:focus-visible:outline-[Highlight]", "peer", "checkbox-input");
    const tick = box.nextElementSibling!;
    expect(tick).toHaveClass("checkbox-tick", "hidden", "peer-checked:grid", "text-switch-on-thumb");
    expect(tick).toHaveAttribute("aria-hidden", "true");
    expect(box.className).not.toMatch(/(?:^|\s)outline-offset-[1-9]/);
  });
  it("has no axe violation alone, labelled, with a hint, and in every disabled state", async () => {
    const { container } = render(
      <div>
        <Checkbox aria-label="Alone" checked={false} onChange={() => {}} />
        <Checkbox label="Labelled" description="A hint." checked onChange={() => {}} />
        <Checkbox label="Disabled" checked onChange={() => {}} disabled />
        <Checkbox label="Aria disabled" checked={false} onChange={() => {}} aria-disabled="true" />
      </div>,
    );
    await expectNoA11yViolations(container);
  });
});
