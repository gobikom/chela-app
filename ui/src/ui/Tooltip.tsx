import { useState, type ReactNode } from "react";

/**
 * Hover/focus label beside a control (WCAG 1.4.13): visible on hover and on keyboard focus, stays while the pointer is
 * over it, and Escape dismisses it until the control is entered or focused again. It is decoration only
 * (`aria-hidden`): the control carries its own accessible name, so nothing is announced twice.
 *
 * Use `useDismissibleTip` on the control, spread `handlers` on it, and render `<TipLabel>` inside that control (a `group relative` button).
 */
export function useDismissibleTip() {
  const [dismissed, setDismissed] = useState(false);
  return {
    dismissed,
    handlers: {
      onKeyDown: (event: { key: string }) => { if (event.key === "Escape") setDismissed(true); },
      onPointerEnter: () => setDismissed(false),
      onFocus: () => setDismissed(false),
    },
  };
}

export function TipLabel({ children, dismissed = false }: { children: ReactNode; dismissed?: boolean }) {
  return (
    <span aria-hidden="true" data-tip
      className={`pointer-events-none absolute start-[calc(100%+10px)] top-1/2 z-40 -translate-y-1/2 whitespace-nowrap rounded-lg border border-line2 bg-[#2a2a2a] px-2.5 py-1 text-[12.5px] font-semibold leading-normal text-fg opacity-0 shadow-[0_8px_20px_rgba(0,0,0,.5)] ${dismissed ? "" : "group-hover:opacity-100 group-focus-visible:opacity-100"}`}>
      {children}
    </span>
  );
}
