import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { Popover } from "../ui/Popover";
import { tabStops } from "./folder";

/**
 * A portaled popover with keyboard handling. Tab cycles inside it, focus starts on the first control, and Escape
 * (handled by the layer) closes it and returns focus to its anchor.
 */
export function PopoverPanel({ anchor, label, onClose, width, escapeScope, className = "", children }: {
  anchor: HTMLElement | null; label: string; onClose: () => void; width?: number; escapeScope?: "document" | "popover";
  /** Layout only (for example `min-h-0` so the content can shrink and scroll). */
  className?: string; children: ReactNode;
}) {
  const inner = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!anchor) return;
    const first = inner.current ? tabStops(inner.current)[0] : undefined;
    // Reach for the layer (the dialog) when there is nothing to focus.
    (first ?? inner.current)?.focus();
  }, [anchor]);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Tab" || !inner.current) return;
    const stops = tabStops(inner.current);
    const first = stops[0];
    const last = stops[stops.length - 1];
    if (!first || !last) return;
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === inner.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };
  return (
    <Popover anchor={anchor} label={label} onClose={onClose} width={width} escapeScope={escapeScope}>
      <div ref={inner} tabIndex={-1} onKeyDown={onKeyDown} className={`flex flex-col gap-px outline-none ${className}`}>{children}</div>
    </Popover>
  );
}
