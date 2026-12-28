import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { FOCUS_INSET } from "./Button";

// One choice in a popover list, as a native button with `role="radio"` (the list is the `radiogroup`, with a roving tab
// stop). Choosing is a press, never an arrow key, so a choice that acts at once is not made by moving through the list.
// A `blocked` row stays focusable and readable (`aria-disabled`, `dim` text) so its `tag` can say why; the caller ignores
// its press. The checked row is filled `ctl-h` and ticked.
const ROW = `flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-start text-13 hover:bg-ctl-h ${FOCUS_INSET}`;

export const RadioRow = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & {
  checked: boolean;
  blocked?: boolean;
  icon?: ReactNode;
  name: ReactNode;
  note?: ReactNode;
  /** Right side: a Badge saying why the row is blocked, or what happens to it. */
  tag?: ReactNode;
  /** The name and note wrap instead of being cut short (a note that is a whole sentence). */
  wrap?: boolean;
}>(function RadioRow({ checked, blocked = false, wrap = false, icon, name, note, tag, className = "", ...rest }, ref) {
  return (
    <button ref={ref} type="button" role="radio" aria-checked={checked} aria-disabled={blocked || undefined}
      className={`${ROW} ${checked ? "bg-ctl-h" : ""} ${blocked ? "cursor-default text-dim" : "text-fg"} ${className}`} {...rest}>
      {icon}
      <span className="min-w-0 flex-1 leading-[1.35]">
        <span className={`block font-semibold ${wrap ? "" : "truncate"}`}>{name}</span>
        {note !== undefined && <span className={`block ${wrap ? "" : "truncate"} text-xs ${blocked ? "text-dim" : "text-muted"}`}>{note}</span>}
      </span>
      {tag}
      {checked && <span aria-hidden="true" className="shrink-0 text-accent-t">✓</span>}
    </button>
  );
});
