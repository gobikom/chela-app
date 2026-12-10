import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { Popover } from "../ui/Popover";
import { tabStops } from "./folder";

/**
 * A composer chip's popover: the 1a Popover layer plus keyboard handling. The layer is portaled to the end of the
 * page, so Tab would leave it; here Tab cycles inside it, focus starts on the first control, and Escape (handled by
 * the layer) closes it and returns focus to the chip.
 */
export function PopoverPanel({ anchor, label, onClose, width, children }: {
  anchor: HTMLElement | null; label: string; onClose: () => void; width?: number; children: ReactNode;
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
    <Popover anchor={anchor} label={label} onClose={onClose} width={width}>
      <div ref={inner} tabIndex={-1} onKeyDown={onKeyDown} className="flex flex-col gap-px outline-none">{children}</div>
    </Popover>
  );
}
