import { createRef } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Field, FieldArea, FIELD_FOCUS_WITHIN, fieldClasses } from "./Field";
import { Select } from "./Select";

describe("Field", () => {
  it("defaults to the md frame with no type attribute", () => {
    render(<Field aria-label="x" />);
    const input = screen.getByRole("textbox");
    expect(input).toHaveClass("min-h-9", "rounded-md", "border-control", "bg-ctl", "text-fg", "text-14", "px-3", "py-1.5", "placeholder:text-dim");
    expect(input).not.toHaveAttribute("type");
  });
  it("sm is 32px with its own padding", () => {
    render(<Field size="sm" aria-label="x" />);
    expect(screen.getByRole("textbox")).toHaveClass("min-h-8", "text-13", "px-2.5", "py-1");
    expect(screen.getByRole("textbox")).not.toHaveClass("min-h-9");
  });
  it("focus is a ring border plus a 1px edge, with a transparent outline", () => {
    render(<Field aria-label="x" />);
    expect(screen.getByRole("textbox")).toHaveClass("focus-visible:border-ring", "focus-visible:shadow-focus-edge", "focus-visible:outline-transparent", "forced-colors:focus-visible:outline-[Highlight]", "focus-visible:outline-offset-0");
  });
  it("aria-invalid takes the warn tone, also while focused", () => {
    render(<Field aria-label="x" aria-invalid="true" />);
    const input = screen.getByRole("textbox");
    expect(input).toHaveClass("aria-invalid:border-warn", "aria-invalid:focus-visible:border-warn", "aria-invalid:focus-visible:shadow-focus-edge-warn");
    expect(input).toHaveAttribute("aria-invalid", "true");
  });
  it("an icon field replaces the size padding", () => {
    render(<Field icon size="sm" aria-label="x" />);
    expect(screen.getByRole("textbox")).toHaveClass("ps-8", "pe-2.5");
    expect(screen.getByRole("textbox")).not.toHaveClass("px-2.5");
  });
  it("forwards the ref, attributes and className", () => {
    const ref = createRef<HTMLInputElement>();
    render(<Field ref={ref} id="a" dir="auto" aria-describedby="h" data-x="1" maxLength={5} type="search" className="w-full" />);
    const input = screen.getByRole("searchbox");
    expect(ref.current).toBe(input);
    expect(input).toHaveAttribute("id", "a");
    expect(input).toHaveAttribute("dir", "auto");
    expect(input).toHaveAttribute("aria-describedby", "h");
    expect(input).toHaveAttribute("data-x", "1");
    expect(input).toHaveAttribute("maxlength", "5");
    expect(input).toHaveClass("w-full");
  });
  it("types through onChange, and a disabled field takes nothing", async () => {
    const onChange = vi.fn();
    const { rerender } = render(<Field aria-label="x" onChange={onChange} />);
    await userEvent.type(screen.getByRole("textbox"), "abc");
    expect(onChange).toHaveBeenCalledTimes(3);
    onChange.mockClear();
    rerender(<Field aria-label="x" onChange={onChange} disabled />);
    await userEvent.type(screen.getByRole("textbox"), "abc");
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveClass("disabled:opacity-50");
  });
  it("has no transition, one text colour and no width in the frame", () => {
    const cls = fieldClasses();
    expect(cls).not.toMatch(/transition/);
    expect(cls.match(/(?<![:\w-])text-(fg|muted|dim)\b/g)).toHaveLength(1);
    expect(cls).not.toMatch(/(?<![:\w-])w-full/);
  });
});

describe("FieldArea", () => {
  it("is a textarea with the same frame, resize-y, ref and rows", () => {
    const ref = createRef<HTMLTextAreaElement>();
    render(<FieldArea ref={ref} rows={3} aria-label="x" />);
    const area = screen.getByRole("textbox");
    expect(area.tagName).toBe("TEXTAREA");
    expect(ref.current).toBe(area);
    expect(area).toHaveAttribute("rows", "3");
    expect(area).toHaveClass("min-h-9", "border-control", "focus-visible:shadow-focus-edge", "resize-y");
  });
});

describe("Select", () => {
  it("sits on the field frame and owns its padding", () => {
    render(<Select aria-label="s" wrapperClassName="wrap"><option>a</option></Select>);
    const select = screen.getByRole("combobox");
    expect(select).toHaveClass("min-h-9", "rounded-md", "border-control", "focus-visible:border-ring", "focus-visible:shadow-focus-edge", "aria-invalid:border-warn", "ps-3", "pe-[30px]", "py-0");
    expect(select).not.toHaveClass("px-3", "py-1.5", "h-9");
    expect(select.nextElementSibling).toHaveAttribute("aria-hidden", "true");
    expect(select.parentElement).toHaveClass("wrap");
  });
  it("changes and passes aria-invalid through", async () => {
    const onChange = vi.fn();
    render(<Select aria-label="s" aria-invalid="true" onChange={onChange}><option value="a">a</option><option value="b">b</option></Select>);
    await userEvent.selectOptions(screen.getByRole("combobox"), "b");
    expect(onChange).toHaveBeenCalled();
    expect(screen.getByRole("combobox")).toHaveAttribute("aria-invalid", "true");
  });
});

describe("FIELD_FOCUS_WITHIN", () => {
  it("turns the box border to the ring plus edge, outline transparent", () => {
    expect(FIELD_FOCUS_WITHIN).toContain("focus-within:border-ring");
    expect(FIELD_FOCUS_WITHIN).toContain("focus-within:shadow-focus-edge");
    expect(FIELD_FOCUS_WITHIN).toContain("focus-within:outline-transparent");
    expect(FIELD_FOCUS_WITHIN).toContain("forced-colors:focus-within:outline-[Highlight]");
    expect(FIELD_FOCUS_WITHIN).toContain("focus-within:outline-offset-0");
    expect(FIELD_FOCUS_WITHIN).not.toContain("outline-ring");
    expect(FIELD_FOCUS_WITHIN).not.toContain("border-ring/45");
  });
});
