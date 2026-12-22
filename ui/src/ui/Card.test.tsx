import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Card } from "./Card";

describe("Card", () => {
  it("plain is a rounded-xl card surface with a hairline edge and no shadow", () => {
    render(<Card data-testid="c">Body</Card>);
    const card = screen.getByTestId("c");
    expect(card.tagName).toBe("DIV");
    expect(card).toHaveClass("rounded-xl", "border", "border-card-line", "bg-card", "p-3.5");
    expect(card.className).not.toMatch(/\bshadow-/);
  });
  it("pad xs / sm / md / lg", () => {
    render(<>{(["xs", "sm", "md", "lg"] as const).map((pad) => <Card key={pad} pad={pad} data-testid={pad} />)}</>);
    expect(screen.getByTestId("xs")).toHaveClass("p-2.5");
    expect(screen.getByTestId("sm")).toHaveClass("px-3.5", "py-2.5");
    expect(screen.getByTestId("md")).toHaveClass("p-3.5");
    expect(screen.getByTestId("lg")).toHaveClass("p-[22px]");
  });
  it("menu padding reserves room at the end; fill=ctl keeps the control fill and hovers to ctl-h, with an offset-0 focus edge", () => {
    render(<><Card pad="menu" data-testid="m" /><Card as="button" variant="interactive" fill="ctl" pad="compact">Tile</Card></>);
    expect(screen.getByTestId("m")).toHaveClass("pe-11", "ps-3.5", "py-2.5");
    const tile = screen.getByRole("button", { name: "Tile" });
    expect(tile).toHaveClass("bg-ctl", "hover:bg-ctl-h", "p-3", "focus-visible:outline-offset-0", "focus-visible:shadow-focus-edge");
    expect(tile).not.toHaveClass("bg-card");
    expect(tile).not.toHaveClass("hover:border-ring/45");
  });
  it("list splits rows with hairlines and has no padding of its own", () => {
    render(<Card as="ul" variant="list"><li>One</li><li>Two</li></Card>);
    const list = screen.getByRole("list");
    expect(list).toHaveClass("divide-y", "divide-row-line", "overflow-hidden", "p-0", "rounded-xl", "bg-card");
    expect(list.className).not.toMatch(/\bp-3\.5\b/);
  });
  it("renders the element given with `as`, and the header slot before the content", () => {
    render(<Card as="section" aria-label="Files" header={<h2>Changed files</h2>}><p>3 files</p></Card>);
    const region = screen.getByRole("region", { name: "Files" });
    expect(region.firstElementChild).toHaveTextContent("Changed files");
    expect(region.lastElementChild).toHaveTextContent("3 files");
  });
  it("interactive is a button card with the bordered-control focus edge; selected turns the border to ring (and only one border colour)", () => {
    render(<><Card as="button" variant="interactive">Rest</Card><Card as="button" variant="interactive" selected aria-pressed>On</Card></>);
    const rest = screen.getByRole("button", { name: "Rest" });
    const on = screen.getByRole("button", { name: "On" });
    expect(rest).toHaveAttribute("type", "button");
    expect(rest).toHaveClass("hover:border-ring/45", "focus-visible:border-ring", "focus-visible:shadow-focus-edge", "forced-colors:focus-visible:outline-[Highlight]", "border-card-line");
    expect(on).toHaveClass("border-ring");
    expect(on).not.toHaveClass("border-card-line");
  });
  it("selectable reads its own checked input and draws focus on the card itself, without a gap", () => {
    render(<Card as="label" variant="selectable"><input type="radio" name="x" aria-label="One" />One</Card>);
    const card = screen.getByRole("radio").closest("label")!;
    expect(card).toHaveClass("has-[:checked]:border-ring", "has-[:focus-visible]:border-ring", "has-[:focus-visible]:shadow-focus-edge", "cursor-pointer");
    expect(card.className).not.toMatch(/(?<!-)outline-offset-2/);
  });
  it("dashed has a dashed subtle edge and no card fill; only a button is hoverable", () => {
    render(<><Card variant="dashed" data-testid="s">Empty</Card><Card as="button" variant="dashed">Add</Card></>);
    expect(screen.getByTestId("s")).toHaveClass("border-dashed", "border-line-subtle", "bg-transparent");
    expect(screen.getByTestId("s").className).not.toMatch(/hover:/);
    expect(screen.getByRole("button", { name: "Add" })).toHaveClass("border-dashed", "hover:border-ring/45", "focus-visible:border-solid");
  });
});

describe("Card text props", () => {
  it("size and tone set the text utilities, so className never has to", () => {
    render(<Card data-testid="t" size="13" tone="muted" className="mt-2" />);
    expect(screen.getByTestId("t")).toHaveClass("text-13", "text-muted", "mt-2");
  });
});
