import { forwardRef, useId, type ReactNode } from "react";
import { Badge } from "./Badge";
import { FOCUS_INSET } from "./Button";
import { Icon } from "./icons";

type Props = {
  /** The group's name. */
  label: ReactNode;
  /** A neutral count Badge after the label; leave out for none. */
  count?: number;
  open: boolean;
  onToggle: () => void;
  /** Shown only while open (not mounted when closed). */
  children: ReactNode;
  className?: string;
  /** `group` (default): a bold header above a body. `row`: a plain list row (a step) that opens to show its body; the chevron sits at the end. */
  variant?: "group" | "row";
  /** The id of an element whose text describes the button (its `aria-describedby`): for a changing line that must not be part of the button's name. */
  describedBy?: string;
};

// A collapsible group: a full-width header button (`aria-expanded`, `aria-controls`) with a chevron that turns 90 degrees when open, the label
// and an optional count Badge; the body follows it. `variant="row"` is the same control as one quiet list row (13px, regular weight, chevron last). The header focuses like a ghost button (inset 2px ring, no gap). `className` is layout only.
const HEAD = `flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-13 font-semibold text-text2 hover:bg-ctl-h hover:text-fg ${FOCUS_INSET}`;

const ROW_HEAD = `flex min-h-7 w-full items-center gap-2 rounded-md px-1 text-start text-13 text-text2 hover:bg-ctl-h hover:text-fg ${FOCUS_INSET}`;

export const Disclosure = forwardRef<HTMLButtonElement, Props>(function Disclosure(
  { label, count, open, onToggle, children, className = "", variant = "group", describedBy },
  ref,
) {
  const body = useId();
  if (variant === "row") {
    return (
      <section className={className}>
        <button ref={ref} type="button" aria-expanded={open} aria-controls={body} aria-describedby={describedBy} onClick={onToggle} className={ROW_HEAD}>
          <span className="flex min-w-0 flex-1 items-center gap-2">{label}</span>
          {count !== undefined && <Badge>{count}</Badge>}
          <span aria-hidden="true" className={`inline-flex shrink-0 ${open ? "rotate-90" : ""}`}><Icon name="chevron" size={14} /></span>
        </button>
        <div id={body} hidden={!open}>{open && children}</div>
      </section>
    );
  }
  return (
    <section className={className}>
      <button ref={ref} type="button" aria-expanded={open} aria-controls={body} aria-describedby={describedBy} onClick={onToggle} className={`${HEAD} mb-1.5`}>
        <span aria-hidden="true" className={`inline-flex shrink-0 ${open ? "rotate-90" : ""}`}><Icon name="chevron" size={14} /></span>
        <span className="min-w-0 flex-1">{label}</span>
        {count !== undefined && <Badge>{count}</Badge>}
      </button>
      <div id={body} hidden={!open}>{open && children}</div>
    </section>
  );
});
