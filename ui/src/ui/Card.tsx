import { forwardRef, type ElementType, type HTMLAttributes, type ReactNode } from "react";
import { FOCUS_EDGE } from "./Button";

export type CardVariant = "plain" | "list" | "interactive" | "selectable" | "dashed";
export type CardPad = "xs" | "sm" | "compact" | "md" | "lg" | "menu";

type Props = Omit<HTMLAttributes<HTMLElement>, "children"> & {
  /** The element: `div` by default. `ul` / `li` for lists, `section` for a labelled region, `button` / `label` for interactive and selectable. */
  as?: ElementType;
  /** plain: a surface. list: rows split by hairlines (no padding). interactive: a button card. selectable: a label around a radio / checkbox. dashed: an empty state or an add tile. */
  variant?: CardVariant;
  /** xs 10 / sm 14x10 / compact 12 / md 14 / lg 22 / menu (md with room at the end for an overlaid menu button). Not used by `list` (its rows pad themselves). */
  pad?: CardPad;
  /** Marks a selected `interactive` card (border = ring). A `selectable` card reads its own `:checked` input. */
  selected?: boolean;
  /** card (default) or ctl: the control fill of a pick-one tile (bg-ctl, hover bg-ctl-h). Only for `interactive`. */
  fill?: "card" | "ctl";
  /** Text size of the card's content (xs 12 / 13 / 13.5 / 14 / sm 14). Text styling never goes through `className`. */
  size?: "xs" | "13" | "13.5" | "14" | "sm";
  /** Text colour of the card's content (the default is the page's). */
  tone?: "muted" | "text2" | "fg";
  /** A title row above the content. Pass the heading element (it keeps its own id / level). */
  header?: ReactNode;
  children?: ReactNode;
  type?: "button" | "submit" | "reset";
  htmlFor?: string;
  role?: string;
};

// rounded-xl 12, a hairline card-line edge, the card surface, and no shadow: elevation belongs to Popover / dialogs. Selected = the border turns `ring`
// (the control inside keeps its own radio / check, so it is never colour alone). Focus follows the bordered-control rule (FOCUS_EDGE): no gap.
const surface = "rounded-xl border";
// Offset 0: the global focus offset of 2px would leave a gap in forced colors (same as Field).
const CLICKABLE = `aria-disabled:cursor-not-allowed focus-visible:border-solid focus-visible:outline-offset-0 ${FOCUS_EDGE}`;
const SIZE = { xs: "text-xs", "13": "text-13", "13.5": "text-13.5", "14": "text-14", sm: "text-sm" } as const;
const TONE = { muted: "text-muted", text2: "text-text2", fg: "text-fg" } as const;
const PAD: Record<CardPad, string> = { xs: "p-2.5", sm: "px-3.5 py-2.5", compact: "p-3", md: "p-3.5", lg: "p-[22px]", menu: "py-2.5 ps-3.5 pe-11" };
const FOCUS_WITHIN = "has-[:focus-visible]:outline-offset-0 has-[:focus-visible]:border-ring has-[:focus-visible]:shadow-focus-edge has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-transparent forced-colors:has-[:focus-visible]:outline-[Highlight]";
const LOOK: Record<CardVariant, string> = {
  plain: `${surface} bg-card`,
  list: `${surface} bg-card divide-y divide-row-line overflow-hidden`,
  interactive: `${surface} text-start text-fg *:aria-disabled:opacity-60 ${CLICKABLE}`,
  selectable: `${surface} bg-card cursor-pointer motion-safe:transition-[border-color] hover:border-line-subtle has-[:checked]:border-ring ${FOCUS_WITHIN}`,
  dashed: "rounded-xl border border-dashed border-line-subtle bg-transparent",
};

/** The one card surface. `className` is layout only (margin, width, min-height, flex, grid); text size and colour come from `size` / `tone`. */
export const Card = forwardRef<HTMLElement, Props>(function Card(
  { as: Tag = "div", variant = "plain", pad = "md", fill = "card", size, tone, selected, header, className = "", children, ...rest }, ref,
) {
  // One border colour class, chosen here: two colour utilities on one element resolve by stylesheet order, not class order.
  const edge = variant === "dashed" ? "" : selected ? "border-ring" : "border-card-line";
  // The card fill hovers with the border; the ctl fill hovers with its own lighter fill (no ring border).
  const fillClass = variant !== "interactive" ? "" : fill === "ctl" ? "bg-ctl hover:bg-ctl-h" : "bg-card hover:border-ring/45";
  const live = variant === "dashed" && Tag === "button" ? `${CLICKABLE} hover:border-ring/45 hover:text-fg aria-disabled:text-dim` : "";
  const padding = variant === "list" ? "p-0" : PAD[pad];
  // One text colour class: dashed defaults to muted, an explicit tone replaces it (two colour utilities resolve by stylesheet order).
  const toneClass = tone ? TONE[tone] : variant === "dashed" ? "text-muted" : "";
  const text = `${size ? SIZE[size] : ""} ${toneClass}`;
  const type = Tag === "button" ? { type: "button" as const } : {};
  return (
    <Tag ref={ref} {...type} {...rest} className={`${LOOK[variant]} ${padding} ${edge} ${fillClass} ${live} ${text} ${className}`.replace(/\s+/g, " ").trim()}>
      {header}
      {children}
    </Tag>
  );
});
