import { forwardRef, type ButtonHTMLAttributes } from "react";

type Variant = "primary" | "secondary" | "danger" | "ghost";
type Props = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant } & (
    | { shape?: "pill"; size?: "sm" | "md" }
    | { shape: "round"; size?: "md" }
  );

// primary = the one main action; secondary = other actions; danger = a secondary that refuses / removes (red label); ghost = low-emphasis / navigation (Back, Skip).
// Sizes: sm 32 / md 36. `className` is for layout only (margin, width, shrink); colour, size, radius and weight come
// from props. Focus hugs the control (no gap): secondary border -> ring + 1px, primary inset accent-fg, ghost inset ring.
// No colour transition on any variant: the inset ring switches instantly, so a fading fill or label (aria-disabled, hover, a live OS theme
// switch) would pass the ring or the label through a low contrast. Every theme-dependent colour updates in the same frame.
// The outline stays transparent so forced-colors mode repaints it. A real `disabled` button dims as a whole (it cannot take
// focus); an `aria-disabled` one stays focusable, so it changes fill / label colour instead and the focus ring keeps its contrast.
const base =
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap border focus-visible:outline-transparent " +
  "forced-colors:focus-visible:outline-[Highlight] disabled:cursor-not-allowed disabled:opacity-50 " +
  "aria-disabled:cursor-not-allowed";
/** Focus that hugs a borderless control (chip, row, icon): a 2px inset ring. The outline stays transparent for forced colors. */
export const FOCUS_INSET = "focus-visible:outline-transparent focus-visible:shadow-focus-inset forced-colors:focus-visible:outline-[Highlight]";
/** Focus of a bordered control that is not a Button (card): its own border turns ring and a 1px ring edge sits outside it. */
export const FOCUS_EDGE = "focus-visible:outline-transparent focus-visible:border-ring focus-visible:shadow-focus-edge forced-colors:focus-visible:outline-[Highlight]";
/** A disabled (`aria-disabled`) chip stays focusable but must not look clickable: muted label and icon, no hover fill. */
export const CHIP_DISABLED = "aria-disabled:cursor-not-allowed aria-disabled:text-muted aria-disabled:hover:bg-transparent aria-disabled:hover:text-muted";
const variants = {
  primary: "border-transparent bg-accent font-semibold text-accent-fg hover:bg-accent-h focus-visible:shadow-focus-inset-fg " +
    "aria-disabled:border-line-subtle aria-disabled:bg-ctl aria-disabled:text-muted aria-disabled:hover:bg-ctl " +
    "aria-disabled:focus-visible:border-ring aria-disabled:focus-visible:shadow-focus-edge",
  secondary: "border-line-subtle bg-ctl font-medium text-fg hover:bg-ctl-h focus-visible:border-ring focus-visible:shadow-focus-edge " +
    "aria-disabled:text-muted aria-disabled:hover:bg-ctl",
  danger: "border-line-subtle bg-ctl font-medium text-bad hover:bg-ctl-h focus-visible:border-ring focus-visible:shadow-focus-edge " +
    "aria-disabled:text-muted aria-disabled:hover:bg-ctl",
  ghost: "border-transparent bg-transparent font-medium text-muted hover:bg-ctl-h hover:text-fg focus-visible:shadow-focus-inset " +
    "aria-disabled:text-dim aria-disabled:hover:bg-transparent aria-disabled:hover:text-dim",
};
// Shape owns radius and padding, so a round button never carries two radii/paddings (Tailwind resolves by stylesheet order).
const shapes = {
  pill: { sm: "rounded-md py-1 min-h-8 px-3 text-13", md: "rounded-md py-1 min-h-9 px-3.5 text-13.5" },
  round: { md: "size-9 shrink-0 rounded-full p-0 text-13.5" },
};

/** The class list of a Button, for a control that owns its element (`TipButton`) but must look and focus exactly like one. */
export function buttonClasses({ variant = "primary", shape = "pill", size = "md", className = "" }: { variant?: Variant; shape?: "pill" | "round"; size?: "sm" | "md"; className?: string } = {}): string {
  const shapeClass = shape === "round" ? shapes.round.md : shapes.pill[size];
  return `${base} ${variants[variant]} ${shapeClass} ${className}`;
}

export const Button = forwardRef<HTMLButtonElement, Props>(function Button(
  { variant = "primary", shape = "pill", size = "md", className = "", type = "button", ...rest },
  ref,
) {
  return <button ref={ref} type={type} className={buttonClasses({ variant, shape, size: size as "sm" | "md", className })} {...rest} />;
});
