import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSection } from "./AppShell";
import { focusScreen, otherModalOpen, usePalette } from "./Palette";
import { useShortcutsSheet } from "./ShortcutsSheet";
import { isEditable, isTypingIme, matchKey, primaryMod, shortcut } from "./shortcuts";

export function GlobalShortcuts() {
  const { open: paletteOpen, closePalette, opener } = usePalette();
  const { open: sheetOpen, openSheet, closeSheet } = useShortcutsSheet();
  const { show, newTask } = useSection();
  const { t } = useTranslation();
  const [notice, announce] = useState({ reason: "", sequence: 0 });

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
      } else if (!event.shiftKey && primaryMod(event) && (matchKey(event, shortcut.new_task) || matchKey(event, shortcut.settings))) {
        if (paletteOpen || otherModalOpen()) return;
        if (matchKey(event, shortcut.new_task)) {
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
  }, [paletteOpen, closePalette, opener, sheetOpen, openSheet, closeSheet, show, newTask, t]);

  return <div role="status" className="sr-only">{notice.reason && <span key={notice.sequence}>{notice.reason}</span>}</div>;
}
