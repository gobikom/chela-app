import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Client } from "../bridge/client";
import type { TaskStore } from "../bridge/store";
import { SAVE_NOTES_PROMPT } from "./setup-prompt";

/**
 * Closing a bot's task first asks the bot to save its session notes (#356, decision C):
 *   idle -> sent (prompt out, wait for the turn to start) -> started (wait for it to end)
 *        -> clean: closing (close as soon as the deck allows) | failed/interrupted: idle + `notSaved`.
 * Everything is driven by store changes and prop changes; there is no timer. A stale `lastEnd` from an earlier turn is
 * never read: the end only counts after this save's turn was seen running. If the user types a prompt that starts a
 * turn before ours ends, the first turn end decides (acceptable). The hidden prompt and any text never go to logs.
 */
type Phase = "idle" | "sent" | "started" | "closing";

export type SaveNotesClose = {
  /** The save is under way (or waiting to close): Close must do nothing. */
  saving: boolean;
  /** The last save did not complete; the task stayed open. */
  notSaved: boolean;
  /** Close with notes (bot tasks) or plainly (anything else, or when a skip condition applies). */
  requestClose: () => void;
  /** Close at once, dropping any save in progress. */
  closeNow: () => void;
};

export function useSaveNotesClose({ client, store, isBot, closeReason, close }: {
  client: Pick<Client, "sendPrompt"> | null;
  store: TaskStore;
  isBot: boolean;
  /** Why the deck cannot close this task right now; null when it can. */
  closeReason: string | null;
  /** The deck's close path (keeps its own focus handling). */
  close: () => void;
}): SaveNotesClose {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<Phase>("idle");
  const [notSaved, setNotSaved] = useState(false);
  // The user message this save sent, so a lost prompt can be told from a quiet bot.
  const [sentId, setSentId] = useState<string | null>(null);

  // The latest gate and close path, for code that runs outside a render (a store event, a microtask).
  const latest = useRef({ closeReason, close });
  useEffect(() => { latest.current = { closeReason, close }; });

  const fail = useCallback(() => { setPhase("idle"); setSentId(null); setNotSaved(true); }, []);

  useEffect(() => {
    if (phase !== "sent" && phase !== "started") return;
    // Returns true once it has moved the state on, so the subscription can stop looking.
    let done = false;
    const look = (inEffect: boolean) => {
      if (done) return true;
      const s = store.getState();
      if (phase === "sent") {
        const mine = s.messages.find((m) => m.id === sentId);
        if (s.running) { done = true; setPhase("started"); return true; }
        // The prompt was lost before any turn started (not received, socket gone, agent ended).
        if (mine?.promptStatus === "unknown" || s.connection !== "open" || s.stopped !== null) { done = true; fail(); return true; }
        return false;
      }
      if (s.running || s.lastEnd === null) return false;
      done = true;
      if (s.lastEnd !== "clean") { fail(); return true; }
      setSentId(null);
      // Closing runs the deck's close path (it flushes a render), so it never runs inside an effect: from an effect
      // the "closing" phase hands it to the microtask below.
      if (!inEffect && latest.current.closeReason === null) { setPhase("idle"); latest.current.close(); } else setPhase("closing");
      return true;
    };
    if (look(true)) return;
    return store.subscribe(() => { look(false); });
  }, [phase, store, sentId, fail]);

  // Clean end: close as soon as the deck allows it (a prop change, not a timer).
  useEffect(() => {
    if (phase !== "closing" || closeReason !== null) return;
    let live = true;
    queueMicrotask(() => {
      if (!live) return;
      setPhase("idle");
      latest.current.close();
    });
    return () => { live = false; };
  }, [phase, closeReason]);

  // The alert goes away when the user sends something else.
  useEffect(() => {
    if (!notSaved) return;
    const count = () => store.getState().messages.filter((m) => m.role === "user").length;
    const was = count();
    return store.subscribe(() => { if (count() !== was) setNotSaved(false); });
  }, [notSaved, store]);

  const requestClose = useCallback(() => {
    setNotSaved(false);
    if (!isBot) { close(); return; }
    const s = store.getState();
    const answered = s.messages.some((m) => m.role === "assistant" && m.text !== "");
    const send = client?.sendPrompt;
    // Nothing to save, nothing to write with, or nobody to ask: close as today.
    if (s.running || s.taskInfo?.sandbox === "read-only" || !answered || s.stopped !== null || !send) { close(); return; }
    const sent = send(SAVE_NOTES_PROMPT, { text: t("bots.saving_notes_bubble") });
    if (sent === "too_long") { close(); return; }
    if (sent === false) { setNotSaved(true); return; }
    setSentId(store.getState().messages.at(-1)?.id ?? null);
    setPhase("sent");
  }, [client, store, isBot, close, t]);

  const closeNow = useCallback(() => {
    setPhase("idle");
    setSentId(null);
    setNotSaved(false);
    close();
  }, [close]);

  return { saving: phase !== "idle", notSaved, requestClose, closeNow };
}
