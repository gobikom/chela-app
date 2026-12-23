import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";

type Box = { top: number; bottom: number; left: number; right: number };
export type Placement = { left: number; maxHeight: number; up: boolean; top?: number; bottom?: number };

/**
 * Where a popover goes (v6 `placePop`): on the side of the anchor with more room, left edge clamped into the
 * viewport, and a max height so the popover scrolls inside itself instead of leaving the viewport.
 */
export function placePopover(anchor: Box, width: number, viewport: { width: number; height: number }, margin = 8, gap = 6): Placement {
  const above = anchor.top - margin;
  const below = viewport.height - anchor.bottom - margin;
  const up = above > below;
  const left = Math.min(Math.max(margin, anchor.left), Math.max(margin, viewport.width - width - margin));
  return up
    ? { left, up, bottom: viewport.height - anchor.top + gap, maxHeight: Math.max(0, above - gap) }
    : { left, up, top: anchor.bottom + gap, maxHeight: Math.max(0, below - gap) };
}

/**
 * Fixed-position popover layer: rendered in a portal above the page, anchored to a control, never taller than the
 * room it has (it scrolls inside), closed by Escape or an outside press, and focus goes back to the anchor.
 * It is a non-modal dialog; the content owns its own roles.
 */
export function Popover({ anchor, label, labelledBy, describedBy, onClose, width = 340, escapeScope = "document", children }: {
  anchor: HTMLElement | null; label: string; onClose: () => void; width?: number; escapeScope?: "document" | "popover"; children: ReactNode;
  /** A dialog with its own visible title and text: named by that title (`label` is then only the fallback) and described by that text. */
  labelledBy?: string; describedBy?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  // Invisible until placed, but never `visibility: hidden`: the panel's first focus runs before the placement renders,
  // and a browser refuses to focus an element that is not rendered visible.
  const [style, setStyle] = useState<CSSProperties>({ opacity: 0 });
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    if (!anchor) return;
    const place = () => {
      const p = placePopover(anchor.getBoundingClientRect(), box.current?.offsetWidth ?? width,
        { width: window.innerWidth, height: window.innerHeight });
      setStyle({ left: p.left, top: p.top ?? "auto", bottom: p.bottom ?? "auto", maxHeight: p.maxHeight });
    };
    place();
    window.addEventListener("resize", place);
    const onKey = (event: Event) => {
      if (!(event instanceof KeyboardEvent) || event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.stopPropagation();
      close.current();
      anchor.focus();
    };
    const onDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || box.current?.contains(event.target) || anchor.contains(event.target)) return;
      const wasInside = box.current?.contains(document.activeElement);
      close.current();
      if (wasInside) setTimeout(() => {
        // Wait for the close and the pointer's default focus action before deciding whether focus was lost.
        if (anchor.isConnected && (!document.activeElement || document.activeElement === document.body)) anchor.focus();
      }, 0);
    };
    const keyTarget: EventTarget | null = escapeScope === "popover" ? box.current : document;
    keyTarget?.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("resize", place);
      keyTarget?.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onDown, true);
    };
  }, [anchor, width, escapeScope]);
  if (!anchor) return null;
  return createPortal(
    <div ref={box} role="dialog" aria-label={labelledBy ? undefined : label} aria-labelledby={labelledBy} aria-describedby={describedBy} style={{ ...style, width }}
      className="fixed z-50 flex flex-col gap-px overflow-auto rounded-xl border border-line-subtle bg-raised p-1.5 shadow-pop">
      {children}
    </div>,
    document.body,
  );
}
