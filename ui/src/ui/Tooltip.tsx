import { forwardRef, useEffect, useId, useState, type ButtonHTMLAttributes, type FocusEvent } from "react";
import { createPortal } from "react-dom";

/**
 * Hover/focus label for a control (WCAG 1.4.13). It is shown while the pointer is over the control OR the label itself,
 * and while the control has keyboard focus. It goes away as soon as the pointer has left both, on a press anywhere else,
 * on activating the control, and on Escape from anywhere on the page, until the control is entered or focused again.
 *
 * It must not block the page: the label ignores the pointer until the pointer has actually travelled onto it through the
 * 10px bridge beside the control, so a pointer that goes straight to some other control (or a click aimed there) reaches
 * that control, not the label. Its words are drawn by CSS from data attributes: they are decoration (`aria-hidden`, and
 * not text in the DOM), because the control carries its own name and, when disabled, a hidden description with the reason.
 * That also keeps the control's visible label text equal to its name (WCAG 2.5.3).
 */
export function useDismissibleTip(hostId: string) {
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [engaged, setEngaged] = useState(false);
  const active = hover || focus;
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setDismissed(true); };
    const onPress = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest(`[data-tip-host="${hostId}"]`)) setDismissed(true);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPress, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPress, true);
    };
  }, [active, hostId]);
  return {
    shown: active && !dismissed,
    engaged,
    engage: () => setEngaged(true),
    /** Activating the control (click, Enter, Space) puts the label away until the pointer leaves and re-enters, or focus returns. */
    dismiss: () => { setDismissed(true); setEngaged(false); },
    handlers: {
      onPointerEnter: () => { setHover(true); setDismissed(false); },
      onPointerLeave: () => { setHover(false); setEngaged(false); },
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

type Side = "right" | "below-start" | "below-end" | "above-start" | "above-end";
const PLACE: Record<Side, { tip: string; bridge: string }> = {
  right: { tip: "start-[calc(100%+10px)] top-1/2 -translate-y-1/2", bridge: "-start-[10px] inset-y-0 w-[10px]" },
  "below-start": { tip: "start-0 top-[calc(100%+8px)]", bridge: "-top-2 inset-x-0 h-2" },
  "below-end": { tip: "end-0 top-[calc(100%+8px)]", bridge: "-top-2 inset-x-0 h-2" },
  // For controls at the bottom of the window (the task composer), where a label below would extend the page.
  "above-start": { tip: "start-0 bottom-[calc(100%+8px)]", bridge: "-bottom-2 inset-x-0 h-2" },
  "above-end": { tip: "end-0 bottom-[calc(100%+8px)]", bridge: "-bottom-2 inset-x-0 h-2" },
};

/** The label. `invisible` (not just transparent) while hidden, so it neither shows nor catches the pointer. */
export function TipLabel({ shown, engaged, onEngage, side = "right", label, reason }: {
  shown: boolean; engaged: boolean; onEngage: () => void; side?: Side; label?: string; reason?: string | null;
}) {
  const place = PLACE[side];
  return (
    <span aria-hidden="true" data-tip data-shown={shown} data-label={label} data-reason={reason ?? undefined}
      className={`absolute z-40 w-max max-w-[260px] whitespace-normal rounded-md border border-line-subtle bg-raised px-2.5 py-1 text-start text-12.5 leading-normal text-fg shadow-pop before:block before:font-semibold before:content-[attr(data-label)] after:block after:font-normal after:text-text2 after:content-[attr(data-reason)] ${place.tip} ${shown ? "visible" : "invisible"} ${shown && engaged ? "pointer-events-auto" : "pointer-events-none"}`}>
      {/* The bridge over the gap is the only part that listens before the pointer has arrived. */}
      <span data-tip-bridge onPointerEnter={onEngage} className={`pointer-events-auto absolute ${place.bridge}`} />
    </span>
  );
}

type Props = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick"> & {
  /** Tooltip text: what the control is. */
  label?: string;
  /** Why the control does nothing right now; null/undefined = it works. Makes it focusable `aria-disabled`, with the reason shown and described. */
  reason?: string | null;
  side?: Side;
  /** Keep the label outside the control's scroll container. Use a vertical side. */
  portalTip?: boolean;
  onActivate?: () => void;
};

/**
 * A button with a tooltip and an honest disabled state: a disabled control stays focusable (`aria-disabled`), does
 * nothing on click or Enter, and its reason is both shown in the tooltip and set as its accessible description.
 * A caller whose reason is already written on the page passes `aria-describedby` to point at that text instead.
 */
export const TipButton = forwardRef<HTMLButtonElement, Props>(function TipButton(
  { label, reason = null, side = "right", portalTip = false, onActivate, className = "", children, onFocus, onBlur, onPointerEnter, onPointerLeave, ...rest }, ref,
) {
  const reasonId = useId();
  const tip = useDismissibleTip(reasonId);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [position, setPosition] = useState<DOMRect | null>(null);
  useEffect(() => {
    if (!portalTip || !tip.shown || !anchor) return;
    const place = () => setPosition(anchor.getBoundingClientRect());
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchor, portalTip, tip.shown]);
  const disabled = reason !== null;
  const labelTip = (label || reason) && <TipLabel shown={tip.shown} engaged={tip.engaged} onEngage={tip.engage} side={side} label={label} reason={reason} />;
  return (
    <button
      ref={ref}
      type="button"
      {...rest}
      aria-disabled={disabled ? "true" : undefined}
      aria-describedby={rest["aria-describedby"] ?? (disabled ? reasonId : undefined)}
      onClick={() => { tip.dismiss(); if (!disabled) onActivate?.(); }}
      onPointerEnter={(event) => { if (portalTip) setAnchor(event.currentTarget); tip.handlers.onPointerEnter(); onPointerEnter?.(event); }}
      onPointerLeave={(event) => { tip.handlers.onPointerLeave(); onPointerLeave?.(event); }}
      onFocus={(event) => { if (portalTip) setAnchor(event.currentTarget); tip.handlers.onFocus(event); onFocus?.(event); }}
      onBlur={(event) => { tip.handlers.onBlur(); onBlur?.(event); }}
      data-tip-host={reasonId}
      className={`relative ${className}`}
    >
      {children}
      {portalTip ? tip.shown && position && labelTip && createPortal(
        <span aria-hidden="true" data-tip-host={reasonId} className="pointer-events-none fixed z-50"
          style={{ left: position.left, top: position.top, width: position.width, height: position.height }}
          onClick={(event) => event.stopPropagation()}>{labelTip}</span>, document.body,
      ) : labelTip}
      {disabled && <span id={reasonId} hidden>{reason}</span>}
    </button>
  );
});
