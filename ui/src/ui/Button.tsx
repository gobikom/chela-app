import type { ButtonHTMLAttributes } from "react";

type Props = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "ghost" };

const base =
  "inline-flex items-center justify-center rounded-md px-4 py-2 text-sm font-semibold " +
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent " +
  "disabled:cursor-not-allowed disabled:opacity-50";
const variants = {
  primary: "bg-accent text-accent-fg hover:opacity-90",
  ghost: "border border-line bg-panel text-fg hover:bg-bg",
};

export function Button({ variant = "primary", className = "", type = "button", ...rest }: Props) {
  return <button type={type} className={`${base} ${variants[variant]} ${className}`} {...rest} />;
}
