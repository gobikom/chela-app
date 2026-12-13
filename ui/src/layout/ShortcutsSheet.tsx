import { createContext, useCallback, useContext, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Icon } from "../ui/icons";
import { approvalShortcutsAvailable, glyphs, isTypingIme, SHORTCUTS } from "./shortcuts";

type SheetValue = { open: boolean; openSheet: (from?: HTMLElement | null) => void; closeSheet: () => void };
const SheetContext = createContext<SheetValue>({ open: false, openSheet: () => {}, closeSheet: () => {} });
export const useShortcutsSheet = () => useContext(SheetContext);

export function ShortcutsSheetProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const openSheet = useCallback((from?: HTMLElement | null) => {
    const active = document.activeElement;
    opener.current = from === undefined ? (active instanceof HTMLElement && active !== document.body ? active : null) : from;
    setOpen(true);
  }, []);
  const closeSheet = useCallback(() => setOpen(false), []);
  useLayoutEffect(() => {
    // The dialog has unmounted and removed inert from the opener's ancestors.
    if (open) return;
    if (opener.current?.isConnected) opener.current.focus();
    opener.current = null;
  }, [open]);
  const value = useMemo(() => ({ open, openSheet, closeSheet }), [open, openSheet, closeSheet]);
  return <SheetContext.Provider value={value}>{children}</SheetContext.Provider>;
}

export function ShortcutsSheet() {
  const { open, closeSheet } = useShortcutsSheet();
  return open ? createPortal(<SheetDialog close={closeSheet} />, document.body) : null;
}

const GROUPS = ["general", "task", "approval", "lists"] as const;
const KEY_LABELS = {
  "⌘": "shortcuts.key.cmd", Ctrl: "shortcuts.key.ctrl", "⇧": "shortcuts.key.shift", Shift: "shortcuts.key.shift",
  "⏎": "shortcuts.key.enter", Esc: "shortcuts.key.esc", "/": "shortcuts.key.slash", ",": "shortcuts.key.comma",
  "?": "shortcuts.key.question", "← → ↑ ↓": "shortcuts.key.arrows",
} as const;

function SheetDialog({ close }: { close: () => void }) {
  const { t } = useTranslation();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const approvals = approvalShortcutsAvailable();
  useLayoutEffect(() => {
    const marked: Element[] = [];
    for (const sibling of document.body.children) {
      if (sibling !== root.current && !sibling.hasAttribute("inert")) {
        sibling.setAttribute("inert", "");
        marked.push(sibling);
      }
    }
    button.current?.focus();
    return () => marked.forEach((el) => el.removeAttribute("inert"));
  }, []);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (isTypingIme(event.nativeEvent)) return;
    if (event.key === "Escape" && event.currentTarget.contains(document.activeElement)) {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "Tab") {
      event.preventDefault();
      button.current?.focus();
    }
  }

  function readKeys(keys: string) {
    return keys.replace(/← → ↑ ↓|⌘|Ctrl|⇧|Shift|⏎|Esc|[/? ,]/g, (key) => {
      if (key === " ") return key;
      return `${t(KEY_LABELS[key as keyof typeof KEY_LABELS])} `;
    }).replace(/\s+/g, " ").trim();
  }

  return (
    <div ref={root} className="fixed inset-0 z-[75] flex items-start justify-center bg-black/45 px-4 pt-16">
      <div role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-note`} data-shortcuts-sheet=""
        onKeyDown={onKeyDown}
        className="max-h-[calc(100vh-110px)] w-full max-w-[600px] overflow-auto rounded-2xl border border-line2 bg-raised text-fg shadow-[0_30px_80px_rgba(0,0,0,.65)]">
        <div className="flex items-center justify-between gap-4 border-b border-line px-4 py-3">
          <h2 id={`${id}-title`} className="text-lg font-semibold">{t("shortcuts.title")}</h2>
          <button ref={button} type="button" aria-label={t("shortcuts.close")} onClick={close}
            className="grid size-8 shrink-0 place-items-center rounded-md text-muted hover:bg-ctl hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent forced-colors:focus-visible:outline-[Highlight]">
            <Icon name="x" />
          </button>
        </div>
        <div className="space-y-3 px-4 py-3">
          {GROUPS.filter((group) => group !== "approval" || approvals).map((group) => (
            <section key={group} aria-labelledby={`${id}-${group}`}>
              <h3 id={`${id}-${group}`} className="mb-1 text-xs font-bold text-muted">{t(`shortcuts.group.${group}`)}</h3>
              <dl>
                {SHORTCUTS.filter((entry) => entry.group === group).map((entry) => (
                  <div key={entry.id} className="flex items-center justify-between gap-3 py-1 text-sm">
                    <dt>{t(entry.labelKey)}</dt>
                    <dd className="flex shrink-0 gap-1.5">
                      {glyphs(entry).map((keys) => (
                        <span key={keys}>
                          <kbd aria-hidden="true" className="whitespace-nowrap rounded border border-control bg-ctl px-1.5 py-0.5 font-mono text-xs text-fg">{keys}</kbd>
                          <span className="sr-only">{readKeys(keys)} </span>
                        </span>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
        <p id={`${id}-note`} className="border-t border-line px-4 py-3 text-xs text-muted">{t("shortcuts.ime_note")}</p>
      </div>
    </div>
  );
}
