import { createContext, useCallback, useContext, useDeferredValue, useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { otherModalOpen, usePalette } from "../layout/Palette";
import { matchKey, resolveGlobalChord, shortcut } from "../layout/shortcuts";
import { Icon } from "../ui/icons";

type Location = { messageId: string; index: number };
type FindValue = {
  query: string;
  active: Location | undefined;
  navigationRequest: number;
  register: (id: string, count: number) => void;
};
const FindContext = createContext<FindValue>({ query: "", active: undefined, navigationRequest: 0, register: () => {} });
export const useFind = () => useContext(FindContext);

export function FindProvider({ children, rootRef, composerId, visible, messageIds }: {
  children: (bar: ReactNode, searching: boolean, announcement: ReactNode) => ReactNode;
  rootRef: RefObject<HTMLDivElement>;
  composerId: string;
  visible: boolean;
  messageIds: readonly string[];
}) {
  const { t } = useTranslation();
  const { open: paletteOpen } = usePalette();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [selection, setSelection] = useState<{ location: Location; position: number }>();
  const [navigationRequest, setNavigationRequest] = useState(0);
  const [counts, setCounts] = useState(new Map<string, number>());
  const field = useRef<HTMLInputElement>(null);
  const logId = `${composerId}-log`;

  const register = useCallback((messageId: string, count: number) => {
    setCounts((previous) => {
      if ((previous.get(messageId) ?? 0) === count) return previous;
      const next = new Map(previous);
      if (count) next.set(messageId, count);
      else next.delete(messageId);
      return next;
    });
  }, []);

  function reset() {
    setOpen(false);
    setQuery("");
    setSelection(undefined);
  }
  useEffect(() => { if (!visible) reset(); }, [visible]);

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      // On Apple platforms Ctrl+F moves the cursor in text fields.
      if (resolveGlobalChord(event) !== shortcut.find) return;
      if (!visible || !rootRef.current || rootRef.current.closest("[hidden]") || paletteOpen || otherModalOpen()) return;
      event.preventDefault();
      if (open) {
        field.current?.focus();
        field.current?.select();
      } else setOpen(true);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, paletteOpen, rootRef, visible]);
  useEffect(() => {
    if (!open || !visible) return;
    field.current?.focus();
    field.current?.select();
  }, [open, visible]);

  const searching = open && visible;
  const ordered = searching ? messageIds.filter((id) => counts.has(id)) : [];
  let total = 0;
  let retained = -1;
  for (const id of ordered) {
    const count = counts.get(id)!;
    if (selection?.location.messageId === id && selection.location.index < count) retained = total + selection.location.index;
    total += count;
  }
  const position = retained >= 0 ? retained : Math.min(selection?.position ?? 0, total - 1);
  function locate(position: number): Location | undefined {
    if (position < 0) return undefined;
    for (const messageId of ordered) {
      const count = counts.get(messageId)!;
      if (position < count) return { messageId, index: position };
      position -= count;
    }
  }
  const active = locate(position);
  useEffect(() => {
    if (!selection) return;
    if (!active) setSelection(undefined);
    else if (active.messageId !== selection.location.messageId || active.index !== selection.location.index || position !== selection.position) {
      setSelection({ location: active, position });
    }
  }, [active, position, selection]);

  function move(delta: number) {
    if (!total) return;
    const next = (position + delta + total) % total;
    setSelection({ location: locate(next)!, position: next });
    setNavigationRequest((request) => request + 1);
  }
  function close() {
    reset();
    const composer = document.getElementById(composerId);
    if (composer && !composer.matches(":disabled")) composer.focus();
    else rootRef.current?.focus();
  }
  function onFieldKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (matchKey(event, event.shiftKey ? shortcut.find_previous : shortcut.find_next)) {
      event.preventDefault();
      move(event.shiftKey ? -1 : 1);
    }
  }
  // Nothing typed yet is not "no matches": say nothing until there is a query (the raw one, so clearing blanks it at once).
  const countText = query.trim() === "" ? "" : total ? t("find.count", { current: position + 1, total }) : t("find.none");
  const control = "grid h-7 min-w-7 place-items-center rounded-md text-fg hover:bg-panel focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-60";
  const bar = (
    <>
      {searching && (
        <div role="search" aria-label={t("find.label")} className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line px-3 py-2 text-xs">
          <span className="text-muted"><Icon name="search" /></span>
          <input ref={field} type="search" aria-label={t("find.input")} placeholder={t("find.placeholder")}
            value={query} onChange={(event) => { setSelection(undefined); setQuery(event.target.value); }} onKeyDown={onFieldKey}
            className="min-w-24 flex-1 rounded-md border border-control bg-raised px-2 py-1 text-fg placeholder:text-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent" />
          <span aria-hidden="true" className="text-muted">{countText}</span>
          <button type="button" className={control} aria-label={t("find.prev")} aria-controls={logId} disabled={!total} onClick={() => move(-1)}><span aria-hidden="true">↑</span></button>
          <button type="button" className={control} aria-label={t("find.next")} aria-controls={logId} disabled={!total} onClick={() => move(1)}><span aria-hidden="true">↓</span></button>
          <button type="button" className={control} aria-label={t("find.close")} onClick={close}><Icon name="x" /></button>
        </div>
      )}
    </>
  );
  const announcement = <div aria-live="polite" className="sr-only">{searching ? countText : ""}</div>;
  return (
    <FindContext.Provider value={{ query: searching ? deferredQuery : "", active, navigationRequest, register }}>
      {children(bar, searching, announcement)}
    </FindContext.Provider>
  );
}
