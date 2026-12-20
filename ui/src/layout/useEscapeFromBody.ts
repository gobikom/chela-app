import { useEffect, useRef } from "react";
import { isTypingIme } from "./shortcuts";

// Dialogs listening now, in the order they opened: only the topmost one reacts.
const open: object[] = [];

/**
 * Escape for a modal dialog when focus is on the page body (#426). WebKit does not focus a button the mouse clicked, so focus falls
 * back to the body and the dialog's own `onKeyDown` never sees the key. Escape with focus inside the dialog stays with that handler,
 * and so does Escape inside a nested popover (it stops the key before it reaches the document, or prevents its default).
 */
export function useEscapeFromBody(onEscape: () => void) {
  const latest = useRef(onEscape);
  latest.current = onEscape;
  useEffect(() => {
    const me = {};
    open.push(me);
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isTypingIme(event)) return;
      if (open[open.length - 1] !== me) return;
      if (event.target !== document.body && event.target !== document.documentElement) return;
      event.preventDefault();
      event.stopPropagation();
      latest.current();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      open.splice(open.indexOf(me), 1);
    };
  }, []);
}
