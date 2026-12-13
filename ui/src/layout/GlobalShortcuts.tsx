import { useEffect } from "react";
import { otherModalOpen, usePalette } from "./Palette";
import { useShortcutsSheet } from "./ShortcutsSheet";
import { isEditable, isTypingIme, matchKey, primaryMod, shortcut } from "./shortcuts";

export function GlobalShortcuts() {
  const { open: paletteOpen, closePalette, opener } = usePalette();
  const { open: sheetOpen, openSheet, closeSheet } = useShortcutsSheet();

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isTypingIme(event) || event.altKey || event.key === "Escape") return;
      if (primaryMod(event) && matchKey(event, shortcut.help)) {
        if (sheetOpen) closeSheet();
        else {
          if (otherModalOpen()) return;
          if (paletteOpen) {
            closePalette();
            openSheet(opener.current);
          } else openSheet();
        }
      } else {
        // Thai Kedmanee reports ฦ, not ?, for Shift+Slash.
        if (event.metaKey || event.ctrlKey) return;
        if (event.key !== "?" && !(event.shiftKey && event.code === shortcut.help.code)) return;
        if (isEditable(event.target) || paletteOpen || otherModalOpen()) return;
        openSheet();
      }
      event.preventDefault();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [paletteOpen, closePalette, opener, sheetOpen, openSheet, closeSheet]);

  return null;
}
