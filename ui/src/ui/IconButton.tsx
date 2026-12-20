import { forwardRef, type ButtonHTMLAttributes } from "react";

// 32px square, ghost look. The label is required (an icon has no text); children = an `aria-hidden` glyph or <Icon>.
// Focus is an inset ring; the outline stays transparent so forced-colors mode repaints it.
const CLASSES =
  "grid size-8 shrink-0 place-items-center rounded-md text-muted hover:bg-ctl-h hover:text-fg " +
  "focus-visible:outline-transparent focus-visible:shadow-focus-inset forced-colors:focus-visible:outline-[Highlight] " +
  "disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed " +
  "aria-disabled:text-dim aria-disabled:hover:bg-transparent aria-disabled:hover:text-dim";

/** The class list of an IconButton, for a control that owns its element (`TipButton`). `className` is layout only. */
export function iconButtonClasses(className = ""): string {
  return `${CLASSES} ${className}`;
}

export const IconButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { "aria-label": string }>(function IconButton(
  { className = "", type = "button", ...rest },
  ref,
) {
  return <button ref={ref} type={type} className={iconButtonClasses(className)} {...rest} />;
});
