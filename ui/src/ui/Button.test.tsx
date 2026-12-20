import { createRef } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Button, buttonClasses } from "./Button";
import { TipButton } from "./Tooltip";
import { IconButton } from "./IconButton";

const button = (name = "Go") => screen.getByRole("button", { name });

describe("Button", () => {
  it("defaults to a primary md button of type button", () => {
    render(<Button>Go</Button>);
    expect(button()).toHaveAttribute("type", "button");
    expect(button()).toHaveClass("bg-accent", "text-accent-fg", "font-semibold", "min-h-9", "rounded-md");
  });
  it("secondary has the thin line-subtle edge and the edge focus", () => {
    render(<Button variant="secondary">Go</Button>);
    expect(button()).toHaveClass("border-line-subtle", "bg-ctl", "font-medium", "focus-visible:border-ring", "focus-visible:shadow-focus-edge");
    expect(button()).not.toHaveClass("border-control");
  });
  it("ghost is borderless with an inset ring", () => {
    render(<Button variant="ghost">Go</Button>);
    expect(button()).toHaveClass("border-transparent", "bg-transparent", "text-muted", "focus-visible:shadow-focus-inset");
    expect(button()).not.toHaveClass("bg-ctl");
  });
  it("primary focus is an inset accent-fg ring and every variant keeps a transparent outline", () => {
    const { rerender } = render(<Button>Go</Button>);
    expect(button()).toHaveClass("focus-visible:shadow-focus-inset-fg");
    for (const variant of ["primary", "secondary", "ghost"] as const) {
      rerender(<Button variant={variant}>Go</Button>);
      expect(button()).toHaveClass("focus-visible:outline-transparent", "forced-colors:focus-visible:outline-[Highlight]");
    }
  });
  it("sizes sm and md", () => {
    const { rerender } = render(<Button size="sm">Go</Button>);
    expect(button()).toHaveClass("min-h-8", "px-3", "text-13");
    rerender(<Button size="md">Go</Button>);
    expect(button()).toHaveClass("min-h-9", "px-3.5", "text-13.5");
  });
  it("round carries one radius and no pill padding", () => {
    render(<Button shape="round">Go</Button>);
    expect(button()).toHaveClass("size-9", "rounded-full", "p-0");
    expect(button()).not.toHaveClass("rounded-md");
    expect(button()).not.toHaveClass("py-1");
  });
  it("passes ref, attributes and className through", () => {
    const ref = createRef<HTMLButtonElement>();
    render(<Button ref={ref} type="submit" aria-disabled="true" aria-describedby="d" data-x="1" className="w-full">Go</Button>);
    expect(ref.current).toBe(button());
    expect(button()).toHaveAttribute("type", "submit");
    expect(button()).toHaveAttribute("aria-disabled", "true");
    expect(button()).toHaveAttribute("aria-describedby", "d");
    expect(button()).toHaveAttribute("data-x", "1");
    expect(button()).toHaveClass("w-full");
  });
  it("clicks and keys call onClick once; disabled does not; aria-disabled still does", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    const { rerender } = render(<Button onClick={onClick}>Go</Button>);
    await user.click(button());
    expect(onClick).toHaveBeenCalledTimes(1);
    button().focus();
    await user.keyboard("{Enter}");
    expect(onClick).toHaveBeenCalledTimes(2);
    await user.keyboard(" ");
    expect(onClick).toHaveBeenCalledTimes(3);
    rerender(<Button disabled onClick={onClick}>Go</Button>);
    await user.click(button());
    expect(onClick).toHaveBeenCalledTimes(3);
    rerender(<Button aria-disabled onClick={onClick}>Go</Button>);
    button().focus();
    expect(button()).toHaveFocus();
    await user.click(button());
    expect(onClick).toHaveBeenCalledTimes(4);
  });
  it("dims a real disabled button as a whole, but an aria-disabled one only changes colours (its focus ring keeps its contrast)", () => {
    for (const variant of ["primary", "secondary", "ghost"] as const) {
      const { unmount } = render(<Button variant={variant}>Go</Button>);
      expect(button()).toHaveClass("disabled:opacity-50");
      expect(button().className, `${variant} aria-disabled opacity`).not.toMatch(/aria-disabled:opacity/);
      expect(button().className, `${variant} aria-disabled colour`).toMatch(/aria-disabled:text-/);
      unmount();
    }
  });
  it("no variant has a colour transition (ring, fill and label must change in the same frame)", () => {
    for (const variant of ["primary", "secondary", "ghost"] as const) {
      const { unmount } = render(<Button variant={variant}>Go</Button>);
      expect(button().className, variant).not.toMatch(/transition/);
      unmount();
    }
    render(<Button shape="round">Go</Button>);
    expect(button().className).not.toMatch(/transition/);
  });
  it("never carries two weights or two text colours", () => {
    for (const variant of ["primary", "secondary", "ghost"] as const) {
      for (const size of ["sm", "md"] as const) {
        const { unmount } = render(<Button variant={variant} size={size}>Go</Button>);
        const classes = button().className.split(/\s+/).filter((c) => !c.includes(":"));
        expect(classes.filter((c) => /^font-(medium|semibold|bold|normal)$/.test(c)), `${variant}/${size} weight`).toHaveLength(1);
        expect(classes.filter((c) => /^text-(fg|muted|accent-fg|text2|dim)$/.test(c)), `${variant}/${size} colour`).toHaveLength(1);
        unmount();
      }
    }
  });
});

describe("IconButton", () => {
  it("is a 32px ghost square named by its label, and forwards ref and aria", () => {
    const ref = createRef<HTMLButtonElement>();
    render(<IconButton ref={ref} aria-label="Close" aria-expanded={false}><span aria-hidden="true">x</span></IconButton>);
    const el = screen.getByRole("button", { name: "Close" });
    expect(ref.current).toBe(el);
    expect(el).toHaveAttribute("type", "button");
    expect(el).toHaveAttribute("aria-expanded", "false");
    expect(el).toHaveClass("size-8", "text-muted", "focus-visible:shadow-focus-inset", "focus-visible:outline-transparent");
  });
  it("has no colour transition", () => {
    render(<IconButton aria-label="Close" />);
    expect(screen.getByRole("button", { name: "Close" }).className).not.toMatch(/transition/);
  });
  it("calls onClick", async () => {
    const onClick = vi.fn();
    render(<IconButton aria-label="Close" onClick={onClick} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Close" }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe("buttonClasses on a TipButton (the offline Send)", () => {
  it("is the same class list as the Button, so an inert Send looks and focuses like a primary aria-disabled button", () => {
    const { rerender } = render(<Button shape="round">Go</Button>);
    const fromButton = button().className;
    rerender(<TipButton reason="Offline" className={buttonClasses({ shape: "round" })}>Go</TipButton>);
    const tip = button();
    expect(tip).toHaveAttribute("aria-disabled", "true");
    expect(tip.className).toContain(fromButton);
    expect(tip).toHaveClass("size-9", "rounded-full", "aria-disabled:bg-ctl", "aria-disabled:text-muted", "aria-disabled:focus-visible:shadow-focus-inset", "focus-visible:outline-transparent");
    expect(tip.className, "the ring must touch only the fill: no visible border").not.toContain("aria-disabled:border-");
    expect(tip.className).not.toMatch(/(^|\s)opacity-|aria-disabled:opacity|transition|outline-offset/);
  });
});
