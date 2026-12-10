import { forwardRef, useEffect, useId, useState, type ButtonHTMLAttributes, type FocusEvent, type ReactNode } from "react";

/**
 * Hover/focus label for a control (WCAG 1.4.13). It is shown while the pointer is over the control OR the label itself
 * (the label is a child of the control and a 10px bridge closes the gap, so the pointer can travel onto it), and while
 * the control has keyboard focus. Escape dismisses it from anywhere on the page while it is shown, until the control is
 * entered or focused again. It is decoration (`aria-hidden`): the control carries its own name and, when it is disabled,
 * a hidden description with the reason.
 */
export function useDismissibleTip() {
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const active = hover || focus;
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setDismissed(true); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [active]);
  return {
    shown: active && !dismissed,
    handlers: {
      onPointerEnter: () => { setHover(true); setDismissed(false); },
      onPointerLeave: () => setHover(false),
      onFocus: (event: FocusEvent<HTMLElement>) => {
        // Keyboard focus only: a click's focus must not keep the label up after the pointer leaves.
        let visible = true;
        try { visible = event.currentTarget.matches(":focus-visible"); } catch { /* no :focus-visible: show */ }
        if (visible) { setFocus(true); setDismissed(false); }
      },
      onBlur: () => setFocus(false),
    },
  };
}

type Side = "right" | "below-start" | "below-end";
const PLACE: Record<Side, string> = {
  right: "start-[calc(100%+10px)] top-1/2 -translate-y-1/2 before:-start-[10px] before:inset-y-0 before:w-[10px]",
  "below-start": "start-0 top-[calc(100%+8px)] before:-top-2 before:inset-x-0 before:h-2",
  "below-end": "end-0 top-[calc(100%+8px)] before:-top-2 before:inset-x-0 before:h-2",
};

/** The label itself. `invisible` (not opacity) while hidden, so it neither shows nor catches the pointer. */
export function TipLabel({ shown, side = "right", children }: { shown: boolean; side?: Side; children: ReactNode }) {
  return (
    <span aria-hidden="true" data-tip data-shown={shown}
      className={`absolute z-40 w-max max-w-[260px] whitespace-normal rounded-lg border border-line2 bg-[#2a2a2a] px-2.5 py-1 text-start text-[12.5px] font-semibold leading-normal text-fg shadow-[0_8px_20px_rgba(0,0,0,.5)] before:absolute before:content-[''] ${PLACE[side]} ${shown ? "visible" : "invisible"}`}>
      {children}
    </span>
  );
}

type Props = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick"> & {
  /** Tooltip text: what the control is. */
  label?: string;
  /** Why the control does nothing right now; null/undefined = it works. Makes it focusable `aria-disabled`, with the reason shown and described. */
  reason?: string | null;
  side?: Side;
  onActivate?: () => void;
};

/**
 * A button with a tooltip and an honest disabled state: a disabled control stays focusable (`aria-disabled`), does
 * nothing on click or Enter, and its reason is both shown in the tooltip and set as its accessible description.
 */
export const TipButton = forwardRef<HTMLButtonElement, Props>(function TipButton(
  { label, reason = null, side = "right", onActivate, className = "", children, onFocus, onBlur, onPointerEnter, onPointerLeave, ...rest }, ref,
) {
  const reasonId = useId();
  const tip = useDismissibleTip();
  const disabled = reason !== null;
  return (
    <button
      ref={ref}
      type="button"
      {...rest}
      aria-disabled={disabled ? "true" : undefined}
      aria-describedby={disabled ? reasonId : rest["aria-describedby"]}
      onClick={disabled ? undefined : onActivate}
      onPointerEnter={(event) => { tip.handlers.onPointerEnter(); onPointerEnter?.(event); }}
      onPointerLeave={(event) => { tip.handlers.onPointerLeave(); onPointerLeave?.(event); }}
      onFocus={(event) => { tip.handlers.onFocus(event); onFocus?.(event); }}
      onBlur={(event) => { tip.handlers.onBlur(); onBlur?.(event); }}
      className={`relative ${className}`}
    >
      {children}
      {(label || reason) && (
        <TipLabel shown={tip.shown} side={side}>
          {label && <span>{label}</span>}
          {reason && <span className={label ? "block font-normal text-text2" : undefined}>{reason}</span>}
        </TipLabel>
      )}
      {disabled && <span id={reasonId} hidden>{reason}</span>}
    </button>
  );
});
