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
};

// A collapsible group: a full-width header button (`aria-expanded`, `aria-controls`) with a chevron that turns 90 degrees when open, the label
// and an optional count Badge; the body follows it. The header focuses like a ghost button (inset 2px ring, no gap). `className` is layout only.
const HEAD = `flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-13 font-semibold text-text2 hover:bg-ctl-h hover:text-fg ${FOCUS_INSET}`;

export const Disclosure = forwardRef<HTMLButtonElement, Props>(function Disclosure(
  { label, count, open, onToggle, children, className = "" },
  ref,
) {
  const body = useId();
  return (
    <section className={className}>
      <button ref={ref} type="button" aria-expanded={open} aria-controls={body} onClick={onToggle} className={`${HEAD} mb-1.5`}>
        <span aria-hidden="true" className={`inline-flex shrink-0 ${open ? "rotate-90" : ""}`}><Icon name="chevron" size={14} /></span>
        <span className="min-w-0 flex-1">{label}</span>
        {count !== undefined && <Badge>{count}</Badge>}
      </button>
      <div id={body} hidden={!open}>{open && children}</div>
    </section>
  );
});
