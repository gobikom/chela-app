import { forwardRef, type ButtonHTMLAttributes } from "react";

type Variant = "primary" | "secondary" | "ghost";
type Props = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant } & (
    | { shape?: "pill"; size?: "sm" | "md" }
    | { shape: "round"; size?: "md" }
  );

// primary = the one main action; secondary = other actions; ghost = low-emphasis / navigation (Back, Skip).
// Sizes: sm 32 / md 36. `className` is for layout only (margin, width, shrink); colour, size, radius and weight come
// from props. Focus hugs the control (no gap): secondary border -> ring + 1px, primary inset accent-fg, ghost inset ring.
// The outline stays transparent so forced-colors mode repaints it.
const base =
  "inline-flex items-center justify-center gap-1.5 border motion-safe:transition-colors focus-visible:outline-transparent " +
  "forced-colors:focus-visible:outline-[Highlight] disabled:cursor-not-allowed disabled:opacity-50 " +
  "aria-disabled:cursor-not-allowed aria-disabled:opacity-50";
const variants = {
  primary: "border-transparent bg-accent font-semibold text-accent-fg hover:bg-accent-h focus-visible:shadow-focus-inset-fg",
  secondary: "border-line-subtle bg-ctl font-medium text-fg hover:bg-ctl-h focus-visible:border-ring focus-visible:shadow-focus-edge",
  ghost: "border-transparent bg-transparent font-medium text-muted hover:bg-ctl-h hover:text-fg focus-visible:shadow-focus-inset",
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
