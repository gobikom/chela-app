import { useEffect, useRef } from "react";
import { approvalWaiting, attentionEdge, type Attention } from "./attention";
import { notifyAttention, type NotifyLang } from "./desktop";
import type { TaskId } from "./management";
import { useOwnerStore } from "./owner";
import type { State } from "./store";

/** The highest tab number the desktop accepts (`notify::MAX_TAB`). */
export const MAX_TAB = 99;
/** Click ids remembered at once; the desktop follows at most 8 clicks at a time, so older ids are long gone. */
const REMEMBERED = 32;

// Notification id (minted by the desktop) → the task it was about. Read when a click comes back.
const clicks = new Map<number, TaskId>();

function remember(id: number, task: TaskId) {
  clicks.set(id, task);
  while (clicks.size > REMEMBERED) {
    const oldest = clicks.keys().next().value;
    if (oldest === undefined) break;
    clicks.delete(oldest);
  }
}

/** The task a clicked notification was about, if this page sent it. */
export function taskForNotification(id: number): TaskId | undefined {
  return clicks.get(id);
}

/** Test hook: forget every sent notification. */
export function resetNotificationClicks(): void {
  clicks.clear();
}

type Frame = Pick<State, "stopped" | "lastEnd" | "connection" | "approvalStatus" | "running" | "pendingApprovals">;

/**
 * The kinds one store frame raises for the notifier: the rising edge of an approval wait, and the tab marker's own
 * `attentionEdge` (a turn end or the agent stopping). Pure, so the tests drive it frame by frame.
 */
export function notifyKinds(now: Frame, before: Frame, interactive: boolean): Attention[] {
  const kinds: Attention[] = [];
  if (approvalWaiting(now, interactive) && !approvalWaiting(before, interactive)) kinds.push("approval");
  const edge = attentionEdge(now, before);
  if (edge !== null) kinds.push(edge);
  return kinds;
}

type Options = {
  /** The saved notifications toggle, on the desktop only. */
  enabled: boolean;
  /** The task's tab number (1-based). */
  number: number;
  taskId: TaskId;
  interactive: boolean;
  lang: NotifyLang;
};

/**
 * Background notifications for the mounted task owner (#277). While the toggle is on, each rising attention edge asks
 * the desktop for one notification. The desktop alone decides whether the window is in the background (focused and
 * visible; `document.hasFocus()` stays true in a window hidden with ⌘H, #465) and picks the fixed text. A kind the
 * desktop actually showed is not asked again until the window gets focus (a `focus` event, no timers); a kind it
 * declined (`not_shown`) can be asked again on the next edge.
 */
export function useAttentionNotify({ enabled, number, taskId, interactive, lang }: Options): void {
  const store = useOwnerStore();
  const latest = useRef({ enabled, number, taskId, interactive, lang });
  latest.current = { enabled, number, taskId, interactive, lang };
  useEffect(() => {
    // One entry per kind the desktop has been asked about since the window last got focus. `token` names the request that
    // owns it: a late decline only clears an entry it still owns (a focus event or a newer request replaces it).
    // `again` is set when an edge of the same kind arrived while that request was in flight; if the desktop declines,
    // that edge is asked for then, so a decline never swallows a newer reply.
    const sent = new Map<Attention, { token: number; again: boolean }>();
    let tokens = 0;
    const ask = (kind: Attention) => {
      const { number, taskId, lang } = latest.current;
      const token = ++tokens;
      sent.set(kind, { token, again: false });
      void notifyAttention(kind, number, lang).then((id) => {
        const entry = sent.get(kind);
        if (id !== "not_shown") {
          if (id !== null) remember(id, taskId);
          return;
        }
        if (entry?.token !== token) return;
        sent.delete(kind);
        if (entry.again) ask(kind);
      });
    };
    const reset = () => sent.clear();
    window.addEventListener("focus", reset);
    const unsubscribe = store.subscribe((now, before) => {
      const { enabled, number, interactive } = latest.current;
      if (!enabled) return;
      if (!Number.isInteger(number) || number < 1 || number > MAX_TAB) return;
      for (const kind of notifyKinds(now, before, interactive)) {
        const entry = sent.get(kind);
        if (entry) entry.again = true;
        else ask(kind);
      }
    });
    return () => {
      window.removeEventListener("focus", reset);
      unsubscribe();
      // The task is gone: drop every entry (and any held edge), so a late answer owns nothing and asks for nothing.
      sent.clear();
    };
  }, [store]);
}
