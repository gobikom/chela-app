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
    const sent = new Set<Attention>();
    const reset = () => sent.clear();
    window.addEventListener("focus", reset);
    const unsubscribe = store.subscribe((now, before) => {
      const { enabled, number, taskId, interactive, lang } = latest.current;
      if (!enabled) return;
      if (!Number.isInteger(number) || number < 1 || number > MAX_TAB) return;
      for (const kind of notifyKinds(now, before, interactive)) {
        if (sent.has(kind)) continue;
        sent.add(kind);
        void notifyAttention(kind, number, lang).then((id) => {
          if (id === "not_shown") sent.delete(kind);
          else if (id !== null) remember(id, taskId);
        });
      }
    });
    return () => {
      window.removeEventListener("focus", reset);
      unsubscribe();
    };
  }, [store]);
}
