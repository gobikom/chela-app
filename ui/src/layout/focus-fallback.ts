import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

/**
 * The one focus rule for a surface that holds a retry action (#404): when the element that had focus inside `container` goes away
 * (the action was applied, refused, lost its result, or was withdrawn) and focus has fallen to the page body, focus moves on.
 * Detected generically, from where focus was and where it is after the render, never from which outcome it was.
 *
 * `prefer` runs first and may name a better target (Settings moves to the control that was just saved); otherwise focus goes to
 * `status`, the surface's own live region, which carries `tabIndex={-1}` for this and reads the result.
 *
 * `container` must stay mounted when the action goes (an always-present wrapper), or it cannot tell where focus was.
 */
export function useFocusFallback(container: RefObject<HTMLElement | null>, status: RefObject<HTMLElement | null>, prefer?: () => HTMLElement | null | undefined) {
  const had = useRef(false);
  useEffect(() => {
    // Removing the focused element fires no focusin, so `had` stays true until a layout pass below has used it. A click on the page
    // outside (which can also leave focus on the body) ends it.
    const track = (event: FocusEvent) => { had.current = container.current?.contains(event.target as Node) === true; };
    const leave = (event: MouseEvent) => { if (!container.current?.contains(event.target as Node)) had.current = false; };
    document.addEventListener("focusin", track);
    document.addEventListener("mousedown", leave, true);
    return () => { document.removeEventListener("focusin", track); document.removeEventListener("mousedown", leave, true); };
  }, [container]);
  useLayoutEffect(() => {
    if (!had.current) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body) {
      if (!container.current?.contains(active)) had.current = false; // focus went somewhere on purpose
      return;
    }
    had.current = false;
    (prefer?.() ?? status.current)?.focus();
  });
}
