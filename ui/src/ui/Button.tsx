import { forwardRef, type ButtonHTMLAttributes } from "react";

type Props = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "ghost"; shape?: "pill" | "round"; size?: "md" | "sm" };

const base =
  "inline-flex items-center justify-center font-semibold motion-safe:transition-colors " +
  "disabled:cursor-not-allowed disabled:opacity-50";
const variants = {
  primary: "bg-accent text-accent-fg hover:bg-accent-h",
  ghost: "border border-control bg-raised text-fg hover:bg-panel",
};
// Shape owns padding and radius, so a round button never fights the pill padding through className.
const shapes = {
  pill: { md: "rounded-md px-4 py-2 text-sm", sm: "rounded-md px-3 py-1 text-xs" },
  round: { md: "h-9 w-9 shrink-0 rounded-full p-0 text-sm", sm: "h-7 w-7 shrink-0 rounded-full p-0 text-xs" },
};

export const Button = forwardRef<HTMLButtonElement, Props>(function Button(
  { variant = "primary", shape = "pill", size = "md", className = "", type = "button", ...rest },
  ref,
) {
  return <button ref={ref} type={type} className={`${base} ${variants[variant]} ${shapes[shape][size]} ${className}`} {...rest} />;
});
