import { forwardRef, type ButtonHTMLAttributes } from "react";

type Props = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "ghost"; shape?: "pill" | "round" };

const base =
  "inline-flex items-center justify-center text-sm font-semibold motion-safe:transition-colors " +
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent " +
  "disabled:cursor-not-allowed disabled:opacity-50";
const variants = {
  primary: "bg-accent text-accent-fg hover:opacity-90",
  ghost: "border border-control bg-raised text-fg hover:bg-panel",
};
// Shape owns padding and radius, so a round button never fights the pill padding through className.
const shapes = {
  pill: "rounded-md px-4 py-2",
  round: "h-9 w-9 shrink-0 rounded-full p-0",
};

export const Button = forwardRef<HTMLButtonElement, Props>(function Button(
  { variant = "primary", shape = "pill", className = "", type = "button", ...rest },
  ref,
) {
  return <button ref={ref} type={type} className={`${base} ${variants[variant]} ${shapes[shape]} ${className}`} {...rest} />;
});
