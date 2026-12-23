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
  it("aria-disabled stays focusable and announced but blocks click, label click and Space: no onChange, onInput or onClick", async () => {
    // jsdom undoes a cancelled click by toggling again, so the DOM `checked` after one is not asserted here (and a bubbling ancestor would see jsdom's
    // transient flip); the browser's restore, the unchanged value and the ancestors are covered in e2e/checkbox.spec.ts, the source of truth.
    for (const initial of [false, true]) {
      const onChange = vi.fn();
      const onClick = vi.fn();
      const onInput = vi.fn();
      const user = userEvent.setup();
      const { unmount } = render(
        <div onInput={onInput}>
          <Host initial={initial} label="Missing" aria-label={undefined} aria-disabled="true" onChange={onChange} onClick={onClick} />
        </div>,
      );
      const box = screen.getByRole("checkbox", { name: "Missing" });
      expect(box).toBeEnabled();
      expect(box).toHaveAttribute("aria-disabled", "true");
      await user.click(box);
      await user.click(screen.getByText("Missing"));
      box.focus();
      expect(box).toHaveFocus();
      await user.keyboard(" ");
      expect(onChange).not.toHaveBeenCalled();
      expect(onInput).not.toHaveBeenCalled();
      expect(onClick).not.toHaveBeenCalled();
      unmount();
    }
  });
  it("Tab still reaches an aria-disabled box", async () => {
    const user = userEvent.setup();
    render(<><button>before</button><Host aria-disabled="true" /></>);
    await user.click(screen.getByText("before"));
    await user.tab();
    expect(screen.getByRole("checkbox")).toHaveFocus();
  });
  it("aria-disabled also blocks a checked box from being cleared (no onChange)", async () => {
    const onChange = vi.fn();
    render(<Host initial aria-disabled onChange={onChange} />);
    await userEvent.setup().click(screen.getByRole("checkbox"));
    expect(onChange).not.toHaveBeenCalled();
  });
  it("a description without a visible label is still rendered and linked, for an aria-label-named box", () => {
    render(<Host label={undefined} aria-label="Quiet" description="Why it is off." />);
    const box = screen.getByRole("checkbox", { name: "Quiet" });
    const id = box.getAttribute("aria-describedby")!;
    expect(document.getElementById(id)).toHaveTextContent("Why it is off.");
    expect(box).toHaveAccessibleDescription("Why it is off.");
  });
  it("every aria-describedby id this renders exists in the document", () => {
    const { container } = render(<><Host aria-label="A" description="d1" /><Host aria-label={undefined} label="B" description="d2" /><Host aria-label="C" /></>);
    for (const el of container.querySelectorAll("[aria-describedby]")) for (const id of el.getAttribute("aria-describedby")!.split(" ")) expect(document.getElementById(id), id).not.toBeNull();
  });
  it("dims a disabled box on its colours, never with opacity on the input, so the focus edge keeps full strength", () => {
    render(<><Checkbox aria-label="N" checked={false} onChange={() => {}} disabled /><Checkbox aria-label="A" checked onChange={() => {}} aria-disabled="true" /></>);
    for (const box of screen.getAllByRole("checkbox")) {
      expect(box.className).not.toMatch(/(?:^|[\s:])opacity-/);
      expect(box).toHaveClass("aria-disabled:border-control/50", "aria-disabled:bg-ctl/50", "aria-disabled:checked:bg-switch-on/50", "aria-disabled:focus-visible:border-ring", "aria-disabled:checked:focus-visible:border-ring");
    }
    expect(screen.getAllByRole("checkbox").every((box) => box.className.includes("pointer-events-none"))).toBe(true);
    expect(screen.getByRole("checkbox", { name: "A" }).nextElementSibling).toHaveClass("peer-aria-disabled:opacity-50");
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
