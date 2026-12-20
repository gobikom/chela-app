import { forwardRef, type ButtonHTMLAttributes } from "react";

type Variant = "primary" | "secondary" | "ghost";
type Props = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant } & (
    | { shape?: "pill"; size?: "sm" | "md" }
    | { shape: "round"; size?: "md" }
  );

// primary = the one main action; secondary = other actions; ghost = low-emphasis / navigation (Back, Skip).
// Sizes: sm 32 / md 36. `className` is for layout only (margin, width, shrink); colour, size, radius and weight come
// from props. Focus hugs the control (no gap): secondary border -> ring + 1px, primary inset accent-fg, ghost inset ring.
// Primary has no colour transition: its inset ring switches instantly, so a fading fill (cyan -> disabled) would pass the ring through
// ~1:1. Secondary and ghost keep a fade: their fill does not change when aria-disabled is set (ctl -> ctl, transparent -> transparent).
// The outline stays transparent so forced-colors mode repaints it. A real `disabled` button dims as a whole (it cannot take
// focus); an `aria-disabled` one stays focusable, so it changes fill / label colour instead and the focus ring keeps its contrast.
const base =
  "inline-flex items-center justify-center gap-1.5 border focus-visible:outline-transparent " +
  "forced-colors:focus-visible:outline-[Highlight] disabled:cursor-not-allowed disabled:opacity-50 " +
  "aria-disabled:cursor-not-allowed";
const variants = {
  primary: "border-transparent bg-accent font-semibold text-accent-fg hover:bg-accent-h focus-visible:shadow-focus-inset-fg " +
    "aria-disabled:border-line-subtle aria-disabled:bg-ctl aria-disabled:text-muted aria-disabled:hover:bg-ctl aria-disabled:focus-visible:shadow-focus-inset",
  secondary: "motion-safe:transition-colors border-line-subtle bg-ctl font-medium text-fg hover:bg-ctl-h focus-visible:border-ring focus-visible:shadow-focus-edge " +
    "aria-disabled:text-muted aria-disabled:hover:bg-ctl",
  ghost: "motion-safe:transition-colors border-transparent bg-transparent font-medium text-muted hover:bg-ctl-h hover:text-fg focus-visible:shadow-focus-inset " +
    "aria-disabled:text-dim aria-disabled:hover:bg-transparent aria-disabled:hover:text-dim",
};
// Shape owns radius and padding, so a round button never carries two radii/paddings (Tailwind resolves by stylesheet order).
const shapes = {
  pill: { sm: "rounded-md py-1 min-h-8 px-3 text-13", md: "rounded-md py-1 min-h-9 px-3.5 text-13.5" },
  round: { md: "size-9 shrink-0 rounded-full p-0 text-13.5" },
};

export const Button = forwardRef<HTMLButtonElement, Props>(function Button(
  { variant = "primary", shape = "pill", size = "md", className = "", type = "button", ...rest },
  ref,
) {
  const shapeClass = shape === "round" ? shapes.round.md : shapes.pill[size as "sm" | "md"];
  return <button ref={ref} type={type} className={`${base} ${variants[variant]} ${shapeClass} ${className}`} {...rest} />;
});
