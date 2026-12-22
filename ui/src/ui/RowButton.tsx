import { forwardRef, type ButtonHTMLAttributes } from "react";
import { FOCUS_INSET } from "./Button";

// `selected` marks the row whose details are open beside the list (`aria-current`, `ctl-h` fill).
// A whole list row as one native button: a full-width row inside a `Card variant="list"`, filled `ctl-h` on hover, with the same inset
// 2px focus ring as a ghost or icon button (no gap, forced-colors outline). `className` is layout only. Children lay out the row
// (name left, note right); the row itself sets the padding, so every list row lines up.
const ROW = `flex w-full items-baseline justify-between gap-4 px-4 py-2 text-start text-fg hover:bg-ctl-h ${FOCUS_INSET}`;

export const RowButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { selected?: boolean }>(function RowButton(
  { className = "", type = "button", selected = false, ...rest },
  ref,
) {
  return <button ref={ref} type={type} aria-current={selected ? "true" : undefined} className={`${ROW} ${selected ? "bg-ctl-h" : ""} ${className}`} {...rest} />;
});
