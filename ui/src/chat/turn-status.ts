import type { TFunction } from "i18next";
import { useEffect, useRef, useState } from "react";
import type { Step } from "../bridge/store";
import { kindOfStep, stepText } from "./tool-labels";

export type TurnStatusKind = "waiting" | "step" | "planning" | "replying" | "start";
/** What the running turn says it is doing, in the person's words. `category` is what the screen-reader announcement keys on. */
export type TurnStatusView = { kind: TurnStatusKind; label: string; category: string };

/**
 * The one line under the author's mark while chela works (#481), derived from what the store already knows. First match wins:
 * waiting for the person, the newest running step ("Running a command…"), chela's own plan phase, steps done but no reply yet,
 * nothing yet. The label is built from fixed keys and the bridge's bounded step detail, never from chela's own words.
 */
export function turnStatus(input: { steps: Step[]; phase: "plan" | null; waiting: boolean }, t: TFunction): TurnStatusView {
  if (input.waiting) return { kind: "waiting", label: t("chat.status.waiting"), category: "waiting" };
  const running = [...input.steps].reverse().find((step) => step.status === "running");
  if (running) return { kind: "step", label: t("chat.status.step", { step: stepText(running, t).label }), category: `step:${kindOfStep(running)}` };
  if (input.phase === "plan") return { kind: "planning", label: t("chat.status.planning"), category: "planning" };
  if (input.steps.length > 0) return { kind: "replying", label: t("chat.status.replying"), category: "replying" };
  return { kind: "start", label: t("chat.status.start"), category: "start" };
}

/** A progress announcement is spoken at most this often (ms): a turn that changes step every second is not read out every second. */
export const ANNOUNCE_GAP_MS = 5000;

/**
 * The text of the page's one polite progress region. It changes only when the *category* of the work changes (reading →
 * running a command → writing the reply), at most once per `ANNOUNCE_GAP_MS`; a change inside the gap waits and the latest
 * one is spoken. A new file name or count in the same category is not announced. Waiting for the person and the end of the
 * turn clear it: the approval card and the turn-end line have their own announcements.
 * The throttle belongs to the turn (`turn`: when it started, null between turns), not to the visible line: the line goes
 * away when a reply preview starts and returns when it is withdrawn, and that must not be announced a second time.
 */
export function useProgressAnnouncer(view: TurnStatusView | null, turn: number | null): string {
  const [text, setText] = useState("");
  const last = useRef<{ category: string | null; at: number }>({ category: null, at: 0 });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef<TurnStatusView | null>(view);
  const cancel = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => { latest.current = view; });
  const turnRef = useRef<number | null>(null);
  const kind = view?.kind ?? null;
  const category = view?.category ?? null;
  useEffect(() => {
    const announce = (next: TurnStatusView) => {
      last.current = { category: next.category, at: Date.now() };
      setText(next.label);
    };
    if (turn !== turnRef.current) {
      // A new turn (or none): the throttle starts over.
      turnRef.current = turn;
      cancel();
      last.current = { category: null, at: 0 };
    }
    const now = latest.current;
    if (now === null) {
      // A gap inside the turn keeps what was announced, so the same category returning is not spoken again.
      cancel();
      setText("");
      return;
    }
    if (now.kind === "waiting") {
      cancel();
      setText("");
      return;
    }
    if (now.category === last.current.category) {
      cancel();
      return;
    }
    const wait = last.current.at + ANNOUNCE_GAP_MS - Date.now();
    if (last.current.category === null || wait <= 0) {
      cancel();
      announce(now);
      return;
    }
    // Inside the gap: one timer, and what it speaks is the latest view, read when it fires.
    if (timer.current === null) {
      timer.current = setTimeout(() => {
        timer.current = null;
        const pending = latest.current;
        if (pending !== null && pending.kind !== "waiting" && pending.category !== last.current.category) announce(pending);
      }, wait);
    }
  }, [kind, category, turn]);
  useEffect(() => cancel, []);
  return text;
}
