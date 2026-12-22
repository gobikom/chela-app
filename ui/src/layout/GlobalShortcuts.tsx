import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSection } from "./AppShell";
import { focusScreen, otherModalOpen, usePalette } from "./Palette";
import { useShortcutsSheet } from "./ShortcutsSheet";
import { isEditable, isTypingIme, resolveGlobalChord, shortcut } from "./shortcuts";

export function GlobalShortcuts() {
  const { open: paletteOpen, openPalette, closePalette, opener } = usePalette();
  const { open: sheetOpen, openSheet, closeSheet } = useShortcutsSheet();
  const { show, newTask, toggleSidebar } = useSection();
  const { t } = useTranslation();
  const [notice, announce] = useState({ reason: "", sequence: 0 });

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isTypingIme(event) || event.altKey || event.key === "Escape") return;
      const command = resolveGlobalChord(event);
      if (command === shortcut.palette) {
        if (paletteOpen) closePalette();
        else {
          if (otherModalOpen()) return;
          openPalette();
        }
      } else if (command === shortcut.help) {
        if (sheetOpen) closeSheet();
        else {
          if (otherModalOpen()) return;
          if (paletteOpen) {
            closePalette();
            openSheet(opener.current);
          } else openSheet();
        }
      } else if (command === shortcut.sidebar) {
        if (paletteOpen || otherModalOpen()) return;
        // Once per press: a held chord must not flip the sidebar back and forth (or queue writes).
        if (!event.repeat) toggleSidebar();
      } else if (command === shortcut.new_task || command === shortcut.settings) {
        if (paletteOpen || otherModalOpen()) return;
        // A pending approval must not be navigated away from by accident.
        if ((event.target as Element | null)?.closest?.("[data-approval-card]")) return;
        if (command === shortcut.new_task) {
          if (newTask && !newTask.reason) newTask.open();
          else {
            const reason = newTask?.reason ?? t("tabs.reason.single");
            announce(({ sequence }) => ({ reason, sequence: sequence + 1 }));
          }
        } else {
          show("settings", { focusHeading: true });
          focusScreen();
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
  }, [paletteOpen, openPalette, closePalette, opener, sheetOpen, openSheet, closeSheet, show, newTask, toggleSidebar, t]);

  return <div role="status" className="sr-only">{notice.reason && <span key={notice.sequence}>{notice.reason}</span>}</div>;
}
