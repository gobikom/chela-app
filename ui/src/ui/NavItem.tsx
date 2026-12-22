import { forwardRef, type ReactNode } from "react";
import { FOCUS_INSET } from "./Button";
import { Icon, type IconName } from "./icons";
import { TipButton } from "./Tooltip";

type Props = {
  icon: IconName;
  /** The visible words of the row. */
  label: string;
  /** The accessible name when it adds to the label (a count: "Changes, 3 files"); it must start with the label (WCAG 2.5.3). */
  name?: string;
  /** The row of the screen that is open: `aria-current="page"`. */
  current?: boolean;
  /** Icon-only rail: the label moves into a tooltip and the accessible name. */
  collapsed?: boolean;
  /** Why the row does nothing right now; null/undefined = it works (see `TipButton`). */
  reason?: string | null;
  /** A short decoration at the end of an expanded row (a key hint). Hidden from assistive tech: the name already says it. */
  hint?: ReactNode;
  /** A count drawn by CSS at the end of the row (a corner badge when collapsed). Not DOM text: the name says it. */
  count?: number;
  /** A small "something new" dot (not colour-only: the name says it). */
  dot?: boolean;
  onActivate?: () => void;
  tabIndex?: number;
  onFocus?: () => void;
  className?: string;
  "aria-haspopup"?: "dialog" | "menu";
  "aria-keyshortcuts"?: string;
  "data-rail"?: string;
};

// A sidebar row (mockup `.ni`): a 36px (expanded) or square (collapsed) borderless button on the panel. Idle `text2`, hover `ctl`,
// the open screen `ctl-h` + semibold + `aria-current`. Focus is the shared inset ring. `className` is layout only.
const BASE = `relative flex h-9 items-center rounded-md text-13.5 motion-safe:transition-colors ${FOCUS_INSET}`;
const OPEN = "bg-ctl-h font-semibold text-fg";
const IDLE = "font-medium text-text2 hover:bg-ctl hover:text-fg";
const OFF = "aria-disabled:text-dim aria-disabled:hover:bg-transparent aria-disabled:hover:text-dim";

export const NavItem = forwardRef<HTMLButtonElement, Props>(function NavItem(
  { icon, label, name, current = false, collapsed = false, reason = null, hint, count, dot = false, className = "", ...rest }, ref,
) {
  const accessible = name ?? label;
  return (
    <TipButton
      ref={ref}
      {...rest}
      label={collapsed ? accessible : undefined}
      reason={reason}
      aria-label={accessible}
      aria-current={current ? "page" : undefined}
      className={`${BASE} ${current ? OPEN : IDLE} ${OFF} ${collapsed ? "size-9 justify-center" : "w-full gap-2.5 px-2.5"} ${className}`}
    >
      <Icon name={icon} size={18} />
      {!collapsed && <span className="min-w-0 flex-1 truncate text-start"><bdi>{label}</bdi></span>}
      {!collapsed && hint && <kbd aria-hidden="true" className="shrink-0 font-sans text-11.5 text-muted">{hint}</kbd>}
      {count !== undefined && count > 0 && (
        <span aria-hidden="true" data-badge data-count={count}
          className={`h-[18px] min-w-[18px] rounded-full bg-accent px-[5px] text-center text-10.5 font-extrabold leading-[18px] text-accent-fg after:content-[attr(data-count)] ${collapsed ? "absolute -end-0.5 -top-0.5" : "shrink-0"}`} />
      )}
      {dot && <span aria-hidden="true" data-dot className={`size-2 shrink-0 rounded-full bg-accent ${collapsed ? "absolute end-1 top-1" : ""}`} />}
    </TipButton>
  );
});
