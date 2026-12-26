import { createRef } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Badge, badgeClasses } from "./Badge";
import { Notice, NoticeIcon, noticeClasses } from "./Notice";

const pathOf = (el: Element | null) => el?.querySelector("path")?.getAttribute("d");

describe("Notice", () => {
  it("N1: defaults to a warn card div with the recipe classes", () => {
    render(<Notice>text</Notice>);
    const el = screen.getByText("text").closest("[data-notice]")!;
    expect(el.tagName).toBe("DIV");
    expect(el).toHaveAttribute("data-notice", "warn");
    expect(el).toHaveClass("rounded-xl", "border", "px-3.5", "py-2.5", "text-13", "text-fg", "border-warn/[var(--signal-border-opacity)]", "bg-warn/[var(--tint)]");
  });
  it.each(["bad", "info", "ok"] as const)("N2: tone %s swaps all three tone classes", (tone) => {
    render(<Notice tone={tone}>text</Notice>);
    const el = screen.getByText("text").closest("[data-notice]")!;
    expect(el).toHaveAttribute("data-notice", tone);
    expect(el).toHaveClass(`border-${tone}/[var(--signal-border-opacity)]`, `bg-${tone}/[var(--tint)]`);
    expect(el.className.match(/warn/)).toBeNull();
  });
  it("N3: the default icon is aria-hidden and warn coloured; an override differs; false removes it", () => {
    const { container, rerender } = render(<Notice>text</Notice>);
    const wrap = container.querySelector("span[aria-hidden='true']")!;
    expect(wrap).toHaveClass("text-warn");
    expect(wrap.querySelector("svg")).not.toBeNull();
    const base = pathOf(wrap);
    rerender(<Notice icon="wifioff">text</Notice>);
    expect(pathOf(container.querySelector("span[aria-hidden='true']"))).not.toBe(base);
    rerender(<Notice icon={false}>text</Notice>);
    expect(container.querySelector("svg")).toBeNull();
  });
  it("N4: the title sits above the body in the tone colour, and may be a heading", () => {
    render(<Notice tone="bad" title={<h2>Failed</h2>}>body</Notice>);
    expect(screen.getByRole("heading", { name: "Failed" })).toBeInTheDocument();
    const title = screen.getByRole("heading").parentElement!;
    expect(title).toHaveClass("font-semibold", "text-bad");
    expect(title.nextSibling?.textContent).toBe("body");
  });
  it("N5: the action renders after the body and is clickable; a false action renders no slot", async () => {
    const onClick = vi.fn();
    const { container, rerender } = render(<Notice action={<button onClick={onClick}>Go</button>}>body</Notice>);
    const go = screen.getByRole("button", { name: "Go" });
    expect(screen.getByText("body").compareDocumentPosition(go) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await userEvent.click(go);
    expect(onClick).toHaveBeenCalledTimes(1);
    rerender(<Notice action={false}>body</Notice>);
    expect(container.querySelector(".shrink-0.items-center")).toBeNull();
  });
  it("N6: as=p renders a p with only span descendants (valid HTML)", () => {
    const { container } = render(<Notice as="p" title="t" action={<span>a</span>}>body</Notice>);
    expect(container.firstElementChild!.tagName).toBe("P");
    expect(container.querySelector("div")).toBeNull();
  });
  it("N6b: as=section renders a section whose wrappers are divs, so a heading or paragraph may be a child", () => {
    const { container } = render(<Notice as="section" title={<h2>t</h2>} action={<span>a</span>}><p>body</p></Notice>);
    expect(container.firstElementChild!.tagName).toBe("SECTION");
    expect(container.querySelector("span h2, span p")).toBeNull();
  });
  it("N6c: a default div notice holding a p and a ul puts no block element inside a span", () => {
    const { container } = render(<Notice title="t" action={<button>a</button>}><p>body</p><ul><li>x</li></ul></Notice>);
    expect(container.firstElementChild!.tagName).toBe("DIV");
    expect(container.querySelector("span p, span ul, span div, span h2")).toBeNull();
    expect(container.querySelector("[data-notice-body]")!.tagName).toBe("DIV");
  });
  it("N7: the strip is full width with only a bottom edge", () => {
    render(<Notice shape="strip">text</Notice>);
    const el = screen.getByText("text").closest("[data-notice]")!;
    expect(el).toHaveClass("border-0", "border-b", "px-5", "py-1.5", "shrink-0");
    expect(el).not.toHaveClass("rounded-xl");
    expect(el).not.toHaveClass("px-3.5");
  });
  it("N8: forwards ref, id, role, aria-* and data-*; className is appended", () => {
    const ref = createRef<HTMLElement>();
    render(<Notice ref={ref} id="n" role="status" aria-live="polite" data-x="1" className="mb-2">text</Notice>);
    const el = screen.getByRole("status");
    expect(ref.current).toBe(el);
    expect(el).toHaveAttribute("id", "n");
    expect(el).toHaveAttribute("aria-live", "polite");
    expect(el).toHaveAttribute("data-x", "1");
    expect(el).toHaveClass("mb-2");
  });
  it("N9: noticeClasses has no transition, one body colour and no width", () => {
    for (const shape of ["card", "strip"] as const) for (const tone of ["warn", "bad", "info", "ok"] as const) {
      const cls = noticeClasses({ tone, shape });
      expect(cls).not.toMatch(/transition/);
      expect(cls.match(/(?:^| )text-(?:fg|muted|dim)(?= |$)/g)).toHaveLength(1);
      expect(cls).not.toMatch(/(?:^| )(?:w|min-w|max-w)-/);
    }
    expect(noticeClasses({ className: "m-0" })).toMatch(/ m-0 *$/);
  });
  it("N10: NoticeIcon defaults per tone", () => {
    const get = (tone: "warn" | "bad" | "info" | "ok") => { const { container, unmount } = render(<NoticeIcon tone={tone} />); const d = pathOf(container); unmount(); return d; };
    expect(get("warn")).toBe(get("bad"));
    expect(get("info")).not.toBe(get("warn"));
    const { container } = render(<NoticeIcon name="wifioff" tone="info" />);
    expect(container.firstElementChild).toHaveClass("text-info");
  });
});

describe("Badge", () => {
  it("BD1: the default is a neutral pill span", () => {
    render(<Badge>x</Badge>);
    const el = screen.getByText("x");
    expect(el.tagName).toBe("SPAN");
    expect(el).toHaveClass("rounded-full", "px-[9px]", "py-0.5", "text-xs", "font-semibold", "leading-normal", "whitespace-nowrap", "bg-ctl-h", "text-text2");
  });
  it.each([
    ["neutral", "bg-ctl-h", "text-text2"],
    ["accent", "bg-accent/[.12]", "text-accent-t"],
    ["warn", "bg-warn/[.12]", "text-warn"],
    ["bad", "bg-bad/[.14]", "text-bad"],
    ["ok", "bg-ok/[.12]", "text-ok"],
    ["inert", "bg-ctl-h", "text-dim"],
  ] as const)("BD2: %s maps to its two classes", (tone, bg, fg) => {
    render(<Badge tone={tone}>x</Badge>);
    expect(screen.getByText("x")).toHaveClass(bg, fg);
  });
  it("BD3: appends className and forwards ref and data-*", () => {
    const ref = createRef<HTMLSpanElement>();
    render(<Badge ref={ref} className="ms-1.5" data-offline-chip="">x</Badge>);
    expect(ref.current).toBe(screen.getByText("x"));
    expect(ref.current).toHaveClass("ms-1.5");
    expect(ref.current).toHaveAttribute("data-offline-chip");
  });
  it("BD4: no transition and no legacy padding or weight", () => {
    for (const tone of ["neutral", "accent", "warn", "bad", "ok", "inert"] as const) {
      const cls = badgeClasses({ tone });
      expect(cls).not.toMatch(/transition|(?:^| )px-2(?:\.5)?(?= |$)|font-medium/);
    }
  });
  it("BD5: renders children in order", () => {
    render(<Badge><svg data-testid="i" /><span>label</span></Badge>);
    const kids = [...screen.getByText("label").parentElement!.children];
    expect(kids.map((k) => k.tagName.toLowerCase())).toEqual(["svg", "span"]);
  });
});
