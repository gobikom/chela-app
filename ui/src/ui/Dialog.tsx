import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * A modal dialog (`rounded-2xl`, `shadow-modal`, `raised`) over a dimmed scrim, 460px wide at most. It is portalled to `<body>`; every other child of
 * `<body>` is `inert` while it is open, Tab and Shift+Tab stay inside it, and focus goes to the first `[data-autofocus]` (else the first control) when it
 * opens and back to what had it (or `opener`) when it closes. A click on the scrim moves nothing: focus stays in the dialog. Esc calls `onEscape` (default `onClose`): a caller whose work cannot be undone passes a function that
 * does nothing. The caller names it with `label` (or `labelledBy`, the id of its heading). `className` is for layout only.
 */
export function Dialog({ label, labelledBy, describedBy, onClose, onEscape, opener: openedBy, children, className = "", width = "standard" }: {
  label?: string;
  labelledBy?: string;
  /** The id of the text a screen reader reads with the name: what the person is agreeing to. */
  describedBy?: string;
  onClose: () => void;
  onEscape?: () => void;
  /** The control that opened it, for when the browser did not focus it on click (Safari does not focus a button when it is clicked). */
  opener?: HTMLElement | null;
  children: ReactNode;
  width?: "standard" | "wide";
  className?: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const returnTo = useRef(openedBy ?? null);
  const escape = useRef(onEscape ?? onClose);
  escape.current = onEscape ?? onClose;
  useEffect(() => {
    const marked: Element[] = [];
    for (const sibling of document.body.children) {
      if (sibling !== root.current && !sibling.hasAttribute("inert")) {
        sibling.setAttribute("inert", "");
        marked.push(sibling);
      }
    }
    const focused = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    const opener = focused ?? returnTo.current;
    const first = box.current?.querySelector<HTMLElement>("[data-autofocus]") ?? box.current?.querySelector<HTMLElement>(FOCUSABLE);
    first?.focus();
    return () => {
      marked.forEach((el) => el.removeAttribute("inert"));
      // After the dialog is gone and the page is live again.
      if (opener?.isConnected) opener.focus();
    };
  }, []);
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        escape.current();
      } else if (event.key === "Tab" && box.current) {
        const items = [...box.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.hasAttribute("hidden") && el.getAttribute("aria-hidden") !== "true");
        if (items.length === 0) {
          event.preventDefault();
          box.current.focus();
          return;
        }
        // Always moved by hand: Safari's own Tab skips buttons unless the person turned that on, so the browser's order cannot be relied on.
        const at = items.indexOf(document.activeElement as HTMLElement);
        const step = event.shiftKey ? -1 : 1;
        event.preventDefault();
        items[at === -1 ? (event.shiftKey ? items.length - 1 : 0) : (at + step + items.length) % items.length]!.focus();
      }
    }
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, []);
  return createPortal(
    <div ref={root} data-dialog-scrim="" onMouseDown={(event) => { if (event.target === event.currentTarget) event.preventDefault(); }}
      className="fixed inset-0 z-[75] flex items-center justify-center bg-black/45 p-4">
      <div ref={box} role="dialog" aria-modal="true" aria-label={labelledBy === undefined ? label : undefined} aria-labelledby={labelledBy} aria-describedby={describedBy} tabIndex={-1}
        className={`max-h-[calc(100vh-32px)] w-full ${width === "wide" ? "max-w-5xl" : "max-w-[460px]"} overflow-auto rounded-2xl border border-line-subtle bg-raised text-fg shadow-modal focus:outline-none ${className}`}>
        {children}
      </div>
    </div>,
    document.body,
  );
}
