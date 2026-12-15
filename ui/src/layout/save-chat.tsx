import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { saveChat } from "../bridge/desktop";
import type { Message, TaskStore } from "../bridge/store";
import { buildTranscript, hasTranscript } from "../chat/transcript";

/** True while the task's store holds something to save (false with no store, as on Home). */
export function useHasChat(store: TaskStore | null): boolean {
  return useSyncExternalStore(
    store ? store.subscribe : () => () => {},
    () => (store ? hasTranscript(store.getState().messages) : false),
    () => false,
  );
}

type Notice = { kind: "saved" | "failed"; n: number } | null;

/** Saves a task's chat (#346) and keeps the one fixed result line; a cancel shows nothing. */
export function useSaveChat() {
  const [notice, setNotice] = useState<Notice>(null);
  const saveMessages = useCallback((messages: readonly Message[], number: number, name: string | null, assistant?: string) => {
    const markdown = buildTranscript({ number, name, messages, date: new Date(), ...(assistant !== undefined && { assistant }) });
    setNotice(null);
    void saveChat(markdown, number).then((result) => {
      if (result !== "cancelled") setNotice((now) => ({ kind: result, n: (now?.n ?? 0) + 1 }));
    });
  }, []);
  const save = useCallback((store: TaskStore, number: number, name: string | null) => saveMessages(store.getState().messages, number, name), [saveMessages]);
  return { notice, save, saveMessages };
}

/** The result line, in a polite status that is always mounted so a change is announced. Fixed text only: never a path. */
export function SaveChatNotice({ notice }: { notice: Notice }) {
  const { t } = useTranslation();
  // A result shows for a while, then clears; it is also replaced by the next one.
  const [shown, setShown] = useState<Notice>(notice);
  useEffect(() => { setShown(notice); }, [notice]);
  useEffect(() => {
    if (!shown) return;
    const id = window.setTimeout(() => setShown(null), 8000);
    return () => window.clearTimeout(id);
  }, [shown]);
  const text = shown ? t(shown.kind === "saved" ? "chat.save.saved" : "chat.save.failed") : "";
  return <p role="status" className={shown?.kind === "failed" ? "shrink-0 px-5 py-1.5 text-13 text-warn" : "sr-only"}>{text}</p>;
}
