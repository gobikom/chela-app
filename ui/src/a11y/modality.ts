/**
 * Which input the person used last, on `<html data-input="pointer|keyboard">` (#376).
 *
 * WKWebView (the macOS app) draws `:focus-visible` on a chat log the mouse just clicked, and does not move focus when a
 * button is clicked, so a tab that was reached by keyboard keeps its ring after the mouse goes elsewhere. The stylesheet
 * hides the ring on those two roles only while the last input was a pointer; any key press brings it back at once.
 *
 * Default is "keyboard": a page nobody has touched yet keeps its rings. Nothing here reads or logs what was typed or clicked.
 */
export type InputModality = "pointer" | "keyboard";

/** A key that is only a modifier does not make the person a keyboard user (a Cmd-click starts with one). */
const MODIFIER_ONLY = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "AltGraph", "Fn", "OS"]);

/** Installs the tracker once; the returned function removes it (tests, hot reload). */
export function installInputModality(root: Document = document): () => void {
  const set = (modality: InputModality) => { root.documentElement.dataset.input = modality; };
  const pointer = () => set("pointer");
  const key = (event: KeyboardEvent) => { if (!MODIFIER_ONLY.has(event.key)) set("keyboard"); };
  set("keyboard");
  const options = { capture: true, passive: true } as const;
  const pointerEvents = ["pointerdown", "mousedown", "touchstart"] as const;
  for (const type of pointerEvents) root.addEventListener(type, pointer, options);
  root.addEventListener("keydown", key, options);
  return () => {
    for (const type of pointerEvents) root.removeEventListener(type, pointer, options);
    root.removeEventListener("keydown", key, options);
    delete root.documentElement.dataset.input;
  };
}
