import { forwardRef, type ElementType, type HTMLAttributes, type ReactNode } from "react";
import { FOCUS_EDGE } from "./Button";

export type CardVariant = "plain" | "list" | "interactive" | "selectable" | "dashed";
export type CardPad = "xs" | "sm" | "md" | "lg";

type Props = Omit<HTMLAttributes<HTMLElement>, "children"> & {
  /** The element: `div` by default. `ul` / `li` for lists, `section` for a labelled region, `button` / `label` for interactive and selectable. */
  as?: ElementType;
  /** plain: a surface. list: rows split by hairlines (no padding). interactive: a button card. selectable: a label around a radio / checkbox. dashed: an empty state or an add tile. */
  variant?: CardVariant;
  /** xs 10 / sm 14x10 / md 14 / lg 22. Not used by `list` (its rows pad themselves). */
  pad?: CardPad;
  /** Marks a selected `interactive` card (border = ring). A `selectable` card reads its own `:checked` input. */
  selected?: boolean;
  /** A title row above the content. Pass the heading element (it keeps its own id / level). */
  header?: ReactNode;
  children?: ReactNode;
  type?: "button" | "submit" | "reset";
  htmlFor?: string;
  role?: string;
};

// rounded-xl 12, a hairline card-line edge, the card surface, and no shadow: elevation belongs to Popover / dialogs. Selected = the border turns `ring`
// (the control inside keeps its own radio / check, so it is never colour alone). Focus follows the bordered-control rule (FOCUS_EDGE): no gap.
const surface = "rounded-xl border bg-card";
const CLICKABLE = `hover:border-ring/45 aria-disabled:cursor-not-allowed focus-visible:border-solid ${FOCUS_EDGE}`;
const PAD: Record<CardPad, string> = { xs: "p-2.5", sm: "px-3.5 py-2.5", md: "p-3.5", lg: "p-[22px]" };
const FOCUS_WITHIN = "has-[:focus-visible]:border-ring has-[:focus-visible]:shadow-focus-edge has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-transparent forced-colors:has-[:focus-visible]:outline-[Highlight]";
const LOOK: Record<CardVariant, string> = {
  plain: surface,
  list: `${surface} divide-y divide-row-line overflow-hidden`,
  interactive: `${surface} text-start text-fg *:aria-disabled:opacity-60 ${CLICKABLE}`,
  selectable: `${surface} cursor-pointer motion-safe:transition-[border-color] hover:border-line-subtle has-[:checked]:border-ring ${FOCUS_WITHIN}`,
  dashed: "rounded-xl border border-dashed border-line-subtle bg-transparent text-muted",
};

/** The one card surface. `className` is layout only (margin, width, min-height, flex). */
export const Card = forwardRef<HTMLElement, Props>(function Card(
  { as: Tag = "div", variant = "plain", pad = "md", selected, header, className = "", children, ...rest }, ref,
) {
  // One border colour class, chosen here: two colour utilities on one element resolve by stylesheet order, not class order.
  const edge = variant === "dashed" ? "" : selected ? "border-ring" : "border-card-line";
  const live = variant === "dashed" && Tag === "button" ? `${CLICKABLE} hover:text-fg aria-disabled:text-dim` : "";
  const padding = variant === "list" ? "p-0" : PAD[pad];
  const type = Tag === "button" ? { type: "button" as const } : {};
  return (
    <Tag ref={ref} {...type} {...rest} className={`${LOOK[variant]} ${padding} ${edge} ${live} ${className}`.replace(/\s+/g, " ").trim()}>
      {header}
      {children}
    </Tag>
  );
});
