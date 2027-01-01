import { forwardRef, type ReactNode } from "react";
import { FOCUS_INSET } from "./Button";
import { Icon, type IconName } from "./icons";
import { TipButton } from "./Tooltip";

type Props = {
  /** The row's glyph; a row without one (a Recent task) may bring its own `leading` mark instead. */
  icon?: IconName;
  leading?: ReactNode;
  trailing?: ReactNode;
  /** A visible tooltip for an expanded row with a standing warning. Its name already carries the words. */
  tooltip?: string;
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
  /** A second line under the label of an expanded row (a chip). The `name` must say what it says. */
  sub?: ReactNode;
  /** A short decoration at the end of an expanded row (a key hint), drawn by CSS and not as DOM text so the visible label still matches the name (WCAG 2.5.3). */
  hint?: string;
  /** A count drawn by CSS at the end of the row (a corner badge when collapsed). Not DOM text: the name says it. */
  count?: number;
  /** A small "something new" dot (not colour-only: the name says it). */
  dot?: boolean;
  /** Let a long label wrap onto more lines instead of being cut with an ellipsis (for a label whose every word matters; Recent rows are cut to one line with the full name on hover). */
  wrap?: boolean;
  /** The whole label as a hover tooltip, for a row that cuts a long label with an ellipsis (a Recent chat). The accessible name is unaffected. */
  title?: string;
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
const BASE = `relative flex items-center rounded-md text-13.5 motion-safe:transition-colors ${FOCUS_INSET}`;
const OPEN = "bg-ctl-h font-semibold text-fg";
const IDLE = "font-medium text-text2 hover:bg-ctl hover:text-fg";
const OFF = "aria-disabled:text-dim aria-disabled:hover:bg-transparent aria-disabled:hover:text-dim";

export const NavItem = forwardRef<HTMLButtonElement, Props>(function NavItem(
  { icon, leading, trailing, tooltip, label, name, current = false, collapsed = false, reason = null, hint, count, dot = false, wrap = false, sub, className = "", ...rest }, ref,
) {
  const accessible = name ?? label;
  return (
    <TipButton
      ref={ref}
      {...rest}
      label={collapsed ? accessible : tooltip}
      portalTip={tooltip !== undefined}
      side={tooltip === undefined ? "right" : "above-end"}
      reason={reason}
      aria-label={accessible}
      aria-current={current ? "page" : undefined}
      className={`${BASE} ${wrap || (sub && !collapsed) ? "min-h-9 py-1.5" : "h-9"} ${current ? OPEN : IDLE} ${OFF} ${collapsed ? "size-9 justify-center" : "w-full gap-2.5 px-2.5"} ${className}`}
    >
      {icon && <Icon name={icon} size={18} />}
      {leading}
      {!collapsed && <span className="min-w-0 flex-1 text-start"><bdi dir="auto" className={wrap ? "block [overflow-wrap:anywhere]" : "block truncate"}>{label}</bdi>{sub && <>{" "}<span className="mt-0.5 flex">{sub}</span></>}</span>}
      {trailing}
      {!collapsed && hint && <span aria-hidden="true" data-hint={hint} className="shrink-0 text-11.5 text-muted after:content-[attr(data-hint)]" />}
      {count !== undefined && count > 0 && (
        <span aria-hidden="true" data-badge data-count={count}
          className={`h-[18px] min-w-[18px] rounded-full bg-accent px-[5px] text-center text-10.5 font-extrabold leading-[18px] text-accent-fg after:content-[attr(data-count)] ${collapsed ? "absolute -end-0.5 -top-0.5" : "shrink-0"}`} />
      )}
      {dot && <span aria-hidden="true" data-dot className={`size-2 shrink-0 rounded-full bg-accent ${collapsed ? "absolute end-1 top-1" : ""}`} />}
    </TipButton>
  );
});
